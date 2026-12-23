//! Periodic producers replace maintenance formerly triggered by list reads.
use super::incremental::PeriodicProjection;
use super::AppState;
use crate::app::off_the_workers;
use crate::app::runtime::deferred::ClaimedJobs;
use crate::app::AppMutex;
use crate::changes::BoardLists;
use crate::timing::{ClockSample, LoggedAppLock};
use std::sync::Arc;
use std::time::Duration;

mod timings;
use timings::{InstallTimings, PublishTimings};

pub(in crate::app) struct MaintenanceInputs {
    board: crate::app::board::BoardRefresh,
    workspaces: crate::app::workspaces::WorkspaceSnapshotRefresh,
    projects: super::source_publication::PeriodicSources,
    tasks: super::task_observations::ProjectTaskRefresh,
    observations: super::observations::SnapshotObservationRefresh,
    device_isolation: super::device_isolation::DeviceIsolationRefresh,
}

pub(in crate::app) struct MaintenanceResults {
    board: crate::app::board::BoardChanges,
    workspaces: crate::app::workspaces::WorkspaceChanges,
    projects: super::source_publication::LoadedSources,
    tasks: super::task_observations::LoadedProjectTaskRefresh,
    observations: super::observations::RenderedSnapshotObservations,
    device_isolation: super::device_isolation::DeviceIsolationObservation,
}

impl MaintenanceInputs {
    pub(in crate::app) fn load(self) -> MaintenanceResults {
        let workspaces = self.workspaces.load();
        let tasks = self.tasks.with_returning(&workspaces.returned);
        let board = self.board.load();
        let projects = self.projects.render();
        // Return the task reader before loading workspace observations. These
        // reads are independent, so keep rendering out of the interval.
        let tasks = tasks.read();
        let observations = self.observations.load();
        let device_isolation = self.device_isolation.observe();
        MaintenanceResults {
            workspaces,
            board,
            projects,
            tasks: tasks.prepare(),
            observations,
            device_isolation,
        }
    }
}

/// Lifecycle writes and attention stamps can each request immediate publication.
/// During this exclusive edit they share the pass's one off-lock assembly.
struct MaintenanceInstall<'a>(&'a mut AppState);

impl Drop for MaintenanceInstall<'_> {
    fn drop(&mut self) {
        self.0.installing_maintenance = false;
    }
}

impl MaintenanceInstall<'_> {
    fn apply(self, mut results: MaintenanceResults, jobs: &mut ClaimedJobs) {
        self.0.installing_maintenance = true;
        let revived = self
            .0
            .install_workspace_snapshot_refresh(results.workspaces);
        results.tasks.bind_revivals(self.0, &revived);
        self.0.install_snapshot_observations(results.observations);
        self.0.claim_board_refresh(results.board, jobs);
        self.0.install_project_task_refresh(results.tasks);
        results.projects.install(self.0);
        self.0.install_device_isolation(results.device_isolation);
    }
}

impl AppState {
    pub(in crate::app) fn defer_maintenance_notice(&self, lists: BoardLists) -> bool {
        if !self.installing_maintenance {
            return false;
        }
        self.defer_board_notice_until_snapshot(lists);
        true
    }

    pub(in crate::app) fn defer_board_notice_until_snapshot(&self, mut lists: BoardLists) {
        let pending = &self.maintenance_notice;
        if let Some((_, previous)) = pending.get() {
            lists.merge(previous);
        }
        pending.set(Some((self.read_view.next_version(), lists)));
    }

    /// Rejected or superseded projections leave the notice for the next
    /// full capture. Readers must see the new board before being notified.
    pub(super) fn publish_maintenance_notice(&self, receipt: Option<u64>) {
        let pending = &self.maintenance_notice;
        if let Some((revision, lists)) = pending.get() {
            if receipt == Some(revision) {
                pending.set(None);
                self.changes.note_board_lists(lists);
            }
        }
    }

    pub(in crate::app) fn capture_maintenance_inputs(&mut self) -> MaintenanceInputs {
        MaintenanceInputs {
            workspaces: self.capture_workspace_snapshot_refresh(),
            board: self.capture_board_refresh(),
            projects: super::source_publication::PeriodicSources::capture(self),
            tasks: self.capture_project_task_refresh(),
            observations: self.capture_snapshot_observations(),
            device_isolation: self.capture_device_isolation_refresh(),
        }
    }

    #[cfg(test)]
    pub(in crate::app) fn install_maintenance_results(
        &mut self,
        results: MaintenanceResults,
    ) -> Option<PeriodicProjection> {
        let mut jobs = ClaimedJobs::default();
        let (projection, _) = self.timed_install_maintenance_results(results, &mut jobs);
        jobs.dispatch();
        projection
    }

