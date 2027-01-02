use crate::api::ApiError;
use crate::app::device_lifecycle::RegistryJobLease;
use crate::app::runtime::lifecycle::{LifecycleClaim, LifecycleOutcome, WorktreeLifecycleJob};
use crate::app::scopes::ScopeSet;
use crate::app::session_summaries::UserActivityWrite;
use crate::app::transactions::AgentWrite;
use crate::app::workspaces::filesystem_claims::FilesystemLease;
use crate::app::{
    diff_file_edited_at, diff_file_rows, diff_json, entity_ids_of, off_the_workers, sha256_hex,
    worktree_diff_json, AppMutex, AppState, DeferredGit,
};
use crate::isolation::{Isolation, IsolationAvailability};
use crate::lifecycle::{PendingRow, WorktreeChange};
use crate::timing::workspace_review::{self as profile, Stage};
use crate::timing::{FrameTimer, LoggedAppLock};
use crate::worktree::ExternalWorktree;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

mod board_timing;
mod reply;
pub(in crate::app) use board_timing::{BoardNoticePhase, BoardNoticeTiming};
pub(crate) use reply::VerbReply;

/// Bounded log labels, captured before the worker consumes the job.
#[derive(Clone, Copy)]
pub(in crate::app) enum JobKind {
    RunStat,
    WorkspaceSummary,
    ExternalScan,
    VanishedRunSweep,
    VanishedStageCheck,
    RestoreRun,
    RemoveUnregisteredProject,
    #[cfg(test)]
    Probe,
}

impl JobKind {
    fn label(self) -> &'static str {
        #[cfg(test)]
        assert!(
            !crate::app::scopes::is_entered(),
            "resolve the job label before Device admission"
        );
        match self {
            Self::RunStat => "run_stat",
            Self::WorkspaceSummary => "workspace_summary",
            Self::ExternalScan => "external_scan",
            Self::VanishedRunSweep => "vanished_run_sweep",
            Self::VanishedStageCheck => "vanished_stage_check",
            Self::RestoreRun => "restore_run",
            Self::RemoveUnregisteredProject => "remove_unregistered_project",
            #[cfg(test)]
            Self::Probe => "probe",
        }
    }
}

/// One unit of work split the way the rule splits everything: `decide` runs
/// with the state lock released, `apply` under it. The caller has already
/// taken this job's single-flight claim; `claim` names it, so a decide phase
/// that never returns — a panic on the blocking pool — can still hand it back
/// through `abandon`, or that claim would never be taken again.
pub(in crate::app) trait OffLockJob: Send + 'static {
    const APPLY_LABEL: &'static str;
    type Claim: Send + 'static;
    type Decided: Send + 'static;
    fn kind(&self) -> JobKind;
    fn claim(&mut self) -> Self::Claim;
    #[cfg(test)]
    fn observe_dispatch(&self) {}

    /// MUST run with the state lock released.
    fn decide(self) -> Self::Decided;
    /// Queued jobs may need to revalidate inputs after waiting for the
    /// blocking pool. Inline tests already hold the state and skip this hook.
    fn decide_on_worker(self, _state: &AppMutex) -> Self::Decided
    where
        Self: Sized,
    {
        self.decide()
    }
    fn apply(state: &mut AppState, claim: Self::Claim, decided: Self::Decided);
    fn apply_on_worker(
        state: &AppMutex,
        label: &'static str,
        claim: Self::Claim,
        decided: Self::Decided,
    ) {
        let mut app = LoggedAppLock::lock_job(state, Self::APPLY_LABEL, label, "apply");
        Self::apply(&mut app, claim, decided);
    }
    fn abandon(state: &mut AppState, claim: Self::Claim);
}

#[cfg(test)]
pub use crate::test_support::off_lock::{OffLockGate, OffLockGateHandle};

/// Work a verb handed to the drain, to run with the app mutex released.
#[must_use = "deferred work dropped here never runs"]
pub(in crate::app) enum DeferredWork {
    /// One lifecycle verb's git — `git worktree add`, a checkpoint, a scan —
    /// and the row reserved on the board until it returns.
    Lifecycle(Box<WorktreeLifecycleJob>),
    /// One `git.*` verb against one resolved checkout.
    Git(Box<DeferredGit>),
    /// One diff to render for a review surface.
    Read(Box<DeferredRead>),
    /// A subscribe or unsubscribe: reconcile the worktree watchers against
    /// the new coverage, then answer with the watch state that produced.
    Watch(Box<DeferredWatch>),
    /// A read of something outside the state entirely — another program's
    /// answer, such as `gh`'s — whose answer is the whole result.
    External(Box<dyn FnOnce() -> Result<Value, String> + Send>),
    /// A source edit that makes its own guarded claims and returns a settled reply.
    SourceEdit(Box<dyn FnOnce() -> Result<Value, String> + Send>),
    /// Assignment work owns its resource and recipient admissions.
    TaskDelivery(Box<dyn FnOnce() -> Result<Value, String> + Send>),
}

/// How the drain holds a deferred reply to the result type `api/v1` declares
/// for the verb that deferred it. Built from `serde_json::from_value::<R>` at
/// dispatch time, when `R` is still known.
pub(crate) type DeferredResultCheck = fn(&Value) -> Result<(), String>;

/// What a drain does after writing one stage back.
pub(in crate::app) enum DeferredNext {
    /// The verb's answer.
    Answered(Result<Value, String>),
    /// Another stage to run off the lock.
    Again(DeferredJob),
}

/// One verb's deferred work, with the type check its answer owes.
///
/// The check rides ALONG with the work rather than being looked up when the
/// reply lands: the app mutex is released while the work runs, and by then
/// the state carries whatever the next frame put on it.
#[must_use = "a deferred job dropped here never runs, and its verb never answers"]
pub(in crate::app) struct DeferredJob {
    work: Result<DeferredWork, &'static str>,
    check: Option<DeferredResultCheck>,
    filesystem: Option<FilesystemLease>,
    registry: Option<RegistryJobLease>,
    dispatch_scope: Option<Arc<ScopeSet>>,
}

impl DeferredJob {
    /// The lock-free phase, keeping the check for the write-back.
    pub(in crate::app) fn run(self) -> DeferredDone {
        let _worker = profile::stage(Stage::Worker);
        DeferredDone {
            outcome: self.work.map_or_else(
                |refusal| DeferredOutcome::Read(Err(refusal.to_owned())),
                DeferredWork::run,
            ),
            check: self.check,
            filesystem: self.filesystem,
            registry: self.registry,
            dispatch_scope: self.dispatch_scope,
        }
    }

    /// Settle under the grant entered on this thread, which an MCP tool was
    /// dispatched with. A device grant leaves settlement on the device.
    pub(in crate::app) fn under_entered_grant(self) -> Self {
        let scope = crate::app::scopes::entered_set()
            .filter(|set| !set.includes(&ScopeSet::legacy_exclusive()));
        self.under(scope)
    }

    /// Carry a grant to the next stage of the same work. Work that changes
    /// the device registry keeps none: settling it reconciles the registry
    /// once the last such job ends, and that needs exclusive Device whatever
    /// grant dispatched it. Checked per stage, since a later stage can be
    /// registry work when the first was not.
    pub(in crate::app) fn under(mut self, scope: Option<Arc<ScopeSet>>) -> Self {
        let registry = matches!(&self.work, Ok(work) if work.changes_device_registry());
        self.dispatch_scope = scope.filter(|_| !registry);
        self
    }

    pub(in crate::app) fn dispatch_scope(&self) -> Option<Arc<ScopeSet>> {
        self.dispatch_scope.clone()
    }
}

