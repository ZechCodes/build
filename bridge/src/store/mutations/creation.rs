//! Creation checkpoints retain external evidence without publishing an outcome.
use super::creation_error::sanitize_execution;
use super::execution::{require, terminal};
use super::*;

/// Schema 26: an older row has no write-ahead effect proof. Never infer that
/// its empty step list means fresh, even when it was merely accepted at exit.
pub(super) fn migrate_effect_evidence(tx: &Transaction<'_>) -> Result<(), StoreError> {
    tx.execute_batch(
        "UPDATE mutation_commands
        SET state='unknown', record=json_set(record,
            '$.state','unknown', '$.execution.effect_state','started', '$.execution.effect_step','unknown',
            '$.revision',coalesce(json_extract(record,'$.revision'),0)+1)
        WHERE state IN ('accepted','executing','unknown','reconciling','committed')
          AND CASE WHEN json_valid(record) THEN
            json_extract(record,'$.method') IN ('environment.create','environment.create_project','workspace.create')
            AND (coalesce(json_type(record,'$.execution.effect_state'),'null')='null'
                 OR coalesce(json_type(record,'$.execution.effect_step'),'null')='null')
          ELSE 0 END;",
    )?;
    Ok(())
}

pub(super) fn is_creation(method: &str) -> bool {
    matches!(
        method,
        "environment.create" | "environment.create_project" | "workspace.create"
    )
}
fn nonterminal(record: &MutationRecord) -> bool {
    matches!(
        record.state.as_str(),
        "accepted" | "executing" | "unknown" | "reconciling" | "committed"
    )
}
fn semantic_params(params: &Value) -> Value {
    let mut value = params.clone();
    if let Some(object) = value.as_object_mut() {
        object.remove("continues");
    }
    value
}
pub(super) fn check_conflicting_intent(
    tx: &Transaction<'_>,
    admission: &MutationAdmission,
) -> Result<(), StoreError> {
    if !is_creation(&admission.method)
        || (admission.method == "workspace.create"
            && admission.params["name"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .is_empty())
    {
        return Ok(());
    }
    let mut statement = tx.prepare("SELECT record FROM mutation_commands WHERE principal=?1 AND state IN ('accepted','executing','unknown','reconciling') AND json_extract(record,'$.method')=?2")?;
    let records = statement.query_map(params![admission.principal, admission.method], |row| {
        row.get::<_, String>(0)
    })?;
    for raw in records {
        let record = decode(raw?)?;
        if semantic_params(&record.params) == semantic_params(&admission.params) {
            return Err(StoreError::OperationConflict {
                operation_id: record.operation_id,
            });
        }
    }
    Ok(())
}
/// A workspace retry has a different owner kind from its environment attempt.
/// Bind that boundary to the opaque key captured at admission. Numeric IDs can
/// be reused if a checkpointed project never reached config publication.
pub(super) fn project_blocked(
    tx: &Transaction<'_>,
    record: &MutationRecord,
) -> Result<bool, StoreError> {
    if !is_creation(&record.method) {
        return Ok(false);
    }
    let Some(project_key) = record.execution["project_key"].as_str() else {
        return Ok(false);
    };
    Ok(tx.query_row("SELECT EXISTS(SELECT 1 FROM mutation_commands WHERE command_id<>?1 AND state IN ('executing','unknown','reconciling') AND json_extract(record,'$.method') IN ('environment.create','environment.create_project','workspace.create') AND json_extract(record,'$.execution.project_key')=?2)",params![record.command_id,project_key],|row|row.get(0))?)
}
impl StoreWriter {
    pub fn creation_record(
        &self,
        principal: &str,
        id: &str,
    ) -> Result<Option<MutationRecord>, StoreError> {
        self.with_read(|snapshot| load(snapshot, principal, id))?
    }
    pub fn pending_creations(&self) -> Result<Vec<MutationRecord>, StoreError> {
        self.with_read(|snapshot| pending_creations(snapshot))?
    }

    /// Retain the evidence and fence so a later boot cannot retry this effect.
    pub(crate) fn refuse_creation_recovery(
        &self,
        recovered: &MutationRecord,
        reason: &'static str,
    ) -> Result<(), StoreError> {
        self.durable_transaction(|tx| {
            let mut record = require(tx, &recovered.principal, &recovered.operation_id)?;
            if !is_creation(&record.method)
                || !nonterminal(&record)
                || record.revision != recovered.revision
            {
                return Err(invalid("creation changed during recovery"));
            }
            record.creation_recovery_refusal = Some(reason.into());
            record.revision += 1;
            save(tx, &record)
        })?;
        self.mutations.wakeup.notify_waiters();
        Ok(())
    }

    /// Publish an already-proven effect without exposing a replayable state.
    pub(crate) fn finish_restored_creation(
        &self,
        recovered: &MutationRecord,
        result: Value,
    ) -> Result<(), StoreError> {
        self.durable_transaction(|tx| {
            let mut record = require(tx, &recovered.principal, &recovered.operation_id)?;
            if record.state != "unknown"
                || record.revision != recovered.revision
                || record.creation_recovery_refusal.is_none()
            {
                return Err(invalid("creation changed during recovery"));
            }
            record.creation_recovery_refusal = None;
            finish(
                tx,
                record,
                "succeeded",
                json!({"state":"succeeded","result":result}),
            )?;
            Ok(())
        })?;
        self.mutations.wakeup.notify_waiters();
        Ok(())
    }

    /// Runs only inside the checked deletion transaction. Any intervening
    /// claim, checkpoint or new reservation invalidates the whole confirmation.
    pub(super) fn cancel_creations_for_deletion(
        tx: &Transaction<'_>,
        key: &str,
        expected: &[MutationRecord],
    ) -> Result<(), StoreError> {
        let mut current = pending_creations(tx)?;
        current.retain(|record| record.execution["project_key"] == key);
        if current != expected {
            return Err(invalid(
                "Creation changed since preview. Check the updated details.",
            ));
        }
        for record in current {
            if record.state == "committed" {
                return Err(invalid(
                    "Project has a committed creation that needs recovery.",
                ));
            }
            let landed = record.method != "workspace.create"
                || record.execution["effect_state"] == "started";
            let outcome = json!({
                "state":"failed",
                "effect": if landed {"partial"} else {"unapplied"},
                "error": {"code":"creation_failed","message":"Creation cancelled by confirmed project deletion.","retryable":false},
            });
            finish(tx, record, "failed", outcome)?;
        }
        Ok(())
    }

    pub fn checkpoint_creation(
        &self,
        principal: &str,
        id: &str,
        evidence: Value,
    ) -> Result<MutationRecord, StoreError> {
        self.park_creation(principal, id, "executing", evidence)
    }
    pub fn park_creation(
        &self,
        principal: &str,
        id: &str,
        state: &str,
        mut evidence: Value,
    ) -> Result<MutationRecord, StoreError> {
        if !matches!(state, "executing" | "unknown" | "reconciling") || !evidence.is_object() {
            return Err(invalid("invalid creation checkpoint"));
        }
        sanitize_execution(&mut evidence);
        if evidence.to_string().len() > 160 * 1024 {
            return Err(invalid("invalid creation checkpoint"));
        }
        // Checkpoints precede external filesystem/config effects. Flush their
        // identity and ownership evidence before those effects can become durable.
        let record = self.durable_transaction(|tx| {
            let mut record = require(tx, principal, id)?;
            if !is_creation(&record.method) || !nonterminal(&record) {
                return Err(invalid("creation is already terminal"));
            }
            record.execution = evidence;
            record.state = state.into();
            record.revision += 1;
            save(tx, &record)?;
            Ok(record)
        })?;
        self.mutations.wakeup.notify_waiters();
        Ok(record)
    }
    pub fn finish_creation(
        &self,
        principal: &str,
        id: &str,
        outcome: Value,
    ) -> Result<MutationRecord, StoreError> {
        let state = outcome["state"].as_str().unwrap_or("").to_string();
        if state != "succeeded"
            && !(state == "failed"
                && matches!(outcome["effect"].as_str(), Some("unapplied" | "partial")))
        {
            return Err(invalid("creation outcome must be proven"));
        }
        let record =
            self.transaction(|tx| finish(tx, require(tx, principal, id)?, &state, outcome))?;
        self.mutations.wakeup.notify_waiters();
        Ok(record)
    }
}

pub(super) fn pending_creations(
    connection: &Connection,
) -> Result<Vec<MutationRecord>, StoreError> {
    let mut statement = connection.prepare("SELECT record FROM mutation_commands WHERE state IN ('accepted','executing','unknown','reconciling','committed') AND json_extract(record,'$.method') IN ('environment.create','environment.create_project','workspace.create') ORDER BY command_id")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    rows.map(|row| decode(row?)).collect()
}

fn finish(
    tx: &Transaction<'_>,
    mut record: MutationRecord,
    state: &str,
    mut outcome: Value,
) -> Result<MutationRecord, StoreError> {
    if !is_creation(&record.method) || !nonterminal(&record) {
        return Err(invalid("creation is already terminal"));
    }
    if record
        .execution
        .get("residue")
        .is_some_and(|value| !value.is_null())
    {
        return Err(invalid("creation cleanup residue is not settled"));
    }
    outcome["creation"] = record.execution.clone();
    terminal(tx, &mut record, state, outcome)?;
    tx.execute(
        "UPDATE mutation_owner_order SET active=0 WHERE command_id=?1",
        [record.command_id],
    )?;
    Ok(record)
}
