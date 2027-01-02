//! Keeping each source's base branch in step with its remote (#267): the
//! service that does it while no client is connected, the sync a workspace
//! cut runs first, `project.sync_source`, and what each sync concluded.
//!
//! The service is always-on logic, so it stands apart from the RPC and event
//! layer: a loop on its own task that reads the sources under the app mutex,
//! syncs each with the mutex released ([`crate::source_sync`]), and writes
//! what it found under the mutex. What it writes reaches clients the way
//! every other change does: each source row carries it as `sync`, and the
//! project list is noted changed.

use crate::app::git::deferred::{acquire_validated, validate_topology};
use crate::app::runtime::deferred::BoardNoticeTiming;
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::workspaces::filesystem_claims::{
    FilesystemLease, GitRegistrations, GitSourceFootprint,
};
use crate::app::{off_the_workers, AppMutex, AppState};
use crate::changes::BoardLists;
use crate::source_sync::{
    sync_base_for_a_cut, sync_base_observing_git, Failure, Fetch, GitSyncInputs,
    GitSyncObservation, SyncOutcome, SyncReport, CUT_FETCH_DEADLINE, SERVICE_FETCH_DEADLINE,
};
use crate::timing::workspace_review::{self as profile, Stage};
use crate::timing::LoggedAppLock;
use crate::workspace::{TopologyRevision, WorkspaceSource};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::scoped_source_edit::SourceEditOperation;

#[cfg(test)]
mod shared_tests;
#[cfg(test)]
mod tests;

/// A cut that finds a fetch this recent moves the base to what it fetched
/// rather than asking the remote again.
const FRESH_FETCH: Duration = Duration::from_secs(60);

/// How long the timer leaves a source whose fetches keep timing out. The
/// first timeout is retried on the next pass; from the second the wait
/// starts at ten minutes and doubles, up to an hour.
const TIMEOUT_BACKOFF_FIRST: Duration = Duration::from_secs(10 * 60);
const TIMEOUT_BACKOFF_MOST: Duration = Duration::from_secs(60 * 60);

/// How early a pass may come and still count as on time: passes are
/// `every` apart, give or take a few milliseconds.
const PASS_SLACK: Duration = Duration::from_secs(60);

/// Where a sync of a source left it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::app) enum SyncState {
    /// Level with the remote, or fast-forwarded to it.
    Synced,
    /// Left as it was so no work could be lost; `reason` says why.
    Skipped,
    /// The remote could not be reached or read; `reason` says why.
    Failed,
    /// The checkout has no remote to follow.
    NoRemote,
}

/// What the last sync of one source concluded, as its row carries it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(in crate::app) struct SyncStatus {
    pub(in crate::app) state: SyncState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(in crate::app) reason: Option<String>,
    /// Commits the base has that the remote does not.
    pub(in crate::app) ahead: usize,
    /// Commits the remote has that the base does not.
    pub(in crate::app) behind: usize,
    /// How far the last sync moved the base forward.
    pub(in crate::app) commits: usize,
    /// The remote wanted a person, and said so (a password, a passphrase).
    /// The service leaves the source alone until someone syncs it by hand
    /// or a workspace cut syncs it.
    pub(in crate::app) needs_you: bool,
    pub(in crate::app) last_attempt_ms: i64,
    /// The last sync that left the base level with its remote.
    pub(in crate::app) last_synced_ms: Option<i64>,
    /// The last time the remote answered a fetch.
    pub(in crate::app) last_fetched_ms: Option<i64>,
    /// The service's fetches that timed out in a row, which the timer backs
    /// off by. Bookkeeping, not news: neither on the wire nor stored, so a
    /// restart tries again at once.
    #[serde(skip)]
    pub(in crate::app) timeouts: u32,
}

impl SyncStatus {
    fn after(previous: Option<&SyncStatus>, report: &SyncReport, now_ms: i64) -> Self {
        let concluded = Concluded::from(&report.outcome);
        let kept = |pick: fn(&SyncStatus) -> Option<i64>| previous.and_then(pick);
        Self {
            state: concluded.state,
            reason: concluded.reason,
            ahead: report.ahead,
            behind: report.behind,
            commits: concluded.commits,
            needs_you: concluded.needs_you,
            last_attempt_ms: now_ms,
            last_synced_ms: if concluded.state == SyncState::Synced {
                Some(now_ms)
            } else {
                kept(|status| status.last_synced_ms)
            },
            last_fetched_ms: if report.fetched {
                Some(now_ms)
            } else {
                kept(|status| status.last_fetched_ms)
            },
            timeouts: if concluded.timed_out {
                previous.map_or(0, |status| status.timeouts) + 1
            } else {
                0
            },
        }
    }

    fn fetched_since(&self, since_ms: i64) -> bool {
        self.last_fetched_ms.is_some_and(|at| at >= since_ms)
    }

    /// Whether the timer syncs a source left like this at `now_ms`: not one
    /// that wanted a person, nor one still inside its timeout backoff.
    fn due_for_the_timer(&self, now_ms: i64) -> bool {
        let wait = i64::try_from(timeout_backoff(self.timeouts).as_millis()).unwrap_or(i64::MAX);
        !self.needs_you && now_ms >= self.last_attempt_ms.saturating_add(wait)
    }
}

/// How long after the last attempt the timer waits, given the timeouts in a
/// row that attempt ended.
fn timeout_backoff(timeouts: u32) -> Duration {
    if timeouts < 2 {
        return Duration::ZERO;
    }
    let doublings = (timeouts - 2).min(8);
    TIMEOUT_BACKOFF_FIRST
        .saturating_mul(1 << doublings)
        .min(TIMEOUT_BACKOFF_MOST)
        .saturating_sub(PASS_SLACK)
}

/// One outcome, as the parts a status is written from.
struct Concluded {
    state: SyncState,
    reason: Option<String>,
    commits: usize,
    needs_you: bool,
    timed_out: bool,
}

