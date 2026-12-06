//! Settle an edit UUID and its metadata under the same writer transaction.
use super::{edit_source, move_grant, ManagementTarget};
use crate::secrets::edit::{next_revision, EditReply, EditSuccessor, ReceiptIntent};
use crate::secrets::upload::{EditContext, EditDestination, EditSelector, EditValueMode};
use crate::secrets::{Result, SecretError, SelectedVersion};
use crate::store::secrets::change::SecretChange;
use rusqlite::{named_params, params, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};

const MAX_RECEIPTS: i64 = 4096;
const RETENTION_SECONDS: i64 = 90 * 24 * 60 * 60;

pub(crate) struct EditSettlement {
    pub reply: EditReply,
    pub changes: Vec<SecretChange>,
}

impl EditSettlement {
    pub fn replay(reply: EditReply) -> Self {
        Self {
            reply,
            changes: Vec::new(),
        }
    }
}

pub(crate) fn replay_apply(
    tx: &Transaction<'_>,
    context: &EditContext,
    sealed_digest: Option<&[u8; 32]>,
    now: i64,
) -> Result<Option<EditReply>> {
    let key = ReceiptKey::for_apply(context)?;
    let Some(receipt) = key.find(tx, now)? else {
        return Ok(None);
    };
    match receipt.reply {
        EditReply::Accepted { .. } => {
            let digest = request_digest(context, sealed_digest)?;
            if receipt.request_digest.as_deref() != Some(digest.as_slice()) {
                return Err(SecretError::Conflict);
            }
            key.authorize_reply(tx, receipt.reply, now).map(Some)
        }
        _ => Err(SecretError::EditAbandoned),
    }
}

pub(crate) fn apply(
    tx: &Transaction<'_>,
    context: &EditContext,
    source: &ManagementTarget,
    sealed_digest: Option<&[u8; 32]>,
    prepared: &SelectedVersion,
    now: i64,
) -> Result<EditSettlement> {
    let key = ReceiptKey::for_apply(context)?;
    let audit = EditAudit {
        key: &key,
        value_mode: context.value_mode,
        prior_expiry: source.current.expires_at,
        expiry: prepared.context.expires_at,
        now,
    };
    let revision = next_revision(context.expected_revision)?;
    let result = if prepared.context.id == key.id {
        rotate(tx, &audit, &prepared.physical_id, revision)?
    } else {
        let EditDestination::Set { grant } = &context.destination else {
            return Err(SecretError::Invalid);
        };
        rescope(tx, &audit, source, prepared, grant, revision)?
    };
    let digest = request_digest(context, sealed_digest)?;
    key.record(tx, &result.reply, Some(&digest), now)?;
    Ok(result)
}

fn rotate(
    tx: &Transaction<'_>,
    audit: &EditAudit<'_>,
    physical: &str,
    revision: i64,
) -> Result<EditSettlement> {
    let key = audit.key;
    let updated = tx.execute(
        "UPDATE secret_records SET active_blob_id=?1,
            original_ttl_seconds=CASE WHEN active_blob_id IS NULL THEN ttl_seconds ELSE original_ttl_seconds END,
            expires_at=?2,ttl_seconds=?2-attached_at,revision=?3
         WHERE id=?4 AND device_id=?5 AND revision=?6 AND attached_at IS NOT NULL
            AND revoked_at IS NULL AND blob_present=1",
        params![physical, audit.expiry, revision, key.id, key.device, key.expected_revision],
    )?;
    if updated != 1 {
        return Err(SecretError::Conflict);
    }
    audit.append(tx, key.id, key.selector, EditOutcome::Edited)?;
    Ok(EditSettlement {
        reply: EditReply::Accepted {
            revision,
            expires_at: audit.expiry,
            successor: None,
        },
        changes: vec![SecretChange::capture(tx, key.id)?],
    })
}

