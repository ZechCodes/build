//! Schema, validation and row mapping for the hook registry.

use super::model::*;
use crate::store::webhook_inbox::{WebhookTarget, MAX_IDENTIFIER_BYTES};
use crate::store::StoreError;
use rusqlite::types::Type;
use rusqlite::{params, Connection, OptionalExtension, Row};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS webhook_hooks (
 registration_key TEXT PRIMARY KEY NOT NULL,
 hook_id TEXT UNIQUE,
 device_id TEXT NOT NULL,
 device_epoch INTEGER NOT NULL,
 project_id TEXT NOT NULL,
 target_entity_id TEXT NOT NULL,
 target_agent_id TEXT NOT NULL,
 handler_revision TEXT NOT NULL,
 label TEXT NOT NULL,
 state TEXT NOT NULL,
 created_at_ms INTEGER NOT NULL,
 key_version INTEGER NOT NULL,
 rotated_at_ms INTEGER NOT NULL,
 previous_valid_until_ms INTEGER,
 credential_issued INTEGER NOT NULL DEFAULT 0,
 revision INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS webhook_hooks_listing
 ON webhook_hooks(created_at_ms, hook_id) WHERE hook_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS webhook_hooks_by_target
 ON webhook_hooks(target_entity_id, target_agent_id, state);
CREATE TABLE IF NOT EXISTS webhook_hooks_revision (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 revision INTEGER NOT NULL
) STRICT;
INSERT OR IGNORE INTO webhook_hooks_revision (id, revision) VALUES (1, 0);
CREATE TABLE IF NOT EXISTS webhook_hook_operations (
 operation_id TEXT PRIMARY KEY NOT NULL,
 kind TEXT NOT NULL,
 hook_id TEXT NOT NULL,
 result TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS webhook_retired_targets (
 entity_id TEXT NOT NULL,
 agent_id TEXT NOT NULL,
 PRIMARY KEY (entity_id, agent_id)
) STRICT;
CREATE TABLE IF NOT EXISTS webhook_hook_delete_requests (
 operation_id TEXT PRIMARY KEY NOT NULL,
 hook_id TEXT NOT NULL,
 expected_pending INTEGER NOT NULL
) STRICT;";

/// The `agent_id` a retired-target marker holds for a whole entity.
pub(super) const WHOLE_ENTITY: &str = "";

pub(super) const COLUMNS: &str = "registration_key, hook_id, device_id, device_epoch, project_id, \
     target_entity_id, target_agent_id, handler_revision, label, state, created_at_ms, \
     key_version, rotated_at_ms, previous_valid_until_ms, credential_issued, revision";

/// States that hold a label: a second hook with the same project, target and
/// label recovers this one instead of registering again.
pub(super) const LABEL_HOLDING: &str = "('registering', 'active')";

pub(super) fn error(kind: WebhookHookError) -> StoreError {
    StoreError::WebhookHooks(kind)
}

pub(super) fn sql_u64(value: u64) -> Result<i64, StoreError> {
    i64::try_from(value).map_err(|_| error(WebhookHookError::Invalid))
}

fn u64_at(row: &Row<'_>, index: usize) -> rusqlite::Result<u64> {
    u64_from(index, row.get(index)?)
}

/// A stored count or time; a negative one is a damaged row, never zero.
fn u64_from(index: usize, value: i64) -> rusqlite::Result<u64> {
    u64::try_from(value).map_err(|failure| {
        rusqlite::Error::FromSqlConversionFailure(index, Type::Integer, Box::new(failure))
    })
}

fn state_at(row: &Row<'_>, index: usize) -> rusqlite::Result<WebhookHookState> {
    let value: String = row.get(index)?;
    value.parse().map_err(|failure: WebhookHookError| {
        rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(failure))
    })
}

pub(super) fn record_from_row(row: &Row<'_>) -> rusqlite::Result<WebhookHookRecord> {
    let previous: Option<i64> = row.get(13)?;
    Ok(WebhookHookRecord {
        registration_key: row.get(0)?,
        hook_id: row.get(1)?,
        device_id: row.get(2)?,
        device_epoch: u64_at(row, 3)?,
        project_id: row.get(4)?,
        target: WebhookTarget {
            entity_id: row.get(5)?,
            agent_id: row.get(6)?,
        },
        handler_revision: row.get(7)?,
        label: row.get(8)?,
        state: state_at(row, 9)?,
        created_at_ms: u64_at(row, 10)?,
        credential: WebhookCredentialMeta {
            key_version: u64_at(row, 11)?,
            rotated_at_ms: u64_at(row, 12)?,
            previous_valid_until_ms: previous.map(|value| u64_from(13, value)).transpose()?,
        },
        credential_issued: row.get(14)?,
        revision: u64_at(row, 15)?,
    })
}

pub(super) fn select_one(
    tx: &Connection,
    predicate: &str,
    value: &str,
) -> Result<Option<WebhookHookRecord>, StoreError> {
    Ok(tx
        .query_row(
            &format!("SELECT {COLUMNS} FROM webhook_hooks WHERE {predicate}"),
            [value],
            record_from_row,
        )
        .optional()?)
}

/// One hook for delivery. The row's values are decoded inside the query
/// callback and handed back as data, so a row that cannot be decoded is
/// told apart from the query itself failing (preparing, stepping, a busy
/// or unreadable store), which stays an error.
pub(super) fn select_for_delivery(
    tx: &Connection,
    hook_id: &str,
) -> Result<DeliveryHook, StoreError> {
    let row = tx
        .query_row(
            &format!("SELECT {COLUMNS} FROM webhook_hooks WHERE hook_id=?1"),
            [hook_id],
            |row| Ok(record_from_row(row)),
        )
        .optional()?;
    Ok(match row {
        None => DeliveryHook::Absent,
        Some(Ok(hook)) => DeliveryHook::Found(Box::new(hook)),
        Some(Err(_)) => DeliveryHook::Unreadable,
    })
}

pub(super) fn require_hook(
    tx: &Connection,
    hook_id: &str,
) -> Result<WebhookHookRecord, StoreError> {
    select_one(tx, "hook_id=?1", hook_id)?.ok_or(error(WebhookHookError::NotFound))
}

/// Advance the registry revision and return the new value.
pub(super) fn next_revision(tx: &Connection) -> Result<u64, StoreError> {
    let revision: i64 = tx.query_row(
        "UPDATE webhook_hooks_revision SET revision=revision+1 WHERE id=1 RETURNING revision",
        [],
        |row| row.get(0),
    )?;
    u64::try_from(revision).map_err(|_| error(WebhookHookError::Invalid))
}

pub(super) fn insert_reservation(
    tx: &Connection,
    hook: &NewWebhookHook,
    revision: u64,
) -> Result<(), StoreError> {
    let reserved = sql_u64(hook.reserved_at_ms)?;
    tx.execute(
        &format!(
            "INSERT INTO webhook_hooks ({COLUMNS})
             VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'registering', ?9, 0, ?9, NULL, 0, ?10)"
        ),
        params![
            hook.registration_key,
            hook.device_id,
            sql_u64(hook.device_epoch)?,
            hook.project_id,
            hook.target.entity_id,
            hook.target.agent_id,
            hook.handler_revision,
            hook.label,
            reserved,
            sql_u64(revision)?,
        ],
    )?;
    Ok(())
}