impl From<&SyncOutcome> for Concluded {
    fn from(outcome: &SyncOutcome) -> Self {
        let plain = |state, reason: Option<&String>| Self {
            state,
            reason: reason.cloned(),
            commits: 0,
            needs_you: false,
            timed_out: false,
        };
        match outcome {
            SyncOutcome::UpToDate => plain(SyncState::Synced, None),
            SyncOutcome::FastForwarded { commits } => Self {
                commits: *commits,
                ..plain(SyncState::Synced, None)
            },
            SyncOutcome::Skipped(reason) => plain(SyncState::Skipped, Some(reason)),
            SyncOutcome::Failed(failure) => Self {
                needs_you: failure.needs_you,
                timed_out: failure.timed_out,
                ..plain(SyncState::Failed, Some(&failure.reason))
            },
            SyncOutcome::NoRemote => plain(SyncState::NoRemote, None),
            SyncOutcome::CheckoutLeft { .. } => plain(SyncState::Skipped, None),
        }
    }
}

/// One source to sync, read under the mutex.
#[derive(Clone, Debug)]
pub(in crate::app) struct SyncSubject {
    project_id: String,
    source_id: String,
    label: String,
    path: PathBuf,
    base_branch: String,
    fetch: Fetch,
    origin: SyncOrigin,
    enabled: bool,
    revision: Option<TopologyRevision>,
    requested: bool,
}

/// Who ran a sync, and whether its inputs belong to today's project or a
/// workspace's saved manifest.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::app) enum SyncOrigin {
    Service,
    Cut,
    Retry,
}

/// One source's sync, to be written under the mutex.
pub(in crate::app) struct Synced {
    subject: SyncSubject,
    report: SyncReport,
    git_observation: Option<GitSyncObservation>,
    start: Option<String>,
    environments: Option<crate::app::snapshot_projection::RepositoryRefresh>,
    moves: Vec<TopologyRevision>,
    _filesystem: Option<FilesystemLease>,
}

impl Synced {
    fn is_current(&self, app: &AppState) -> bool {
        validate_topology(&self.moves).is_ok() && self.subject.is_current(app)
    }

    fn changed_repository(&self) -> bool {
        changed_repository(&self.report)
    }

    /// Whether this sync says anything the source's status should keep. A
    /// cut that ran out of its ten seconds (waiting on the remote, or on
    /// another sync) says nothing the timer should act on, so the status is
    /// left as the last real answer made it; nor does one that left the
    /// checkout to the service, which is about to say how that went.
    fn tells_the_timer(&self) -> bool {
        let ran_out = matches!(
            &self.report.outcome,
            SyncOutcome::Failed(Failure {
                timed_out: true,
                ..
            })
        );
        self.subject.enabled
            && !(self.subject.origin != SyncOrigin::Service && ran_out)
            && !self.left_the_checkout()
    }

    fn left_the_checkout(&self) -> bool {
        matches!(self.report.outcome, SyncOutcome::CheckoutLeft { .. })
    }
}

pub(in crate::app) struct SourceSyncSettlementTiming {
    install: Duration,
    install_reconcile_publish: Duration,
    checkout_handoff: Duration,
    status_update: Duration,
    status_persist: Duration,
    status_reconcile_publish: Duration,
}

impl SourceSyncSettlementTiming {
    fn append_to_hold(&self, line: &mut String) {
        use std::fmt::Write as _;

        for (phase, elapsed) in [
            ("install", self.install),
            ("install_reconcile_publish", self.install_reconcile_publish),
            ("checkout_handoff", self.checkout_handoff),
            ("status_update", self.status_update),
            ("status_persist", self.status_persist),
            ("status_reconcile_publish", self.status_reconcile_publish),
        ] {
            write!(line, " {phase}_ms={:.3}", elapsed.as_secs_f64() * 1000.).unwrap();
        }
    }
}

pub(in crate::app) struct SettledSourceGit {
    inputs: Option<Arc<GitSyncInputs>>,
    sampled_at: Instant,
}

#[derive(Default)]
struct SourceSyncInstallTiming {
    refreshes_installed: usize,
    sources_changed: usize,
}

impl SourceSyncInstallTiming {
    fn install_refreshes(&mut self, app: &mut AppState, synced: &[Synced]) -> BoardLists {
        use crate::app::snapshot_projection::SourceSyncRepositoryChanges;

        let mut changes = SourceSyncRepositoryChanges::default();
        let view = app.read_view.load();
        let accepted = view.facts.source_sync_git_inputs();
        for sync in synced {
            let (Some(refresh), Some(git)) = (&sync.environments, &sync.git_observation) else {
                continue;
            };
            let current = sync.is_current(app);
            let git_changed = if current {
                let root = app.cached_snapshot_root(&sync.subject.path);
                let observed = accepted.get(root.as_path()).map_or(&[][..], Vec::as_slice);
                app.accept_source_sync_git_inputs(root, git, observed)
            } else {
                git.may_have_mutated()
            };
            let installed =
                refresh.install_for_source_sync(app, current, git_changed, &mut changes);
            if installed || git_changed {
                self.sources_changed += 1;
                #[cfg(test)]
                tests::record_service_counter_writes(1, 0);
            }
            if installed {
                self.refreshes_installed += 1;
                #[cfg(test)]
                tests::record_service_counter_writes(0, 1);
            }
        }
        changes.finish(app)
    }

    fn append_to_hold(&self, line: &mut String) {
        use std::fmt::Write as _;

        write!(
            line,
            " refreshes_installed={} sources_changed={}",
            self.refreshes_installed, self.sources_changed
        )
        .unwrap();
        BoardNoticeTiming::default().append_to_hold(line, "install");
    }
}

fn changed_repository(report: &SyncReport) -> bool {
    report.fetched || matches!(report.outcome, SyncOutcome::FastForwarded { .. })
}

/// The commit a cut branches `source` from in place of its base branch: the
/// one its base is moving to, when the sync left the source's checkout to
/// the service with nothing in the way (#271), otherwise the pinned local
/// base. `None` means no matching pin exists; Git materialization must refuse.
pub(in crate::app) fn cut_start(synced: &[Synced], source: &WorkspaceSource) -> Option<String> {
    synced.iter().find_map(|synced| {
        let subject = &synced.subject;
        let same = subject.source_id == source.id
            && subject.path == source.path
            && subject.base_branch == source.base_branch;
        same.then(|| synced.start.clone()).flatten()
    })
}

