//! Detect and report stalled tasks without a connected client. The policy
//! reads durable tracker facts and live agent state; ordinary task projections
//! publish the committed result.

mod policy;
mod report;
pub(super) use report::idle_duration;

use crate::app::runtime::agents::scoped::drain::discover;
use crate::app::scopes::{ActiveReservation, OwnerChain, Reservation, ScopeLevel, ScopeSet};
use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::store::{Store, TaskStallFact};
use crate::timing::{FrameTimer, LoggedAppLock};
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
        let wake = state.signals().stall_sweep_wakeup();
        let store = off_the_workers(move || {
            LoggedAppLock::lock_device_read(&state, "tasks.stall_sweep.start")
                .store
                .clone()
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
        self.device_signals.nudge_stall_sweep();
    }

    #[cfg(test)]
    pub(in crate::app) fn sweep_task_stalls_at(state: &Arc<AppMutex>, now_ms: i64) {
        let store = LoggedAppLock::lock_device_read(state, "tasks.stall_sweep.test")
            .store
            .clone()
            .expect("stall test store");
        sweep(state, &store, now_ms);
    }

    #[cfg(test)]
    pub(in crate::app) fn stall_report_claims_for_test(&self, project_id: &str) -> ScopeSet {
        report_claims(self, project_id)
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
        let app = LoggedAppLock::lock_device_read(state, "tasks.stall_sweep.projects");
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
    let timer = clock.frame("tasks.stall_sweep");
    DeliveryRunner::drain(state, &timer);
    // A report under a narrow grant can leave the lifecycle dirty.
    state.settle_deferred_device_lifecycle(&timer);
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

/// The policy reads every roster, so it holds shared Device: archive and
/// deletion wait, grants below Device do not. The facts commit by their
/// saved versions. A due report then trades that grant for the project
/// conversation and its coordinator.
fn settle_task_stall_project(
    state: &AppMutex,
    timer: &FrameTimer,
    store: &Store,
    project_id: &str,
    project_key: &str,
    facts: &[TaskStallFact],
    now_ms: i64,
) -> Result<(), String> {
    let app = discover(state, timer);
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
    let grant = active.leave();
    if !applied {
        timer.lock_reserved(state, grant).nudge_stall_sweep();
        return Ok(());
    }
    let Some(report) = report else {
        timer
            .lock_reserved(state, grant)
            .publish_stall_changes(project_id, &decision.changes);
        return Ok(());
    };
    drop(grant);
    let mut app = report_lock(state, timer, project_id);
    if !app
        .projects
        .get(project_id)
        .is_some_and(|project| project.archived_at.is_none() && project.project_key == project_key)
    {
        // The marks are stored; archive and rekey publish their own snapshot.
        return Ok(());
    }
    app.publish_stall_changes(project_id, &decision.changes);
    app.deliver_stall_report(project_id, project_key, report, &at)
}

/// The report writes the coordinator's thread. With no live coordinator, the
/// conversation may be created here, which still takes the whole device.
fn report_lock<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    project_id: &str,
) -> crate::timing::LockedFor<'a, AppState> {
    let planned = report_claims(&discover(state, timer), project_id);
    let grant = state
        .scopes()
        .reserve(timer.family(), planned.clone(), None)
        .expect("unbounded reservation");
    let app = timer.lock_reserved(state, grant);
    if report_claims(&app, project_id) == planned {
        return app;
    }
    drop(app);
    timer.lock(state)
}

/// Narrow only when the owner planned here is the one delivery will write:
/// `project_ensure_conversation` binds an unbound owner and creates a missing
/// one, both device writes, so either takes the whole device.
fn report_claims(app: &AppState, project_id: &str) -> ScopeSet {
    let chains = app
        .project_snapshot_conversation_run(project_id)
        .filter(|owner| {
            app.project_conversation_run(project_id).as_ref() == Some(owner)
                && app.projects.project_id_of(owner) == Some(project_id)
        })
        .and_then(|owner| {
            let agent = app.project_pin(&owner)?;
            app.task_notice_owners(&owner, agent)
        });
    let Some(chains) = chains else {
        return ScopeSet::legacy_exclusive();
    };
    let mut set = ScopeSet::builder()
        .shared(&OwnerChain::default(), ScopeLevel::Device)
        .exclusive(
            &OwnerChain::project(project_id),
            ScopeLevel::ProjectConversation,
        );
    for chain in &chains {
        set = set
            .exclusive(chain, ScopeLevel::Record)
            .exclusive(chain, ScopeLevel::Conversation)
            .exclusive(chain, ScopeLevel::Agent);
    }
    set.build()
}

fn clock_ms() -> i64 {
    i64::try_from(crate::agent::now_ms()).unwrap_or(i64::MAX)
}
