//! Persist a project coordinator without starting a harness or posting a turn.
use super::execution::{advance_effect_step, checkpoint_effect, progress, set_step};
use super::*;
use crate::timing::LoggedAppLock;

pub(super) fn step(
    state: &Arc<AppMutex>,
    writer: &StoreWriter,
    record: &MutationRecord,
    evidence: &mut Value,
    project_id: &str,
    choice: &Value,
) -> Result<(), String> {
    if evidence.get("conversation").is_some() {
        return Ok(());
    }
    progress(
        state,
        &record.operation_id,
        evidence,
        "agent",
        "running",
        None,
    );
    checkpoint_effect(writer, &record.operation_id, evidence, "started")?;
    let conversation = match ensure(state, record, evidence, project_id, choice) {
        Ok(conversation) => conversation,
        Err(error) if error == super::execution::STALE_PROJECT_IDENTITY => return Err(error),
        Err(error) => {
            // The normal conversation writer rolls back a failed first save.
            // Keep the project available for an idempotent user retry.
            evidence["failure_intent"] = json!({"error":error});
            checkpoint_effect(writer, &record.operation_id, evidence, "not_started")?;
            return Err(error);
        }
    };
    #[cfg(test)]
    tests::at_boundary(tests::Boundary::AgentPersisted);
    evidence["conversation"] = conversation;
    set_step(evidence, "agent", "done", None);
    if super::execution::workspace_params(record).is_some() {
        advance_effect_step(evidence, "agent", "workspace");
    }
    writer
        .checkpoint_creation(PRINCIPAL, &record.operation_id, evidence.clone())
        .map_err(|error| error.to_string())?;
    progress(state, &record.operation_id, evidence, "agent", "done", None);
    Ok(())
}

fn ensure(
    state: &AppMutex,
    record: &MutationRecord,
    evidence: &Value,
    project_id: &str,
    choice: &Value,
) -> Result<Value, String> {
    // The normal conversation writer can mint a record with a new Run scope.
    let mut app = LoggedAppLock::lock(state, "creation.agent");
    let project = app
        .project_for(project_id)
        .map_err(|_| super::execution::STALE_PROJECT_IDENTITY)?;
    if evidence["project_key"] != project.project_key {
        return Err(super::execution::STALE_PROJECT_IDENTITY.into());
    }
    let mut params = choice.clone();
    params["project_id"] = json!(project_id);
    let owner = app.ensure_project_conversation(&params, Some(&record.operation_id))?;
    let mut roster =
        app.agent_list(&json!({"entity_id":owner["entity_id"],"include_project_workers":true}))?;
    roster["run_id"] = owner["run_id"].clone();
    roster["project_id"] = owner["project_id"].clone();
    Ok(roster)
}
