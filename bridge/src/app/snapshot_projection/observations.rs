//! Lifecycle-owned physical, review and task observations.
mod physical;
#[cfg(test)]
mod tests;
mod warmup;

use super::super::board::cache::{DiffCacheEntry, DiffCacheRefresh, DiffRefreshJob};
use super::super::{BoardWarmupTimings, CacheEffect};
use super::workspace_reviews::{RenderedWorkspaceReviewRefresh, WorkspaceReviewRefresh};
use super::*;
use crate::app::runtime::deferred::OffLockJob;
use crate::app::AppMutex;
use crate::timing::LoggedAppLock;
pub(super) use physical::PhysicalVersions;
use physical::{PhysicalInputs, PhysicalObservations};
use std::path::Path;
use std::time::{Duration, Instant};
use warmup::{run_group, MAX_STARTUP_WARMUP_WORKERS};

pub(in crate::app) struct SnapshotObservationRefresh {
    physical: PhysicalInputs,
    reviews: WorkspaceReviewRefresh,
}

pub(in crate::app) struct RenderedSnapshotObservations {
    physical: PhysicalObservations,
    reviews: RenderedWorkspaceReviewRefresh,
}

impl SnapshotObservationRefresh {
    pub(in crate::app) fn load(self) -> RenderedSnapshotObservations {
        RenderedSnapshotObservations {
            physical: self.physical.load(),
            reviews: self.reviews.load(),
        }
    }
}

impl AppState {
    #[cfg(test)]
    pub(in crate::app) fn warm_snapshot_observations_for_test(&mut self) {
        let reviews = self.refresh_snapshot_observations().load();
        self.install_workspace_review_refresh(reviews);
        self.snapshot_observations.ready = true;
    }

    pub(super) fn warm_snapshot_board_observations(
        &mut self,
        startup: bool,
    ) -> Option<BoardWarmupTimings> {
        #[cfg(test)]
        use crate::workspace::warm_work_counts::{self as work, Phase};
        #[cfg(test)]
        let _warm_phase = work::phase(Phase::Construction);
        let capture_started = startup.then(Instant::now);
        let jobs = self.capture_snapshot_board_warmup();
        let capture = capture_started.map(|started| started.elapsed());

        #[cfg(test)]
        let _pass = work::phase(Phase::ComputeStore);
        if let Some(capture) = capture {
            return Some(self.warm_startup_board(&jobs, capture));
        }
        for job in jobs {
            #[cfg(test)]
            work::job();
            if let Some(entry) = job.compute(None) {
                self.store_diff_entry(entry);
            }
        }
        None
    }

    fn warm_startup_board(
        &mut self,
        jobs: &[DiffCacheRefresh],
        capture: Duration,
    ) -> BoardWarmupTimings {
        let workers = std::thread::available_parallelism()
            .map_or(1, usize::from)
            .min(MAX_STARTUP_WARMUP_WORKERS);
        let mut timings = BoardWarmupTimings {
            capture,
            ..Default::default()
        };
        let mut board_changed = false;

        // Capture orders run stats, external scans, then workspace summaries.
        // Finish each group before the next: external scans can update base refs.
        for group in jobs
            .chunk_by(|left, right| std::mem::discriminant(left) == std::mem::discriminant(right))
        {
            let (sample, workers) = match &group[0] {
                DiffCacheRefresh::RunStat { .. } => (&mut timings.run_stat, workers),
                DiffCacheRefresh::ExternalScan { .. } => (&mut timings.external_scan, 1),
                DiffCacheRefresh::WorkspaceSummary { .. } => (
                    &mut timings.workspace_summary,
                    workers.min(crate::app::board::BOARD_GIT_WORKERS),
                ),
            };
            *sample = run_group(
                group,
                workers,
                |job| job.compute(None),
                |entry| {
                    #[cfg(test)]
                    crate::workspace::warm_work_counts::job();
                    if let Some(entry) = entry {
                        let started = Instant::now();
                        board_changed |= self.install_startup_board_entry(entry);
                        timings.install += started.elapsed();
                    }
                },
            );
        }
        if board_changed {
            // One notice sees every entry in this pass. Clients and watcher
            // reconciliation start after shared() publishes the first board.
            let started = Instant::now();
            self.note_board_lists_while_reconciling(crate::changes::BoardLists::default());
            timings.install += started.elapsed();
        }
        timings
    }