fn identifier(value: &str) -> bool {
    (1..=MAX_IDENTIFIER_BYTES).contains(&value.len()) && !value.chars().any(char::is_control)
}

fn label(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_LABEL_BYTES
        && !value.chars().any(char::is_control)
}

fn handler_revision(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

pub(super) fn validate_new(hook: &NewWebhookHook) -> Result<(), StoreError> {
    let identifiers = [
        &hook.registration_key,
        &hook.device_id,
        &hook.project_id,
        &hook.target.entity_id,
        &hook.target.agent_id,
    ];
    let valid = identifiers.iter().all(|value| identifier(value))
        && label(&hook.label)
        && handler_revision(&hook.handler_revision)
        && i64::try_from(hook.device_epoch).is_ok()
        && i64::try_from(hook.reserved_at_ms).is_ok();
    valid.then_some(()).ok_or(error(WebhookHookError::Invalid))
}

pub(super) fn validate_identifier(value: &str) -> Result<(), StoreError> {
    identifier(value)
        .then_some(())
        .ok_or(error(WebhookHookError::Invalid))
}

/// Whether an existing reservation describes the same hook as `hook`.
pub(super) fn same_hook(existing: &WebhookHookRecord, hook: &NewWebhookHook) -> bool {
    existing.device_id == hook.device_id
        && existing.device_epoch == hook.device_epoch
        && existing.project_id == hook.project_id
        && existing.target == hook.target
        && existing.handler_revision == hook.handler_revision
        && existing.label == hook.label
}

pub(super) fn progress_from_row(row: &Row<'_>) -> rusqlite::Result<WebhookCallProgress> {
    let settled_at_ms: Option<i64> = row.get(3)?;
    Ok(WebhookCallProgress {
        state: row.get(0)?,
        attempt: row.get(1)?,
        failure_code: row.get(2)?,
        settled_at_ms: settled_at_ms.and_then(|value| u64::try_from(value).ok()),
    })
}
