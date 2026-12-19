//! Detect and report stalled tasks without a connected client. The policy
//! reads durable tracker facts and live agent state; ordinary task projections
//! publish the committed result.

mod policy;
mod report;
pub(super) use report::idle_duration;

use crate::app::scopes::{ActiveReservation, Reservation};
use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::store::{Store, TaskStallFact};
use crate::timing::FrameTimer;
use std::sync::Arc;
use std::time::Duration;

const SWEEP_INTERVAL: Duration = Duration::from_secs(60);

pub struct TaskStallService(tokio::task::JoinHandle<()>);

impl Drop for TaskStallService {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl AppState {
    pub async fn spawn_task_stall_service(
        state: Arc<AppMutex>,
        startup_resume: tokio::task::JoinHandle<()>,
    ) -> Option<TaskStallService> {
        let weak = Arc::downgrade(&state);
        let (store, wake) = off_the_workers(move || {
            let app = state.lock().unwrap();
            (app.store.clone(), Arc::clone(&app.stall_sweep_wakeup))
        })
        .await;
        let store = store?;
        Some(TaskStallService(tokio::spawn(async move {
            // The saved restart roster owns pending wakes until startup
            // queues them. Afterward the ordinary delivery queue owns them.
            let _ = startup_resume.await;
            loop {
                let Some(state) = weak.upgrade() else {
                    return;
                };
                let store = store.clone();
                off_the_workers(move || sweep(&state, &store, clock_ms())).await;
                tokio::select! {
                    _ = tokio::time::sleep(SWEEP_INTERVAL) => {}
                    _ = wake.notified() => {}
                }
            }
        })))
    }

    pub(in crate::app) fn nudge_stall_sweep(&self) {
        self.stall_sweep_wakeup.notify_one();
    }

    #[cfg(test)]
    pub(in crate::app) fn sweep_task_stalls_at(state: &Arc<AppMutex>, now_ms: i64) {
        let store = state
            .lock()
            .unwrap()
            .store
            .clone()
            .expect("stall test store");
        sweep(state, &store, now_ms);
    }

    fn publish_stall_changes(&self, project_id: &str, changes: &[crate::store::TaskStallChange]) {
        if changes.is_empty() {
            return;
        }
        if self.snapshot_projection_initialized() {
            if let Err(error) = self.refresh_project_snapshot_task_observations(project_id) {
                eprintln!("stalled task observation {project_id}: {error}");
            }
            self.publish_task_snapshot_projection();
        }
        let ids: Vec<_> = changes
            .iter()
            .map(|change| change.task_id.clone())
            .collect();
        self.changes.note_tasks(project_id, &ids);
    }
}

fn sweep(state: &Arc<AppMutex>, store: &Store, now_ms: i64) {
    let (projects, clock) = {
        let app = state.lock().unwrap();
        let projects: Vec<_> = app
            .projects
            .iter()
            .filter(|project| project.archived_at.is_none())
            .map(|project| (project.id.clone(), project.project_key.clone()))
            .collect();
        (projects, Arc::clone(&app.frame_clock))
    };
    for (id, key) in projects {
        if let Err(error) = sweep_project(
            state,
            store,
            &clock.frame("tasks.stall_sweep.settle"),
            &id,
            &key,
            now_ms,
        ) {
            eprintln!("stalled task sweep for project {id}: {error}");
        }
    }
    DeliveryRunner::drain(state, &clock.frame("tasks.stall_sweep"));
}

fn sweep_project(
    state: &Arc<AppMutex>,
    store: &Store,
    timer: &FrameTimer,
    project_id: &str,
    project_key: &str,
    now_ms: i64,
) -> Result<(), String> {
    let facts = store
        .task_stall_facts(project_key)
        .map_err(|error| error.to_string())?;
    if facts.is_empty() {
        return Ok(());
    }
    settle_task_stall_project(state, timer, store, project_id, project_key, &facts, now_ms)
}

fn settle_task_stall_project(
    state: &AppMutex,
    timer: &FrameTimer,
    store: &Store,
    project_id: &str,
    project_key: &str,
    facts: &[TaskStallFact],
    now_ms: i64,
) -> Result<(), String> {
    let app = timer.lock(state);
    let Some(project) = app
        .projects
        .get(project_id)
        .filter(|project| project.archived_at.is_none() && project.project_key == project_key)
    else {
        return Ok(());
    };
    let coordinator = app
        .project_snapshot_conversation_run(project_id)
        .and_then(|owner| app.project_pin(&owner).map(str::to_owned));
    let ids = facts
        .iter()
        .filter_map(|fact| policy::assignee_id(fact, coordinator.as_deref()))
        .map(str::to_owned)
        .collect();
    let agents = app.stall_agent_activity(&ids);
    let decision = policy::decide(
        facts,
        &agents,
        coordinator.as_deref(),
        &project.task_stall_thresholds,
        now_ms,
    );
    let day = (!decision.deepest.is_empty())
        .then(|| app.reclaim_policy_now().digest.due_day(now_ms))
        .flatten();
    let active = ActiveReservation::enter(Reservation::from(app));
    let at = crate::store::now_rfc3339();
    let report = if decision.deepest.is_empty() {
        None
    } else {
        let receipt = store
            .load_task_stall_reports(project_key)
            .map_err(|error| error.to_string())?;
        report::prepare_report(
            facts,
            &decision,
            (&agents, coordinator.as_deref()),
            receipt,
            &at,
            day,
        )
    };
    if decision.changes.is_empty() && report.is_none() {
        return Ok(());
    }
    let applied = store
        .apply_task_stall_sweep(project_key, facts, &decision.changes, &at)
        .map_err(|error| error.to_string())?;
    let mut app = timer.lock_reserved(state, active.leave());
    if !applied {
        app.nudge_stall_sweep();
        return Ok(());
    }
    app.publish_stall_changes(project_id, &decision.changes);
    if let Some(report) = report {
        app.deliver_stall_report(project_id, project_key, report, &at)?;
    }
    Ok(())
}

fn clock_ms() -> i64 {
    i64::try_from(crate::agent::now_ms()).unwrap_or(i64::MAX)
}
