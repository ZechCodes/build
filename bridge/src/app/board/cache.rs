use crate::app::runtime::deferred::{BoardNoticeTiming, JobKind};
use crate::app::ActiveRun;

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::changes::BoardLists;
use crate::timing::LoggedAppLock;
use crate::worktree::{ExternalWorktree, WorktreeManager};

use super::super::board_index::{
    CachePublication, Displaced, RunStatFill, ScanResult, ScanTotals, StoredRefresh,
};
pub(in crate::app) use super::super::board_index::{
    DiffCacheEntry, DiffCacheKey, ExternalScanCache,
};
use super::super::checkout_counts::{Answers, Reuse};
use super::super::snapshot_projection::incremental::PeriodicProjection;
use super::super::{AppMutex, AppState, CacheEffect, OffLockJob, RefreshClaim};
use super::refresh_install_timing::{
    dispose, ApplyLabels, ApplySample, ApplySuffix, Disposal, PublishOutcome, RefreshInstallTiming,
};
use super::summary_apply_timing::{SummaryApplyPhase, SummaryApplyTiming};

mod refresh_publication;
#[cfg(test)]
pub(in crate::app) use refresh_publication::BOARD_REFRESH_ASSEMBLY_GATE;
use refresh_publication::{BoardRefresh, CapturedBoardRefresh};

/// External-worktree scans are refreshed at most this often per project; the
/// board polls `board.list` every ~1.6 s and must never trigger a full rescan per
/// poll.
pub(in crate::app) const EXTERNAL_SCAN_INTERVAL: Duration = Duration::from_secs(10);

/// How long a task's board diffstat is served from cache before the next
/// poll recomputes it (same reasoning as the external-worktree scan interval).
pub(in crate::app) const TASK_STAT_TTL: Duration = Duration::from_secs(10);

pub(in crate::app) const WORKSPACE_SUMMARY_TTL: Duration = Duration::from_secs(10);

const RUN_STAT_PROJECTION_ATTEMPTS: usize = 2;

/// A claimed diff-cache refresh on its way to the blocking pool: the git work
/// and the test seam that watches it start.
pub(in crate::app) struct DiffRefreshJob {
    pub(in crate::app) refresh: DiffCacheRefresh,
    pub(in crate::app) claim: Option<RefreshClaim>,
    pub(in crate::app) observer: Option<DiffComputeObserver>,
    pub(in crate::app) answers: Answers,
}

/// Cache settlements distinguish first fills and refills from a changed stat.
enum InstalledRefresh {
    RunStatInserted { run_id: String, fill: RunStatFill },
    RunStatChanged(String),
    Settled(Option<ScanResult>),
}

/// One diff-refresh install: what is left to publish, how long it took and
/// what it displaced, to be freed once the app guard is released.
struct InstalledDiffRefresh {
    installed: InstalledRefresh,
    install: RefreshInstallTiming,
    summary: Option<SummaryApplyTiming>,
    insert: Option<RunStatInsertTiming>,
    displaced: Displaced,
    board_refresh: Option<CapturedBoardRefresh>,
}

#[derive(Clone, Copy)]
struct RunStatInsertTiming {
    fill: RunStatFill,
    notice: BoardNoticeTiming,
}

fn scan_result_suffix(result: Option<ScanResult>) -> &'static str {
    match result {
        Some(ScanResult::Unchanged) => " scan_result=unchanged",
        Some(ScanResult::AgeOnly) => " scan_result=age-only",
        Some(ScanResult::Material) => " scan_result=material",
        None => "",
    }
}

/// Capture totals and phase timing under the installation guard, then format
/// after unlock.
#[derive(Clone, Copy, Default)]
struct RefreshSettlement {
    result: Option<ScanResult>,
    totals: Option<ScanTotals>,
    summary: Option<SummaryApplyTiming>,
    install: RefreshInstallTiming,
    disposal: Option<Disposal>,
    insert: Option<RunStatInsertTiming>,
    apply: Option<ApplySample>,
}

impl std::fmt::Display for RefreshSettlement {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(scan_result_suffix(self.result))?;
        if let Some(totals) = self.totals {
            write!(
                f,
                " scan_unchanged_total={} scan_age_only_total={} scan_material_total={}",
                totals.unchanged, totals.age_only, totals.material
            )?;
        }
        if let Some(summary) = self.summary {
            write!(f, "{summary}")?;
        }
        write!(f, "{}", self.install)?;
        if let Some(disposal) = self.disposal {
            write!(f, "{disposal}")?;
        }
        if let Some(insert) = self.insert {
            insert.notice.write_run_stat_insert(f)?;
        }
        if let Some(apply) = self.apply {
            write!(f, "{apply}")?;
        }
        Ok(())
    }
}

impl OffLockJob for DiffRefreshJob {
    const APPLY_LABEL: &str = "app.off_lock_job.apply.diff_refresh";
    type Claim = RefreshClaim;
    type Decided = Option<DiffCacheEntry>;

    fn kind(&self) -> JobKind {
        match self.refresh {
            DiffCacheRefresh::RunStat { .. } => JobKind::RunStat,
            DiffCacheRefresh::ExternalScan { .. } => JobKind::ExternalScan,
            DiffCacheRefresh::WorkspaceSummary { .. } => JobKind::WorkspaceSummary,
        }
    }

