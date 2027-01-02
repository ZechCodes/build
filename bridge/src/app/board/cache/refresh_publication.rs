//! Publish installed refills and summaries from owned inputs.
use super::*;
use crate::app::read_view::{DeltaStep, ReadView, SnapshotDelta};
use crate::app::runtime::deferred::BoardNoticePhase;
use crate::workspace::WorkspaceRows;
use std::path::PathBuf;

#[cfg(test)]
thread_local! {
    pub(in crate::app) static BOARD_REFRESH_ASSEMBLY_GATE: std::cell::RefCell<Option<crate::app::OffLockGate>> =
        const { std::cell::RefCell::new(None) };
}

pub(super) enum BoardRefresh {
    Refill {
        run_id: String,
        changed_at: Instant,
    },
    Summary {
        id: String,
        repositories: Vec<PathBuf>,
        revision: u64,
    },
}

pub(super) struct CapturedBoardRefresh {
    target: BoardRefresh,
    projection: BoardProjection,
}

struct BoardProjection {
    inputs: PeriodicProjection,
    fence: BoardProjectionFence,
}

struct BoardProjectionFence {
    stat_versions: Vec<(String, Option<Instant>)>,
    summaries: imbl::OrdMap<String, u64>,
    external: Arc<()>,
    workspaces: WorkspaceRows,
    paths: imbl::OrdMap<PathBuf, PathBuf>,
    pending_owners: u64,
    maintenance_install: u64,
    task_observations: Vec<(String, u64)>,
    notice: Option<(u64, BoardLists)>,
}

impl BoardRefresh {
    pub(super) fn capture_refill(
        app: &AppState,
        run_id: &str,
        timing: &mut BoardNoticeTiming,
    ) -> Option<CapturedBoardRefresh> {
        timing.board_calls += 1;
        let mut reconciled = false;
        timing.measure(BoardNoticePhase::RegistryReconcile, || {
            app.settle_device_lifecycle_observed(|| reconciled = true);
        });
        timing.registry_runs += usize::from(reconciled);
        let changed_at = app.board.diff().run_stat_changed_at(run_id)?;
        let target = Self::Refill {
            run_id: run_id.into(),
            changed_at,
        };
        let projection =
            timing.measure(BoardNoticePhase::SnapshotPrepare, || target.capture(app))?;
        timing.snapshot_runs += 1;
        timing.full_snapshot_runs += usize::from(projection.inputs.mode == "full");
        Some(CapturedBoardRefresh { target, projection })
    }

    pub(super) fn capture_summary(
        app: &AppState,
        (id, repositories): (String, Vec<PathBuf>),
        timing: &mut SummaryApplyTiming,
    ) -> Option<CapturedBoardRefresh> {
        timing.measure(SummaryApplyPhase::LifecycleSettlement, || {
            app.settle_device_lifecycle();
        });
        let revision = *app.board.diff().workspace_summary_revisions().get(&id)?;
        let target = Self::Summary {
            id,
            repositories,
            revision,
        };
        let projection = timing.measure(SummaryApplyPhase::MetadataPublication, || {
            target.capture(app)
        })?;
        Some(CapturedBoardRefresh { target, projection })
    }

    fn capture(&self, app: &AppState) -> Option<BoardProjection> {
        let _ownership = app.begin_snapshot_ownership();
        let inputs = app.capture_periodic_projection_for_refill(self.refill())?;
        let cache = app.board.diff();
        let fence = BoardProjectionFence {
            stat_versions: app
                .runs
                .keys()
                .map(|id| (id.clone(), cache.run_stat_changed_at(id)))
                .collect(),
            summaries: cache.workspace_summary_revisions().clone(),
            external: Arc::clone(cache.external_inputs()),
            workspaces: app.workspaces.snapshot_rows(),
            paths: app.snapshot_ownership_paths().clone(),
            pending_owners: app.snapshot_observations.pending_owners.revision(),
            maintenance_install: app.snapshot_observations.maintenance_install_revision,
            task_observations: app.snapshot_task_observation_versions(),
            notice: app.maintenance_notice.get(),
        };
        Some(BoardProjection { inputs, fence })
    }

    fn refill(&self) -> Option<&str> {
        match self {
            Self::Refill { run_id, .. } => Some(run_id),
            Self::Summary { .. } => None,
        }
    }