    fn timed_install_maintenance_results(
        &mut self,
        results: MaintenanceResults,
        jobs: &mut ClaimedJobs,
    ) -> (Option<PeriodicProjection>, InstallTimings) {
        let start = ClockSample::now();
        #[cfg(test)]
        let apply = crate::timing::phase_samples::stage("maintenance.apply");
        MaintenanceInstall(self).apply(results, jobs);
        #[cfg(test)]
        drop(apply);
        let applied = ClockSample::now();
        // Registry edits and live bindings commit independently of assembly.
        // Conflicting checkout observations require Device until the accepted
        // projection refreshes admission in publish_scope_observations.
        #[cfg(test)]
        let metadata = crate::timing::phase_samples::stage("maintenance.metadata");
        let _ownership = self.begin_snapshot_ownership();
        self.publish_read_metadata_only();
        #[cfg(test)]
        drop(metadata);
        let published = ClockSample::now();
        #[cfg(test)]
        let _projection = crate::timing::phase_samples::stage("maintenance.projection");
        let captured = self.capture_periodic_projection();
        drop(_ownership);
        (
            captured,
            InstallTimings {
                apply: applied.since(start),
                metadata: published.since(applied),
                projection: ClockSample::now().since(published),
            },
        )
    }

    /// Let integration fixtures exercise the real periodic producer without
    /// waiting a full production interval.
    #[cfg(feature = "testing")]
    pub fn with_snapshot_maintenance_interval_for_test(mut self, interval: Duration) -> Self {
        assert!(!interval.is_zero(), "maintenance needs a positive interval");
        self.snapshot_observations.maintenance_interval = Some(interval);
        self
    }

    /// Answers whether clients now read what this pass observed.
    fn maintenance_tick(state: &AppMutex, sink: impl FnOnce(&str)) -> bool {
        // Capture can retire plan documents. Install updates device-wide
        // registries before the prepared projection replaces the read view.
        let mut app = LoggedAppLock::lock(state, "snapshot.maintenance.capture");
        let inputs = app.capture_maintenance_inputs();
        let capture = app.release();
        let results = inputs.load();
        let mut jobs = ClaimedJobs::default();
        let mut app = LoggedAppLock::lock(state, "snapshot.maintenance.install");
        let (captured, timings) = app.timed_install_maintenance_results(results, &mut jobs);
        let install = app.release();
        jobs.dispatch();
        let (mode, publish) = match captured {
            Some(candidate) => (
                candidate.mode,
                PublishTimings::publish(state, candidate.assemble()),
            ),
            None => ("none", PublishTimings::skipped()),
        };
        let accepted = publish.outcome == "accepted";
        sink(&timings.line(mode, capture, install, publish));
        accepted
    }

    /// Observe isolation again now rather than on the next periodic pass, and
    /// publish it. A pass that loses to another publication is repeated.
    pub(in crate::app) fn republish_isolation(state: &AppMutex) -> Result<(), String> {
        const ATTEMPTS: usize = 3;
        (0..ATTEMPTS)
            .any(|_| Self::maintenance_tick(state, |line| crate::logline::say(line)))
            .then_some(())
            .ok_or_else(|| "this device's settings could not be updated".to_string())
    }

