//! Schema, validation and row mapping for the webhook inbox. Nothing here
//! reads the sealed envelope beyond its length and digest.

use super::model::*;
use crate::store::StoreError;
use rusqlite::types::Type;
use rusqlite::Row;
use sha2::{Digest, Sha256};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS webhook_inbox (
 device_id TEXT NOT NULL,
 device_epoch INTEGER NOT NULL,
 delivery_id TEXT NOT NULL,
 hook_id TEXT NOT NULL,
 handler_revision TEXT NOT NULL,
 key_version INTEGER NOT NULL,
 target_entity_id TEXT NOT NULL,
 target_agent_id TEXT NOT NULL,
 received_at_ms INTEGER NOT NULL,
 sealed BLOB,
 sealed_digest BLOB NOT NULL,
 state TEXT NOT NULL,
 attempt INTEGER NOT NULL DEFAULT 0,
 lease_until_ms INTEGER,
 agent_input TEXT,
 operation_id TEXT,
 queue_seq INTEGER,
 queue_position INTEGER,
 post_failures INTEGER NOT NULL DEFAULT 0,
 retry_at_ms INTEGER,
 failure_code TEXT,
 settled_at_ms INTEGER,
 reported INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (device_id, device_epoch, delivery_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS webhook_inbox_by_state
 ON webhook_inbox(state, received_at_ms, device_id, device_epoch, delivery_id);
CREATE INDEX IF NOT EXISTS webhook_inbox_by_hook
 ON webhook_inbox(device_id, hook_id, state, received_at_ms);
CREATE INDEX IF NOT EXISTS webhook_inbox_by_delivery
 ON webhook_inbox(hook_id, delivery_id, device_epoch);
CREATE INDEX IF NOT EXISTS webhook_inbox_queue
 ON webhook_inbox(queue_position) WHERE state='delivering';
CREATE INDEX IF NOT EXISTS webhook_inbox_target_queue
 ON webhook_inbox(target_entity_id, target_agent_id, queue_seq) WHERE state='delivering';
CREATE INDEX IF NOT EXISTS webhook_inbox_unreported
 ON webhook_inbox(settled_at_ms) WHERE reported=0;";

/// The identity predicate every keyed statement shares; parameters 1–3.
pub(super) const KEY_MATCH: &str = "device_id=?1 AND device_epoch=?2 AND delivery_id=?3";
pub(super) const BINDING_COLUMNS: &str =
    "device_id, device_epoch, delivery_id, hook_id, handler_revision, key_version, \
     target_entity_id, target_agent_id, received_at_ms";
/// The next tail position in the outbox, behind every message waiting.
/// Evaluated inside the statement that moves a row there, so allocation and
/// the move share one transaction.
pub(super) const NEXT_QUEUE_POSITION: &str = "(SELECT COALESCE(MAX(queue_position), 0) + 1
 FROM webhook_inbox WHERE state='delivering')";
/// The next enqueue sequence: fixed when a message is queued and never
/// changed, so each target's messages keep their order however often the
/// rotation moves them.
pub(super) const NEXT_QUEUE_SEQ: &str = "(SELECT COALESCE(MAX(queue_seq), 0) + 1
 FROM webhook_inbox WHERE state='delivering')";
/// A queued message with no older message for the same target ahead of it.
/// `m` is the candidate row.
pub(super) const IS_TARGET_HEAD: &str = "NOT EXISTS (SELECT 1 FROM webhook_inbox o
 WHERE o.state='delivering' AND o.target_entity_id=m.target_entity_id
 AND o.target_agent_id=m.target_agent_id AND o.queue_seq<m.queue_seq)";
pub(super) const TERMINAL_STATES: &str = "('delivered','script_failed','refused')";
pub(super) const UNSETTLED_STATES: &str = "('pending','running','delivering')";
/// States whose rows still hold sealed bytes, and so still need their key.
pub(super) const SEALED_STATES: &str = "('pending','running')";