/// What [`DeferredJob::run`] brought back: the outcome to write down, and the
/// check the published value must pass.
pub(in crate::app) struct DeferredDone {
    outcome: DeferredOutcome,
    check: Option<DeferredResultCheck>,
    filesystem: Option<FilesystemLease>,
    registry: Option<RegistryJobLease>,
    dispatch_scope: Option<Arc<ScopeSet>>,
}

impl DeferredDone {
    pub(in crate::app) fn settle_stage(
        self,
        state: &AppMutex,
        timer: &FrameTimer,
        method: &str,
        params: &Value,
    ) -> (DeferredNext, bool, Option<UserActivityWrite>) {
        let _settlement = profile::stage(Stage::Settlement);
        let mut app = {
            let _lock = profile::stage(Stage::SettlementLock);
            self.lock_settlement(state, timer)
        };
        if let DeferredOutcome::Git { git, .. } = &self.outcome {
            if git
                .call
                .tracker_comment()
                .is_some_and(|comment| !comment.has_files)
                && !app.device_lifecycle_dirty.get()
            {
                let mut writer = AgentWrite::reserved_with_device_io(state, timer, app);
                if writer.uses_candidate() {
                    return self.settle_scoped_comment(&mut writer, method, params);
                }
                return writer.apply_deferred_stage_with_delivery(method, params, self);
            }
        }
        app.apply_deferred_stage_with_delivery(method, params, self)
    }

    fn settle_scoped_comment(
        self,
        writer: &mut AgentWrite<'_>,
        method: &str,
        params: &Value,
    ) -> (DeferredNext, bool, Option<UserActivityWrite>) {
        let DeferredOutcome::Git { git, result } = self.outcome else {
            unreachable!("a commit anchor has a Git validation stage");
        };
        drop(self.filesystem);
        drop(self.registry);
        // The comment publishes its own changes and queues notices only after
        // the save. No global queue checkpoint may cross an unlocked write.
        let saved = result.and_then(|_| git.call.settle_tracker_comment(writer));
        let activity = if saved.is_ok() {
            let observed = writer.observe_interaction_for(method, params);
            UserActivityWrite::capture(writer.store.as_ref(), observed)
        } else {
            None
        };
        let answer = AppState::checked_reply(method, self.check, saved);
        (DeferredNext::Answered(answer), false, activity)
    }

    pub(in crate::app) fn lock_settlement<'a>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
    ) -> crate::timing::LockedFor<'a, AppState> {
        if matches!(self.outcome, DeferredOutcome::TaskDelivery(_)) {
            return crate::app::runtime::agents::scoped::drain::discover(state, timer);
        }
        if let DeferredOutcome::Lifecycle(outcome) = &self.outcome {
            if let Some(scope) = outcome.settlement_scope() {
                return scope.lock_settlement(state, timer);
            }
        }
        if let DeferredOutcome::Git { git, .. } = &self.outcome {
            return lock_git_settlement(git, state, timer);
        }
        self.lock_dispatch_scope(state, timer)
    }

    /// Re-reserve the grant the work was dispatched with; with none, or when
    /// it cannot be reserved, the device.
    fn lock_dispatch_scope<'a>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
    ) -> crate::timing::LockedFor<'a, AppState> {
        let Some(scope) = &self.dispatch_scope else {
            return timer.lock(state);
        };
        state
            .reserve_published(timer, |_| Some(ScopeSet::clone(scope)))
            .unwrap_or_else(|_| timer.lock(state))
    }
}

fn lock_git_settlement<'a>(
    git: &DeferredGit,
    state: &'a AppMutex,
    timer: &'a FrameTimer,
) -> crate::timing::LockedFor<'a, AppState> {
    if let Some(workspace_id) = git.call.reclaim_probe() {
        return crate::app::workspaces::scoped::lock_reclaim_settlement(state, timer, workspace_id);
    }
    if let Some(removal) = git.call.removal_scope() {
        return removal.lock_settlement(state, timer);
    }
    if let Some(comment) = git.call.tracker_comment() {
        if let Ok(app) = state.dispatch_lock(
            timer,
            "tasks.comment",
            &json!({"task_id":comment.task_id}),
            None,
        ) {
            return crate::app::tracker::scoped::mutation::Mutation::for_comment(
                comment.task_id,
                comment.caller,
                comment.may_notify_parent,
            )
            .claim(state, timer, app)
            .unwrap_or_else(|| timer.lock(state));
        }
    }
    timer.lock(state)
}

#[cfg(test)]
impl DeferredDone {
    /// Answer something else than the implementation did — how a test stands
    /// in for an implementation whose shape has drifted from the type
    /// `api/v1` declares for it.
    pub(in crate::app) fn answer_instead(&mut self, value: Value) {
        match &mut self.outcome {
            DeferredOutcome::Git { result, .. }
            | DeferredOutcome::Read(result)
            | DeferredOutcome::TaskDelivery(result) => {
                *result = Ok(value);
            }
            DeferredOutcome::Watch(reply) => *reply = value,
            DeferredOutcome::Lifecycle(_) => {
                panic!("only a git verb, a read or a watch answers a value of its own")
            }
        }
    }
}

impl DeferredWork {
    fn claim_filesystem(
        &self,
        app: &mut AppState,
    ) -> Result<Option<FilesystemLease>, &'static str> {
        Ok(match self {
            Self::Git(git) => app.claim_git_filesystem(git),
            Self::Read(read) => {
                let paths = read.subject.filesystem_paths();
                if app.project_deletion_blocks_filesystem_paths(&paths) {
                    return Err(crate::reclaim::BUSY);
                }
                Some(app.claim_filesystem_paths(paths))
            }
            Self::Watch(_) | Self::SourceEdit(_) | Self::TaskDelivery(_) => None,
            Self::Lifecycle(job) => Some(match job.filesystem_paths() {
                Some(paths) => app.claim_filesystem_paths(paths.iter().map(|path| path.as_path())),
                None => app.claim_device_filesystem(),
            }),
            Self::External(_) => Some(app.claim_device_filesystem()),
        })
    }
    pub(in crate::app) fn changes_device_registry(&self) -> bool {
        match self {
            Self::Lifecycle(_) => true,
            Self::Git(git) => git.registry_change,
            Self::Read(_)
            | Self::Watch(_)
            | Self::External(_)
            | Self::SourceEdit(_)
            | Self::TaskDelivery(_) => false,
        }
    }
    /// The lock-free phase. Consumes the work so nothing can run it twice.
    pub(in crate::app) fn run(self) -> DeferredOutcome {
        match self {
            Self::Lifecycle(job) => DeferredOutcome::Lifecycle(Box::new(job.run())),
            Self::Git(git) => {
                #[cfg(test)]
                if let Some(gate) = &git.gate {
                    gate.arrive();
                }
                let result = git.run();
                DeferredOutcome::Git { git, result }
            }
            Self::Read(read) => {
                #[cfg(test)]
                if let Some(gate) = &read.gate {
                    gate.arrive();
                }
                DeferredOutcome::Read(read.run())
            }
            Self::Watch(watch) => DeferredOutcome::Watch(watch.run()),
            Self::External(read) | Self::SourceEdit(read) => DeferredOutcome::Read(read()),
            Self::TaskDelivery(deliver) => DeferredOutcome::TaskDelivery(deliver()),
        }
    }
}

/// The lock-free half of `changes.subscribe` / `changes.unsubscribe`: the bus
/// already holds the new subscription set; what is left is starting or
/// dropping watchers, which walks trees and so runs here, and the reply,
/// which can only say `live` or `polled` once that has happened.
pub(in crate::app) struct DeferredWatch {
    pub(in crate::app) watchers: Arc<crate::app::watchers::WorktreeWatchers>,
    pub(in crate::app) bus: Arc<crate::changes::ChangeBus>,
    pub(in crate::app) answer: WatchAnswer,
}

