//! Settle a saved assignment after its external work, admitting a newly
//! provisioned recipient independently of the task's initial reservation.

use super::deferred_delivery::TaskDeliveryWork;
use super::delivery_admission::{lock_delivery_phase, DeliveryPhase};
use super::AssignTarget;
use crate::app::projects::{
    new_project_conversation, recut_project_scratch, scratch_dir_for_project,
};
use crate::app::scopes::{Reservation, ScopeKey, ScopeMode};
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState};
use crate::store::DeliveryIntent;
use crate::timing::FrameTimer;
use serde_json::json;

pub(super) fn run_delivery_work(
    state: &AppMutex,
    timer: &FrameTimer,
    mut work: TaskDeliveryWork,
) -> Result<(), String> {
    match settle_resources(state, timer, &mut work) {
        Ok(true) => {}
        Ok(false) => return end_attempt(state, timer, &work.intent, Ok(())),
        Err(error) => return end_attempt(state, timer, &work.intent, Err(error)),
    }
    if let Err(error) = prepare_recipient(state, timer, &mut work.intent) {
        return end_attempt(state, timer, &work.intent, Err(error));
    }
    let app = lock_delivery_phase(state, timer, &work.intent, DeliveryPhase::Post);
    AgentWrite::reserved(state, timer, app).finish_scoped_delivery(work.intent)
}

fn settle_resources(
    state: &AppMutex,
    timer: &FrameTimer,
    work: &mut TaskDeliveryWork,
) -> Result<bool, String> {
    let Some(git) = work.git.as_ref() else {
        return Ok(true);
    };
    let result = git.run();
    let mut app = lock_delivery_phase(state, timer, &work.intent, DeliveryPhase::Resources);
    app.release_delivery_resources(work);
    app.device_lifecycle_holds += 1;
    let applied = app.settle_delivery_resource(&mut work.intent, git, result);
    app.device_lifecycle_holds -= 1;
    app.settle_device_lifecycle();
    applied
}

fn end_attempt(
    state: &AppMutex,
    timer: &FrameTimer,
    intent: &DeliveryIntent,
    result: Result<(), String>,
) -> Result<(), String> {
    lock_delivery_phase(state, timer, intent, DeliveryPhase::Resources)
        .end_delivery_attempt(intent, result)
}

fn prepare_recipient(
    state: &AppMutex,
    timer: &FrameTimer,
    intent: &mut DeliveryIntent,
) -> Result<(), String> {
    let mut app = lock_delivery_phase(state, timer, intent, DeliveryPhase::Recipient);
    if app.operation_receipt(&intent.operation_id)?.is_some() || app.delivery_can_post(intent) {
        return Ok(());
    }
    let (project, _, target) = app.guard_task_delivery(intent)?;
    if app.assignment_owner(&project, &target, intent).is_none() {
        app.saved_resource_owner(&project, &intent.id)?;

        match &target {
            AssignTarget::NewAgent { .. } | AssignTarget::NewWorkspace { .. } => {
                app.ensure_delivery_workspace_owner(&project, &target, intent)?;
            }
            AssignTarget::ProjectAgent | AssignTarget::NewProjectAgent { .. } => {
                ensure_delivery_project_owner(state, timer, app, intent, &project)?;
                app = lock_delivery_phase(state, timer, intent, DeliveryPhase::Recipient);
                let (project, _, target) = app.guard_task_delivery(intent)?;
                return app.reserve_delivery_agent(intent, &project, &target);
            }
            _ => return Err("task delivery has no live recipient".into()),
        }
        // An owner born during this attempt was not known at admission.
        drop(app);
        app = lock_delivery_phase(state, timer, intent, DeliveryPhase::Recipient);
    }
    let (project, _, target) = app.guard_task_delivery(intent)?;
    app.reserve_delivery_agent(intent, &project, &target)
}

fn ensure_delivery_project_owner<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    app: crate::timing::LockedFor<'a, AppState>,
    intent: &DeliveryIntent,
    project: &str,
) -> Result<(), String> {
    if app
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive)
    {
        let mut app = app;
        app.project_ensure_conversation(&json!({"project_id":project}))?;
        return Ok(());
    }
    let row = app.project_for(project)?;
    let name = row.name.clone();
    let scratch = scratch_dir_for_project(&app.state_root, row);
    let choice = app.project_agent_choice_job();
    let grant = Reservation::from(app);
    let choice = choice();
    recut_project_scratch(&scratch)?;
    let canonical = std::fs::canonicalize(&scratch)
        .map_err(|error| format!("observe project scratch: {error}"))?;
    let mut app = timer.lock_reserved(state, grant);
    let (current, _, _) = app.guard_task_delivery(intent)?;
    let row = app.project_for(&current)?;
    if current != project || scratch_dir_for_project(&app.state_root, row) != scratch {
        return Err("task delivery project changed while preparing its conversation".into());
    }
    let run = new_project_conversation(name, scratch, choice);
    AgentWrite::reserved(state, timer, app).save_new_project_run(project, run, &canonical, None)
}

impl AppState {
    fn ensure_delivery_workspace_owner(
        &mut self,
        project: &str,
        target: &AssignTarget,
        intent: &DeliveryIntent,
    ) -> Result<(), String> {
        let workspace = intent.reservation["workspace"]["id"].as_str();
        self.deferred_workspace_owner(
            project,
            match target {
                AssignTarget::NewAgent { workspace_id, .. } => workspace_id,
                _ => workspace.ok_or("assignment has no reserved workspace identity")?,
            },
            target,
        )?;
        Ok(())
    }
}