/// Which sources a pass of the service syncs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncPass {
    /// The timer: every source that syncs and has not asked for a person,
    /// and any somebody asked for.
    Due,
    /// Only the sources somebody asked for with Sync now.
    Requested,
}

/// When the service runs.
#[derive(Clone, Debug)]
pub struct SourceSyncPolicy {
    pub first_after: Duration,
    pub every: Duration,
}

impl Default for SourceSyncPolicy {
    fn default() -> Self {
        Self {
            first_after: Duration::from_secs(30),
            every: Duration::from_secs(5 * 60),
        }
    }
}

pub(in crate::app) fn now_ms() -> i64 {
    i64::try_from(crate::agent::now_ms()).unwrap_or(i64::MAX)
}

/// Sync one source for the service, once no other sync holds it.
fn sync_for_the_service(
    subject: SyncSubject,
    state: &Arc<AppMutex>,
    already_claimed: bool,
    git_wait: Duration,
    registrations: &Arc<GitRegistrations>,
) -> Option<Synced> {
    let (filesystem, moves, common_dir, baseline) = {
        let mut app = state.lock().unwrap();
        subject.validate(&app).ok()?;
        let git = GitSourceFootprint::new(subject.path.clone(), Arc::clone(registrations));
        if (!already_claimed && app.path_filesystem_busy(&subject.path))
            || app.reclaim_blocks_source_sync(&git)
            || app.source_sync_blocked_by_git_removal(&git)
        {
            app.requeue_blocked_source_sync(subject);
            return None;
        }
        let Ok(moves) = app.capture_sync_move_revisions(&subject.project_id) else {
            app.requeue_blocked_source_sync(subject);
            return None;
        };
        let common_dir = git.common_dir().map(std::path::Path::to_owned);
        let lease = (!already_claimed).then(|| app.claim_source_sync_filesystem(git));
        let baseline = app
            .source_sync_git_inputs
            .get(&app.cached_snapshot_root(&subject.path))
            .and_then(|settled| settled.inputs.clone());
        (lease, moves, common_dir, baseline)
    };
    let report = (|| -> Result<_, String> {
        let held = acquire_validated(
            &subject.path,
            Instant::now() + git_wait,
            "Another source operation is still running; try again.",
            || subject.validate(&state.lock().unwrap()),
        )?;
        validate_topology(&moves)?;
        subject.validate_revision()?;
        if common_dir
            .as_deref()
            .is_some_and(|path| path != held.identity())
        {
            return Err(super::MOVED_GIT_SOURCE.to_string());
        }
        Ok(sync_base_observing_git(
            &subject.path,
            &subject.base_branch,
            subject.fetch,
            baseline,
        ))
    })();
    let Ok((report, git_observation)) = report else {
        // The Git guard has dropped. Recheck the captured source before
        // returning a blocked manual request to the next service pass.
        drop(filesystem);
        if subject.requested {
            state.lock().unwrap().requeue_blocked_source_sync(subject);
        }
        return None;
    };
    let refresh = state
        .lock()
        .unwrap()
        .capture_source_sync_repository_refresh();
    refresh.observe_for_source_sync(&subject.path);
    Some(Synced {
        subject,
        report,
        git_observation: Some(git_observation),
        start: None,
        environments: Some(refresh),
        moves,
        _filesystem: filesystem,
    })
}

/// Sync one source before a cut, using the budget left after acquiring its
/// shared source lock. Waiting for a mutation does not satisfy a requested
/// fetch. A lock wait beyond the deadline refuses the cut so no mutable ref is
/// resolved without protection. The
/// cut never fast-forwards the source's own checkout, which can take
/// minutes: that is left to the service, and the cut branches from the
/// commit the checkout is moving to ([`SyncOutcome::CheckoutLeft`]).
fn sync_for_a_cut(subject: SyncSubject, deadline: Instant) -> Result<Synced, String> {
    let _sync = profile::stage(Stage::BaseSync);
    subject.validate_revision()?;
    let mut report = if subject.enabled {
        let fetch = match subject.fetch {
            Fetch::Within(limit) => {
                Fetch::Within(limit.min(deadline.saturating_duration_since(Instant::now())))
            }
            Fetch::Skip => Fetch::Skip,
        };
        sync_base_for_a_cut(&subject.path, &subject.base_branch, fetch)
    } else {
        SyncReport {
            outcome: SyncOutcome::NoRemote,
            ahead: local_base_commits(&subject),
            behind: 0,
            fetched: false,
        }
    };
    report.ahead = report.ahead.max(local_base_commits(&subject));
    // Pin while the repository is protected. Materialization must never resolve
    // the mutable base ref again after this lock drops (#271, #530).
    let _pin = profile::stage(Stage::BasePin);
    let start = match &report.outcome {
        SyncOutcome::CheckoutLeft { cut_from } => cut_from.clone(),
        _ => git2::Repository::open(&subject.path)
            .and_then(|repo| {
                repo.revparse_single(&subject.base_branch)?
                    .peel_to_commit()
                    .map(|commit| commit.id().to_string())
            })
            .map_err(|error| format!("cannot pin workspace base: {error}"))?,
    };
    Ok(Synced {
        subject,
        report,
        git_observation: None,
        start: Some(start),
        environments: None,
        moves: Vec::new(),
        _filesystem: None,
    })
}

impl SyncSubject {
    fn validate(&self, app: &AppState) -> Result<(), String> {
        // Saved inputs remain valid after project source edits or removal.
        // Their repository and base are checked while holding Git.
        if self.origin == SyncOrigin::Retry || self.is_current(app) {
            Ok(())
        } else {
            Err(super::MOVED_GIT_SOURCE.to_string())
        }
    }

    fn validate_revision(&self) -> Result<(), String> {
        validate_topology(self.revision.as_slice())
    }

