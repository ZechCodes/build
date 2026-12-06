//! Audit facts are selected by the already authorized logical ID.
use super::super::{metadata, records, SecretReadRetries};
use crate::api::v1::secrets::{
    AuditEvent, AuditPage, AuditPosition, ManagementAuditEdit, ManagementAuditEvent,
    ManagementAuditParams,
};
use crate::secrets::{Result, SecretError};
use crate::store::{ReadTransaction, StoreWriter};
use rusqlite::{params, Connection, Row, Transaction};

impl ReadTransaction<'_> {
    pub fn secret_management_audit(
        &self,
        device: &str,
        principal: &str,
        asked: &ManagementAuditParams,
    ) -> Result<AuditPage> {
        read(
            self.connection(),
            self.secret_retries,
            device,
            principal,
            asked,
        )
    }
}

impl StoreWriter {
    pub fn secret_management_audit(
        &self,
        device: &str,
        principal: &str,
        asked: &ManagementAuditParams,
    ) -> Result<AuditPage> {
        let connection = self.connection();
        let tx = connection.unchecked_transaction()?;
        let page = read(
            &tx,
            Some(&self.secret_read_retries),
            device,
            principal,
            asked,
        )?;
        tx.commit()?;
        Ok(page)
    }
}

fn read(
    connection: &Connection,
    retries: Option<&SecretReadRetries>,
    device: &str,
    principal: &str,
    asked: &ManagementAuditParams,
) -> Result<AuditPage> {
    if !(1..=100).contains(&asked.limit) {
        return Err(SecretError::Invalid);
    }
    let server_now = metadata::now().max(records::highwater(connection)?);
    super::authorize(
        connection,
        retries,
        device,
        principal,
        &asked.scope,
        &asked.secret_id,
        server_now,
    )?;
    let incarnation: String = connection.query_row(
        "SELECT value FROM meta WHERE key='sync_incarnation'",
        [],
        |row| row.get(0),
    )?;
    let hash = metadata::query_digest((
        "management-audit/sequence-asc/v1",
        incarnation,
        device,
        principal,
        &asked.scope,
        &asked.secret_id,
    ))?;
    let after: i64 = asked
        .after
        .as_deref()
        .map(|cursor| metadata::decode_cursor(cursor, &hash))
        .transpose()?
        .unwrap_or(0);
    if after < 0 {
        return Err(SecretError::Invalid);
    }
    let mut events = events(connection, &asked.secret_id, after, asked.limit + 1)?;
    let has_more = events.len() > asked.limit;
    events.truncate(asked.limit);
    let next = events
        .last()
        .filter(|_| has_more)
        .map(|event| metadata::encode_cursor(hash, event.sequence).map(AuditPosition::Scoped))
        .transpose()?;
    Ok(AuditPage {
        events: events.into_iter().map(AuditEvent::Management).collect(),
        server_now,
        next,
    })
}

fn events(
    connection: &Connection,
    id: &str,
    after: i64,
    limit: usize,
) -> Result<Vec<ManagementAuditEvent>> {
    let mut statement = connection.prepare_cached(
        "SELECT a.sequence,a.secret_id,
            CASE WHEN u.principal_id IS NOT NULL THEN 'device_user'
                 WHEN a.actor_kind IS NOT NULL THEN a.actor_kind
                 WHEN a.outcome IN ('created','attached') THEN 'device_user'
                 WHEN a.outcome IN ('released','secret_unavailable','secret_expired','secret_revoked') THEN 'agent'
            END,
            COALESCE(u.principal_id,a.actor_id,
                CASE WHEN a.outcome IN ('created','attached') THEN a.creator
                     WHEN a.outcome IN ('released','secret_unavailable','secret_expired','secret_revoked') THEN a.agent_id
                END),
            a.occurred_at,a.attempt_count,a.last_occurred_at,a.outcome,
            a.edit_previous_revision,a.edit_revision,a.edit_value_changed,a.edit_expiry_changed,
            a.edit_previous_expires_at,a.edit_expires_at
         FROM secret_audit a INDEXED BY secret_audit_by_secret
         LEFT JOIN secret_audit_user_revocations u ON u.audit_sequence=a.sequence
         WHERE a.secret_id=?1 AND a.sequence>?2 ORDER BY a.sequence LIMIT ?3",
    )?;
    let rows = statement.query_map(params![id, after, limit as i64], event)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn event(row: &Row<'_>) -> rusqlite::Result<ManagementAuditEvent> {
    Ok(ManagementAuditEvent {
        sequence: row.get(0)?,
        secret_id: row.get(1)?,
        actor_kind: row.get(2)?,
        actor_id: row.get(3)?,
        occurred_at: row.get(4)?,
        attempt_count: row.get(5)?,
        last_occurred_at: row.get(6)?,
        outcome: row.get(7)?,
        edit: row
            .get::<_, Option<i64>>(9)?
            .map(|revision| {
                Ok::<_, rusqlite::Error>(ManagementAuditEdit {
                    previous_revision: row.get(8)?,
                    revision,
                    value_changed: row.get(10)?,
                    expiry_changed: row.get(11)?,
                    previous_expires_at: row.get(12)?,
                    expires_at: row.get(13)?,
                })
            })
            .transpose()?,
    })
}

/// Keep the existing lifecycle fact and its retention policy. The extra actor
/// fact uses its sequence so cleanup, rollback and pagination share one event.
pub(super) fn attribute_revocation(
    tx: &Transaction<'_>,
    id: &str,
    principal: &str,
    reason: &str,
) -> Result<()> {
    let changed = tx.execute(
        "INSERT INTO secret_audit_user_revocations(audit_sequence,principal_id)
         SELECT sequence,?1 FROM secret_audit
         WHERE sequence=?2 AND secret_id=?3 AND outcome=?4 AND stage_kind IN ('thread','settings_move')",
        params![principal, tx.last_insert_rowid(), id, reason],
    )?;
    if changed == 1 {
        Ok(())
    } else {
        Err(SecretError::Unavailable)
    }
}