/// What the verb answers once the watchers are reconciled.
pub(crate) enum WatchAnswer {
    /// `changes.subscribe`: the subscription as stored, whose `watch` is read
    /// off the bus after the reconcile.
    Subscribed(crate::changes::SubscriptionSpec),
    /// `changes.unsubscribe`: `{"ok": true}`.
    Unsubscribed,
}

impl DeferredWatch {
    pub(in crate::app) fn run(&self) -> Value {
        self.watchers.reconcile(&self.bus);
        match &self.answer {
            WatchAnswer::Subscribed(spec) => json!({
                "subscription_id": spec.id,
                "watch": self.bus.watch_state(spec),
            }),
            WatchAnswer::Unsubscribed => json!({ "ok": true }),
        }
    }
}

/// What the lock-free phase brought back, for the app mutex to write down.
pub(in crate::app) enum DeferredOutcome {
    Lifecycle(Box<LifecycleOutcome>),
    Git {
        git: Box<DeferredGit>,
        result: Result<Value, String>,
    },
    Read(Result<Value, String>),
    TaskDelivery(Result<Value, String>),
    /// The subscribe/unsubscribe reply, watchers reconciled.
    Watch(Value),
}

/// A read whose git work needs nothing the app mutex holds: the lock resolves
/// its inputs — paths, refs, ids — and the drain renders the answer from them
/// alone.
///
/// Rendering a patch reads every changed blob, so a review surface asking for
/// one is seconds of libgit2 on a large checkout. Nothing is written back
/// afterwards, so there is no staleness to check: the answer describes the tree
/// as it was read, which is what was asked for.
pub(in crate::app) struct DeferredRead {
    pub(in crate::app) subject: ReadSubject,
    /// The task that asked, when the read came in through a task surface —
    /// stamped onto the answer, as the task verbs did before the split.
    pub(in crate::app) task_id: Option<String>,
    /// The complete aggregate held by the caller. We still recompute to avoid
    /// stale filesystem answers, then suppress the equal payload on the wire.
    pub(in crate::app) if_diff_key: Option<String>,
    /// Whether the rendered answer keeps its patch text. A caller filling a
    /// cache asks for the shape without it: the stat, the per-file rows and
    /// the key that names the body it can ask for later.
    pub(in crate::app) with_patch: bool,
    /// The paths this read covers, or `None` for the whole changeset. A
    /// reader with one file open asks for that file: same changeset, same
    /// key, none of the hunks behind the files nobody opened.
    pub(in crate::app) paths: Option<Vec<String>>,
    /// One page of a narrowed read's patch (#95), or `None` for all of it.
    pub(in crate::app) range: Option<crate::body_page::BodyRange>,
    #[cfg(test)]
    pub(in crate::app) gate: Option<OffLockGate>,
}

/// What a narrowed read answers, whichever kind of checkout it came off.
///
/// A whole-changeset read carries the checkout's own identity beside the diff
/// — which worktree, which branch it is anchored on, where it is on disk —
/// because the surface opening it is about that checkout. A read of one
/// opened file is about the file: the rows, the hunks, and the key that says
/// whether they still stand. So the subject's own fields are dropped rather
/// than answered inconsistently across scopes.
const CHANGESET_FIELDS: [&str; 5] = ["stat", "files", "patch", "file_edited_at", "diff_key"];

/// Whether this read's caller wants the patch text. Absent means yes: a client
/// that has not heard of the flag is answered exactly as it always was.
pub(in crate::app) fn wants_patch(params: &Value) -> bool {
    params.get("patch").and_then(Value::as_bool).unwrap_or(true)
}

impl DeferredRead {
    pub(in crate::app) fn run(&self) -> Result<Value, String> {
        let conditional_key = self.subject.conditional_key()?;
        if let Some(diff_key) = conditional_key.as_deref() {
            if self.if_diff_key.as_deref() == Some(diff_key) {
                return Ok(json!({ "unchanged": true, "diff_key": diff_key }));
            }
        }
        let paths = match &self.paths {
            Some(paths) => crate::diff::DiffPaths::Only(paths),
            None => crate::diff::DiffPaths::All,
        };
        let mut rendered = self.subject.render(paths)?;
        if let (Some(task_id), Some(object)) = (&self.task_id, rendered.as_object_mut()) {
            object.insert("task_id".to_string(), json!(task_id));
        }
        if let Some(diff_key) = conditional_key {
            if let Some(object) = rendered.as_object_mut() {
                object.insert("diff_key".to_string(), json!(diff_key));
            }
        }
        if !self.with_patch {
            if let Some(object) = rendered.as_object_mut() {
                object.remove("patch");
            }
        }
        if self.paths.is_some() {
            if let Some(object) = rendered.as_object_mut() {
                object.retain(|field, _| CHANGESET_FIELDS.contains(&field.as_str()));
            }
        }
        if let Some(range) = self.range {
            page_the_patch(&mut rendered, range)?;
        }
        Ok(rendered)
    }
}

/// Cut a rendered answer's patch down to one page of it, and say where the
/// page sits.
fn page_the_patch(rendered: &mut Value, range: crate::body_page::BodyRange) -> Result<(), String> {
    let patch = rendered.get("patch").and_then(Value::as_str).unwrap_or("");
    let (page, span) = crate::body_page::text_page(patch, range);
    rendered["patch"] = json!(page);
    rendered["range"] = json!(span);
    Ok(())
}

/// Which diff a deferred read renders.
pub(in crate::app) enum ReadSubject {
    /// `project.list` — immutable row inputs captured at request time, with
    /// repository and volume metadata read while the app mutex is released.
    ProjectList { projects: Vec<ProjectListRow> },
    /// The project repository's uncommitted work.
    Project {
        project_id: String,
        repo_path: std::path::PathBuf,
        /// An original project source's cache namespace, under which its
        /// files' `content_key`s are answered as its other `git.*` verbs
        /// answer them. `None` for the legacy primary scope.
        key_namespace: Option<String>,
    },
    /// `worktree.diff` — one external checkout against its base branch.
    Worktree {
        external: Box<ExternalWorktree>,
        base_branch: String,
    },
    /// `run.diff` — one run against its baseline: the sha it started from, or
    /// its merge base with the base branch when it has none.
    Run {
        worktree_path: std::path::PathBuf,
        base_sha: Option<String>,
        base_branch: String,
    },
    /// The unpublished changeset of one checkout — everything its push
    /// destination does not have. What a workspace source's "All changes" is,
    /// and the only changeset whose base is a publication rather than a branch.
    Unpublished { repo_path: std::path::PathBuf },
    /// One immutable stage boundary, sha to sha.
    Stage {
        run_id: String,
        stage_id: String,
        /// Where the two commits can still be read: the checkout while it
        /// exists, the project's repository once it does not.
        object_database: std::path::PathBuf,
        start_sha: String,
        completion_sha: String,
    },
}

impl ReadSubject {
    fn filesystem_paths(&self) -> Vec<&Path> {
        match self {
            Self::ProjectList { projects } => projects
                .iter()
                .flat_map(|project| {
                    std::iter::once(project.repo_path.as_path())
                        .chain(project.sources.iter().map(|source| source.path.as_path()))
                })
                .collect(),
            Self::Project { repo_path, .. } | Self::Unpublished { repo_path } => vec![repo_path],
            Self::Worktree { external, .. } => vec![&external.path],
            Self::Run { worktree_path, .. } => vec![worktree_path],
            Self::Stage {
                object_database, ..
            } => vec![object_database],
        }
    }