pub(super) fn validate_call(call: &SealedWebhookCall) -> Result<(), StoreError> {
    let identifiers = [
        call.id.device_id.as_str(),
        call.id.delivery_id.as_str(),
        call.binding.hook_id.as_str(),
        call.binding.handler_revision.as_str(),
        call.binding.target.entity_id.as_str(),
        call.binding.target.agent_id.as_str(),
    ];
    let numbers = [
        call.id.device_epoch,
        call.binding.key_version,
        call.received_at_ms,
    ];
    let valid = identifiers.iter().all(|value| valid_identifier(value))
        && numbers
            .into_iter()
            .all(|value| i64::try_from(value).is_ok())
        && !call.sealed.is_empty()
        && call.sealed.len() <= MAX_SEALED_BYTES;
    valid.then_some(()).ok_or(invalid())
}

fn valid_identifier(value: &str) -> bool {
    (1..=MAX_IDENTIFIER_BYTES).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_graphic())
}

pub(super) fn sealed_digest(sealed: &[u8]) -> Vec<u8> {
    Sha256::digest(sealed).to_vec()
}

/// The downstream operation id for a call: stable across retries and
/// restarts, distinct per call, and admissible as a thread-post
/// `operation_id`.
pub fn webhook_operation_id(id: &WebhookCallId) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"build.webhook-call.v1");
    for field in [id.device_id.as_bytes(), id.delivery_id.as_bytes()] {
        hasher.update((field.len() as u64).to_be_bytes());
        hasher.update(field);
    }
    hasher.update(id.device_epoch.to_be_bytes());
    let digest = hasher.finalize();
    let hex: String = digest[..16].iter().map(|b| format!("{b:02x}")).collect();
    format!("webhook-{hex}")
}

/// A `u64` as SQLite stores it. Values past `i64::MAX` are refused rather
/// than wrapped.
pub(super) fn sql_u64(value: u64) -> Result<i64, StoreError> {
    i64::try_from(value).map_err(|_| invalid())
}

pub(super) fn u64_at(row: &Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    u64::try_from(value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(index, Type::Integer, Box::new(error))
    })
}

fn parsed_at<T: std::str::FromStr<Err = WebhookInboxError>>(
    row: &Row<'_>,
    index: usize,
) -> rusqlite::Result<T> {
    let value: String = row.get(index)?;
    value.parse().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(error))
    })
}

pub(super) fn optional_code_at(
    row: &Row<'_>,
    index: usize,
) -> rusqlite::Result<Option<WebhookFailureCode>> {
    match row.get_ref(index)? {
        rusqlite::types::ValueRef::Null => Ok(None),
        _ => parsed_at(row, index).map(Some),
    }
}

pub(super) fn state_at(row: &Row<'_>, index: usize) -> rusqlite::Result<WebhookCallState> {
    parsed_at(row, index)
}

/// Reads the columns named by `BINDING_COLUMNS`, starting at index 0.
pub(super) fn identity_from_row(
    row: &Row<'_>,
) -> rusqlite::Result<(WebhookCallId, WebhookBinding, u64)> {
    let id = WebhookCallId {
        device_id: row.get(0)?,
        device_epoch: u64_at(row, 1)?,
        delivery_id: row.get(2)?,
    };
    let binding = WebhookBinding {
        hook_id: row.get(3)?,
        handler_revision: row.get(4)?,
        key_version: u64_at(row, 5)?,
        target: WebhookTarget {
            entity_id: row.get(6)?,
            agent_id: row.get(7)?,
        },
    };
    Ok((id, binding, u64_at(row, 8)?))
}

pub(super) fn id_params(id: &WebhookCallId) -> Result<(String, i64, String), StoreError> {
    Ok((
        id.device_id.clone(),
        sql_u64(id.device_epoch)?,
        id.delivery_id.clone(),
    ))
}

pub(super) fn invalid() -> StoreError {
    StoreError::WebhookInbox(WebhookInboxError::Invalid)
}

pub(super) fn stale() -> StoreError {
    StoreError::WebhookInbox(WebhookInboxError::StaleClaim)
}