fn rescope(
    tx: &Transaction<'_>,
    audit: &EditAudit<'_>,
    source: &ManagementTarget,
    prepared: &SelectedVersion,
    destination: &EditSelector,
    revision: i64,
) -> Result<EditSettlement> {
    let changes = move_grant::cut_over(tx, source, prepared, audit.now)?;
    let key = audit.key;
    let target = &prepared.context;
    audit.append(tx, key.id, key.selector, EditOutcome::Retired)?;
    audit.append(tx, &target.id, destination, EditOutcome::Activated)?;
    Ok(EditSettlement {
        reply: EditReply::Accepted {
            revision,
            expires_at: None,
            successor: Some(EditSuccessor {
                secret_id: target.id.clone(),
                revision: 1,
                expires_at: target.expires_at,
            }),
        },
        changes,
    })
}

pub(crate) fn recover(
    tx: &Transaction<'_>,
    intent: &ReceiptIntent,
    source: &ManagementTarget,
    now: i64,
    admit_new: impl FnOnce() -> Result<()>,
) -> Result<EditSettlement> {
    let key = ReceiptKey::for_recovery(intent)?;
    if let Some(receipt) = key.find(tx, now)? {
        return key
            .authorize_reply(tx, receipt.reply, now)
            .map(EditSettlement::replay);
    }
    let current = source.current.revision;
    if current < key.expected_revision {
        return Err(SecretError::Conflict);
    }
    admit_new()?;
    let (reply, changes) = if current == key.expected_revision {
        let revision = next_revision(current)?;
        let updated = tx.execute(
            "UPDATE secret_records SET revision=?1 WHERE id=?2 AND device_id=?3 AND revision=?4",
            params![revision, key.id, key.device, current],
        )?;
        if updated != 1 {
            return Err(SecretError::Unavailable);
        }
        let change = SecretChange::capture(tx, key.id)?;
        if change.revision != revision {
            return Err(SecretError::Unavailable);
        }
        (EditReply::Abandoned { revision }, vec![change])
    } else {
        (
            EditReply::OutcomeUnavailable { revision: current },
            Vec::new(),
        )
    };
    key.record(tx, &reply, None, now)?;
    Ok(EditSettlement { reply, changes })
}

fn request_digest(context: &EditContext, sealed_digest: Option<&[u8; 32]>) -> Result<[u8; 32]> {
    digest(&("build.secrets.edit.receipt.v1", context, sealed_digest))
}

fn digest<T: serde::Serialize>(value: &T) -> Result<[u8; 32]> {
    let bytes = serde_json::to_vec(value).map_err(|_| SecretError::Invalid)?;
    Ok(Sha256::digest(bytes).into())
}

struct ReceiptKey<'a> {
    device: &'a str,
    actor: &'a str,
    operation: &'a str,
    id: &'a str,
    expected_revision: i64,
    selector: &'a EditSelector,
    selector_digest: [u8; 32],
}

struct StoredReceipt {
    reply: EditReply,
    request_digest: Option<Vec<u8>>,
}

impl<'a> ReceiptKey<'a> {
    fn for_apply(context: &'a EditContext) -> Result<Self> {
        Self::new(
            &context.device_id,
            &context.actor,
            &context.operation_id,
            &context.secret_id,
            context.expected_revision,
            &context.source,
        )
    }

    fn for_recovery(intent: &'a ReceiptIntent) -> Result<Self> {
        Self::new(
            &intent.device_id,
            intent.actor,
            &intent.operation_id,
            &intent.secret_id,
            intent.expected_revision,
            &intent.source,
        )
    }

    fn new(
        device: &'a str,
        actor: &'a str,
        operation: &'a str,
        id: &'a str,
        expected_revision: i64,
        selector: &'a EditSelector,
    ) -> Result<Self> {
        Ok(Self {
            device,
            actor,
            operation,
            id,
            expected_revision,
            selector,
            selector_digest: digest(selector)?,
        })
    }

    fn find(&self, tx: &Transaction<'_>, now: i64) -> Result<Option<StoredReceipt>> {
        let row = tx.query_row(
            "SELECT source_secret_id,expected_revision,source_selector_digest,status,source_revision,
                    request_digest,result_secret_id,result_revision,result_expires_at,abandonment_advanced
             FROM secret_edit_receipts WHERE device_id=?1 AND principal_id=?2 AND operation_id=?3
                AND settled_at>=?4",
            params![self.device, self.actor, self.operation, now.saturating_sub(RETENTION_SECONDS)],
            |row| self.read(row),
        ).optional()?;
        row.transpose()
    }