    pub(in crate::app) fn conditional_key(&self) -> Result<Option<String>, String> {
        let material = match self {
            Self::Worktree {
                external,
                base_branch,
            } => format!(
                "worktree\0{}\0{}\0{:?}\0{}\0{}\0{}",
                external.id,
                base_branch,
                external.branch,
                external.head_subject,
                external.dirty_files,
                crate::diff::key_against_merge_base(&external.path, base_branch)
                    .map_err(|error| error.to_string())?
            ),
            Self::Run {
                worktree_path,
                base_sha,
                base_branch,
            } => {
                let (base, delta_key) = match base_sha {
                    Some(sha) => (
                        sha.as_str(),
                        crate::diff::key_against_base(worktree_path, sha)
                            .map_err(|error| error.to_string())?,
                    ),
                    None => (
                        base_branch.as_str(),
                        crate::diff::key_against_merge_base(worktree_path, base_branch)
                            .map_err(|error| error.to_string())?,
                    ),
                };
                format!("run\0{}\0{}", base, delta_key)
            }
            // Already a key of the whole delta, and the one `git.unpushed`
            // answers with — a narrowed read has to agree with the list read
            // that sent the reader here.
            Self::Unpublished { repo_path } => {
                return crate::gitgui::unpushed_key(repo_path).map(Some)
            }
            _ => return Ok(None),
        };
        Ok(Some(sha256_hex(material.as_bytes())))
    }

    pub(in crate::app) fn render(
        &self,
        paths: crate::diff::DiffPaths<'_>,
    ) -> Result<Value, String> {
        match self {
            Self::ProjectList { projects } => {
                let projects = projects
                    .iter()
                    .map(ProjectListRow::render)
                    .collect::<Vec<_>>();
                Ok(json!({ "projects": projects }))
            }
            Self::Project {
                project_id,
                repo_path,
                key_namespace,
            } => {
                let branch = git2::Repository::open(repo_path)
                    .ok()
                    .and_then(|repo| {
                        repo.head()
                            .ok()
                            .and_then(|head| head.shorthand().map(str::to_string))
                    })
                    .unwrap_or_else(|| "HEAD".to_string());
                let diff = crate::diff::diff_against_head_for(repo_path, paths)
                    .map_err(|error| error.to_string())?;
                let body = json!({
                    "project_id": project_id,
                    "branch": branch,
                    "path": repo_path.display().to_string(),
                    "stat": diff.stat().to_json(),
                    "files": diff_file_rows(&diff),
                    "patch": diff.patch(),
                });
                Ok(match key_namespace {
                    Some(namespace) => crate::app::git::namespace_payload_keys(namespace, body),
                    None => body,
                })
            }
            Self::Worktree {
                external,
                base_branch,
            } => {
                let diff =
                    crate::diff::diff_against_merge_base_for(&external.path, base_branch, paths)
                        .map_err(|error| error.to_string())?;
                let adoptable = external
                    .branch
                    .as_deref()
                    .is_some_and(|branch| branch != base_branch);
                Ok(json!({
                    "worktree_id": external.id,
                    "branch": external.branch,
                    // The branch this diff is anchored on, so the surface can
                    // name it instead of saying "the base branch".
                    "base_branch": base_branch,
                    "head_subject": external.head_subject,
                    "dirty_files": external.dirty_files,
                    "path": external.path.display().to_string(),
                    "adoptable": adoptable,
                    "stat": diff.stat().to_json(),
                    "files": diff_file_rows(&diff),
                    "file_edited_at": diff_file_edited_at(&external.path, &diff),
                    "patch": diff.patch(),
                }))
            }
            Self::Run {
                worktree_path,
                base_sha,
                base_branch,
            } => {
                let diff = match base_sha {
                    Some(sha) => crate::diff::diff_against_base_for(worktree_path, sha, paths),
                    None => {
                        crate::diff::diff_against_merge_base_for(worktree_path, base_branch, paths)
                    }
                }
                .map_err(|error| error.to_string())?;
                Ok(worktree_diff_json(worktree_path, &diff))
            }
            Self::Unpublished { repo_path } => {
                let crate::diff::DiffPaths::Only(paths) = paths else {
                    // The whole unpublished changeset is `git.unpushed`'s to
                    // answer: it carries the base and the commit list too, and
                    // this subject exists for the narrowed read alone.
                    return Err("git.changeset_diff requires paths".to_string());
                };
                crate::gitgui::unpushed_file_diff(repo_path, paths)
            }
            Self::Stage {
                run_id,
                stage_id,
                object_database,
                start_sha,
                completion_sha,
            } => {
                let diff = crate::diff::diff_between_commits(
                    object_database,
                    start_sha,
                    completion_sha,
                    paths,
                )
                .map_err(|error| format!("stage diff unavailable: {error}"))?;
                let mut value = diff_json(&diff);
                let object = value.as_object_mut().expect("diff_json returns an object");
                object.insert("run_id".to_string(), json!(run_id));
                object.insert("stage_id".to_string(), json!(stage_id));
                object.insert("status".to_string(), json!("available"));
                object.insert("start_sha".to_string(), json!(start_sha));
                object.insert("completion_sha".to_string(), json!(completion_sha));
                Ok(value)
            }
        }
    }
}

#[derive(Clone)]
pub(in crate::app) struct ProjectListRow {
    pub(in crate::app) archived_at: Option<u64>,
    pub(in crate::app) space_id: String,
    pub(in crate::app) task_stall_thresholds: crate::reclaim::TaskStallThresholds,
    pub(in crate::app) compaction_thresholds: Value,
    pub(in crate::app) compaction: Value,
    pub(in crate::app) project_id: String,
    pub(in crate::app) environment_id: String,
    pub(in crate::app) environment_name: String,
    pub(in crate::app) project_key: String,
    pub(in crate::app) diverged: bool,
    pub(in crate::app) device: String,
    pub(in crate::app) open_tasks: u64,
    pub(in crate::app) total_tasks: u64,
    pub(in crate::app) workspaces: usize,
    pub(in crate::app) name: String,
    pub(in crate::app) repo_path: std::path::PathBuf,
    pub(in crate::app) worktrees_root: std::path::PathBuf,
    pub(in crate::app) base_branch: String,
    pub(in crate::app) is_git: bool,
    pub(in crate::app) sources: Vec<crate::app::projects::ProjectSource>,
    pub(in crate::app) added_sources: Vec<crate::app::projects::ProjectSource>,
    pub(in crate::app) isolation: Option<Isolation>,
    pub(in crate::app) isolation_default: Isolation,
    /// The conversation owner this project has, or `None` for one nobody has
    /// talked to yet. Read under the lock with the rest of the row: a list is a
    /// read, and a read never mints an owner.
    pub(in crate::app) conversation: Option<String>,
    pub(in crate::app) conversations: Vec<Value>,
    pub(in crate::app) session: crate::session_summary::SessionSummary,
}

impl ProjectListRow {
    pub(in crate::app) fn render(&self) -> Value {
        let available = IsolationAvailability::of(&self.repo_path, &self.worktrees_root);
        let observed = json!({"sources": self.sources.iter().map(crate::app::projects::ProjectSource::wire).collect::<Vec<_>>()});
        self.render_observed(
            serde_json::to_value(available).expect("isolation availability serializes"),
            Some(&observed),
        )
    }