    fn current(&self, app: &AppState) -> bool {
        let cache = app.board.diff();
        match self {
            Self::Refill { run_id, changed_at } => {
                cache.run_stat_changed_at(run_id) == Some(*changed_at)
                    && app.runs.contains_key(run_id)
            }
            Self::Summary {
                id,
                repositories,
                revision,
            } => {
                cache.workspace_summary_revisions().get(id) == Some(revision)
                    && app.workspaces.get(id).is_some_and(|workspace| {
                        workspace
                            .directories
                            .iter()
                            .filter(|directory| directory.is_git)
                            .map(|directory| &directory.path)
                            .eq(repositories)
                    })
            }
        }
    }

    fn announce(&self, app: &AppState, accepted: bool) {
        if accepted {
            app.changes.note_board_lists(BoardLists::default());
        } else {
            app.defer_board_notice_until_snapshot(BoardLists::default());
        }
        if self.refill().is_some() {
            app.watchers.board_moved(app.worktree_roots());
        }
    }
}

impl CapturedBoardRefresh {
    pub(super) fn publish(self, state: &AppMutex, label: &'static str) {
        let Self {
            target,
            mut projection,
        } = self;
        #[cfg(test)]
        let assembly_gate = BOARD_REFRESH_ASSEMBLY_GATE.with(|gate| gate.take());
        for attempt in 1..=RUN_STAT_PROJECTION_ATTEMPTS {
            #[cfg(test)]
            if attempt == 1 {
                if let Some(gate) = &assembly_gate {
                    gate.arrive();
                }
            }
            let BoardProjection { inputs, fence } = projection;
            let delta = inputs.assemble();
            let mut retired = Vec::with_capacity(2);
            let suffix = std::cell::Cell::new(None);
            let app = LoggedAppLock::lock_job_with_suffix(
                state,
                DiffRefreshJob::APPLY_LABEL,
                label,
                "apply",
                || ApplySuffix(suffix.get()),
            );
            let (outcome, retry) = target.settle(
                &app,
                &fence,
                &delta,
                &mut retired,
                attempt < RUN_STAT_PROJECTION_ATTEMPTS,
            );
            app.release_then(|elapsed| {
                suffix.set(Some(
                    ApplyLabels::publish(label, outcome).record(elapsed, 0),
                ));
                drop((retired, delta));
            });
            let Some(next) = retry else { return };
            projection = next;
        }
    }
}

impl BoardRefresh {
    fn settle(
        &self,
        app: &AppState,
        fence: &BoardProjectionFence,
        delta: &SnapshotDelta,
        retired: &mut Vec<Arc<ReadView>>,
        retry: bool,
    ) -> (PublishOutcome, Option<BoardProjection>) {
        if !self.current(app) {
            return (PublishOutcome::Superseded, None);
        }
        if !app.can_publish_snapshot_projection() {
            self.announce(app, false);
            return (PublishOutcome::Deferred, None);
        }
        if fence.current(app)
            && app.publish_projection_observed(delta, |step| {
                if let DeltaStep::Retire(view) = step {
                    retired.push(view);
                }
            })
        {
            app.publish_read_metadata_only();
            self.announce(app, true);
            return (PublishOutcome::Published, None);
        }
        if retry {
            if let Some(next) = self.capture(app) {
                return (PublishOutcome::Retry, Some(next));
            }
            self.announce(app, false);
            return (PublishOutcome::Deferred, None);
        }
        let published =
            app.publish_read_metadata_observed(&mut BoardNoticeTiming::default(), self.refill());
        self.announce(app, published);
        (PublishOutcome::SyncFallback, None)
    }
}

impl BoardProjectionFence {
    fn current(&self, app: &AppState) -> bool {
        let cache = app.board.diff();
        stat_versions_current(app, &self.stat_versions)
            && self.summaries.ptr_eq(cache.workspace_summary_revisions())
            && Arc::ptr_eq(&self.external, cache.external_inputs())
            && self.workspaces.ptr_eq(&app.workspaces.snapshot_rows())
            && self.paths.ptr_eq(app.snapshot_ownership_paths())
            && self.pending_owners == app.snapshot_observations.pending_owners.revision()
            && self.maintenance_install == app.snapshot_observations.maintenance_install_revision
            && self.task_observations == app.snapshot_task_observation_versions()
            && self.notice == app.maintenance_notice.get()
    }
}