    fn read(&self, row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<StoredReceipt>> {
        let (id, expected, selector) = (
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, Vec<u8>>(2)?,
        );
        if id != self.id || expected != self.expected_revision || selector != self.selector_digest {
            return Ok(Err(SecretError::Conflict));
        }
        let revision = row.get(4)?;
        let reply = match row.get::<_, String>(3)?.as_str() {
            "accepted" => self.read_accepted(row, revision)?,
            "abandoned" if row.get::<_, bool>(9)? => EditReply::Abandoned { revision },
            "abandoned" => EditReply::OutcomeUnavailable { revision },
            _ => return Ok(Err(SecretError::Unavailable)),
        };
        Ok(Ok(StoredReceipt {
            reply,
            request_digest: row.get(5)?,
        }))
    }

    fn read_accepted(&self, row: &rusqlite::Row<'_>, revision: i64) -> rusqlite::Result<EditReply> {
        let secret_id: String = row.get(6)?;
        let expires_at = row.get(8)?;
        if secret_id == self.id {
            return Ok(EditReply::Accepted {
                revision,
                expires_at,
                successor: None,
            });
        }
        Ok(EditReply::Accepted {
            revision,
            expires_at: None,
            successor: Some(EditSuccessor {
                secret_id,
                revision: row.get(7)?,
                expires_at,
            }),
        })
    }

    fn authorize_reply(
        &self,
        tx: &Transaction<'_>,
        mut reply: EditReply,
        now: i64,
    ) -> Result<EditReply> {
        if let EditReply::Accepted { successor, .. } = &mut reply {
            if let Some(result) = successor {
                match self.authorize_successor(tx, &result.secret_id, now) {
                    Ok(()) => (),
                    Err(SecretError::Unavailable | SecretError::ProjectArchived) => {
                        *successor = None
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(reply)
    }

    fn authorize_successor(&self, tx: &Transaction<'_>, id: &str, now: i64) -> Result<()> {
        let destination = move_grant::stored_destination(
            tx,
            id,
            self.id,
            self.operation,
            self.device,
            self.actor,
        )?
        .ok_or(SecretError::Unavailable)?;
        edit_source(tx, self.device, self.actor, &destination, id, now)?;
        Ok(())
    }

    fn record(
        &self,
        tx: &Transaction<'_>,
        reply: &EditReply,
        request_digest: Option<&[u8; 32]>,
        now: i64,
    ) -> Result<()> {
        prune_expired(tx, now)?;
        // Make room before insertion so the new terminal reply is retained
        // even when thousands of entries share its settlement second.
        tx.execute(
            "DELETE FROM secret_edit_receipts WHERE (device_id,principal_id,operation_id) IN (
                SELECT device_id,principal_id,operation_id FROM secret_edit_receipts
                ORDER BY settled_at,device_id,principal_id,operation_id
                LIMIT MAX(0,(SELECT COUNT(*) FROM secret_edit_receipts)-?1))",
            [MAX_RECEIPTS - 1],
        )?;
        let (status, revision, result, expires_at, advanced) = match reply {
            EditReply::Accepted {
                revision,
                expires_at,
                successor,
            } => {
                let (id, result_revision, expiry) = successor
                    .as_ref()
                    .map(|row| (row.secret_id.as_str(), row.revision, row.expires_at))
                    .unwrap_or((self.id, *revision, *expires_at));
                (
                    "accepted",
                    *revision,
                    Some((id, result_revision)),
                    expiry,
                    None,
                )
            }
            EditReply::Abandoned { revision } => ("abandoned", *revision, None, None, Some(true)),
            EditReply::OutcomeUnavailable { revision } => {
                ("abandoned", *revision, None, None, Some(false))
            }
        };
        let (scope, scope_id) = scope_parts(self.selector);
        let inserted = tx.execute(
            "INSERT INTO secret_edit_receipts (
                device_id,principal_id,operation_id,source_scope,source_scope_id,source_selector_digest,
                source_secret_id,expected_revision,status,settled_at,source_revision,request_digest,
                result_secret_id,result_revision,result_expires_at,abandonment_advanced)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
            params![self.device, self.actor, self.operation, scope, scope_id,
                    self.selector_digest.as_slice(), self.id, self.expected_revision, status, now,
                    revision, request_digest.map(|digest| digest.as_slice()), result.map(|(id, _)| id),
                    result.map(|(_, rev)| rev), expires_at, advanced],
        )?;
        if inserted != 1 {
            return Err(SecretError::Unavailable);
        }
        Ok(())
    }
}

pub(crate) fn prune_expired(tx: &Transaction<'_>, now: i64) -> Result<()> {
    tx.execute(
        "DELETE FROM secret_edit_receipts WHERE settled_at<?1",
        [now.saturating_sub(RETENTION_SECONDS)],
    )?;
    Ok(())
}

#[derive(Clone, Copy)]
enum EditOutcome {
    Edited,
    Retired,
    Activated,
}

struct EditAudit<'a> {
    key: &'a ReceiptKey<'a>,
    value_mode: EditValueMode,
    prior_expiry: Option<i64>,
    expiry: Option<i64>,
    now: i64,
}

impl EditAudit<'_> {
    fn append(
        &self,
        tx: &Transaction<'_>,
        id: &str,
        selector: &EditSelector,
        outcome: EditOutcome,
    ) -> Result<()> {
        let (scope, scope_id) = scope_parts(selector);
        let key = self.key;
        let (label, previous_revision, prior_expiry, expiry) = match outcome {
            EditOutcome::Edited => (
                "edited",
                Some(key.expected_revision),
                self.prior_expiry,
                self.expiry,
            ),
            EditOutcome::Retired => (
                "move_retired",
                Some(key.expected_revision),
                self.prior_expiry,
                None,
            ),
            EditOutcome::Activated => ("move_activated", None, None, self.expiry),
        };
        let appended = tx.execute(
        "INSERT INTO secret_audit (
            secret_id,creator,project_id,owner_id,agent_id,conversation_id,generation,
            request_id,occurred_at,last_occurred_at,outcome,environment_id,stage_kind,
            task_id,comment_id,actor_kind,actor_id,edit_device_id,edit_operation_id,edit_origin_kind,
            edit_grant_scope,edit_previous_revision,edit_revision,edit_value_changed,
            edit_expiry_changed,edit_previous_expires_at,edit_expires_at)
         SELECT r.id,r.creator,:project,
            CASE WHEN :agent THEN COALESCE(b.owner_id,r.agent_owner_id,r.stage_owner_id) END,
            CASE WHEN :agent THEN COALESCE(b.agent_id,r.grant_agent_id) END,
            CASE WHEN :agent THEN COALESCE(b.conversation_id,r.grant_conversation_id) END,
            CASE WHEN :agent THEN COALESCE(b.generation,r.grant_generation) END,
            :request,:now,:now,:outcome,r.grant_environment_id,'settings_edit',
            t.task_id,t.comment_id,'device_user',:actor,r.device_id,:operation,r.stage_kind,
            r.grant_scope,:expected,r.revision,:value_changed,
            :expiry_changed,:prior_expiry,:expiry
         FROM secret_records r
         LEFT JOIN secret_final_bindings b ON b.secret_id=r.id AND b.operation_id=r.message_operation_id
         LEFT JOIN secret_task_bindings t ON t.secret_id=r.id AND t.operation_id=r.message_operation_id
         WHERE r.id=:id",
        named_params! {
            ":id": id, ":project": (scope != "environment").then_some(scope_id),
            ":agent": scope == "agent", ":request": uuid::Uuid::new_v4().to_string(),
            ":now": self.now, ":outcome": label, ":actor": key.actor,
            ":operation": key.operation, ":expected": previous_revision,
            ":value_changed": self.value_mode == EditValueMode::Replace,
            ":expiry_changed": self.prior_expiry != self.expiry,
            ":prior_expiry": prior_expiry, ":expiry": expiry,
        },
    )?;
        if appended != 1 {
            return Err(SecretError::Unavailable);
        }
        Ok(())
    }
}

fn scope_parts(selector: &EditSelector) -> (&'static str, &str) {
    match selector {
        EditSelector::Project { project_id } | EditSelector::TaskAttachments { project_id } => {
            ("project", project_id)
        }
        EditSelector::Environment { environment_id } => ("environment", environment_id),
        EditSelector::Agent { project_id, .. } => ("agent", project_id),
    }
}