    pub(in crate::app) fn render_observed(
        &self,
        available: Value,
        observed: Option<&Value>,
    ) -> Value {
        let requested = self.isolation.unwrap_or(self.isolation_default);
        let effective = if requested != Isolation::Rift || available["rift"] == true {
            requested
        } else {
            Isolation::default()
        };
        let sources = self
            .sources
            .iter()
            .map(|source| {
                let remote = observed
                    .and_then(|row| row["sources"].as_array())
                    .and_then(|sources| {
                        sources.iter().find(|row| {
                            row["id"] == source.id
                                && row["path"] == source.path.display().to_string()
                        })
                    })
                    .map(|row| row["remote"].clone());
                source.wire_observed(remote.unwrap_or(Value::Null))
            })
            .collect::<Vec<_>>();
        json!({
            "project_id": self.project_id,
            "archived_at": self.archived_at,
            "space_id": self.space_id,
            "task_stall_thresholds": self.task_stall_thresholds,
            "environment_id": self.environment_id,
            "environment_name": self.environment_name,
            "project_key": self.project_key,
            "diverged": self.diverged,
            "added_sources": self.added_sources.iter().map(|source| {
                let remote=sources.iter().find(|row|row["id"]==source.id).map(|row|row["remote"].clone()).unwrap_or(Value::Null);
                source.wire_observed(remote)
            }).collect::<Vec<_>>(),
            "device": self.device,
            "open_tasks": self.open_tasks,
            "total_tasks": self.total_tasks,
            "workspaces": self.workspaces,
            "compaction_thresholds": self.compaction_thresholds,
            "compaction": self.compaction,
            "name": self.name,
            "path": self.repo_path.display().to_string(),
            "base_branch": self.base_branch,
            "is_git": self.is_git,
            "remote": crate::app::projects::primary_remote(&sources),
            "sources": sources,
            "isolation": self.isolation,
            "isolation_default": self.isolation_default,
            "isolation_effective": effective,
            "isolation_available": available,
            "entity_id": self.conversation,
            "run_id": self.conversation,
            "conversations": self.conversations,
            "session_started_ms": self.session.session_started_ms,
            "last_activity_ms": self.session.last_activity_ms,
        })
    }
}

/// Keep the claims from one maintenance pass in registration order. Starting
/// the whole group on Tokio can wake many workers, so wait for guard release.
/// Without a worker, retain the immediate abandonment or synchronous test path.
#[derive(Default)]
#[must_use = "dispatch claimed jobs after releasing the install guard"]
pub(in crate::app) struct ClaimedJobs(Vec<Box<dyn FnOnce() + Send>>);

impl ClaimedJobs {
    pub(in crate::app) fn push<J: OffLockJob>(&mut self, app: &mut AppState, job: J) {
        self.push_with_limits(app, job, Vec::new());
    }

    pub(in crate::app) fn push_with_limits<J: OffLockJob>(
        &mut self,
        app: &mut AppState,
        job: J,
        limits: Vec<Arc<tokio::sync::Semaphore>>,
    ) {
        let state = app.self_handle.as_ref().and_then(std::sync::Weak::upgrade);
        if let (Some(state), Ok(runtime)) = (state, tokio::runtime::Handle::try_current()) {
            self.0
                .push(Box::new(move || spawn_on(runtime, state, job, limits)));
        } else {
            app.decide_without_a_runtime(job);
        }
    }

    pub(in crate::app) fn dispatch(self) {
        for launch in self.0 {
            launch();
        }
    }
}

/// Run a claimed job on the runtime, off every lock, and apply it under the
/// lock when it has decided — waiting for that lock on the blocking pool too.
///
/// `spawn_blocking` on purpose: the decide phase is libgit2 walking a worktree
/// or a bounded fetch, and it must not sit on a runtime worker the relay's read
/// loop needs. Returns the job back when there is no runtime to spawn onto
/// (the synchronous unit tests), so the caller can decide what to do with it.
pub(in crate::app) fn spawn_off_lock<J: OffLockJob>(state: Arc<AppMutex>, job: J) -> Result<(), J> {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return Err(job);
    };
    spawn_on(runtime, state, job, Vec::new());
    Ok(())
}

fn spawn_on<J: OffLockJob>(
    runtime: tokio::runtime::Handle,
    state: Arc<AppMutex>,
    mut job: J,
    limits: Vec<Arc<tokio::sync::Semaphore>>,
) {
    #[cfg(test)]
    job.observe_dispatch();
    #[cfg(test)]
    crate::app::snapshot_projection::work_counts::install::charge("dispatch");
    runtime.spawn(async move {
        // Wait before occupying a blocking worker. The permit covers the Git
        // work even if this async task is cancelled while the worker finishes.
        let mut permits = Vec::with_capacity(limits.len());
        for limit in limits {
            permits.push(
                limit
                    .acquire_owned()
                    .await
                    .expect("worker limit stays open"),
            );
        }
        let kind = job.kind();
        let claim = job.claim();
        let worker_state = Arc::clone(&state);
        let decided = tokio::task::spawn_blocking(move || {
            let _permits = permits;
            job.decide_on_worker(&worker_state)
        })
        .await;
        off_the_workers(move || settle_job::<J>(&state, kind, claim, decided)).await;
    });
}

fn settle_job<J: OffLockJob>(
    state: &AppMutex,
    kind: JobKind,
    claim: J::Claim,
    decided: Result<J::Decided, tokio::task::JoinError>,
) {
    let label = kind.label();
    match decided {
        Ok(decided) => J::apply_on_worker(state, label, claim, decided),
        Err(_) => {
            let mut app = LoggedAppLock::lock_job(state, J::APPLY_LABEL, label, "abandon");
            J::abandon(&mut app, claim);
        }
    }
}

impl AppState {
    /// Run a job whose claim the caller has just taken: on the runtime with
    /// the lock released, or — with no runtime and no shared handle to apply
    /// through — as [`decide_without_a_runtime`](Self::decide_without_a_runtime)
    /// has it. The one place "decide off the lock, apply under it" is written.
    pub(in crate::app) fn run_off_lock<J: OffLockJob>(&mut self, job: J) {
        let spawned = match self.self_handle.as_ref().and_then(std::sync::Weak::upgrade) {
            Some(shared) => spawn_off_lock(shared, job),
            // No shared handle: nothing could apply what a thread decided.
            None => Err(job),
        };
        if let Err(unspawned) = spawned {
            self.decide_without_a_runtime(unspawned);
        }
    }

    /// What a claimed job does when there is no runtime to carry it.
    ///
    /// In production that means the daemon is shutting down or was built
    /// unrooted: the claim goes straight back and the next caller tries again.
    /// The synchronous tests have no runtime and no mutex — nobody is waiting
    /// on this thread — so there the job decides here, and the read that
    /// claimed it is answered from what it found.
    pub(in crate::app) fn decide_without_a_runtime<J: OffLockJob>(&mut self, mut job: J) {
        let claim = job.claim();
        #[cfg(test)]
        J::apply(self, claim, job.decide());
        #[cfg(not(test))]
        {
            let _ = job;
            J::abandon(self, claim);
        }
    }

    /// Dispatch without draining: a verb that defers hands its work back
    /// HERE, by return value, to a caller that can release the app mutex
    /// before running it. The `Ok` returned alongside a deferral is the
    /// placeholder [`VerbReply::into_parts`] documents.
    #[cfg(test)]
    pub(in crate::app) fn dispatch_deferring(
        &mut self,
        method: &str,
        params: &Value,
    ) -> (Result<Value, ApiError>, Option<DeferredJob>) {
        self.dispatch_deferring_with_context(method, params, None)
    }

    pub(in crate::app) fn dispatch_deferring_with_context(
        &mut self,
        method: &str,
        params: &Value,
        context: Option<&crate::execution::CallContext>,
    ) -> (Result<Value, ApiError>, Option<DeferredJob>) {
        self.with_rpc_post_attention(method, |app| {
            app.dispatch_deferring_inner(method, params, context)
        })
    }