    fn claim(&mut self) -> RefreshClaim {
        self.claim.take().expect("diff refresh claim taken once")
    }

    #[cfg(test)]
    fn observe_dispatch(&self) {
        if let Some(observer) = &self.observer {
            observer(DiffJobPhase::Dispatch, &self.refresh.key());
        }
    }

    fn decide(self) -> Option<DiffCacheEntry> {
        self.refresh
            .compute_with(self.observer.as_ref(), &self.answers)
    }

    fn apply(state: &mut AppState, claim: RefreshClaim, entry: Option<DiffCacheEntry>) {
        state.publish_diff_refresh(claim, entry);
    }

    fn apply_on_worker(
        state: &AppMutex,
        label: &'static str,
        claim: RefreshClaim,
        entry: Option<DiffCacheEntry>,
    ) {
        // A discarded scan still logs the current totals, even with no entry.
        let external_scan = claim.is_external_scan();
        let suffix = std::cell::Cell::new(RefreshSettlement::default());
        let mut app =
            LoggedAppLock::lock_job_with_suffix(state, Self::APPLY_LABEL, label, "apply", || {
                suffix.get()
            });
        let InstalledDiffRefresh {
            installed,
            install,
            summary,
            insert,
            displaced,
            board_refresh,
        } = app.install_diff_refresh(claim, entry, true);
        let (result, follow_up) = match installed {
            InstalledRefresh::Settled(result) => (result, None),
            InstalledRefresh::RunStatInserted { .. } => (None, None),
            InstalledRefresh::RunStatChanged(run_id) => {
                (None, run_stat_follow_up(&mut app, run_id))
            }
        };
        let settlement = RefreshSettlement {
            result,
            totals: external_scan.then(|| app.board.diff().scan_totals()),
            summary,
            install,
            insert,
            ..RefreshSettlement::default()
        };
        let labels = ApplyLabels::install(
            label,
            install.outcome,
            result,
            insert.map(|timing| timing.fill),
        );
        let full_snapshots = insert.map_or(0, |timing| timing.notice.full_snapshot_runs);
        app.release_then(|elapsed| {
            let disposal = dispose(displaced);
            suffix.set(RefreshSettlement {
                apply: Some(labels.record(elapsed, full_snapshots)),
                disposal: Some(disposal),
                ..settlement
            });
        });
        if let Some((run_id, changed_at, projection)) = follow_up {
            publish_run_stat_projection(state, label, &run_id, changed_at, projection);
        }
        if let Some(board_refresh) = board_refresh {
            board_refresh.publish(state, label);
        }
    }

    fn abandon(state: &mut AppState, claim: RefreshClaim) {
        state.release_diff_refresh(claim);
    }
}

struct RunStatProjection {
    inputs: PeriodicProjection,
    stat_versions: Vec<(String, Option<Instant>)>,
}

/// A changed run stat's projection, captured under the install guard for
/// publication after it. `None` when there is nothing to publish off-lock.
fn run_stat_follow_up(
    app: &mut AppState,
    run_id: String,
) -> Option<(String, Instant, RunStatProjection)> {
    if !app.snapshot_projection_initialized() {
        app.note_entity_settled(&run_id);
        return None;
    }
    app.mark_post_attention_snapshot_owner_pending(&run_id);
    // A borrowed owner prevents a complete capture. Keep the dirty receipt
    // for the next eligible publisher.
    let projection = capture_run_stat_projection(app)?;
    let changed_at = app
        .board
        .diff()
        .run_stat_changed_at(&run_id)
        .expect("the changed stat was installed under this guard");
    Some((run_id, changed_at, projection))
}

fn capture_run_stat_projection(app: &AppState) -> Option<RunStatProjection> {
    let _ownership = app.begin_snapshot_ownership();
    let inputs = app.capture_periodic_projection()?;
    let stat_versions = app
        .runs
        .keys()
        .map(|id| (id.clone(), app.board.diff().run_stat_changed_at(id)))
        .collect();
    Some(RunStatProjection {
        inputs,
        stat_versions,
    })
}

fn stat_versions_current(app: &AppState, versions: &[(String, Option<Instant>)]) -> bool {
    versions.len() == app.runs.len()
        && versions.iter().all(|(id, version)| {
            app.runs.contains_key(id) && app.board.diff().run_stat_changed_at(id) == *version
        })
}

fn publish_run_stat_projection(
    state: &AppMutex,
    label: &'static str,
    run_id: &str,
    changed_at: Instant,
    mut projection: RunStatProjection,
) {
    for attempt in 1..=RUN_STAT_PROJECTION_ATTEMPTS {
        #[cfg(test)]
        pause_run_stat_assembly_for_test();
        let delta = projection.inputs.assemble();
        let suffix = std::cell::Cell::new(None);
        let app = LoggedAppLock::lock_job_with_suffix(
            state,
            DiffRefreshJob::APPLY_LABEL,
            label,
            "apply",
            || ApplySuffix(suffix.get()),
        );
        let (outcome, retry) = settle_run_stat_projection(
            &app,
            run_id,
            changed_at,
            &projection.stat_versions,
            delta,
            attempt < RUN_STAT_PROJECTION_ATTEMPTS,
        );
        app.release_then(|elapsed| {
            suffix.set(Some(
                ApplyLabels::publish(label, outcome).record(elapsed, 0),
            ));
        });
        if outcome == PublishOutcome::SyncFallback {
            #[cfg(test)]
            RUN_STAT_SYNC_FALLBACKS.with(|count| count.set(count.get() + 1));
            crate::logline::say(format_args!(
                "{} fallback=sync attempts={attempt}",
                DiffRefreshJob::APPLY_LABEL,
            ));
        }
        let Some(next) = retry else { return };
        projection = next;
    }
}