    fn is_current(&self, app: &AppState) -> bool {
        self.validate_revision().is_ok()
            && app
                .sync_reference(&self.project_id, &self.source_id)
                .is_some_and(|source| {
                    source.path == self.path
                        && source.base_branch == self.base_branch
                        && source.is_git
                })
    }
}

/// Count unpublished base commits without syncing when automatic sync is off.
fn local_base_commits(subject: &SyncSubject) -> usize {
    let counts = (|| {
        let repo = git2::Repository::open(&subject.path).ok()?;
        let base = repo
            .find_branch(&subject.base_branch, git2::BranchType::Local)
            .ok()?;
        let upstream = base
            .upstream()
            .or_else(|_| {
                repo.find_branch(
                    &format!("origin/{}", subject.base_branch),
                    git2::BranchType::Remote,
                )
            })
            .ok()?;
        repo.graph_ahead_behind(base.get().target()?, upstream.get().target()?)
            .ok()
    })();
    counts.map_or(0, |(ahead, _)| ahead)
}

/// Sync independent repositories side by side. Aliases sharing refs are
/// prepared together under one acquisition of their common Git directory.
///
/// Registration discovery reads shared Device. Each group's admission and
/// revalidation share its source owners, including the members of an
/// environment-owned source. The filesystem leases and move revisions carry
/// those checks across Git, where neither the app mutex nor a grant is held.
pub(in crate::app) fn sync_before_cut(
    subjects: &[SyncSubject],
    state: Option<&std::sync::Weak<AppMutex>>,
) -> Result<Vec<Synced>, String> {
    let _preparation = profile::stage(Stage::BasePreparation);
    if subjects.is_empty() {
        return Ok(Vec::new());
    }
    let state = state.and_then(std::sync::Weak::upgrade);
    let state = state.as_deref();
    let registrations = state.map(|state| {
        let _registration = profile::stage(Stage::SourceRegistration);
        let mut inputs = LoggedAppLock::lock_device_read(state, "project.cut.registrations")
            .capture_git_registrations();
        for subject in subjects {
            inputs.include_saved_source(&subject.path);
        }
        inputs.observe()
    });
    let shared = state.zip(registrations.as_ref());
    let mut groups: std::collections::BTreeMap<PathBuf, Vec<SyncSubject>> = Default::default();
    {
        let _topology = profile::stage(Stage::SourceTopology);
        for subject in subjects {
            groups
                .entry(crate::source_sync::sync_lock_identity(&subject.path))
                .or_default()
                .push(subject.clone());
        }
    }
    let action = profile::current();
    std::thread::scope(|scope| {
        let running: Vec<_> = groups
            .into_iter()
            .map(|(common_dir, group)| {
                scope.spawn(move || {
                    profile::in_action(action, || sync_cut_group(common_dir, group, shared))
                })
            })
            .collect();
        let batches: Result<Vec<_>, String> = running
            .into_iter()
            .map(|sync| {
                sync.join()
                    .map_err(|_| "workspace base preparation failed".to_string())?
            })
            .collect();
        Ok(batches?.into_iter().flatten().collect())
    })
}

fn sync_cut_group(
    common_dir: PathBuf,
    group: Vec<SyncSubject>,
    shared: Option<(&AppMutex, &Arc<GitRegistrations>)>,
) -> Result<Vec<Synced>, String> {
    let (moves, filesystem) = shared
        .map(|(state, registrations)| {
            cut_section(state, "project.cut.claim", &group).claim_cut_sources(
                &group,
                &common_dir,
                registrations,
            )
        })
        .transpose()?
        .unwrap_or_default();
    let state = shared.map(|(state, _)| state);
    let deadline = Instant::now() + CUT_FETCH_DEADLINE;
    let held = acquire_validated(
        &group[0].path,
        deadline,
        "Another source operation is still running; try creating the workspace again.",
        || {
            if let Some(state) = state {
                let app = cut_section(state, "project.cut.validate", &group);
                for subject in &group {
                    subject.validate(&app)?;
                }
            }
            validate_topology(&moves)
        },
    )?;
    validate_topology(&moves)?;
    if held.identity() != common_dir.as_path()
        || group
            .iter()
            .skip(1)
            .any(|source| crate::source_sync::sync_lock_identity(&source.path) != common_dir)
    {
        return Err(super::MOVED_GIT_SOURCE.to_string());
    }
    let synced = group
        .iter()
        .cloned()
        .map(|subject| sync_for_a_cut(subject, deadline));
    let mut synced = synced.collect::<Result<Vec<_>, _>>()?;
    drop(held);
    for (sync, lease) in synced.iter_mut().zip(filesystem) {
        sync._filesystem = Some(lease);
    }
    if let Some(state) = state {
        let refresh = {
            let app = cut_section(state, "project.cut.revalidate", &group);
            validate_topology(&moves)?;
            for sync in &mut synced {
                sync.subject.validate(&app)?;
                sync.moves = moves.clone();
            }
            synced
                .iter()
                .any(Synced::changed_repository)
                .then(|| app.capture_repository_refresh())
        };
        if let Some(refresh) = refresh {
            observe_cut_repositories(&mut synced, refresh);
        }
    }
    Ok(synced)
}

fn cut_section<'a>(
    state: &'a AppMutex,
    callsite: &'static str,
    group: &[SyncSubject],
) -> LoggedAppLock<'a, AppState, fn(&str)> {
    let owners = cut_move_owners(group);
    LoggedAppLock::lock_planned(state, callsite, |app| {
        let mut scope = ScopeSet::builder().shared(&OwnerChain::default(), ScopeLevel::Device);
        for &owner in &owners {
            if app.projects.environment(owner).is_some() {
                for project in app.environment_project_ids(owner) {
                    scope = scope.shared(&OwnerChain::project(project), ScopeLevel::Project);
                }
            } else {
                scope = scope.shared(&OwnerChain::project(owner), ScopeLevel::Project);
            }
        }
        Some(scope.build())
    })
}

fn cut_move_owners(group: &[SyncSubject]) -> std::collections::BTreeSet<&str> {
    group
        .iter()
        .filter(|subject| subject.origin != SyncOrigin::Retry || subject.enabled)
        .map(|subject| subject.project_id.as_str())
        .collect()
}