    fn dispatch_deferring_inner(
        &mut self,
        method: &str,
        params: &Value,
        context: Option<&crate::execution::CallContext>,
    ) -> (Result<Value, ApiError>, Option<DeferredJob>) {
        let queued_before = self.delivery_queue.checkpoint();
        self.device_lifecycle_holds += 1;
        let routed = self.route(method, params, context);
        self.device_lifecycle_holds -= 1;
        if routed.is_err() {
            self.drop_turns_queued_since(queued_before);
        }
        let (outcome, work) = match routed {
            Ok(reply) => {
                let (value, work) = reply.into_parts();
                (Ok(value), work)
            }
            Err(error) => (Err(error), None),
        };
        // A verb that handed its git to the drain answered the placeholder,
        // so the facade's check had nothing to look at. Send the declared
        // type along with the work instead: it is checked when the real value
        // lands.
        let deferred = self
            .returned_or_probe(work)
            .map(|work| self.claim_deferred(work, crate::api::v1::result_check(method)));
        self.settle_device_lifecycle();
        match deferred {
            // Nothing is settled until the git work returns, so the stamp waits
            // for `apply_deferred` too.
            Some(deferred) => (outcome, Some(deferred)),
            None => {
                if outcome.is_ok() {
                    // Only a verb that SUCCEEDED counts: a rejected action never happened.
                    self.stamp_interaction_for(method, params);
                }
                (outcome, None)
            }
        }
    }

    /// Write back what the lock-free git work found, and stamp the verb that
    /// deferred it — the second half of [`AppState::dispatch_deferring`].
    /// Every stage the write-back hands on runs here too, the way a drain
    /// runs it, so the answer is the verb's final one.
    #[cfg(any(test, feature = "testing"))]
    pub(in crate::app) fn apply_deferred(
        &mut self,
        method: &str,
        params: &Value,
        mut done: DeferredDone,
    ) -> Result<Value, String> {
        loop {
            match self.apply_deferred_stage(method, params, done) {
                DeferredNext::Answered(answer) => return answer,
                DeferredNext::Again(next) => done = next.run(),
            }
        }
    }

    /// The work a verb, tool or stage returned. A test build lets a test
    /// stand in for that work with [`AppState::returned_work_probe`], taken
    /// only where nothing was returned.
    pub(in crate::app) fn returned_or_probe(
        &mut self,
        work: Option<DeferredWork>,
    ) -> Option<DeferredWork> {
        #[cfg(test)]
        if work.is_none() {
            return self.returned_work_probe.take();
        }
        work
    }

    /// Settle one stage, answering with the next stage's work when the
    /// write-back handed some on.
    fn apply_deferred_with_delivery(
        &mut self,
        method: &str,
        params: &Value,
        done: DeferredDone,
    ) -> (
        Result<VerbReply, String>,
        Option<DeferredResultCheck>,
        bool,
        Option<UserActivityWrite>,
    ) {
        drop(done.filesystem);
        drop(done.registry);
        self.device_lifecycle_holds += 1;
        let DeferredDone {
            outcome: done,
            check,
            ..
        } = done;
        // Whether the git that just ran off-lock CHANGED anything. A read
        // deferred its work to keep the mutex free and writes nothing back, so
        // nothing about it is worth telling a browser; a mutating git verb
        // moved the tree every diff surface is showing.
        let mutating = match &done {
            DeferredOutcome::Lifecycle(_) => true,
            DeferredOutcome::Git { git, .. } => git.invalidates && !git.call.publishes_changes(),
            DeferredOutcome::Read(_)
            | DeferredOutcome::TaskDelivery(_)
            | DeferredOutcome::Watch(_) => false,
        };
        let queued_before = self.delivery_queue.checkpoint();
        let (applied, wake_delivery) = self.settle_deferred_outcome(done);
        // A test's probe stands in for the next stage a settlement returned.
        #[cfg(test)]
        let applied = applied.map(|reply| {
            if reply.is_deferred() {
                return reply;
            }
            match self.returned_work_probe.take() {
                Some(probe) => VerbReply::deferred(probe),
                None => reply,
            }
        });
        let mut activity = None;
        match &applied {
            Ok(reply) => {
                if !reply.is_deferred() {
                    let observed = self.observe_interaction_for(method, params);
                    activity = UserActivityWrite::capture(self.store.as_ref(), observed);
                }
                // HERE, not before the drain: the decide half only claimed the
                // checkout, and a browser told to refetch then would have read
                // the state this write-back is about to replace.
                if mutating {
                    let result = reply.answered().cloned().unwrap_or(Value::Null);
                    for entity_id in entity_ids_of(params, &result) {
                        self.note_entity_changed(&entity_id);
                    }
                    self.note_board_changed();
                }
            }
            Err(_) => self.drop_turns_queued_since(queued_before),
        }
        self.device_lifecycle_holds -= 1;
        // A stage that hands registry work on leaves the reconcile to that
        // work's own write-back. Reconciling here would lift the lease fence
        // while the next stage, returned and not yet claimed, still has to
        // change the registry off the lock.
        if !applied
            .as_ref()
            .is_ok_and(VerbReply::hands_on_registry_work)
        {
            self.settle_device_lifecycle();
        }
        (applied, check, wake_delivery, activity)
    }

    fn settle_deferred_outcome(
        &mut self,
        done: DeferredOutcome,
    ) -> (Result<VerbReply, String>, bool) {
        match done {
            DeferredOutcome::Lifecycle(outcome) => (self.apply_lifecycle(*outcome), false),
            DeferredOutcome::Git { git, result } => {
                let answer = self.apply_git(&git, result);
                let wake = answer.is_err() && git.call.wake_delivery_after_refusal(self);
                (answer, wake)
            }
            // A read writes nothing back: its answer is the whole result.
            DeferredOutcome::Read(result) | DeferredOutcome::TaskDelivery(result) => {
                (result.map(VerbReply::from), false)
            }
            DeferredOutcome::Watch(reply) => (Ok(reply.into()), false),
        }
    }

    /// Settle this stage and take whatever work it handed on.
    ///
    /// A verb can take more than one trip off the lock: `workspace.reclaim`
    /// measures Git off it, decides under it, and only then hands the removal
    /// to the drain. Every drain runs the next stage the same way it ran the
    /// first, until one answers.
    pub(in crate::app) fn apply_deferred_stage(
        &mut self,
        method: &str,
        params: &Value,
        done: DeferredDone,
    ) -> DeferredNext {
        let (next, _, activity) = self.apply_deferred_stage_with_delivery(method, params, done);
        UserActivityWrite::persist(activity);
        next
    }

    pub(in crate::app) fn apply_deferred_stage_with_delivery(
        &mut self,
        method: &str,
        params: &Value,
        done: DeferredDone,
    ) -> (DeferredNext, bool, Option<UserActivityWrite>) {
        let (applied, check, wake_delivery, activity) =
            self.apply_deferred_with_delivery(method, params, done);
        let next = match applied.map(VerbReply::into_parts) {
            // A refused write-back hands nothing on.
            Err(refusal) => {
                self.settle_device_lifecycle();
                DeferredNext::Answered(Err(refusal))
            }
            Ok((_, Some(work))) => DeferredNext::Again(self.claim_deferred(work, check)),
            // LAST, and deliberately after the write-back: the git ran and the
            // state it moved is written down whatever shape the value took, so
            // only the reply is refused. A mismatch is this bridge's own bug —
            // an implementation that drifted from the type `api/v1` declares
            // for its verb — and reads as `internal` to the client.
            Ok((value, None)) => {
                DeferredNext::Answered(Self::checked_reply(method, check, Ok(value)))
            }
        };
        (next, wake_delivery, activity)
    }