    pub(in crate::app) fn spawn_snapshot_maintenance(state: &Arc<AppMutex>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let period = Duration::from_secs(10);
        #[cfg(feature = "testing")]
        let period = state
            .lock()
            .unwrap()
            .snapshot_observations
            .maintenance_interval
            .unwrap_or(period);
        let state = Arc::downgrade(state);
        runtime.spawn(async move {
            let mut interval = tokio::time::interval(period);
            interval.tick().await;
            loop {
                interval.tick().await;
                let Some(state) = state.upgrade() else {
                    return;
                };
                off_the_workers(move || {
                    Self::maintenance_tick(&state, |line| crate::logline::say(line));
                    crate::app::board::report_diff_refresh_apply_totals();
                })
                .await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn short_tick(state: &AppMutex) -> String {
        // Each sample advances one millisecond even on a loaded host.
        let _clock = crate::timing::TestLockClock::stepping(1);
        let mut message = None;
        AppState::maintenance_tick(state, |line| {
            assert!(state.try_lock().is_ok(), "maintenance logged under guard");
            message = Some(line.to_owned());
        });
        message.expect("a short tick must log")
    }

    #[tokio::test]
    async fn maintenance_install_bounds_one_accepted_tick_despite_slow_producers() {
        let root = tempfile::tempdir().unwrap();
        let mut app = AppState::new_unrooted(root.path().join("wt"), "main", true, "unused");
        app.add_project(
            crate::git_fixture::init_repo_named(root.path(), "repo"),
            "main".into(),
        );
        app.initialize_snapshot_projection();
        app.force_stale_diff_caches = true;
        let state = Arc::new(AppMutex::new(app));
        state.lock().unwrap().self_handle = Some(Arc::downgrade(&state));

        // Current-thread Tokio keeps the dispatched jobs pending until the
        // tick has published. The same clock times every guard acquisition.
        let mut line = String::new();
        let calls = crate::app::snapshot_projection::work_counts::install::measure(|| {
            AppState::maintenance_tick(&state, |text| line = text.to_owned());
        });
        for stage in ["dispatch", "source index", "terminal rows"] {
            assert!(calls.contains(&stage), "missing {stage}: {calls:?}");
        }
        eprintln!("{line}");
        assert!(line.contains("outcome=accepted"), "{line}");
        for phase in ["capture_ms=", "install_ms=", "publish_ms="] {
            let ms: f64 = line
                .split_whitespace()
                .find_map(|field| field.strip_prefix(phase))
                .unwrap()
                .parse()
                .unwrap();
            assert!(ms < 100., "{phase}{ms} exceeded 100 ms: {line}");
        }
    }

    #[test]
    fn app_lock_short_maintenance_ticks_report_mode_outcome_and_phases() {
        let root = tempfile::tempdir().unwrap();
        let mut app = AppState::new_unrooted(root.path(), "main", true, "unused");
        app.initialize_snapshot_projection();
        app.maintenance_notice
            .set(Some((app.read_view.next_version(), BoardLists::PROJECTS)));
        let state = AppMutex::new(app);
        let full = short_tick(&state);
        assert!(full.starts_with("snapshot.maintenance.install apply_ms="));
        assert!(full.contains(" mode=full outcome=accepted"), "{full}");
        let incremental = short_tick(&state);
        assert!(
            incremental.contains(" mode=incremental outcome=accepted"),
            "{incremental}"
        );
        for line in [full, incremental] {
            let fields: std::collections::HashMap<_, _> = line
                .split_whitespace()
                .filter_map(|field| field.split_once('='))
                .collect();
            for phase in [
                "capture",
                "install",
                "apply",
                "metadata",
                "projection",
                "publish",
                "checks",
                "swap",
                "drop",
                "receipts",
            ] {
                let wall = fields[format!("{phase}_ms").as_str()]
                    .parse::<f64>()
                    .unwrap();
                let cpu = fields[format!("{phase}_cpu_ms").as_str()]
                    .parse::<f64>()
                    .unwrap();
                assert!(wall > 0. && wall < 100. && cpu >= 0., "{line}");
            }
        }
        state.lock().unwrap().snapshot_observations.ready = false;
        let skipped = short_tick(&state);
        assert!(skipped.contains(" mode=none outcome=skipped"), "{skipped}");
        assert!(skipped.contains(" publish_ms=0.000"), "{skipped}");
    }

    #[test]
    fn app_lock_rejected_maintenance_charges_cleanup_at_the_actual_boundary() {
        let root = tempfile::tempdir().unwrap();
        let mut app = AppState::new_unrooted(root.path(), "main", true, "unused");
        app.initialize_snapshot_projection();
        let captured = || {
            let _ownership = app.begin_snapshot_ownership();
            app.capture_periodic_projection().unwrap().assemble()
        };
        let stale = captured();
        let ineligible = captured();
        app.publish_owner_snapshot_projection("sibling");
        let winner = app.read_view.load();
        let state = AppMutex::new(app);
        let _clock = crate::timing::TestLockClock::stepping(1);
        let rejected = PublishTimings::publish(&state, stale);
        assert_eq!(rejected.outcome, "rejected");
        assert!(!rejected.checks.wall.is_zero());
        assert!(!rejected.cleanup.wall.is_zero());
        assert!(!rejected.off_lock_drop.wall.is_zero());
        assert!(rejected.swap.wall.is_zero() && rejected.receipts.wall.is_zero());

        state.lock().unwrap().snapshot_observations.ready = false;
        let rejected = PublishTimings::publish(&state, ineligible);
        assert_eq!(rejected.outcome, "rejected");
        assert!(!rejected.checks.wall.is_zero());
        assert!(rejected.cleanup.wall.is_zero());
        assert!(!rejected.off_lock_drop.wall.is_zero());
        assert!(rejected.swap.wall.is_zero() && rejected.receipts.wall.is_zero());
        assert!(Arc::ptr_eq(
            &winner,
            &state.lock().unwrap().read_view.load()
        ));
    }

    #[test]
    fn maintenance_assembles_lists_while_a_sibling_publishes() {
        let root = tempfile::tempdir().unwrap();
        let mut app = AppState::new_unrooted(
            root.path().join("worktrees"),
            "main",
            true,
            "/tmp/maintenance-assembly.sock",
        );
        app.initialize_snapshot_projection();
        let clock = app.frame_clock.clone();
        let samples = clock.capture_phases();
        let state = Arc::new(crate::app::AppMutex::new(app));
        let captured = {
            let timer = clock.frame("other");
            let app = timer.lock(&state);
            let _ownership = app.begin_snapshot_ownership();
            app.capture_periodic_projection().unwrap()
        };
        let app = state.lock().unwrap();
        let worker = std::thread::spawn(move || captured.assemble());
        app.mark_snapshot_owner_pending("next");
        app.publish_owner_snapshot_projection("sibling");
        let accepted = app.read_view.load();
        app.publish_prepared_snapshot_projection(worker.join().unwrap());
        assert!(Arc::ptr_eq(&accepted, &app.read_view.load()));
        let phases = samples.snapshot();
        let held = &phases["other"];
        assert_eq!(held["entered.lock"]["count"], 1);
        assert!(
            held["publication.incremental.board_json"].is_null(),
            "{held}"
        );
        assert!(
            held["publication.incremental.list_json"].is_null(),
            "{held}"
        );
    }
}