fn observe_cut_repositories(
    synced: &mut [Synced],
    refresh: crate::app::snapshot_projection::RepositoryRefresh,
) {
    let changed: Vec<_> = synced
        .iter()
        .filter(|sync| sync.changed_repository())
        .map(|sync| sync.subject.path.clone())
        .collect();
    if let Some(first) = synced.iter_mut().find(|sync| sync.changed_repository()) {
        refresh.observe(&changed);
        first.environments = Some(refresh);
    }
}

/// What the agent or person who asked for a workspace is told about each
/// source whose base may still be behind its remote.
pub(in crate::app) fn cut_warnings(synced: &[Synced]) -> Vec<String> {
    synced.iter().filter_map(cut_warning).collect()
}

fn commits(count: usize) -> String {
    let noun = if count == 1 { "commit" } else { "commits" };
    format!("{count} {noun}")
}

fn cut_warning(synced: &Synced) -> Option<String> {
    let subject = &synced.subject;
    let behind = synced.report.behind;
    if synced.report.ahead > 0 {
        let mut included = format!(
            "{}: {} local {} on {} {} included in this workspace.",
            subject.label,
            synced.report.ahead,
            if synced.report.ahead == 1 {
                "commit"
            } else {
                "commits"
            },
            subject.base_branch,
            if synced.report.ahead == 1 {
                "is"
            } else {
                "are"
            }
        );
        if behind > 0 {
            included.push_str(&format!(
                " The configured base is {} behind its remote; it was preserved as it stood.",
                commits(behind)
            ));
        }
        if let SyncOutcome::Failed(failure) = &synced.report.outcome {
            included.push_str(&format!(
                " The base could not be synced: {}",
                failure.reason
            ));
        }
        return Some(included);
    }
    let why = match &synced.report.outcome {
        SyncOutcome::Failed(failure) => failure.reason.clone(),
        SyncOutcome::Skipped(reason) if behind > 0 => {
            format!("It is {} behind its remote. {reason}", commits(behind))
        }
        _ => return None,
    };
    Some(format!(
        "{}: this workspace was cut from {} as it stood, which may be behind its remote. {why}",
        subject.label, subject.base_branch
    ))
}

impl AppState {
    fn claim_cut_sources(
        &mut self,
        group: &[SyncSubject],
        common_dir: &std::path::Path,
        registrations: &Arc<GitRegistrations>,
    ) -> Result<(Vec<TopologyRevision>, Vec<FilesystemLease>), String> {
        let mut sources = Vec::with_capacity(group.len());
        for subject in group {
            subject.validate(self)?;
            let git = GitSourceFootprint::new(subject.path.clone(), Arc::clone(registrations));
            if git
                .common_dir()
                .is_some_and(|observed| observed != common_dir)
            {
                return Err(super::MOVED_GIT_SOURCE.to_string());
            }
            // The creation job has its own physical filesystem claim. Only
            // destructive admissions can preempt the common Git claim here.
            if self.reclaim_blocks_source_sync(&git)
                || self.source_sync_blocked_by_git_removal(&git)
                || self.project_deletion_blocks_filesystem_paths(&[git.path()])
            {
                return Err(crate::reclaim::BUSY.into());
            }
            sources.push(git);
        }
        let moves = self.capture_cut_move_revisions(group)?;
        let filesystem = sources
            .into_iter()
            .map(|git| self.claim_source_sync_filesystem(git))
            .collect();
        Ok((moves, filesystem))
    }

    fn requeue_blocked_source_sync(&mut self, subject: SyncSubject) {
        if subject.requested && subject.is_current(self) {
            let key = (subject.project_id.clone(), subject.source_id.clone());
            // The next scheduled pass retries without spinning on a lease.
            self.source_sync_requested.entry(key).or_insert(subject);
        }
    }

    fn capture_sync_move_revisions(&self, owner: &str) -> Result<Vec<TopologyRevision>, String> {
        let moved = || super::MOVED_GIT_SOURCE.to_string();
        if self.projects.environment(owner).is_some() {
            let environment = self
                .projects
                .environment_source_move_revision(owner)
                .ok_or_else(moved)?;
            let mut revisions = vec![environment];
            for member in self.environment_project_ids(owner) {
                revisions.push(
                    self.projects
                        .project_source_move_revision(&member)
                        .ok_or_else(moved)?,
                );
            }
            Ok(revisions)
        } else {
            Ok(vec![self
                .projects
                .project_source_move_revision(owner)
                .ok_or_else(moved)?])
        }
    }

    fn capture_cut_move_revisions(
        &self,
        group: &[SyncSubject],
    ) -> Result<Vec<TopologyRevision>, String> {
        let mut revisions = Vec::new();
        for owner in cut_move_owners(group) {
            revisions.extend(self.capture_sync_move_revisions(owner)?);
        }
        Ok(revisions)
    }

    /// Run the service for the life of the daemon: a pass a little after
    /// startup, then one every `policy.every`, and one for the sources
    /// somebody asked for as soon as they ask.
    ///
    /// No runtime worker waits on the app mutex here (#131): the handles are
    /// read and each pass runs on the blocking pool.
    pub async fn spawn_source_sync(
        state: Arc<AppMutex>,
        policy: SourceSyncPolicy,
    ) -> Arc<AtomicBool> {
        let (nudge, stop) = {
            let state = Arc::clone(&state);
            off_the_workers(move || {
                let app = state.lock().unwrap();
                (app.source_sync_nudge.clone(), app.source_sync_stop.clone())
            })
            .await
        };
        let stopped = Arc::clone(&stop);
        tokio::spawn(async move {
            let mut due = tokio::time::Instant::now() + policy.first_after;
            loop {
                let pass = tokio::select! {
                    _ = tokio::time::sleep_until(due) => {
                        due = tokio::time::Instant::now() + policy.every;
                        SyncPass::Due
                    }
                    _ = nudge.notified() => SyncPass::Requested,
                };
                if stopped.load(Ordering::Relaxed) {
                    return;
                }
                let syncing = Arc::clone(&state);
                let ran = tokio::task::spawn_blocking(move || {
                    AppState::sync_sources(&syncing, pass, now_ms());
                });
                if let Err(joined) = ran.await {
                    eprintln!("source sync: pass failed: {joined}");
                }
            }
        });
        stop
    }

