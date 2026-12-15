//! Periodic producers replace maintenance formerly triggered by list reads.
use super::AppState;
use crate::app::off_the_workers;
use crate::timing::LoggedAppLock;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub(in crate::app) struct MaintenanceInputs {
    board: crate::app::board::BoardRefresh,
    workspaces: crate::app::workspaces::WorkspaceSnapshotRefresh,
    projects: super::ProjectSnapshotRefresh,
    tasks: super::task_observations::ProjectTaskRefresh,
    observations: super::observations::SnapshotObservationRefresh,
}

pub(in crate::app) struct MaintenanceResults {
    board: crate::app::board::BoardChanges,
    workspaces: crate::app::workspaces::WorkspaceChanges,
    projects: super::RenderedProjectSnapshotRefresh,
    tasks: super::task_observations::LoadedProjectTaskRefresh,
    observations: super::observations::RenderedSnapshotObservations,
}

impl MaintenanceInputs {
    pub(in crate::app) fn load(self) -> MaintenanceResults {
        let workspaces = self.workspaces.load();
        let tasks = self.tasks.with_returning(&workspaces.returned);
        MaintenanceResults {
            workspaces,
            board: self.board.load(),
            projects: self.projects.render(),
            tasks: tasks.load(),
            observations: self.observations.load(),
        }
    }
}

impl AppState {
    pub(in crate::app) fn capture_maintenance_inputs(&mut self) -> MaintenanceInputs {
        MaintenanceInputs {
            workspaces: self.capture_workspace_snapshot_refresh(),
            board: self.capture_board_refresh(),
            projects: self.capture_project_snapshot_refresh(),
            tasks: self.capture_project_task_refresh(),
            observations: self.capture_snapshot_observations(),
        }
    }

    pub(in crate::app) fn install_maintenance_results(
        &mut self,
        mut results: MaintenanceResults,
    ) -> Option<MaintenanceProjection> {
        let revived = self.install_workspace_snapshot_refresh(results.workspaces);
        results.tasks.bind_revivals(self, &revived);
        self.install_snapshot_observations(results.observations);
        self.install_board_refresh(results.board);
        self.install_project_task_refresh(results.tasks);
        self.install_project_snapshot_refresh(results.projects);
        // Alias and live binding changes need a fresh admission overlay even
        // on ticks where no workspace manifest required a write.
        let _ownership = self.begin_snapshot_ownership();
        self.publish_read_metadata_only();
        self.capture_maintenance_projection()
    }

    /// Let integration fixtures exercise the real periodic producer without
    /// waiting a full production interval.
    #[cfg(feature = "testing")]
    pub fn with_snapshot_maintenance_interval_for_test(mut self, interval: Duration) -> Self {
        assert!(!interval.is_zero(), "maintenance needs a positive interval");
        self.snapshot_observations.maintenance_interval = Some(interval);
        self
    }

    pub(in crate::app) fn spawn_snapshot_maintenance(state: &Arc<Mutex<Self>>) {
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
                    let inputs = LoggedAppLock::lock(&state, "snapshot.maintenance.capture")
                        .capture_maintenance_inputs();
                    let results = inputs.load();
                    let captured = {
                        let mut app = LoggedAppLock::lock(&state, "snapshot.maintenance.install");
                        app.install_maintenance_results(results)
                    };
                    if let Some(captured) = captured {
                        let delta = captured.assemble();
                        let app = LoggedAppLock::lock(&state, "snapshot.maintenance.publish");
                        if app.can_publish_snapshot_projection() {
                            app.publish_prepared_snapshot_projection(delta);
                        }
                    }
                })
                .await;
            }
        });
    }
}

/// Keep the exact shared base through comparison and aggregate assembly.
/// The installer checks it again inside the publication CAS loop.
pub(in crate::app) struct MaintenanceProjection {
    base: Arc<super::ReadView>,
    delta: super::SnapshotDelta,
    projection: super::incremental::FullProjection,
}

impl MaintenanceProjection {
    pub(in crate::app) fn assemble(self) -> super::SnapshotDelta {
        self.projection.assemble(self.delta, &self.base)
    }
}

impl AppState {
    pub(in crate::app) fn capture_maintenance_projection(&self) -> Option<MaintenanceProjection> {
        if !self.can_publish_snapshot_projection() {
            return None;
        }
        let receipts = self.snapshot_observations.pending_owners.snapshot();
        let _ownership = self.begin_snapshot_ownership();
        let base = self.read_view.load();
        let delta = super::SnapshotDelta::new(self.read_view.next_version());
        let (delta, projection) = {
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("publication.global");
            self.capture_full_projection(delta, &base)
        };
        let delta = self.prepare_workspace_snapshot_details(delta, &base, None);
        let owners = receipts.iter().map(|(key, _)| key.clone()).collect();
        let delta = self.prepare_snapshot_owner_rows(delta, &base, &owners, false);
        Some(MaintenanceProjection {
            base,
            delta: delta.with_owner_receipts(receipts),
            projection,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let state = Arc::new(Mutex::new(app));
        let captured = {
            let timer = clock.frame("other");
            let app = timer.lock(&state);
            app.capture_maintenance_projection().unwrap()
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
