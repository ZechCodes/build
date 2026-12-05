use super::{records, writes};
use crate::secrets::{Result, SecretError, SecretRecord, STAGED_LIFETIME_SECONDS};
use rusqlite::{params, OptionalExtension, Transaction};
use std::collections::HashSet;

#[derive(Clone, Copy)]
pub(super) struct ClaimKey<'a> {
    kind: &'static str,
    device: &'a str,
    creator_kind: &'a str,
    creator: &'a str,
    operation: &'a str,
}

impl<'a> ClaimKey<'a> {
    pub(super) fn thread(operation: &'a str) -> Self {
        Self {
            kind: "thread",
            device: "",
            creator_kind: "",
            creator: "",
            operation,
        }
    }

    pub(super) fn task(
        device: &'a str,
        creator_kind: &'a str,
        creator: &'a str,
        operation: &'a str,
    ) -> Self {
        Self {
            kind: "task",
            device,
            creator_kind,
            creator,
            operation,
        }
    }
}

/// Claim every reference with its message operation. Propagate any error from
/// the surrounding transaction: no message can commit without its bindings.
/// The caller must configure FULL durability before starting that transaction.
pub fn attach_in(
    tx: &Transaction<'_>,
    ids: &[String],
    operation_id: &str,
    now: i64,
) -> Result<Vec<SecretRecord>> {
    let key = ClaimKey::thread(operation_id);
    let claim = prepare(tx, ids, key, now)?;
    if !claim.replay {
        for id in ids {
            let record = records::required(tx, id)?;
            claim_record(tx, &record, operation_id, now)?;
        }
        save_claim(tx, key, &claim.ids_json, now)?;
        writes::observe_in(tx, now)?;
    }
    ids.iter()
        .map(|id| {
            let record = records::required(tx, id)?;
            if claim.replay {
                records::original_acceptance(tx, record)
            } else {
                Ok(record)
            }
        })
        .collect()
}

pub(super) struct PreparedClaim {
    pub ids_json: String,
    pub replay: bool,
}

pub(super) fn require_full(tx: &Transaction<'_>) -> Result<()> {
    let synchronous: i64 = tx.pragma_query_value(None, "synchronous", |row| row.get(0))?;
    if synchronous < 2 {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

pub(super) fn prepare(
    tx: &Transaction<'_>,
    ids: &[String],
    key: ClaimKey<'_>,
    now: i64,
) -> Result<PreparedClaim> {
    validate_claim(ids, key.operation, now)?;
    require_full(tx)?;
    let mut canonical_ids = ids.to_vec();
    canonical_ids.sort();
    let ids_json = serde_json::to_string(&canonical_ids).map_err(|_| SecretError::Invalid)?;
    if let Some(existing) = existing_claim(tx, key)? {
        if existing != ids_json {
            return Err(SecretError::Conflict);
        }
        return Ok(PreparedClaim {
            ids_json,
            replay: true,
        });
    }
    if now < records::highwater(tx)? {
        return Err(SecretError::ClockRollback);
    }
    Ok(PreparedClaim {
        ids_json,
        replay: false,
    })
}

pub(super) fn existing_claim(tx: &Transaction<'_>, key: ClaimKey<'_>) -> Result<Option<String>> {
    Ok(tx
        .query_row(
            "SELECT secret_ids FROM secret_bindings
         WHERE kind=?1 AND device_id=?2 AND creator_kind=?3 AND creator=?4 AND operation_id=?5",
            params![
                key.kind,
                key.device,
                key.creator_kind,
                key.creator,
                key.operation
            ],
            |row| row.get(0),
        )
        .optional()?)
}

pub(super) fn save_claim(
    tx: &Transaction<'_>,
    key: ClaimKey<'_>,
    ids_json: &str,
    now: i64,
) -> Result<()> {
    let saved = tx.execute(
        "INSERT INTO secret_bindings(kind,device_id,creator_kind,creator,operation_id,secret_ids,attached_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![key.kind, key.device, key.creator_kind, key.creator, key.operation, ids_json, now],
    )?;
    if saved != 1 {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

pub(super) fn claim_record<S, D>(
    tx: &Transaction<'_>,
    record: &SecretRecord<S, D>,
    operation: &str,
    now: i64,
) -> Result<()> {
    if record.revoked_at.is_some()
        || record.attached_at.is_some()
        || !record.blob_present
        || now < record.created_at
        || now.saturating_sub(record.created_at) >= STAGED_LIFETIME_SECONDS
    {
        return Err(SecretError::Unavailable);
    }
    let expires_at = record
        .context
        .ttl_seconds
        .map(|ttl| now.checked_add(ttl).ok_or(SecretError::Invalid))
        .transpose()?;
    let updated = tx.execute(
        "UPDATE secret_records SET attached_at=?2,expires_at=?3,message_operation_id=?4,revision=revision+1 WHERE id=?1",
        params![record.context.id, now, expires_at, operation],
    )?;
    if updated != 1 {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

fn validate_claim(ids: &[String], operation: &str, now: i64) -> Result<()> {
    let unique: HashSet<_> = ids.iter().collect();
    if ids.is_empty()
        || ids.len() > 100
        || ids.len() != unique.len()
        || operation.is_empty()
        || operation.len() > 128
        || operation.contains('\0')
        || now < 0
    {
        return Err(SecretError::Invalid);
    }
    for id in ids {
        crate::secrets::validate_id(id)?;
    }
    Ok(())
}