    /// Stop the service: no pass starts after the one running.
    pub fn stop_source_sync(state: &Arc<AppMutex>) {
        let stop = state.lock().unwrap().source_sync_stop.clone();
        stop.store(true, Ordering::Relaxed);
    }

    /// One pass: read the sources under the mutex, sync each with it
    /// released, one after another, and write what was found.
    pub fn sync_sources(state: &Arc<AppMutex>, pass: SyncPass, now_ms: i64) {
        let (subjects, registrations) = {
            let mut app = LoggedAppLock::lock(state, "project.source_sync.capture");
            let subjects = app.source_sync_subjects(pass, now_ms);
            let registrations = (!subjects.is_empty()).then(|| app.capture_git_registrations());
            (subjects, registrations)
        };
        let Some(registrations) = registrations else {
            return;
        };
        let registrations = registrations.observe();
        let mut claimed = HashSet::new();
        let synced: Vec<Synced> = subjects
            .into_iter()
            .filter_map(|subject| {
                let already_claimed = claimed.contains(&subject.path);
                let sync = sync_for_the_service(
                    subject,
                    state,
                    already_claimed,
                    SERVICE_FETCH_DEADLINE,
                    &registrations,
                )?;
                claimed.insert(sync.subject.path.clone());
                Some(sync)
            })
            .collect();
        let timing = OnceCell::<(
            SourceSyncSettlementTiming,
            SourceSyncInstallTiming,
            BoardNoticeTiming,
        )>::new();
        let mut app =
            LoggedAppLock::lock_with_suffix(state, "project.source_sync.settle", |line| {
                if let Some((phases, install, status)) = timing.get() {
                    line.push_str(match pass {
                        SyncPass::Due => " source_sync_pass=due",
                        SyncPass::Requested => " source_sync_pass=requested",
                    });
                    phases.append_to_hold(line);
                    install.append_to_hold(line);
                    status.append_to_hold(line, "status");
                }
            });
        let mut install = SourceSyncInstallTiming::default();
        let mut status = BoardNoticeTiming::default();
        let phases = app.settle_source_syncs_with(
            synced,
            now_ms,
            true,
            |app, synced| (Duration::ZERO, install.install_refreshes(app, synced)),
            |app, lists, wrote| app.settle_source_sync_publication(lists, wrote, &mut status),
        );
        let _ = timing.set((phases, install, status));
    }

    fn accept_source_sync_git_inputs(
        &mut self,
        root: PathBuf,
        git: &GitSyncObservation,
        published: &[Option<&GitSyncInputs>],
    ) -> bool {
        let previous = self.source_sync_git_inputs.get(&root);
        let inputs = git.accepted_inputs();
        let changed = git.differs_from(previous.and_then(|settled| settled.inputs.as_ref()))
            || published
                .iter()
                .any(|seen| seen.is_none() || *seen != inputs.as_deref());
        self.source_sync_git_inputs.insert(
            root,
            SettledSourceGit {
                inputs,
                sampled_at: git.sampled_at(),
            },
        );
        changed
    }

    pub(in crate::app) fn source_sync_accepts_git_probe(
        &self,
        root: &Path,
        started: Instant,
        inputs: Option<&GitSyncInputs>,
    ) -> bool {
        // A probe can see a transient state between two matching service
        // samples. Preserve matching warm facts and reject an older probe
        // that would replace them with different or uncertain Git evidence.
        self.source_sync_git_inputs.get(root).is_none_or(|settled| {
            started > settled.sampled_at
                || (inputs.is_some() && inputs == settled.inputs.as_deref())
        })
    }

    fn source_sync_subjects(&mut self, pass: SyncPass, now_ms: i64) -> Vec<SyncSubject> {
        // The timer is the one look that needs nobody to ask.
        self.revive_parked_projects();
        if !self.source_sync_git_inputs.is_empty() {
            let paths = self
                .projects
                .live_source_paths()
                .map(|path| self.cached_snapshot_root(path))
                .collect::<HashSet<_>>();
            self.source_sync_git_inputs
                .retain(|path, _| paths.contains(path.as_path()));
        }
        let requested = std::mem::take(&mut self.source_sync_requested);
        let fetch = Fetch::Within(SERVICE_FETCH_DEADLINE);
        let mut subjects: Vec<_> = requested.into_values().collect();
        if pass == SyncPass::Due {
            for project in self.projects.iter() {
                for source in &project.sources {
                    if due_for_the_timer(source, now_ms)
                        && !subjects.iter().any(|subject| {
                            subject.project_id == project.id && subject.source_id == source.id
                        })
                    {
                        subjects.push(subject(
                            self,
                            &project.id,
                            source,
                            fetch,
                            SyncOrigin::Service,
                        ));
                    }
                }
            }
            for environment in self.projects.environments() {
                for source in &environment.sources {
                    if due_for_the_timer(source, now_ms)
                        && !subjects.iter().any(|subject| {
                            subject.project_id == environment.id && subject.source_id == source.id
                        })
                    {
                        subjects.push(subject(
                            self,
                            &environment.id,
                            source,
                            fetch,
                            SyncOrigin::Service,
                        ));
                    }
                }
            }
        }
        subjects
    }

    /// The sources a workspace cut in `project_id` syncs first, each fetching
    /// unless it fetched a moment ago.
    pub(in crate::app) fn cut_sync_subjects(&self, project_id: &str) -> Vec<SyncSubject> {
        self.sources_for(project_id)
            .unwrap_or_default()
            .iter()
            .filter(|source| source.is_git)
            .map(|source| {
                subject(
                    self,
                    project_id,
                    source,
                    fetch_for_cut(source),
                    SyncOrigin::Cut,
                )
            })
            .collect()
    }