    pub(in crate::app) fn capture_snapshot_board_warmup(&mut self) -> Vec<DiffCacheRefresh> {
        #[cfg(test)]
        use crate::workspace::warm_work_counts::{self as work, Phase};
        let run_ids = self.runs.keys().cloned().collect::<Vec<_>>();
        let project_ids = self
            .projects
            .iter()
            .filter(|project| project.is_git)
            .map(|project| project.id.clone())
            .collect::<Vec<_>>();
        let mut jobs = run_ids
            .iter()
            .filter(|id| self.board.diff().run_stat(id).is_none())
            .filter_map(|id| self.run_stat_refresh(id))
            .collect::<Vec<_>>();
        jobs.extend(
            project_ids
                .iter()
                .filter(|id| self.board.diff().external_scan(id).settled_at.is_none())
                .filter_map(|id| self.external_scan_refresh(id)),
        );
        #[cfg(test)]
        work::set_phase(Phase::Membership);
        let memberships = self
            .workspaces
            .list(None)
            .into_iter()
            .map(|workspace| {
                (
                    workspace.id.clone(),
                    workspace
                        .directories
                        .iter()
                        .filter(|directory| directory.is_git)
                        .map(|directory| directory.path.clone())
                        .collect::<Vec<_>>(),
                )
            })
            .collect::<Vec<_>>();
        self.sync_workspace_summaries(&memberships);
        #[cfg(test)]
        work::set_phase(Phase::SummaryConstruction);
        jobs.extend(
            memberships
                .into_iter()
                .filter(|(id, repositories)| {
                    self.workspace_may_refresh_summary(id)
                        && self.workspace_summary_of(id, repositories).is_none()
                })
                .map(|(id, repositories)| self.workspace_summary_refresh(&id, repositories)),
        );
        jobs
    }

    pub(super) fn finish_retry_board_warmup(state: &AppMutex, jobs: Vec<DiffRefreshJob>) {
        let mut entries = Vec::with_capacity(jobs.len());
        run_group(
            &jobs,
            1,
            |job| job.refresh.compute(job.observer.as_ref()),
            |entry| entries.push(entry),
        );
        let mut app = LoggedAppLock::lock(state, "snapshot.startup_retry.install_diffs");
        for (mut job, entry) in jobs.into_iter().zip(entries) {
            app.publish_diff_refresh(job.claim(), entry);
        }
    }

    fn install_startup_board_entry(&mut self, entry: DiffCacheEntry) -> bool {
        let mut board_changed = false;
        for effect in self.install_diff_entry(entry) {
            match effect {
                CacheEffect::BoardChanged => {
                    // A failed reconciliation stays dirty and the next entry can retry it.
                    self.settle_device_lifecycle();
                    board_changed = true;
                }
            }
        }
        board_changed
    }

    /// Startup owns the state exclusively. Keep the initial physical warmup
    /// separate from loading review SQL, as in the periodic producer.
    pub(in crate::app) fn refresh_snapshot_observations(&mut self) -> WorkspaceReviewRefresh {
        let capture = self.capture_snapshot_observations();
        self.install_physical_observations(capture.physical.load());
        capture.reviews
    }

    pub(in crate::app) fn capture_snapshot_observations(&mut self) -> SnapshotObservationRefresh {
        let plan_docs = self.capture_plan_doc_owners();
        let workspaces = self
            .workspaces
            .list(None)
            .into_iter()
            .map(|workspace| workspace.id.clone())
            .collect();
        SnapshotObservationRefresh {
            physical: self.capture_physical_observations(),
            reviews: WorkspaceReviewRefresh::new(
                self.workspace_review_reader(),
                workspaces,
                plan_docs,
            ),
        }
    }

    pub(in crate::app) fn install_snapshot_observations(
        &mut self,
        refresh: RenderedSnapshotObservations,
    ) {
        self.install_physical_observations(refresh.physical);
        self.install_workspace_review_refresh(refresh.reviews);
    }

    pub(in crate::app) fn refresh_workspace_snapshot_observation(&mut self, id: &str) {
        let Some(workspace) = self.workspaces.get(id).cloned() else {
            self.snapshot_observations.workspace_reviews.remove(id);
            return;
        };
        let paths = std::iter::once(workspace.root.clone())
            .chain(
                workspace
                    .directories
                    .iter()
                    .map(|directory| directory.path.clone()),
            )
            .collect::<Vec<_>>();
        for path in paths {
            self.observe_snapshot_path(path);
        }
        self.workspaces.observation_changes().mark(id);
    }
    fn observe_snapshot_path(&mut self, path: PathBuf) {
        let version = self.read_view.next_version();
        let canonical = Self::canonical_root(&path);
        for observed in [path.clone(), path.join(".git")] {
            self.snapshot_observations
                .physical_versions
                .paths
                .insert(observed.clone(), version);
            if observed.exists() {
                self.snapshot_observations.existing_paths.insert(observed);
            } else {
                self.snapshot_observations.existing_paths.remove(&observed);
            }
        }
        self.snapshot_observations.paths.insert(path, canonical);
    }
    pub(in crate::app) fn refresh_owner_snapshot_observations(&mut self, owner: &str) {
        self.refresh_owner_plan_docs(owner);
        self.mark_observation_owner_changed(owner);
        if let Some(active) = self.runs.get(owner) {
            self.store_snapshot_branch(
                owner,
                active.worktree.branch(),
                self.read_view.next_version(),
            );
        }
        let path = self
            .plans
            .get(owner)
            .and_then(|plan| plan.workspace.as_ref())
            .map(|workspace| workspace.checkout.clone())
            .or_else(|| self.runs.get(owner).map(|run| run.worktree.path.clone()));
        if let Some(path) = path {
            self.observe_snapshot_path(path);
        }
        if self
            .runs
            .get(owner)
            .is_some_and(|run| run.pinned_agent_id.is_some())
        {
            if let Some(scratch) = self.project_snapshot_scratch_path(owner) {
                self.observe_snapshot_path(scratch);
            }
        }
    }
    pub(in crate::app) fn snapshot_run_branch(
        &self,
        owner: &str,
        worktree: &crate::worktree::Worktree,
    ) -> String {
        if !self.snapshot_observations.ready {
            return worktree.branch();
        }
        self.observed_run_branch(owner, worktree)
    }

