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
                    let reviews = app.refresh_snapshot_observations();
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
                    app.install_workspace_review_refresh(reviews);
                    app.install_project_task_refresh(tasks);
                    app.install_project_snapshot_refresh(rendered);
                    app.publish_snapshot_projection();
                })
                .await;
            }
        });
    }
}
