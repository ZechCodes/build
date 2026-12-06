//! Change the ordered attachments of one existing task body on the FULL writer.
use super::task::{self, TaskSecretClaim, TaskSecretCreator, TaskSecretRecord};
use crate::secrets::{validate_id, TaskStageContext, TaskStageTarget};
use crate::store::StoreError;
use crate::thread::MessageSecret;
use rusqlite::{params, Transaction};
use std::collections::HashSet;

pub(crate) const MAX_TASK_SECRET_REFS: usize = 10;

pub enum BodySecretEdit<'a> {
    /// Complete ordered set from the device user, possibly empty.
    Replace(&'a [String]),
    /// Additions from a verified principal. Preserves the body and all refs.
    Append(&'a [String]),
}

pub struct BodySecretChanges {
    pub descriptors: Vec<MessageSecret>,
    pub attached: Vec<TaskSecretRecord>,
    pub retired: Vec<TaskSecretRecord>,
}

struct Binding {
    id: String,
    ordinal: usize,
    operation: String,
    descriptor: String,
}

pub(crate) fn validate_body_ref_ids(ids: &[String]) -> Result<(), StoreError> {
    if ids.len() > MAX_TASK_SECRET_REFS {
        return Err(StoreError::TaskSecretInvalid);
    }
    let mut seen = HashSet::with_capacity(ids.len());
    if ids
        .iter()
        .any(|id| validate_id(id).is_err() || !seen.insert(id))
    {
        return Err(StoreError::TaskSecretInvalid);
    }
    Ok(())
}

/// The transaction owner supplies the verified actor and exact body stage.
/// Compare ordered refs before claiming anything. An append has no text or
/// text hash and never invokes revocation.
pub fn edit_task_body_secrets_in(
    tx: &Transaction<'_>,
    expected: &[String],
    edit: BodySecretEdit<'_>,
    claim: &TaskSecretClaim<'_>,
    now: i64,
) -> Result<BodySecretChanges, StoreError> {
    super::attach::require_full(tx).map_err(super::task_claim_store_error)?;
    if !matches!(
        claim.stage,
        TaskStageContext::Task(TaskStageTarget::Body { .. })
    ) {
        return Err(StoreError::TaskSecretUnavailable);
    }
    task::validate_claim_destination(tx, claim).map_err(super::task_claim_store_error)?;
    validate_body_ref_ids(expected)?;
    let (desired, device_user) = desired_refs(expected, edit, claim.creator)?;
    let current = load_bindings(tx, claim)?;
    if !current.iter().map(|binding| &binding.id).eq(expected) {
        return Err(StoreError::StaleTaskSecretRefs);
    }
    let retired = match device_user {
        Some(user) => retire_removed(tx, &current, &desired, user, now)?,
        None => Vec::new(),
    };
    let attached = apply_order(tx, claim, &current, &desired, now)?;
    crate::store::sync::touch_task(tx, claim.owner.task_id, true)?;
    Ok(BodySecretChanges {
        descriptors: descriptors(tx, claim)?,
        attached,
        retired,
    })
}

fn desired_refs<'a>(
    expected: &[String],
    edit: BodySecretEdit<'_>,
    creator: &'a TaskSecretCreator,
) -> Result<(Vec<String>, Option<&'a str>), StoreError> {
    let (desired, device_user) = match (edit, creator) {
        (BodySecretEdit::Replace(desired), TaskSecretCreator::DeviceUser { id }) => {
            validate_body_ref_ids(desired)?;
            (desired.to_vec(), Some(id.as_str()))
        }
        (BodySecretEdit::Replace(_), _) => return Err(StoreError::TaskSecretUnauthorized),
        (BodySecretEdit::Append(added), _) => {
            if added.is_empty() || added.len() > MAX_TASK_SECRET_REFS - expected.len() {
                return Err(StoreError::TaskSecretInvalid);
            }
            let desired = [expected, added].concat();
            validate_body_ref_ids(&desired)?;
            (desired, None)
        }
    };
    Ok((desired, device_user))
}

fn load_bindings(
    tx: &Transaction<'_>,
    claim: &TaskSecretClaim<'_>,
) -> Result<Vec<Binding>, StoreError> {
    let mut statement = tx.prepare_cached(
        "SELECT secret_id,ordinal,operation_id,descriptor,project_id FROM secret_task_bindings
         WHERE task_id=?1 AND comment_id IS NULL ORDER BY ordinal LIMIT 10",
    )?;
    let mut rows = statement.query([claim.owner.task_id])?;
    let mut bindings = Vec::new();
    while let Some(row) = rows.next()? {
        if row.get::<_, String>(4)? != claim.owner.project_id {
            return Err(StoreError::TaskSecretUnavailable);
        }
        bindings.push(Binding {
            id: row.get(0)?,
            ordinal: row.get::<_, u8>(1)? as usize,
            operation: row.get(2)?,
            descriptor: row.get(3)?,
        });
    }
    Ok(bindings)
}

fn apply_order(
    tx: &Transaction<'_>,
    claim: &TaskSecretClaim<'_>,
    current: &[Binding],
    desired: &[String],
    now: i64,
) -> Result<Vec<TaskSecretRecord>, StoreError> {
    // Vacate moved and removed slots first, so a full set can swap ordinals.
    for binding in current {
        if desired.get(binding.ordinal) != Some(&binding.id) {
            tx.execute(
                "DELETE FROM secret_task_bindings WHERE secret_id=?1",
                [&binding.id],
            )?;
        }
    }
    let mut ids = Vec::new();
    let mut positions = Vec::new();
    for (ordinal, id) in desired.iter().enumerate() {
        match current.iter().find(|binding| &binding.id == id) {
            Some(binding) if binding.ordinal != ordinal => {
                restore_binding(tx, claim, binding, ordinal)?;
            }
            Some(_) => {}
            None => {
                ids.push(id.clone());
                positions.push(ordinal);
            }
        }
    }
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    task::attach_task_secrets_at_in(tx, &ids, claim, &positions, now)
        .map_err(super::task_claim_store_error)
}

fn retire_removed(
    tx: &Transaction<'_>,
    current: &[Binding],
    desired: &[String],
    user: &str,
    now: i64,
) -> Result<Vec<TaskSecretRecord>, StoreError> {
    let mut retired = Vec::new();
    for binding in current
        .iter()
        .filter(|binding| !desired.contains(&binding.id))
    {
        let before = task::required(tx, &binding.id).map_err(super::task_claim_store_error)?;
        if before.record.revoked_at.is_none() {
            retired.push(
                task::revoke_task_secret_in(tx, &binding.id, user, now)
                    .map_err(super::task_claim_store_error)?,
            );
        }
    }
    Ok(retired)
}

fn restore_binding(
    tx: &Transaction<'_>,
    claim: &TaskSecretClaim<'_>,
    binding: &Binding,
    ordinal: usize,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO secret_task_bindings
         (secret_id,project_id,task_id,ordinal,operation_id,descriptor)
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            binding.id,
            claim.owner.project_id,
            claim.owner.task_id,
            ordinal as i64,
            binding.operation,
            binding.descriptor
        ],
    )?;
    Ok(())
}

fn descriptors(
    tx: &Transaction<'_>,
    claim: &TaskSecretClaim<'_>,
) -> Result<Vec<MessageSecret>, StoreError> {
    load_bindings(tx, claim)?
        .into_iter()
        .map(|binding| {
            serde_json::from_str(&binding.descriptor).map_err(|_| StoreError::TaskSecretInvalid)
        })
        .collect()
}
