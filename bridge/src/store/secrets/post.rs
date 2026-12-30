//! Atomic user-owned claims; immutable encrypted upload contexts are preserved.
use super::{
    attach_in,
    eligibility::{self, OverrideScope, ReadTime},
    records,
};
use crate::secrets::clock::{ClockState, SecretReadClock};
use crate::secrets::{
    GrantScope, Result, SecretError, SecretPostBinding, SecretRecord, STAGED_LIFETIME_SECONDS,
};
use crate::store::StoreWriter;
use rusqlite::{params, Connection, Transaction};
use std::collections::HashSet;

impl StoreWriter {
    pub fn secrets_post_preflight(&self, binding: &SecretPostBinding) -> Result<Vec<SecretRecord>> {
        self.with_read(|snapshot| {
            SecretReadClock::with(Some(&self.secret_clock), |clock| {
                preflight(snapshot, binding, clock)
            })
        })?
    }
}

fn preflight(
    connection: &Connection,
    binding: &SecretPostBinding,
    clock: Option<&ClockState>,
) -> Result<Vec<SecretRecord>> {
    if binding.ids.is_empty()
        || binding.ids.len() > 10
        || binding.ids.iter().collect::<HashSet<_>>().len() != binding.ids.len()
    {
        return Err(SecretError::Invalid);
    }
    let mut names = HashSet::new();
    let mut result = Vec::with_capacity(binding.ids.len());
    for id in &binding.ids {
        let mut record = records::required(connection, id)?;
        validate_context(&record, binding)?;
        authorize_grant(connection, binding, &record, clock)?;
        if !names.insert(record.context.name.clone()) {
            return Err(SecretError::Invalid);
        }
        if record.attached_at.is_some()
            || record.revoked_at.is_some()
            || !record.blob_present
            || binding.attached_at < record.created_at
            || binding.attached_at.saturating_sub(record.created_at) >= STAGED_LIFETIME_SECONDS
        {
            return Err(SecretError::Unavailable);
        }
        record.attached_at = Some(binding.attached_at);
        record.expires_at = record
            .context
            .ttl_seconds
            .map(|ttl| {
                binding
                    .attached_at
                    .checked_add(ttl)
                    .ok_or(SecretError::Invalid)
            })
            .transpose()?;
        record.revision += 1;
        result.push(record);
    }
    Ok(result)
}

fn authorize_grant(
    connection: &Connection,
    binding: &SecretPostBinding,
    record: &SecretRecord,
    clock: Option<&ClockState>,
) -> Result<()> {
    super::membership::authorize_grant(connection, &binding.project_id, &record.context.grant)?;
    if matches!(record.context.grant, GrantScope::Environment { .. }) {
        let time = ReadTime::inspect(connection, clock, binding.attached_at)?;
        let shadow = eligibility::overrides(
            connection,
            &binding.device_id,
            OverrideScope::Project(&binding.project_id),
            Some(&record.context.name),
            &time,
        )?;
        if !shadow.is_empty() {
            return Err(SecretError::Unavailable);
        }
    }
    Ok(())
}

fn validate_context(record: &SecretRecord, binding: &SecretPostBinding) -> Result<()> {
    let context = &record.context;
    if context.device_id != binding.device_id
        || context.creator != binding.creator
        || context.stage.owner_id != binding.owner_id
    {
        return Err(SecretError::Unavailable);
    }
    match (&context.stage.draft_id, &binding.draft_id) {
        (Some(staged), Some(sent)) if staged == sent => {}
        (None, None)
            if context.stage.conversation_id == binding.conversation_id
                && context.stage.generation == binding.generation => {}
        _ => return Err(SecretError::Unavailable),
    }
    let allowed = match &context.grant {
        GrantScope::Project { project_id } => project_id == &binding.project_id,
        GrantScope::Environment { .. } => true,
        GrantScope::Agent {
            agent_id,
            conversation_id,
            generation,
        } => {
            context.stage.draft_id.is_some()
                || (agent_id == &binding.agent_id
                    && conversation_id == &binding.conversation_id
                    && generation == &binding.generation)
        }
    };
    if !allowed {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

/// Must run in the same FULL transaction as the message and operation receipt.
pub fn attach_post_in(
    tx: &Transaction<'_>,
    binding: &SecretPostBinding,
    operation: &str,
) -> Result<Vec<SecretRecord>> {
    attach_post_with_clock_in(tx, binding, operation, None)
}

pub(crate) fn attach_post_with_clock_in(
    tx: &Transaction<'_>,
    binding: &SecretPostBinding,
    operation: &str,
    clock: Option<&ClockState>,
) -> Result<Vec<SecretRecord>> {
    let existing = super::attach::existing_claim(tx, super::attach::ClaimKey::thread(operation))?;
    if existing.is_some() {
        // attach_in validates the exact set; a replay never restarts TTL.
        return attach_in(tx, &binding.ids, operation, binding.attached_at);
    }
    preflight(tx, binding, clock)?;
    let records = attach_in(tx, &binding.ids, operation, binding.attached_at)?;
    for record in &records {
        tx.execute("INSERT INTO secret_final_bindings(secret_id,operation_id,project_id,owner_id,agent_id,conversation_id,generation,environment_id) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",params![record.context.id,operation,binding.project_id,binding.owner_id,binding.agent_id,binding.conversation_id,binding.generation,super::membership::grant_environment(&record.context.grant)])?;
        super::append_metadata_in(tx, record, "attached", binding.attached_at)?;
    }
    Ok(records)
}