    /// Prepare exactly the unfinished saved inputs. Today's sync policy only
    /// applies if the saved repository/base still identifies that source;
    /// detached inputs are pinned locally without syncing a different source.
    pub(in crate::app) fn retry_sync_subjects(
        &self,
        project_id: &str,
        sources: &[WorkspaceSource],
    ) -> Vec<SyncSubject> {
        let current = self.sources_for(project_id).unwrap_or_default();
        sources
            .iter()
            .filter(|saved| saved.is_git)
            .map(|saved| {
                let policy = current.iter().find(|source| {
                    source.id == saved.id
                        && source.path == saved.path
                        && source.base_branch == saved.base_branch
                        && source.is_git
                });
                SyncSubject {
                    project_id: project_id.to_string(),
                    source_id: saved.id.clone(),
                    label: saved.name.clone(),
                    path: saved.path.clone(),
                    base_branch: saved.base_branch.clone(),
                    fetch: policy.map_or(Fetch::Skip, fetch_for_cut),
                    origin: SyncOrigin::Retry,
                    enabled: policy.is_some_and(super::ProjectSource::syncs_base),
                    revision: policy
                        .and_then(|source| self.sync_reference_revision(project_id, &source.id)),
                    requested: false,
                }
            })
            .collect()
    }

    /// Write what each sync concluded onto its source, when the source is
    /// still the one that was synced: a source removed, moved or rebased
    /// meanwhile is not written. A checkout a cut left is handed to the
    /// service.
    pub(in crate::app) fn settle_source_syncs(
        &mut self,
        synced: Vec<Synced>,
        now_ms: i64,
    ) -> SourceSyncSettlementTiming {
        self.settle_source_syncs_with(
            synced,
            now_ms,
            false,
            |app, synced| {
                (
                    app.install_cut_sync_refreshes(synced),
                    BoardLists::default(),
                )
            },
            |app, _, wrote| {
                if wrote {
                    app.note_board_lists_changed(BoardLists::PROJECTS);
                }
                wrote
            },
        )
    }

    fn settle_source_syncs_with(
        &mut self,
        synced: Vec<Synced>,
        now_ms: i64,
        skip_unchanged: bool,
        install: impl FnOnce(&mut Self, &[Synced]) -> (Duration, BoardLists),
        publish_status: impl FnOnce(&Self, BoardLists, bool) -> bool,
    ) -> SourceSyncSettlementTiming {
        let install_start = Instant::now();
        let (install_reconcile_publish, lists) = install(self, &synced);
        let handoff_start = Instant::now();
        for left in synced.iter().filter(|synced| synced.left_the_checkout()) {
            if left.is_current(self) {
                self.request_source_sync(
                    left.subject.project_id.clone(),
                    left.subject.source_id.clone(),
                );
            }
        }
        let update_start = Instant::now();
        let wrote = self.update_source_sync_statuses(synced, now_ms, skip_unchanged);
        let persist_start = Instant::now();
        if wrote {
            self.persist_source_syncs();
        }
        let publish_start = Instant::now();
        let published = publish_status(self, lists, wrote);
        SourceSyncSettlementTiming {
            // Root invalidation can publish the board during each refresh.
            install: (handoff_start - install_start).saturating_sub(install_reconcile_publish),
            install_reconcile_publish,
            checkout_handoff: update_start - handoff_start,
            status_update: persist_start - update_start,
            status_persist: if wrote {
                publish_start - persist_start
            } else {
                Duration::ZERO
            },
            status_reconcile_publish: if published {
                publish_start.elapsed()
            } else {
                Duration::ZERO
            },
        }
    }

    fn install_cut_sync_refreshes(&mut self, synced: &[Synced]) -> Duration {
        let mut reconcile_publish = Duration::ZERO;
        for sync in synced.iter().filter(|sync| sync.changed_repository()) {
            if let Some(refresh) = &sync.environments {
                refresh.install_with_board_note(self, |app, lists| {
                    let started = Instant::now();
                    app.note_board_lists_changed(lists);
                    reconcile_publish += started.elapsed();
                });
            }
        }
        reconcile_publish
    }

    fn update_source_sync_statuses(
        &mut self,
        synced: Vec<Synced>,
        now_ms: i64,
        skip_unchanged: bool,
    ) -> bool {
        let mut wrote = false;
        for sync in synced.into_iter().filter(Synced::tells_the_timer) {
            if !sync.is_current(self) {
                self.requeue_blocked_source_sync(sync.subject);
                continue;
            }
            let subject = &sync.subject;
            let Some(next) = self.next_source_sync_status(&sync, now_ms, skip_unchanged) else {
                continue;
            };
            if let Some(source) = self.sync_reference_mut(&subject.project_id, &subject.source_id) {
                source.sync_status = Some(next);
                wrote = true;
            }
        }
        wrote
    }

    fn next_source_sync_status(
        &self,
        sync: &Synced,
        now_ms: i64,
        skip_unchanged: bool,
    ) -> Option<SyncStatus> {
        let subject = &sync.subject;
        let previous = self
            .sync_reference(&subject.project_id, &subject.source_id)?
            .sync_status
            .as_ref();
        let next = SyncStatus::after(previous, &sync.report, now_ms);
        (!skip_unchanged || previous != Some(&next)).then_some(next)
    }

    /// `project.sync_source` — sync one source now, whatever the setting
    /// says: somebody asked. The service does it; the answer says it is on
    /// its way, and the source's row says how it went.
    pub(crate) fn project_sync_source(
        &mut self,
        params: &Value,
    ) -> Result<crate::app::VerbReply, String> {
        if let Some(reply) = self.defer_scoped_source_edit(SourceEditOperation::ProjectSync, params)
        {
            return Ok(reply);
        }
        self.project_sync_source_claimed(params)
    }

