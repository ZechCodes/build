//! Periodic producers replace maintenance formerly triggered by list reads.
use super::AppState;
use crate::app::off_the_workers;
use crate::timing::LoggedAppLock;
use std::sync::{Arc, Mutex};
use std::time::Duration;

impl AppState {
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
                let captured = off_the_workers(move || {
                    let mut app = LoggedAppLock::lock(&state, "snapshot.maintenance.capture");
                    app.revive_parked_projects();
                    app.refresh_workspace_snapshot_observations();
                    app.refresh_board_observations();
                    let reviews = app.capture_snapshot_observations();
                    (
                        Arc::clone(&state),
                        app.capture_project_snapshot_refresh(),
                        app.capture_project_task_refresh(),
                        reviews,
                    )
                })
                .await;
                off_the_workers(move || {
                    let (state, refresh, tasks, reviews) = captured;
                    let rendered = refresh.render();
                    let tasks = tasks.load();
                    let reviews = reviews.load();
                    let mut app = LoggedAppLock::lock(&state, "snapshot.maintenance.install");
                    app.install_snapshot_observations(reviews);
                    app.install_project_task_refresh(tasks);
                    app.install_project_snapshot_refresh(rendered);
                    app.publish_snapshot_projection();
                })
                .await;
            }
        });
    }
}

// The periodic publisher owns the captured delta until final installation.
struct MaintenanceProjection(super::SnapshotDelta);

impl MaintenanceProjection {
    fn assemble(self) -> super::SnapshotDelta {
        self.0
    }
}

impl AppState {
    fn capture_maintenance_projection(&self) -> Option<MaintenanceProjection> {
        if !self.can_publish_snapshot_projection() {
            return None;
        }
        let _ownership = self.begin_snapshot_ownership();
        let previous = self.read_view.load();
        let delta = self.prepare_global_snapshot(
            super::SnapshotDelta::new(self.read_view.next_version()),
            &previous,
        );
        Some(MaintenanceProjection(delta))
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
