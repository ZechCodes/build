//! A failed warm-up is retried on shared state using owned observations.
use super::source_publication::PeriodicSources;
use super::AppState;
use crate::app::checkout_counts::Reuse;
use crate::app::AppMutex;
use crate::timing::LoggedAppLock;

impl AppState {
    pub(in crate::app) fn retry_snapshot_projection(state: &AppMutex) {
        let retry = LoggedAppLock::lock_device_read(state, "snapshot.startup_retry.gate")
            .snapshot_observations
            .startup_retry
            .clone();
        // Only handler construction waits here. No app reservation spans the
        // wait or the probes below.
        let _retry = retry.lock().unwrap();
        let (cli, parked) = {
            let app = LoggedAppLock::lock(state, "snapshot.startup_retry.lifecycle");
            if app.snapshot_projection_initialized() {
                return;
            }
            if let Err(error) = app.initialize_device_lifecycle() {
                eprintln!("device sync startup: {error}");
                return;
            }
            (app.cli_readings.clone(), app.projects.parked().to_vec())
        };
        cli.warm();
        let returned = Self::probe_parked_projects(parked);
        let workspaces = {
            let mut app = LoggedAppLock::lock(state, "snapshot.startup_retry.capture_workspaces");
            app.revive_observed_projects(returned);
            app.capture_workspace_snapshot_refresh()
        };
        let workspaces = workspaces.load();
        let jobs = {
            let mut app = LoggedAppLock::lock(state, "snapshot.startup_retry.capture_diffs");
            app.install_workspace_snapshot_refresh(workspaces);
            app.capture_snapshot_board_warmup()
                .into_iter()
                .filter_map(|refresh| app.claim_diff_refresh(refresh, Reuse::Never))
                .collect()
        };
        Self::finish_retry_board_warmup(state, jobs);
        Self::publish_snapshot_startup_retry(state);
    }

    fn publish_snapshot_startup_retry(state: &AppMutex) {
        let (sources, observations, isolation) = {
            let mut app = LoggedAppLock::lock(state, "snapshot.startup_retry.capture_observations");
            (
                PeriodicSources::capture(&app),
                app.capture_snapshot_observations(),
                app.capture_device_isolation_refresh(),
            )
        };
        let sources = sources.render();
        let observations = observations.load();
        let isolation = isolation.observe();
        let mut app = LoggedAppLock::lock(state, "snapshot.startup_retry.publish");
        sources.install(&app);
        app.install_snapshot_observations(observations);
        app.install_device_isolation(isolation);
        let checkouts = app.cached_external_worktrees_json();
        app.observe_conversationless_rows(&checkouts.rows);
        app.reconcile_crossed_dismissal_lines();
        app.finish_snapshot_startup(|_, _| {});
    }
}