    /// Pure producer input, including callers constructing the initial context.
    pub(in crate::app) fn observed_run_branch(
        &self,
        owner: &str,
        worktree: &crate::worktree::Worktree,
    ) -> String {
        self.snapshot_observations
            .branches
            .get(owner)
            .cloned()
            .unwrap_or_else(|| worktree.recorded_branch.clone())
    }
    pub(in crate::app) fn record_snapshot_run_branch(&mut self, owner: &str, branch: String) {
        self.mark_observation_owner_changed(owner);
        self.store_snapshot_branch(owner, branch, self.read_view.next_version());
    }

    /// Successful repair supersedes the missing-path probe from this tick and
    /// any older pass. The write already proved existence, so no new probe is needed.
    pub(in crate::app) fn record_repaired_scratch(&mut self, owner: &str, path: PathBuf) {
        self.snapshot_observations
            .physical_versions
            .paths
            .insert(path.clone(), self.read_view.next_version());
        self.snapshot_observations.existing_paths.insert(path);
        self.mark_observation_owner_changed(owner);
        self.mark_snapshot_owner_pending(owner);
    }

    pub(in crate::app) fn snapshot_path_exists(&self, path: &Path) -> bool {
        if self.snapshot_observations.ready {
            self.snapshot_observations.existing_paths.contains(path)
        } else {
            path.exists()
        }
    }
    pub(in crate::app) fn snapshot_root(&self, path: &Path) -> PathBuf {
        #[cfg(test)]
        crate::workspace::read_work_counts::observed_root();
        if !self.snapshot_observations.ready {
            return Self::canonical_root(path);
        }
        self.snapshot_observations
            .paths
            .get(path)
            .cloned()
            .unwrap_or_else(|| path.to_owned())
    }
    /// A notification consumes the last path observation, even before the
    /// initial projection is ready. It must never fall back to a disk probe.
    pub(in crate::app) fn cached_snapshot_root(&self, path: &Path) -> PathBuf {
        self.snapshot_observations
            .paths
            .get(path)
            .cloned()
            .unwrap_or_else(|| path.to_owned())
    }

    /// Install the physical scope resolved off-lock after its in-memory
    /// identity has been revalidated by the terminal commit guard.
    pub(in crate::app) fn record_snapshot_root_observation(
        &mut self,
        path: &Path,
        canonical: &Path,
    ) {
        self.snapshot_observations
            .physical_versions
            .paths
            .insert(path.to_owned(), self.read_view.next_version());
        self.snapshot_observations
            .paths
            .insert(path.to_owned(), canonical.to_owned());
    }

    pub(in crate::app) fn observed_same_path(&self, left: &Path, right: &Path) -> bool {
        if !self.snapshot_observations.ready {
            return crate::app::workspaces::same_path(left, right);
        }
        #[cfg(test)]
        crate::app::workspaces::record_path_comparison();
        self.snapshot_root(left) == self.snapshot_root(right)
    }
    fn snapshot_paths(&self) -> BTreeSet<PathBuf> {
        self.plans
            .values()
            .filter_map(|plan| {
                plan.workspace
                    .as_ref()
                    .map(|workspace| workspace.checkout.clone())
            })
            .chain(self.runs.values().map(|run| run.worktree.path.clone()))
            .chain(self.projects.iter().flat_map(|project| {
                std::iter::once(project.repo_path.clone())
                    .chain(project.sources.iter().map(|source| source.path.clone()))
            }))
            .chain(
                self.workspaces
                    .list(None)
                    .into_iter()
                    .flat_map(|workspace| {
                        std::iter::once(workspace.root.clone()).chain(
                            workspace
                                .directories
                                .iter()
                                .map(|directory| directory.path.clone()),
                        )
                    }),
            )
            .chain(self.project_snapshot_scratch_paths())
            .chain(self.session_registry.agent_tab_roots())
            .collect()
    }
}