    pub(in crate::app) fn project_sync_source_claimed(
        &mut self,
        params: &Value,
    ) -> Result<crate::app::VerbReply, String> {
        let project_id = crate::app::require_str(params, "project_id")?;
        let source_id = crate::app::require_str(params, "source_id")?;
        self.check_project_source_edit(&project_id, &source_id, true)?;
        let project = self.project_for(&project_id)?;
        let source = project
            .sources
            .iter()
            .find(|source| source.id == source_id)
            .ok_or_else(|| format!("unknown source_id {source_id} in project {project_id}"))?;
        if !source.is_git {
            return Err(
                "Build cannot sync a folder that is not a Git repository: it has no base branch."
                    .to_string(),
            );
        }
        if params
            .get("source_path")
            .and_then(Value::as_str)
            .is_some_and(|path| path != source.path.to_string_lossy())
        {
            return Err(super::MOVED_GIT_SOURCE.to_string());
        }
        if self.self_handle.is_some() || crate::app::scopes::is_entered() {
            crate::app::scopes::assert_exclusive(&crate::app::scopes::ScopeKey::Project(
                project_id.clone(),
            ));
        }
        self.request_source_sync(project_id, source_id);
        Ok(json!({ "pending": true }).into())
    }

    /// Ask the service to sync one source as soon as it can.
    pub(in crate::app) fn request_source_sync(&mut self, project_id: String, source_id: String) {
        if let Some(source) = self
            .projects
            .get(&project_id)
            .and_then(|project| project.sources.iter().find(|source| source.id == source_id))
        {
            let mut captured = subject(
                self,
                &project_id,
                source,
                Fetch::Within(SERVICE_FETCH_DEADLINE),
                SyncOrigin::Service,
            );
            captured.enabled = true; // Manual sync works even when automatic sync is off.
            captured.requested = true;
            self.source_sync_requested
                .insert((project_id, source_id), captured);
            self.source_sync_nudge.notify_one();
        }
    }

    /// Bring back what the last syncs concluded, so the settings view has
    /// something true to show before the first pass after a restart.
    pub(in crate::app) fn restore_source_syncs(&mut self) -> Result<(), String> {
        let Some(store) = self.store.as_ref() else {
            return Ok(());
        };
        let mut stored = store
            .load_source_syncs::<SyncStatus>()
            .map_err(|error| format!("source sync restore: {error}"))?;
        for (project_id, source) in self.projects.sources_mut() {
            source.sync_status = stored.remove(&status_key(project_id, &source.id));
        }
        for (id, source) in self.projects.environment_sources_mut() {
            source.sync_status = stored.remove(&status_key(id, &source.id));
        }
        Ok(())
    }

    fn persist_source_syncs(&self) {
        let Some(store) = self.store.as_ref() else {
            return;
        };
        let mut statuses: HashMap<String, &SyncStatus> = self
            .projects
            .iter()
            .flat_map(|project| {
                project.sources.iter().filter_map(move |source| {
                    let status = source.sync_status.as_ref()?;
                    Some((status_key(&project.id, &source.id), status))
                })
            })
            .collect();
        for environment in self.projects.environments() {
            for source in &environment.sources {
                if let Some(status) = &source.sync_status {
                    statuses.insert(status_key(&environment.id, &source.id), status);
                }
            }
        }
        if let Err(error) = store.save_source_syncs(&statuses) {
            eprintln!("source sync: persist: {error}");
        }
    }
}

/// Whether the timer syncs this source at `now_ms`: it is on, the last sync
/// did not need a person, and it is not backing off from timeouts.
fn due_for_the_timer(source: &super::ProjectSource, now_ms: i64) -> bool {
    source.syncs_base()
        && source
            .sync_status
            .as_ref()
            .is_none_or(|status| status.due_for_the_timer(now_ms))
}

fn subject(
    app: &AppState,
    project_id: &str,
    source: &super::ProjectSource,
    fetch: Fetch,
    origin: SyncOrigin,
) -> SyncSubject {
    SyncSubject {
        project_id: project_id.to_string(),
        source_id: source.id.clone(),
        label: source.name.clone(),
        path: source.path.clone(),
        base_branch: source.base_branch.clone(),
        fetch,
        origin,
        enabled: origin == SyncOrigin::Service || source.syncs_base(),
        revision: app.sync_reference_revision(project_id, &source.id),
        requested: false,
    }
}

fn fetch_for_cut(source: &super::ProjectSource) -> Fetch {
    let fresh_since = now_ms() - FRESH_FETCH.as_millis() as i64;
    if source
        .sync_status
        .as_ref()
        .is_some_and(|status| status.fetched_since(fresh_since))
    {
        Fetch::Skip
    } else {
        Fetch::Within(CUT_FETCH_DEADLINE)
    }
}

fn status_key(project_id: &str, source_id: &str) -> String {
    format!("{project_id}/{source_id}")
}

impl AppState {
    // Project and environment IDs have disjoint prefixes. Statuses remain per reference.
    fn sync_reference(&self, owner: &str, id: &str) -> Option<&super::ProjectSource> {
        self.projects
            .get(owner)
            .map(|p| &p.sources)
            .or_else(|| self.projects.environment(owner).map(|e| &e.sources))?
            .iter()
            .find(|s| s.id == id)
    }
    fn sync_reference_revision(&self, owner: &str, id: &str) -> Option<TopologyRevision> {
        if self.projects.environment(owner).is_some() {
            self.projects
                .environment_source_topology_revision(owner, id)
        } else {
            self.projects.source_topology_revision(owner, id)
        }
    }
    fn sync_reference_mut(&mut self, owner: &str, id: &str) -> Option<&mut super::ProjectSource> {
        if self.projects.environment(owner).is_some() {
            return self
                .projects
                .environment_mut(owner)?
                .sources
                .iter_mut()
                .find(|s| s.id == id);
        }
        self.projects.source_mut(owner, id)
    }
    pub(in crate::app) fn request_environment_source_sync(&mut self, id: &str, source_id: &str) {
        if let Some(source) = self.sync_reference(id, source_id) {
            let mut captured = subject(
                self,
                id,
                source,
                Fetch::Within(SERVICE_FETCH_DEADLINE),
                SyncOrigin::Service,
            );
            captured.requested = true;
            self.source_sync_requested
                .insert((id.to_string(), source_id.to_string()), captured);
            self.source_sync_nudge.notify_one();
        }
        for project in self.environment_project_ids(id) {
            self.request_source_sync(project, source_id.to_string());
        }
    }
}