    /// Hold a deferred reply to the result type its verb declares. Runs in
    /// release builds too: it is one deserialise per deferred reply, and the
    /// verbs that answer this way — every `git.*` and every diff read — are
    /// exactly the ones the facade's own check never sees.
    fn checked_reply(
        method: &str,
        check: Option<DeferredResultCheck>,
        applied: Result<Value, String>,
    ) -> Result<Value, String> {
        let (Some(check), Ok(result)) = (check, &applied) else {
            return applied;
        };
        match check(result) {
            Ok(()) => applied,
            Err(error) => Err(format!(
                "{method}: the deferred reply does not match the type api/v1 declares for it: {error}"
            )),
        }
    }

    /// Make a returned piece of work a job, with the type check `api/v1`
    /// attaches to its verb. Claims the filesystem it touches before either
    /// the relay or MCP drain releases the mutex.
    pub(in crate::app) fn claim_deferred(
        &mut self,
        work: DeferredWork,
        check: Option<DeferredResultCheck>,
    ) -> DeferredJob {
        let (work, filesystem, registry) = match work.claim_filesystem(self) {
            Ok(filesystem) => {
                let registry = work
                    .changes_device_registry()
                    .then(|| self.claim_device_registry_job());
                (Ok(work), filesystem, registry)
            }
            Err(refusal) => (Err(refusal), None, None),
        };
        DeferredJob {
            work,
            check,
            filesystem,
            registry,
            dispatch_scope: None,
        }
    }

    /// The job a test's verb returned, claimed the way a dispatch claims it.
    #[cfg(test)]
    pub(in crate::app) fn claim_returned(&mut self, reply: VerbReply) -> DeferredJob {
        let Ok(work) = reply.into_work() else {
            panic!("the verb answered without deferring");
        };
        self.claim_deferred(work, None)
    }

    /// Run one job and write it back, claiming what the stage handed on the
    /// way a drain claims it. Unlike a drain, this stops after the one stage,
    /// so a test sees exactly what the settlement returned.
    #[cfg(test)]
    pub(in crate::app) fn settle_stage(
        &mut self,
        job: DeferredJob,
    ) -> Result<(Value, Option<DeferredJob>), String> {
        let (applied, check, _, _) = self.apply_deferred_with_delivery("", &Value::Null, job.run());
        let (value, work) = applied?.into_parts();
        Ok((value, work.map(|work| self.claim_deferred(work, check))))
    }

    /// Forget what a failed request queued for an agent. A turn is not
    /// deliverable until the mutation that queued it is durable, and only this
    /// request's turns are dropped: a later harmless verb's drain would
    /// otherwise deliver work that nothing was ever written down for. What was
    /// written down before the refusal stays — see
    /// [`PendingAgentTurn::survives_refusal`].
    ///
    /// The two halves of a request both end here — [`dispatch_deferring`] for
    /// what refused before the git ran, [`apply_deferred`] for what failed
    /// writing the git down — so every drain in the daemon, frame, MCP control
    /// socket and test twin alike, inherits the rule.
    ///
    /// The queue can be SHORTER than it was measured: a request that retires
    /// an agent drops that agent's turns however early they were queued, and
    /// a refusal after that must find nothing of its own left, not a panic.
    ///
    /// [`dispatch_deferring`]: AppState::dispatch_deferring
    /// [`apply_deferred`]: AppState::apply_deferred
    pub(in crate::app) fn drop_turns_queued_since(
        &mut self,
        queued_before: crate::app::runtime::delivery::queue::DeliveryCheckpoint,
    ) {
        self.delivery_queue.refuse_since(queued_before);
    }

    /// Hand a resolved diff to the drain, which renders it with the mutex
    /// released.
    pub(in crate::app) fn defer_read(
        &mut self,
        subject: ReadSubject,
        task_id: Option<String>,
    ) -> VerbReply {
        self.defer_conditional_read(subject, task_id, None, true)
    }

    /// Hand the drain one changeset narrowed to the paths a reader has open.
    /// The key is the whole changeset's, because that is what says whether the
    /// body still stands; only the hunks are narrowed.
    pub(in crate::app) fn defer_narrowed_read(
        &mut self,
        subject: ReadSubject,
        if_diff_key: Option<&str>,
        paths: Vec<String>,
        range: Option<crate::body_page::BodyRange>,
    ) -> VerbReply {
        VerbReply::deferred(DeferredWork::Read(Box::new(DeferredRead {
            subject,
            task_id: None,
            if_diff_key: if_diff_key.map(str::to_string),
            with_patch: true,
            paths: Some(paths),
            range,
            #[cfg(test)]
            gate: self.off_lock_gate.clone(),
        })))
    }

    /// Hand a changed subscription set to the drain, which reconciles the
    /// worktree watchers with the mutex released and answers from the result.
    /// The roots snapshot is refreshed here so the reconcile sees the board
    /// as this verb saw it.
    pub(crate) fn defer_watch(&mut self, answer: WatchAnswer) -> VerbReply {
        self.watchers.set_roots(self.worktree_roots());
        VerbReply::deferred(DeferredWork::Watch(Box::new(DeferredWatch {
            watchers: Arc::clone(&self.watchers),
            bus: Arc::clone(&self.changes),
            answer,
        })))
    }

    pub(in crate::app) fn defer_conditional_read(
        &mut self,
        subject: ReadSubject,
        task_id: Option<String>,
        if_diff_key: Option<&str>,
        with_patch: bool,
    ) -> VerbReply {
        VerbReply::deferred(DeferredWork::Read(Box::new(DeferredRead {
            subject,
            task_id,
            if_diff_key: if_diff_key.map(str::to_string),
            with_patch,
            paths: None,
            range: None,
            #[cfg(test)]
            gate: self.off_lock_gate.clone(),
        })))
    }

    /// Put a placeholder on the board for a verb that is about to run git, and
    /// refuse a second verb claiming the same thing while it stands. The row is
    /// visible to every reader from this acquisition until settlement.
    pub(in crate::app) fn reserve_row(
        &mut self,
        row: PendingRow,
    ) -> Result<LifecycleClaim, String> {
        self.reserve_row_for_stage(row, None)
    }

    pub(in crate::app) fn reserve_row_for_stage(
        &mut self,
        row: PendingRow,
        predecessor: Option<&LifecycleClaim>,
    ) -> Result<LifecycleClaim, String> {
        let claim =
            self.lifecycle_claims
                .reserve(row, predecessor, &self.read_view, &self.changes)?;
        if claim.row().project_id.is_none() {
            self.writer_revisions.reserve_row(&claim.row().entity_id);
        }
        self.note_board_changed();
        Ok(claim)
    }

    /// The standing row that already claims what `row` would: the same record,
    /// branch, checkout or task in the same project. One rule for what two
    /// lifecycle verbs collide on.
    pub(in crate::app) fn row_claiming(&self, row: &PendingRow) -> Option<Arc<PendingRow>> {
        self.lifecycle_claims.claiming(row)
    }

    /// The lifecycle verbs in flight, as rows the board shows beside the
    /// checkouts that already exist.
    ///
    /// Only the rows that stand for a card: a project verb reserves the folder
    /// it is reaching for, and a folder is not something the board lists, so
    /// nothing about it belongs in a list of cards.
    pub(in crate::app) fn pending_rows_json(&self) -> Vec<Value> {
        self.lifecycle_claims
            .pending_rows()
            .iter()
            .filter_map(|row| {
                let project_id = row.project_id.as_ref()?;
                Some(json!({
                    "entity_id": row.entity_id,
                    "project_id": project_id,
                    "project": self.project_name_by_id(project_id),
                    "title": row.title,
                    "branch": row.branch,
                    "state": row.state.as_str(),
                    "checkout_id": row.checkout_id,
                    "implements": row.implements,
                    // How the checkout being made is isolated, said the way a
                    // settled card says it. A verb that makes none says
                    // nothing: what is already on disk describes itself.
                    "isolation": row.isolation.map(crate::isolation::Isolation::wire),
                    // How long this row has stood. A row older than a scan
                    // interval reads as stuck rather than as work in flight.
                    "pending_seconds": row.since.elapsed().as_secs(),
                }))
            })
            .collect()
    }

