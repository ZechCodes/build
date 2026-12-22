//! Settle a saved assignment after its external work, admitting a newly
//! provisioned recipient independently of the task's initial reservation.

use super::deferred_delivery::TaskDeliveryWork;
use super::delivery_admission::{DeliveryPhase, SettlementAdmission};
use super::AssignTarget;
use crate::app::projects::{
    new_project_conversation, recut_project_scratch, scratch_dir_for_project,
};
use crate::app::scopes::{Reservation, ScopeKey, ScopeMode};
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState, DeferredGit};
use crate::store::DeliveryIntent;
use crate::timing::FrameTimer;
use serde_json::{json, Value};

pub(super) fn run_delivery_work(
    state: &AppMutex,
    timer: &FrameTimer,
    work: TaskDeliveryWork,
) -> Result<(), String> {
    let finished =
        DeliverySettlement::start(work).advance(state, timer, SettlementAdmission::Wait)?;
    debug_assert!(finished, "blocking delivery admission must finish");
    Ok(())
}

/// A sweep keeps the result of detached work and the last completed phase
/// until it can readmit the intent. Each durable write still checks authority.
pub(in crate::app) struct DeliverySettlement {
    intent: DeliveryIntent,
    step: Step,
    // Held while parked too, so no other sweeper claims the intent meanwhile.
    _reservation: super::TaskDeliveryReservation,
}

enum Step {
    Resources {
        git: DeferredGit,
        result: Result<Value, String>,
    },
    Recipient,
    Post,
    Failed(String),
}

impl DeliverySettlement {
    pub(super) fn start(work: TaskDeliveryWork) -> Self {
        let step = match work.git {
            Some(git) => {
                let result = git.run();
                Step::Resources { git, result }
            }
            None => Step::Recipient,
        };
        Self {
            intent: work.intent,
            step,
            _reservation: work.reservation,
        }
    }

    /// True means the attempt ended. False means its next admission is busy.
    pub(super) fn advance(
        &mut self,
        state: &AppMutex,
        timer: &FrameTimer,
        admission: SettlementAdmission,
    ) -> Result<bool, String> {
        if matches!(self.step, Step::Resources { .. }) {
            let Some(mut app) =
                admission.lock(state, timer, &self.intent, DeliveryPhase::Resources)
            else {
                return Ok(false);
            };
            if self.settle_resources(&mut app)? {
                return Ok(true);
            }
        }
        if matches!(self.step, Step::Recipient) {
            self.step = match prepare_recipient(state, timer, &mut self.intent, admission) {
                Ok(true) => Step::Post,
                Ok(false) => return Ok(false),
                Err(error) => Step::Failed(error),
            };
        }
        self.finish(state, timer, admission)
    }

    /// A workspace job can hold filesystem and registry claims even after
    /// Git returns. Release both exactly once with the resource settlement.
    fn settle_resources(&mut self, app: &mut AppState) -> Result<bool, String> {
        let Step::Resources { git, result } = std::mem::replace(&mut self.step, Step::Recipient)
        else {
            unreachable!("resource settlement requires a completed Git job");
        };
        app.release_delivery_resources(&self.intent, Some(&git));
        app.device_lifecycle_holds += 1;
        let applied = app.settle_delivery_resource(&mut self.intent, &git, result);
        app.device_lifecycle_holds -= 1;
        app.settle_device_lifecycle();
        if let Ok(true) = applied {
            return Ok(false);
        }
        app.end_delivery_attempt(&self.intent, applied.map(|_| ()))?;
        Ok(true)
    }

    fn finish(
        &mut self,
        state: &AppMutex,
        timer: &FrameTimer,
        admission: SettlementAdmission,
    ) -> Result<bool, String> {
        let phase = match self.step {
            Step::Post => DeliveryPhase::Post,
            _ => DeliveryPhase::Resources,
        };
        let Some(app) = admission.lock(state, timer, &self.intent, phase) else {
            return Ok(false);
        };
        match &mut self.step {
            Step::Post => {
                AgentWrite::reserved(state, timer, app).finish_scoped_delivery(&mut self.intent)?
            }
            Step::Failed(error) => {
                let mut app = app;
                app.end_delivery_attempt(&self.intent, Err(std::mem::take(error)))?;
            }
            _ => unreachable!("delivery must be ready to post or fail"),
        }
        Ok(true)
    }
}

fn prepare_recipient(
    state: &AppMutex,
    timer: &FrameTimer,
    intent: &mut DeliveryIntent,
    admission: SettlementAdmission,
) -> Result<bool, String> {
    let Some(mut app) = admission.lock(state, timer, intent, DeliveryPhase::Recipient) else {
        return Ok(false);
    };
    if app.operation_receipt(&intent.operation_id)?.is_some() || app.delivery_can_post(intent) {
        return Ok(true);
    }
    let (project, _, target) = app.guard_task_delivery(intent)?;
    if app.assignment_owner(&project, &target, intent).is_none() {
        provision_recipient_owner(state, timer, app, intent, &project, &target)?;
        // An owner born during this attempt was not known at admission.
        let Some(readmitted) = admission.lock(state, timer, intent, DeliveryPhase::Recipient)
        else {
            return Ok(false);
        };
        app = readmitted;
    }
    let (project, _, target) = app.guard_task_delivery(intent)?;
    app.reserve_delivery_agent(intent, &project, &target)?;
    Ok(true)
}

fn provision_recipient_owner<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: crate::timing::LockedFor<'a, AppState>,
    intent: &DeliveryIntent,
    project: &str,
    target: &AssignTarget,
) -> Result<(), String> {
    app.saved_resource_owner(project, &intent.id)?;
    match target {
        AssignTarget::NewAgent { .. } | AssignTarget::NewWorkspace { .. } => {
            app.ensure_delivery_workspace_owner(project, target, intent)
        }
        AssignTarget::ProjectAgent | AssignTarget::NewProjectAgent { .. } => {
            ensure_delivery_project_owner(state, timer, app, intent, project)
        }
        _ => Err("task delivery has no live recipient".into()),
    }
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
