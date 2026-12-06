//! Durable, context-bound receipts for user revocations.
use super::{change::SecretChange, metadata, records, task, writes, TaskSecretRecord};
use crate::api::v1::secrets::{ListParams, RevokeParams, SecretMetadata};
use crate::secrets::{Result, SecretError, SecretRecord};
use crate::store::StoreWriter;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{de::DeserializeOwned, Serialize};

pub(crate) enum Revocation {
    Thread(SecretRecord),
    Task(TaskSecretRecord),
}

const MAX_RECEIPTS: i64 = 4096;
const RECEIPT_RETENTION_SECONDS: i64 = 90 * 24 * 60 * 60;

/// Receipts may be forgotten; the authoritative revocation tombstone is never
/// removed here. The count cap independently bounds even a flood of new IDs.
pub(super) fn prune_in(tx: &Transaction<'_>, now: i64) -> Result<()> {
    tx.execute("DELETE FROM secret_revocations WHERE accepted_at<?1 AND (NOT EXISTS(SELECT 1 FROM secret_records s WHERE s.id=secret_revocations.secret_id) OR EXISTS(SELECT 1 FROM secret_records s WHERE s.id=secret_revocations.secret_id AND s.revoked_at IS NOT NULL))", [now.saturating_sub(RECEIPT_RETENTION_SECONDS)])?;
    Ok(())
}

fn cap_in(tx: &Transaction<'_>) -> Result<()> {
    tx.execute("DELETE FROM secret_revocations WHERE sequence IN (SELECT sequence FROM secret_revocations ORDER BY sequence LIMIT MAX(0,(SELECT COUNT(*) FROM secret_revocations)-?1))", [MAX_RECEIPTS])?;
    Ok(())
}

pub(super) struct ReceiptKey<'a> {
    pub device: &'a str,
    pub creator: &'a str,
    pub operation_id: &'a str,
    pub secret_id: &'a str,
    pub request: String,
}

impl ReceiptKey<'_> {
    pub(super) fn recover<T: DeserializeOwned>(&self, tx: &Transaction<'_>) -> Result<Option<T>> {
        let prior: Option<(String, String)> = tx
            .query_row(
                "SELECT request,response FROM secret_revocations
             WHERE device_id=?1 AND creator=?2 AND operation_id=?3",
                params![self.device, self.creator, self.operation_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let Some((accepted, response)) = prior else {
            return Ok(None);
        };
        if accepted != self.request {
            return Err(SecretError::Conflict);
        }
        serde_json::from_str(&response)
            .map(Some)
            .map_err(|_| SecretError::Unavailable)
    }

    pub(super) fn accept<T: Serialize>(
        &self,
        tx: &Transaction<'_>,
        response: &T,
        now: i64,
    ) -> Result<()> {
        let response = serde_json::to_string(response).map_err(|_| SecretError::Unavailable)?;
        let inserted = tx.execute(
            "INSERT INTO secret_revocations(device_id,creator,operation_id,request,response,secret_id,accepted_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![self.device,self.creator,self.operation_id,self.request,response,self.secret_id,now],
        )?;
        if inserted != 1 {
            return Err(SecretError::Unavailable);
        }
        cap_in(tx)
    }
}

impl StoreWriter {
    pub(crate) fn secrets_revoke_operation(
        &self,
        device: &str,
        creator: &str,
        asked: &RevokeParams,
        observe: impl FnOnce(&Transaction<'_>, &Revocation) -> Result<(i64, bool)>,
    ) -> Result<(SecretMetadata, Option<Revocation>)> {
        if asked.scope.task_attachments {
            crate::secrets::validate_uuid(&asked.operation_id)?;
        } else if uuid::Uuid::parse_str(&asked.operation_id).is_err() {
            return Err(SecretError::Invalid);
        }
        let key = ReceiptKey {
            device,
            creator,
            operation_id: &asked.operation_id,
            secret_id: &asked.secret_id,
            request: serde_json::to_string(&(&asked.scope, &asked.secret_id))
                .map_err(|_| SecretError::Invalid)?,
        };
        let (response, retired, change) = writes::durable(self, |tx| {
            let before = Revocation::in_scope(tx, device, creator, asked)?;
            let (now, expired) = observe(tx, &before)?;
            prune_in(tx, now)?;
            if let Some(response) = key.recover(tx)? {
                return Ok((response, None, None));
            }
            let reason = if expired { "expired" } else { "revoked" };
            let transitioned = !before.is_retired();
            let change = before.capture_retirement(tx)?;
            let (response, record) = before.tombstone(tx, creator, asked, now, reason)?;
            key.accept(tx, &response, now)?;
            Ok((response, transitioned.then_some(record), change))
        })?;
        self.publish_secret_changes(change.as_slice());
        Ok((response, retired))
    }
}

impl Revocation {
    fn in_scope(
        tx: &Transaction<'_>,
        device: &str,
        creator: &str,
        asked: &RevokeParams,
    ) -> Result<Self> {
        if asked.scope.task_attachments {
            let record = metadata::task_in_scope(tx, device, &asked.scope, &asked.secret_id)?;
            return Ok(Self::Task(record));
        }
        let query = ListParams {
            include_environment: false,
            scope: asked.scope.clone(),
            secret_ids: vec![asked.secret_id.clone()],
            request_ids: vec![],
            after: None,
            limit: 1,
        };
        if metadata::list(tx, device, creator, &query, None)?
            .secrets
            .is_empty()
        {
            return Err(SecretError::Unavailable);
        }
        records::required(tx, &asked.secret_id).map(Self::Thread)
    }

    fn capture_retirement(&self, tx: &Transaction<'_>) -> Result<Option<SecretChange>> {
        match self {
            Self::Thread(record) if record.revoked_at.is_none() => Ok(Some(
                SecretChange::capture(tx, &record.context.id)?.retired()?,
            )),
            _ => Ok(None),
        }
    }

    fn is_retired(&self) -> bool {
        match self {
            Self::Thread(record) => record.revoked_at.is_some(),
            Self::Task(task) => task.record.revoked_at.is_some(),
        }
    }

    fn tombstone(
        self,
        tx: &Transaction<'_>,
        creator: &str,
        asked: &RevokeParams,
        now: i64,
        reason: &'static str,
    ) -> Result<(SecretMetadata, Self)> {
        match self {
            Self::Task(_) => {
                let task = task::retire_task_secret_in(tx, &asked.secret_id, creator, now, reason)?;
                let at = task.record.revoked_at.unwrap_or(now);
                Ok((
                    SecretMetadata::from_record(&task.record, at),
                    Self::Task(task),
                ))
            }
            Self::Thread(_) => {
                let record = writes::tombstone_in(tx, &asked.secret_id, now, reason)?;
                let mut projected = record.clone();
                metadata::resolve_binding(tx, &mut projected, asked.scope.stage.as_ref())?;
                Ok((
                    SecretMetadata::from_record(&projected, now),
                    Self::Thread(record),
                ))
            }
        }
    }
}