    /// Move what one mutation did to the checkouts on disk into the list the
    /// board reads: what appeared, what went, and — when the mutation touched a
    /// checkout it could not describe — the rescan that finds it.
    ///
    /// A project verb has no project to amend and moves no checkout, so there
    /// is nothing here for it to do.
    pub(in crate::app) fn amend_checkouts(
        &mut self,
        project_id: Option<&str>,
        change: &WorktreeChange,
    ) {
        let Some(project_id) = project_id else {
            return;
        };
        for worktree in &change.appeared {
            self.note_worktree_appeared(project_id, worktree.clone());
        }
        for path in &change.gone {
            self.note_worktree_gone(project_id, path);
        }
        if change.rescan {
            self.rescan_external_worktrees(project_id);
        }
    }

    /// The feed moved: task lifecycle, inbox/attention, capture, agent
    /// liveness. Queues only — the send happens with this mutex released.
    pub(in crate::app) fn note_board_changed(&self) {
        self.note_board_lists_changed(crate::changes::BoardLists::default());
    }

    /// A run-stat insert changes the board without settling an entity edit.
    pub(in crate::app) fn note_run_stat_insert_observed(
        &self,
        timing: &mut BoardNoticeTiming,
        refill: Option<&str>,
    ) {
        timing.board_calls += 1;
        let mut ran_registry = false;
        timing.measure(BoardNoticePhase::RegistryReconcile, || {
            self.settle_device_lifecycle_observed(|| ran_registry = true);
        });
        timing.registry_runs += usize::from(ran_registry);
        let lists = crate::changes::BoardLists::default();
        let deferred = timing.measure(BoardNoticePhase::NoticeWatchers, || {
            self.defer_maintenance_notice(lists)
        });
        if !deferred {
            let published = self.publish_read_metadata_observed(timing, refill);
            timing.measure(BoardNoticePhase::NoticeWatchers, || {
                if published || refill.is_none() {
                    self.changes.note_board_lists(lists);
                } else {
                    // The cache is fresh. Hold the refill's notice until the
                    // next accepted full snapshot exposes it to readers.
                    self.defer_board_notice_until_snapshot(lists);
                }
            });
        }
        timing.measure(BoardNoticePhase::WatcherRoots, || {
            self.watchers.board_moved(self.worktree_roots());
        });
    }

    /// Attention on a live owner changes its row and dependent details.
    pub(in crate::app) fn note_owner_board_changed(&self, owner: &str) {
        let _ownership = self.begin_snapshot_ownership();
        self.publish_owner_snapshot_projection(owner);
        self.publish_read_metadata_only();
        self.changes
            .note_board_lists(crate::changes::BoardLists::default());
        self.watchers.board_moved(self.worktree_roots());
    }

    /// The feed moved, and so did one of the lists a client caches whole: the
    /// next board item carries that list in full. Every other board note
    /// moves rows, which ride their own items.
    pub(in crate::app) fn note_board_lists_changed(&self, lists: crate::changes::BoardLists) {
        self.mark_registry_for_board_lists(lists);
        self.settle_device_lifecycle();
        self.note_board_lists_while_reconciling(lists);
    }

    fn mark_registry_for_board_lists(&self, lists: crate::changes::BoardLists) {
        if lists.projects || lists.workspaces || lists.environments {
            if let Err(error) = self.mark_device_lifecycle_dirty() {
                eprintln!("device sync registry observation: {error}");
            }
        }
    }

    pub(in crate::app) fn settle_source_sync_publication(
        &self,
        mut lists: crate::changes::BoardLists,
        status_changed: bool,
        timing: &mut BoardNoticeTiming,
    ) -> bool {
        let registry_pending = self.device_lifecycle_dirty.get();
        if registry_pending {
            let mut ran_registry = false;
            timing.measure(BoardNoticePhase::RegistryReconcile, || {
                self.settle_device_lifecycle_observed(|| ran_registry = true);
            });
            timing.registry_runs += usize::from(ran_registry);
        }
        if !lists.is_empty() {
            timing.board_calls += 1;
            lists.merge(crate::changes::BoardLists::PROJECTS);
            self.note_board_lists_while_reconciling_observed(lists, timing);
        } else if status_changed {
            self.note_source_sync_status_changed();
        }
        !lists.is_empty() || status_changed || registry_pending
    }

    pub(in crate::app) fn note_board_lists_while_reconciling(
        &self,
        lists: crate::changes::BoardLists,
    ) {
        #[cfg(test)]
        if lists.workspaces {
            WORKSPACE_LIST_NOTICES.with(|notices| notices.set(notices.get() + 1));
        }
        if !self.defer_maintenance_notice(lists) {
            self.publish_read_metadata();
            self.changes.note_board_lists(lists);
        }
        // An entity may have arrived with a checkout or left with one:
        // the watchers follow the board, off this mutex.
        self.watchers.board_moved(self.worktree_roots());
    }

    fn note_board_lists_while_reconciling_observed(
        &self,
        lists: crate::changes::BoardLists,
        timing: &mut BoardNoticeTiming,
    ) {
        let deferred = timing.measure(BoardNoticePhase::NoticeWatchers, || {
            self.defer_maintenance_notice(lists)
        });
        if !deferred {
            self.publish_read_metadata_observed(timing, None);
        }
        timing.measure(BoardNoticePhase::NoticeWatchers, || {
            if !deferred {
                self.changes.note_board_lists(lists);
            }
            self.watchers.board_moved(self.worktree_roots());
        });
    }

    /// One entity's detail moved: its thread, stages, git state or diff. The
    /// feed shows a row for it, so this stales that too.
    pub(in crate::app) fn note_entity_changed(&self, entity_id: &str) {
        self.publish_owner_snapshot_projection(entity_id);
        self.changes.note_entity(entity_id);
    }

    /// The same, from an origin that fires on every file an agent writes: the
    /// entity's event is paced at [`crate::changes::ENTITY_SETTLE_WINDOW`].
    pub(in crate::app) fn note_entity_settled(&self, entity_id: &str) {
        self.changes.note_entity_settled(entity_id);
    }

    /// A tab opened or closed in this checkout.
    ///
    /// Every board entity rooted there hears it: one directory can be both a
    /// run's worktree and the external checkout it was adopted from, and a
    /// client watching either is looking at the same tab row.
    pub(in crate::app) fn note_terminals_at(&self, root: &std::path::Path) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("terminals.publish");
        self.publish_terminal_observations();
        for entity_id in self.publish_terminal_facts_at(root) {
            self.changes.note_terminals(&entity_id);
        }
    }

    /// A Build-made Git change in this checkout, heard the same way: every
    /// entity rooted there, a project source's included.
    pub(in crate::app) fn note_git_at(&self, root: &std::path::Path) {
        for entity_id in self.entities_rooted_at(root) {
            self.changes
                .note_kind(&entity_id, crate::changes::Kind::Git);
        }
    }

    fn entities_rooted_at(&self, root: &std::path::Path) -> Vec<String> {
        let root = Self::canonical_root(root);
        self.worktree_roots()
            .into_iter()
            .filter(|(_, path)| Self::canonical_root(path) == root)
            .map(|(entity_id, _)| entity_id)
            .collect()
    }
}

#[cfg(test)]
mod settlement_tests;

#[cfg(test)]
thread_local! {
    /// Board notices this thread sent that carry the workspace list.
    pub(in crate::app) static WORKSPACE_LIST_NOTICES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