fn settle_run_stat_projection(
    app: &AppState,
    run_id: &str,
    changed_at: Instant,
    versions: &[(String, Option<Instant>)],
    delta: crate::app::read_view::SnapshotDelta,
    retry: bool,
) -> (PublishOutcome, Option<RunStatProjection>) {
    if app.board.diff().run_stat_changed_at(run_id) != Some(changed_at) {
        return (PublishOutcome::Superseded, None);
    }
    if !app.can_publish_snapshot_projection() {
        // The owner's dirty receipt still belongs to the next publisher.
        return (PublishOutcome::Deferred, None);
    }
    // This projection may include dirty stats from sibling installs. A Git
    // invalidation can clear one of those without advancing the read view.
    if stat_versions_current(app, versions) {
        app.publish_prepared_snapshot_projection(delta);
    }
    if note_published_run_stat(app, run_id) {
        return (PublishOutcome::Published, None);
    }
    // A sibling publication can supersede our base. Retry from the
    // accepted view once, then use the synchronous publication boundary.
    if retry {
        let next =
            capture_run_stat_projection(app).expect("publication was eligible under this guard");
        return (PublishOutcome::Retry, Some(next));
    }
    app.publish_owner_snapshot_projection(run_id);
    note_published_run_stat(app, run_id);
    (PublishOutcome::SyncFallback, None)
}

fn note_published_run_stat(app: &AppState, run_id: &str) -> bool {
    // Only a projection that included this install can acknowledge its receipt.
    let pending = app.snapshot_observations.pending_owners.snapshot();
    if pending.iter().any(|(owner, _)| owner == run_id) {
        return false;
    }
    app.note_entity_settled(run_id);
    true
}

#[cfg(test)]
thread_local! {
    pub(in crate::app) static RUN_STAT_ASSEMBLY_GATE: std::cell::RefCell<Option<crate::app::OffLockGate>> =
        const { std::cell::RefCell::new(None) };
    pub(in crate::app) static RUN_STAT_SYNC_FALLBACKS: std::cell::Cell<usize> =
        const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn pause_run_stat_assembly_for_test() {
    RUN_STAT_ASSEMBLY_GATE.with(|gate| {
        if let Some(gate) = gate.borrow().as_ref() {
            gate.arrive();
        }
    });
}

impl DiffCacheRefresh {
    pub(in crate::app) fn key(&self) -> DiffCacheKey {
        match self {
            Self::RunStat { run_id, .. } => DiffCacheKey::RunStat(run_id.clone()),
            Self::ExternalScan { project_id, .. } => DiffCacheKey::ExternalScan(project_id.clone()),
            Self::WorkspaceSummary {
                workspace_id,
                repositories,
            } => DiffCacheKey::WorkspaceSummary(workspace_id.clone(), repositories.clone()),
        }
    }

    /// [`compute_with`](Self::compute_with), counting everything again.
    pub(in crate::app) fn compute(
        &self,
        observer: Option<&DiffComputeObserver>,
    ) -> Option<DiffCacheEntry> {
        self.compute_with(observer, &Answers::counted())
    }

    /// The git work, on a thread that holds no lock. `None` means the compute
    /// failed and the cache keeps whatever it was already serving.
    fn compute_with(
        &self,
        observer: Option<&DiffComputeObserver>,
        answers: &Answers,
    ) -> Option<DiffCacheEntry> {
        if let Some(observer) = observer {
            observer(DiffJobPhase::Compute, &self.key());
        }
        match self {
            Self::RunStat {
                run_id,
                worktree,
                base_branch,
            } => Some(DiffCacheEntry::RunStat {
                run_id: run_id.clone(),
                stat: answers.run_stat(worktree, base_branch),
            }),
            Self::ExternalScan {
                project_id,
                worktrees,
                base_branch,
                excluded,
            } => match answers.discover(worktrees, base_branch, excluded) {
                Ok(scanned) => Some(DiffCacheEntry::ExternalScan {
                    project_id: project_id.clone(),
                    worktrees: scanned,
                }),
                Err(e) => {
                    eprintln!("external_worktrees {project_id}: {e}");
                    Some(DiffCacheEntry::ExternalScanUnreadable {
                        project_id: project_id.clone(),
                    })
                }
            },
            Self::WorkspaceSummary {
                workspace_id,
                repositories,
            } => {
                let summary = workspace_work_summary(repositories, answers);
                Some(DiffCacheEntry::WorkspaceSummary {
                    workspace_id: workspace_id.clone(),
                    repositories: repositories.clone(),
                    summary,
                })
            }
        }
    }
}

/// The board's checkout rows, and whether every project behind them has been
/// scanned at least once. A board that has not finished looking says so rather
/// than shipping an empty rail as the answer.
#[derive(Default)]
pub(in crate::app) struct ExternalWorktreeRows {
    pub(in crate::app) rows: Vec<Value>,
    pub(in crate::app) scanning: bool,
}

/// What a reader gets back from a project's checkout scan: the last list, and
/// whether any scan attempt has settled — one that landed a list, or one that
/// found a repository this daemon could not read. An empty list with nothing
/// behind it is a board still waiting, not a project with no worktrees, and the
/// two render differently.
#[derive(Default)]
pub(in crate::app) struct ScanRead {
    pub(in crate::app) worktrees: Vec<ExternalWorktree>,
    pub(in crate::app) settled: bool,
}

/// Why a checkout a caller named might not be in the last scan — the one
/// sentence every such refusal ends with, so "nothing has looked yet" and
/// "there is no such checkout" stop being the same answer. Both resolve on the
/// scan the missed read has already claimed.
pub(in crate::app) fn scan_may_yet_show_it(settled: bool) -> &'static str {
    if settled {
        "a checkout made outside Build since the last scan is resolvable once the scan now \
         running lands"
    } else {
        "no scan of this project's checkouts has landed yet, and the scan now running settles it"
    }
}

/// A diff-cache entry to compute, carrying every input the git work needs.
///
/// It borrows nothing from [`AppState`] on purpose: a refresh runs on a thread
/// that holds no lock. That is the whole point — the 2026-08-13 wedge was a
/// poll sitting inside libgit2 for seconds with the app mutex in its hand,
/// which stopped the relay read loop and got the device declared dead.
#[derive(Clone, Debug)]
pub(in crate::app) enum DiffCacheRefresh {
    RunStat {
        run_id: String,
        worktree: std::path::PathBuf,
        base_branch: String,
    },
    ExternalScan {
        project_id: String,
        /// The project's own checkout seam, cloned off the app mutex so the
        /// scan that walks every checkout runs without it.
        worktrees: WorktreeManager,
        base_branch: String,
        excluded: std::collections::HashSet<std::path::PathBuf>,
    },
    WorkspaceSummary {
        workspace_id: String,
        repositories: Vec<std::path::PathBuf>,
    },
}

pub(in crate::app) fn workspace_work_summary(
    repositories: &[std::path::PathBuf],
    answers: &Answers,
) -> Value {
    if repositories.is_empty() {
        return Value::Null;
    }
    let Ok(summary) = answers.work_summary(repositories) else {
        return Value::Null;
    };
    json!({
        "pushes": summary.pushes,
        "behind": summary.behind,
        "additions": summary.additions,
        "deletions": summary.deletions,
        "dirty": summary.dirty,
        "clean": summary.clean,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(in crate::app) enum DiffJobPhase {
    #[cfg(test)]
    Dispatch,
    Compute,
}

/// Observes a queued diff on the dispatching thread and before Git work on the
/// computing thread. Tests can check ownership or hold the compute open here.
pub(in crate::app) type DiffComputeObserver =
    Arc<dyn Fn(DiffJobPhase, &DiffCacheKey) + Send + Sync>;

/// One run's diffstat against its base, plus what sits uncommitted in its tree.
///
/// Counts only: this poll surface ships numbers, so it must never pay to render
/// (or even load) the worktree's patch text.
pub(in crate::app) fn run_diffstat(worktree: &std::path::Path, base_branch: &str) -> Value {
    let git_state = git2::Repository::open(worktree).ok().and_then(|repo| {
        let head_ref = repo.head().ok()?;
        let checked_out_branch = head_ref.shorthand().map(str::to_string);
        let head = head_ref.peel_to_commit().ok()?;
        let head_committed_at = crate::worktree::rfc3339_from_unix(head.time().seconds());
        let comparison = crate::worktree::branch_comparison(
            &repo,
            &head,
            checked_out_branch.as_deref(),
            base_branch,
        );
        Some((checked_out_branch, comparison, head_committed_at))
    });
    let checked_out_branch = git_state
        .as_ref()
        .and_then(|(branch, _, _)| branch.as_deref());
    let comparison = git_state.as_ref().map(|(_, comparison, _)| comparison);
    let head_committed_at = git_state
        .as_ref()
        .and_then(|(_, _, committed_at)| committed_at.as_deref());
    let uncommitted = crate::diff::stat_uncommitted(worktree)
        .map(|stat| stat.to_json())
        .unwrap_or(Value::Null);
    crate::diff::stat_against_base(worktree, base_branch)
        .map(|stat| {
            json!({
                "files_changed": stat.files_changed,
                "insertions": stat.insertions,
                "deletions": stat.deletions,
                "branch": checked_out_branch,
                "comparison_ref": comparison.and_then(|value| value.reference.as_deref()),
                "upstream": comparison.and_then(|value| value.upstream.as_deref()),
                "ahead": comparison.and_then(|value| value.ahead),
                "behind": comparison.and_then(|value| value.behind),
                // When this branch last got a commit. The inbox's floor for how
                // recently the work moved, computed in the cached walk that has
                // the commit in its hand already.
                "head_committed_at": head_committed_at,
                "uncommitted": uncommitted,
            })
        })
        .unwrap_or(Value::Null)
}

impl AppState {
    /// Drop a run's cached diffstat — the mutation that calls this just changed
    /// the tree it described. Any refresh in flight is superseded with it.
    pub(in crate::app) fn invalidate_run_stat(&mut self, run_id: &str) {
        self.board.diff_mut().invalidate_run_stat(run_id);
    }

    /// The runs of a project that have not finished, with the id each is
    /// keyed by. Reading a run's branch costs a HEAD read on disk, so callers
    /// that want one branch stop at it rather than describing them all.
    pub(in crate::app) fn live_runs_of<'a>(
        &'a self,
        project_id: &'a str,
    ) -> impl Iterator<Item = (&'a String, &'a ActiveRun)> {
        self.runs.iter().filter(move |(run_id, active)| {
            !active.run.state.is_terminal()
                && self.projects.project_id_of(run_id) == Some(project_id)
        })
    }

    /// The project's external worktrees, as the last scan left them, plus
    /// whether a scan has ever landed. A read never scans: it serves what it
    /// has and claims the rescan it needs, which runs off every lock and
    /// invalidates the browser when it lands.
    pub(in crate::app) fn external_worktrees(&mut self, project_id: &str) -> ScanRead {
        if let Some(refresh) = self.external_scan_refresh(project_id) {
            let settled_at = self.board.diff().external_scan(project_id).settled_at;
            self.refresh_if_stale(settled_at, EXTERNAL_SCAN_INTERVAL, refresh);
        }
        let scan = self.board.diff().external_scan(project_id);
        ScanRead {
            worktrees: scan.worktrees.to_vec(),
            settled: scan.settled_at.is_some(),
        }
    }

    /// A checkout Build just put on disk, or handed back: it joins the last
    /// scan rather than emptying it, so the very next board poll shows it.
    pub(in crate::app) fn note_worktree_appeared(
        &mut self,
        project_id: &str,
        worktree: ExternalWorktree,
    ) {
        let effects = self
            .board
            .diff_mut()
            .note_worktree_appeared(project_id, worktree);
        self.apply_cache_effects(effects);
    }

    /// A checkout that is gone, or that a run has taken ownership of: it leaves
    /// the last scan, which is what the rail lists as unbound. A checkout bound
    /// to a run was never in the list, so this is routinely a no-op.
    pub(in crate::app) fn note_worktree_gone(&mut self, project_id: &str, path: &std::path::Path) {
        let canonical = Self::canonical_root(path);
        let effects = self
            .board
            .diff_mut()
            .note_worktree_gone(project_id, &canonical);
        if !effects.is_empty() {
            self.schedule_attention_prune();
        }
        self.apply_cache_effects(effects);
    }

    /// The one checkout of a project that `is_it` names, or the refusal that
    /// says why there is none.
    ///
    /// A miss claims a scan and the refusal promises it, because both ways to
    /// miss are worth retrying: a checkout made outside Build since the last
    /// scan, and a project whose checkouts nothing has looked at yet. `refusal`
    /// is what the caller was asking for, in its own words; how the scan bears
    /// on it is [`scan_may_yet_show_it`], which is the same sentence wherever a
    /// checkout is missed.
    pub(in crate::app) fn find_checkout(
        &mut self,
        project_id: &str,
        refusal: &str,
        is_it: impl Fn(&ExternalWorktree) -> bool,
    ) -> Result<ExternalWorktree, String> {
        let scan = self.external_worktrees(project_id);
        if let Some(checkout) = scan.worktrees.into_iter().find(|c| is_it(c)) {
            return Ok(checkout);
        }
        self.rescan_external_worktrees(project_id);
        Err(format!(
            "{refusal} ({})",
            scan_may_yet_show_it(scan.settled)
        ))
    }

    /// Resolve a client-supplied `worktree_id` against the discovered list
    /// only — a raw path is never accepted.
    pub(in crate::app) fn resolve_external_worktree(
        &mut self,
        project_id: &str,
        worktree_id: &str,
    ) -> Result<ExternalWorktree, String> {
        self.find_checkout(
            project_id,
            &format!("unknown worktree_id: {worktree_id}"),
            |checkout| checkout.id == worktree_id,
        )
    }

    pub(in crate::app) fn workspace_summary_of(
        &self,
        workspace_id: &str,
        repositories: &[std::path::PathBuf],
    ) -> Option<(std::time::Instant, &Value)> {
        self.board
            .diff()
            .workspace_summary(workspace_id, repositories)
            .map(|cached| (cached.computed_at, cached.value))
    }

    pub(in crate::app) fn sync_workspace_summaries(
        &mut self,
        memberships: &[(String, Vec<std::path::PathBuf>)],
    ) {
        self.board.diff_mut().sync_workspace_summaries(memberships);
    }

    pub(in crate::app) fn workspace_may_refresh_summary(&self, id: &str) -> bool {
        self.workspaces.get(id).is_none_or(|workspace| {
            workspace.suspension.is_none()
                && !self.workspace_claims.suspension_contains(&workspace.root)
        })
    }

    pub(in crate::app) fn workspace_summary_refresh(
        &self,
        workspace_id: &str,
        repositories: Vec<std::path::PathBuf>,
    ) -> DiffCacheRefresh {
        DiffCacheRefresh::WorkspaceSummary {
            workspace_id: workspace_id.to_string(),
            repositories,
        }
    }

    // ---- the poll surfaces' diff caches (stale-while-revalidate) -------------

    /// Whether an entry stamped at `computed_at` has aged out of its window.
    pub(in crate::app) fn diff_cache_is_stale(
        &self,
        computed_at: std::time::Instant,
        ttl: Duration,
    ) -> bool {
        self.diff_cache_is_stale_at(computed_at, ttl, Instant::now())
    }

    pub(in crate::app) fn diff_cache_is_stale_at(
        &self,
        computed_at: Instant,
        ttl: Duration,
        now: Instant,
    ) -> bool {
        #[cfg(test)]
        if self.force_stale_diff_caches {
            return true;
        }
        now.saturating_duration_since(computed_at) >= ttl
    }

    /// The refresh that recomputes one run's diffstat. `None` when the run has
    /// no diff to take: it is gone, terminal, or its worktree is already pruned.
    pub(in crate::app) fn run_stat_refresh(&self, run_id: &str) -> Option<DiffCacheRefresh> {
        let active = self.runs.get(run_id)?;
        if active.run.state.is_terminal() || !active.worktree.path.exists() {
            return None;
        }
        Some(DiffCacheRefresh::RunStat {
            run_id: run_id.to_string(),
            // A workspace conversation's git is the workspace's git directory,
            // and its base the project's — the same root every run-scoped git
            // read answers from.
            worktree: self.run_git_root(run_id, &active.worktree.path),
            base_branch: self.run_base_branch(run_id, &active.worktree.base_branch),
        })
    }

    /// The refresh that rescans one project's external worktrees.
    pub(in crate::app) fn external_scan_refresh(
        &self,
        project_id: &str,
    ) -> Option<DiffCacheRefresh> {
        let project = self.project(project_id)?;
        Some(DiffCacheRefresh::ExternalScan {
            project_id: project.id.clone(),
            worktrees: project.orch.worktrees().clone(),
            base_branch: project.base_branch.clone(),
            excluded: self.bound_worktree_paths(),
        })
    }

    /// Whether a refresh of this entry is running right now. Nothing in the
    /// daemon asks — a claim is taken and released where it is made — but a
    /// test that holds a compute open has no other way to see it.
    #[cfg(test)]
    pub(in crate::app) fn diff_refresh_is_running(&self, key: &DiffCacheKey) -> bool {
        self.board.diff().refresh_is_running(key)
    }

    #[cfg(test)]
    pub(in crate::app) fn claim_diff_refresh_for_test(
        &mut self,
        key: DiffCacheKey,
    ) -> RefreshClaim {
        self.board
            .diff_mut()
            .claim_refresh(key)
            .expect("test refresh claim must be free")
    }

    #[cfg(test)]
    pub(in crate::app) fn diff_refresh_is_superseded(&self, key: &DiffCacheKey) -> bool {
        self.board.diff().refresh_is_superseded(key)
    }

    #[cfg(test)]
    pub(in crate::app) fn has_cached_run_stat(&self, run_id: &str) -> bool {
        self.board.diff().has_run_stat(run_id)
    }

    #[cfg(test)]
    pub(in crate::app) fn clear_external_scan_for_test(&mut self, project_id: &str) {
        self.board.diff_mut().clear_external_scan(project_id);
    }

    /// Age one workspace's cached summary so the next read walks its tree
    /// again. A workspace nothing has summarized yet is already stale.
    #[cfg(test)]
    pub(in crate::app) fn age_workspace_summary_for_test(
        &mut self,
        workspace_id: &str,
        age: Duration,
    ) {
        self.board
            .diff_mut()
            .age_workspace_summary(workspace_id, age);
    }

    /// Recompute this entry behind whatever the caller is about to answer with.
    ///
    /// Single-flight and non-blocking: a refresh already running absorbs this
    /// call, and one that starts here runs on a thread that holds nothing. No
    /// age test — the caller has already decided it wants the git work done,
    /// so it is done whatever the checkout's watcher has seen.
    pub(in crate::app) fn refresh_now(&mut self, refresh: DiffCacheRefresh) {
        self.start_diff_refresh(refresh, Reuse::Never);
    }

    fn start_diff_refresh(&mut self, refresh: DiffCacheRefresh, reuse: Reuse) {
        if let Some(job) = self.claim_diff_refresh(refresh, reuse) {
            self.run_off_lock(job);
        }
    }

    pub(in crate::app) fn claim_diff_refresh(
        &mut self,
        refresh: DiffCacheRefresh,
        reuse: Reuse,
    ) -> Option<DiffRefreshJob> {
        if let DiffCacheRefresh::WorkspaceSummary { workspace_id, .. } = &refresh {
            if !self.workspace_may_refresh_summary(workspace_id) {
                return None;
            }
        }
        let claim = self.board.diff_mut().claim_refresh(refresh.key())?;
        Some(DiffRefreshJob {
            refresh,
            claim: Some(claim),
            observer: self.diff_compute_observer.clone(),
            answers: Answers::kept(Arc::clone(self.watchers.counts()), reuse),
        })
    }

    /// Refresh unless what it would replace is younger than `ttl`. A value that
    /// only aged can be answered from counts that still stand. The stamp comes from the caller because the caller has just read
    /// it: nothing here looks a timestamp up by which cache it belongs to.
    pub(in crate::app) fn refresh_if_stale(
        &mut self,
        computed_at: Option<std::time::Instant>,
        ttl: Duration,
        refresh: DiffCacheRefresh,
    ) {
        let stale = computed_at.is_none_or(|at| self.diff_cache_is_stale(at, ttl));
        if stale {
            self.start_diff_refresh(refresh, Reuse::replacing(computed_at));
        }
    }

    /// Store what a refresh computed and let its claim go. A refresh that was
    /// superseded while it ran describes a tree the daemon has since changed
    /// on purpose, so what it computed is dropped and only the claim goes back.
    pub(in crate::app) fn publish_diff_refresh(
        &mut self,
        claim: RefreshClaim,
        entry: Option<DiffCacheEntry>,
    ) {
        let InstalledDiffRefresh {
            installed,
            displaced,
            ..
        } = self.install_diff_refresh(claim, entry, false);
        drop(displaced);
        if let InstalledRefresh::RunStatChanged(run_id) = installed {
            self.publish_owner_snapshot_projection(&run_id);
            self.note_entity_settled(&run_id);
        }
    }

    /// A workspace summary also returns the timing of each apply phase.
    fn install_diff_refresh(
        &mut self,
        claim: RefreshClaim,
        entry: Option<DiffCacheEntry>,
        on_worker: bool,
    ) -> InstalledDiffRefresh {
        let is_summary = matches!(entry, Some(DiffCacheEntry::WorkspaceSummary { .. }));
        let summary_key = entry.as_ref().and_then(|entry| match entry {
            DiffCacheEntry::WorkspaceSummary {
                workspace_id,
                repositories,
                ..
            } if on_worker => Some((workspace_id.clone(), repositories.clone())),
            _ => None,
        });
        let mut summary = SummaryApplyTiming::default();
        let (installed, effects, install, displaced) = summary
            .measure(SummaryApplyPhase::CacheInstall, || {
                self.install_refresh_entry(claim, entry)
            });
        let mut board_refresh = None;
        let insert = if let InstalledRefresh::RunStatInserted { run_id, fill } = &installed {
            debug_assert!(self.board.diff().run_stat(run_id).is_some());
            let mut notice = BoardNoticeTiming::default();
            let refill = (*fill == RunStatFill::Refill).then_some(run_id.as_str());
            if let Some(run_id) =
                refill.filter(|_| on_worker && self.can_publish_snapshot_projection())
            {
                board_refresh = BoardRefresh::capture_refill(self, run_id, &mut notice);
            }
            if board_refresh.is_none() {
                self.note_run_stat_insert_observed(&mut notice, refill);
            }
            Some(RunStatInsertTiming {
                fill: *fill,
                notice,
            })
        } else if is_summary && !effects.is_empty() {
            if let Some(key) = summary_key.filter(|_| self.can_publish_snapshot_projection()) {
                board_refresh = BoardRefresh::capture_summary(self, key, &mut summary);
            }
            if board_refresh.is_none() {
                self.note_workspace_summary_refresh(&mut summary);
            }
            None
        } else {
            self.apply_cache_effects(effects);
            None
        };
        InstalledDiffRefresh {
            installed,
            install,
            summary: is_summary.then_some(summary),
            insert,
            displaced,
            board_refresh,
        }
    }

    fn install_refresh_entry(
        &mut self,
        claim: RefreshClaim,
        entry: Option<DiffCacheEntry>,
    ) -> (
        InstalledRefresh,
        Vec<CacheEffect>,
        RefreshInstallTiming,
        Displaced,
    ) {
        let mut timing = RefreshInstallTiming::default();
        let settled = timing.measure_claim(|| self.board.diff_mut().settle_claim(claim));
        let (outcome, installed, effects, displaced) = timing.measure_store(|| {
            let stored = match settled {
                Ok(()) => self.board.diff_mut().store_refreshed(entry, Instant::now()),
                Err(outcome) => StoredRefresh::discarded(outcome, entry),
            };
            let StoredRefresh {
                publication,
                outcome,
                displaced,
            } = stored;
            let (installed, effects, committed) = self.install_cache_publication(publication);
            (outcome, installed, effects, displaced.or(committed))
        });
        timing.outcome = outcome;
        (installed, effects, timing, displaced)
    }

    fn note_workspace_summary_refresh(&self, timing: &mut SummaryApplyTiming) {
        // The summary changes the board's Git counts and finish warnings.
        // Checkout discovery and lifecycle producers update watcher roots.
        timing.measure(SummaryApplyPhase::LifecycleSettlement, || {
            self.settle_device_lifecycle();
        });
        let lists = BoardLists::default();
        let deferred = timing.measure(SummaryApplyPhase::BoardNotification, || {
            self.defer_maintenance_notice(lists)
        });
        if !deferred {
            let published = timing.measure(SummaryApplyPhase::MetadataPublication, || {
                self.publish_read_metadata_observed(&mut BoardNoticeTiming::default(), None)
            });
            timing.measure(SummaryApplyPhase::BoardNotification, || {
                if published || !self.snapshot_projection_initialized() {
                    self.changes.note_board_lists(lists);
                } else {
                    self.defer_board_notice_until_snapshot(lists);
                }
            });
        }
    }

    /// Let a claim go without publishing anything.
    pub(in crate::app) fn release_diff_refresh(&mut self, claim: RefreshClaim) {
        self.board.diff_mut().release_refresh(claim);
    }

    /// Write a computed entry into the cache it belongs to. The one place a
    /// kind of entry names the cache it settles in; each arm below is that
    /// cache's own write, and an entry whose run or project has since gone is
    /// dropped by it.
    /// A computed entry, stored as if its refresh had just landed — for a
    /// flush that walked the checkout itself.
    pub(in crate::app) fn store_diff_entry(&mut self, entry: DiffCacheEntry) {
        let effects = self.install_diff_entry(entry);
        self.apply_cache_effects(effects);
    }

    /// Install the cache value and return the board notice for the caller to send.
    pub(in crate::app) fn install_diff_entry(&mut self, entry: DiffCacheEntry) -> Vec<CacheEffect> {
        let now = std::time::Instant::now();
        let publication = self.board.diff_mut().store_entry_for_adapter(entry, now);
        self.finish_cache_publication(publication)
    }

    /// A run's diffstat, as of `now` — what a flush that walked the checkout
    /// found, stored so the row the next `state` item carries reads it.
    pub(in crate::app) fn store_run_stat(
        &mut self,
        run_id: String,
        stat: Value,
        now: std::time::Instant,
    ) {
        let publication = self.board.diff_mut().prepare_run_stat(run_id, stat, now);
        self.apply_cache_publication(publication);
    }

    /// A run's diffstat for the `board.list` poll surface, held for
    /// [`TASK_STAT_TTL`] and then served stale while it refreshes. `None` until
    /// the first refresh lands, and for a terminal run (worktree pruned or
    /// about to be) forever.
    pub(in crate::app) fn run_stat(&mut self, run_id: &str) -> Option<Value> {
        if let Some(refresh) = self.run_stat_refresh(run_id) {
            let computed_at = self
                .board
                .diff()
                .run_stat(run_id)
                .map(|cached| cached.computed_at);
            self.refresh_if_stale(computed_at, TASK_STAT_TTL, refresh);
        }
        self.board
            .diff()
            .run_stat(run_id)
            .map(|cached| cached.value.clone())
    }

    /// The last scan of a project's checkouts, if one has ever landed.
    pub(in crate::app) fn external_scan_of(&self, project_id: &str) -> Option<&ExternalScanCache> {
        self.board.diff().external_scan_cache(project_id)
    }

    /// Scan one project's checkouts here and now, with the app mutex in hand.
    ///
    /// Tests only, and nothing else: every verb that has to decide against the
    /// checkouts that exist — a dispatch, an adoption, an implementation handed
    /// a card — asks for them in the lock-free run phase of a
    /// [`WorktreeLifecycleJob`]. What is left here is the tests' way to settle
    /// the cache before they read an id out of it.
    #[cfg(test)]
    pub(in crate::app) fn scan_external_worktrees_now(
        &mut self,
        project_id: &str,
    ) -> Result<Vec<ExternalWorktree>, String> {
        let excluded = self.bound_worktree_paths();
        let base = self.base_for(project_id)?;
        let worktrees = self.orch_for(project_id)?.worktrees().clone();
        match worktrees.discover(&base, &excluded) {
            Ok(scanned) => {
                self.store_diff_entry(DiffCacheEntry::ExternalScan {
                    project_id: project_id.to_string(),
                    worktrees: scanned.clone(),
                });
                Ok(scanned)
            }
            Err(e) => {
                eprintln!("external_worktrees {project_id}: {e}");
                Err(e.to_string())
            }
        }
    }

    /// Rescan a project's checkouts behind whatever the board is serving: Build
    /// just changed something about this repository that the cached list cannot
    /// be amended for.
    pub(in crate::app) fn rescan_external_worktrees(&mut self, project_id: &str) {
        if let Some(refresh) = self.external_scan_refresh(project_id) {
            self.refresh_now(refresh);
        }
    }

    fn apply_cache_effects(&self, effects: Vec<CacheEffect>) {
        for effect in effects {
            match effect {
                CacheEffect::BoardChanged => self.note_board_changed(),
            }
        }
    }

    fn apply_cache_publication(&mut self, publication: CachePublication) {
        let effects = self.finish_cache_publication(publication);
        self.apply_cache_effects(effects);
    }

    fn finish_cache_publication(&mut self, publication: CachePublication) -> Vec<CacheEffect> {
        let (installed, effects, displaced) = self.install_cache_publication(publication);
        drop(displaced);
        if let InstalledRefresh::RunStatChanged(run_id) = installed {
            self.publish_owner_snapshot_projection(&run_id);
            self.note_entity_settled(&run_id);
        }
        effects
    }

    fn install_cache_publication(
        &mut self,
        publication: CachePublication,
    ) -> (InstalledRefresh, Vec<CacheEffect>, Displaced) {
        match publication {
            CachePublication::Settled {
                effects,
                scan_result,
            } => {
                if scan_result == Some(ScanResult::Material) {
                    self.schedule_attention_prune();
                }
                (
                    InstalledRefresh::Settled(scan_result),
                    effects,
                    Displaced::default(),
                )
            }
            CachePublication::RunStatInserted { run_id, fill } => (
                InstalledRefresh::RunStatInserted { run_id, fill },
                vec![CacheEffect::BoardChanged],
                Displaced::default(),
            ),
            CachePublication::RunStatChanged(pending) => {
                let run_id = pending.run_id().to_owned();
                let displaced = self.board.diff_mut().commit_run_stat(pending);
                (
                    InstalledRefresh::RunStatChanged(run_id),
                    Vec::new(),
                    displaced,
                )
            }
        }
    }
}
