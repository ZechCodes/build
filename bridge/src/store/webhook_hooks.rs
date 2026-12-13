//! Bridge-local registry of the webhook hooks this device registered.
//!
//! Registration reserves a row under a fresh registration key before the
//! hosted call, durably, so a lost reply is retried with the same key and
//! recovers the same hosted hook. A retry that names the same project,
//! target and label recovers the existing reservation too. Activation
//! records the hosted hook id; only activated rows are listed. Every change
//! advances one registry revision, which `webhooks.changed` carries.
//!
//! The registry never holds a credential. Finished user operations keep a
//! secret-free result keyed by operation id so a retry replays it.

mod model;
mod rows;

pub use model::*;

use super::webhook_inbox::WebhookTarget;
use super::{Store, StoreError};
use rows::*;
use rusqlite::{params, Connection, OptionalExtension};

pub(super) fn install(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

impl Store {
    /// Reserve a hook before registering it with the hosted service. A
    /// reservation or active hook with the same project, target and label
    /// is returned instead, if its script is the same; another script is a
    /// conflict.
    pub fn webhook_hook_reserve(
        &self,
        hook: &NewWebhookHook,
    ) -> Result<WebhookHookRecord, StoreError> {
        validate_new(hook)?;
        self.writer.durable_transaction(|tx| {
            if let Some(existing) = select_one(tx, "registration_key=?1", &hook.registration_key)? {
                return recovered(existing, hook);
            }
            if let Some(existing) = label_holder(tx, hook)? {
                return recovered(existing, hook);
            }
            insert_reservation(tx, hook, next_revision(tx)?)?;
            select_one(tx, "registration_key=?1", &hook.registration_key)?
                .ok_or(error(WebhookHookError::NotFound))
        })
    }

    /// Record the hosted hook id for a reservation. Repeating it with the
    /// same id is a no-op; another id is a conflict.
    pub fn webhook_hook_activate(
        &self,
        registration_key: &str,
        hook_id: &str,
        created_at_ms: u64,
    ) -> Result<WebhookHookRecord, StoreError> {
        validate_identifier(hook_id)?;
        let created = sql_u64(created_at_ms)?;
        self.writer.durable_transaction(|tx| {
            let row = select_one(tx, "registration_key=?1", registration_key)?
                .ok_or(error(WebhookHookError::NotFound))?;
            if row.hook_id.as_deref() == Some(hook_id) {
                return Ok(row);
            }
            let claimed = select_one(tx, "hook_id=?1", hook_id)?.is_some();
            if row.state != WebhookHookState::Registering || claimed {
                return Err(error(WebhookHookError::Conflict));
            }
            tx.execute(
                "UPDATE webhook_hooks SET hook_id=?2, state='active', created_at_ms=?3,
                 key_version=1, rotated_at_ms=?3, previous_valid_until_ms=NULL, revision=?4
                 WHERE registration_key=?1",
                params![
                    registration_key,
                    hook_id,
                    created,
                    sql_u64(next_revision(tx)?)?
                ],
            )?;
            require_hook(tx, hook_id)
        })
    }

    /// Drop a reservation the hosted service refused. An activated hook is
    /// never abandoned; it is deleted instead.
    pub fn webhook_hook_abandon(&self, registration_key: &str) -> Result<(), StoreError> {
        self.in_transaction(
            |tx| match select_one(tx, "registration_key=?1", registration_key)? {
                None => Ok(()),
                Some(row) if row.state == WebhookHookState::Registering => {
                    tx.execute(
                        "DELETE FROM webhook_hooks WHERE registration_key=?1",
                        [registration_key],
                    )?;
                    Ok(())
                }
                Some(_) => Err(error(WebhookHookError::Conflict)),
            },
        )
    }

    pub fn webhook_hook(&self, hook_id: &str) -> Result<Option<WebhookHookRecord>, StoreError> {
        select_one(&self.connection(), "hook_id=?1", hook_id)
    }

    /// Activated hooks in creation order, optionally one project's.
    pub fn webhook_hooks_page(
        &self,
        page: &WebhookHookPage,
    ) -> Result<Vec<WebhookHookRecord>, StoreError> {
        if !(1..=MAX_PAGE_LIMIT).contains(&page.limit) {
            return Err(error(WebhookHookError::Invalid));
        }
        let after_ms = page
            .after
            .as_ref()
            .map(|cursor| sql_u64(cursor.created_at_ms))
            .transpose()?;
        let after_id = page.after.as_ref().map(|cursor| cursor.hook_id.as_str());
        let conn = self.connection();
        let mut statement = conn.prepare(&format!(
            "SELECT {COLUMNS} FROM webhook_hooks
             WHERE hook_id IS NOT NULL AND (?1 IS NULL OR project_id=?1)
               AND (?2 IS NULL OR (created_at_ms, hook_id) > (?2, ?3))
             ORDER BY created_at_ms, hook_id LIMIT ?4"
        ))?;
        let rows = statement.query_map(
            params![page.project_id, after_ms, after_id, page.limit],
            record_from_row,
        )?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn webhook_hooks_revision(&self) -> Result<u64, StoreError> {
        let revision: i64 = self.connection().query_row(
            "SELECT revision FROM webhook_hooks_revision WHERE id=1",
            [],
            |row| row.get(0),
        )?;
        u64::try_from(revision).map_err(|_| error(WebhookHookError::Invalid))
    }

    /// Record a rotation the hosted service confirmed. The credential was
    /// shown to the user, so the hook now has one.
    pub fn webhook_hook_record_rotation(
        &self,
        hook_id: &str,
        credential: &WebhookCredentialMeta,
    ) -> Result<WebhookHookRecord, StoreError> {
        self.in_transaction(|tx| apply_rotation(tx, hook_id, credential))
    }

    pub fn webhook_hook_set_state(
        &self,
        hook_id: &str,
        state: WebhookHookState,
    ) -> Result<WebhookHookRecord, StoreError> {
        self.in_transaction(|tx| apply_state(tx, hook_id, state))
    }

    /// The target agent is gone: its live hooks stop dispatching and its
    /// unfinished reservations are dropped. Returns the hooks it changed.
    pub fn webhook_hooks_target_removed(
        &self,
        target: &WebhookTarget,
    ) -> Result<Vec<WebhookHookRecord>, StoreError> {
        self.in_transaction(|tx| {
            mark_targets_missing(tx, &target.entity_id, Some(&target.agent_id))
        })
    }

    /// The whole entity is gone: every hook targeting any of its agents, as
    /// [`webhook_hooks_target_removed`](Self::webhook_hooks_target_removed).
    pub fn webhook_hooks_entity_removed(
        &self,
        entity_id: &str,
    ) -> Result<Vec<WebhookHookRecord>, StoreError> {
        self.in_transaction(|tx| mark_targets_missing(tx, entity_id, None))
    }

    /// Commit a finished user operation together with its effect, once. A
    /// repeat of the same operation is a no-op; the same id for another
    /// change is a conflict.
    pub fn webhook_hook_finish_operation(
        &self,
        operation: &WebhookHookOperation,
        state: Option<WebhookHookState>,
        rotation: Option<&WebhookCredentialMeta>,
    ) -> Result<(), StoreError> {
        validate_identifier(&operation.operation_id)?;
        self.in_transaction(|tx| {
            if let Some(existing) = stored_operation(tx, &operation.operation_id)? {
                let same = existing.kind == operation.kind && existing.hook_id == operation.hook_id;
                return same.then_some(()).ok_or(error(WebhookHookError::Conflict));
            }
            if let Some(state) = state {
                apply_state(tx, &operation.hook_id, state)?;
            }
            if let Some(credential) = rotation {
                apply_rotation(tx, &operation.hook_id, credential)?;
            }
            tx.execute(
                "INSERT INTO webhook_hook_operations (operation_id, kind, hook_id, result)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    operation.operation_id,
                    operation.kind.as_str(),
                    operation.hook_id,
                    operation.result.to_string(),
                ],
            )?;
            Ok(())
        })
    }

    /// This bridge's progress on some of a hook's calls, by delivery id: the
    /// inbox state, attempt, failure code and settlement time, never the
    /// sealed body or agent input. Ids the inbox doesn't hold are absent; a
    /// delivery id kept across pairing epochs reads from the newest one.
    pub fn webhook_call_progress(
        &self,
        hook_id: &str,
        delivery_ids: &[String],
    ) -> Result<std::collections::HashMap<String, WebhookCallProgress>, StoreError> {
        let conn = self.connection();
        let mut statement = conn.prepare_cached(
            "SELECT state, attempt, failure_code, settled_at_ms FROM webhook_inbox
             WHERE hook_id=?1 AND delivery_id=?2
             ORDER BY device_epoch DESC LIMIT 1",
        )?;
        let mut found = std::collections::HashMap::new();
        for delivery_id in delivery_ids {
            let progress = statement
                .query_row(params![hook_id, delivery_id], progress_from_row)
                .optional()?;
            if let Some(progress) = progress {
                found.insert(delivery_id.clone(), progress);
            }
        }
        Ok(found)
    }

    pub fn webhook_hook_operation(
        &self,
        operation_id: &str,
    ) -> Result<Option<WebhookHookOperation>, StoreError> {
        stored_operation(&self.connection(), operation_id)
    }
}

fn recovered(
    existing: WebhookHookRecord,
    hook: &NewWebhookHook,
) -> Result<WebhookHookRecord, StoreError> {
    same_hook(&existing, hook)
        .then_some(existing)
        .ok_or(error(WebhookHookError::Conflict))
}

fn label_holder(
    tx: &Connection,
    hook: &NewWebhookHook,
) -> Result<Option<WebhookHookRecord>, StoreError> {
    Ok(tx
        .query_row(
            &format!(
                "SELECT {COLUMNS} FROM webhook_hooks WHERE device_id=?1 AND project_id=?2
                 AND target_entity_id=?3 AND target_agent_id=?4 AND label=?5
                 AND state IN {LABEL_HOLDING}"
            ),
            params![
                hook.device_id,
                hook.project_id,
                hook.target.entity_id,
                hook.target.agent_id,
                hook.label
            ],
            record_from_row,
        )
        .optional()?)
}

/// Drop the unfinished reservations of `entity_id`'s agents (only
/// `agent_id` when given) and mark their live hooks target-missing.
fn mark_targets_missing(
    tx: &Connection,
    entity_id: &str,
    agent_id: Option<&str>,
) -> Result<Vec<WebhookHookRecord>, StoreError> {
    const TARGETED: &str = "target_entity_id=?1 AND (?2 IS NULL OR target_agent_id=?2)";
    tx.execute(
        &format!("DELETE FROM webhook_hooks WHERE {TARGETED} AND state='registering'"),
        params![entity_id, agent_id],
    )?;
    let mut statement = tx.prepare(&format!(
        "SELECT {COLUMNS} FROM webhook_hooks WHERE {TARGETED}
         AND state='active' ORDER BY created_at_ms, hook_id"
    ))?;
    let rows = statement.query_map(params![entity_id, agent_id], record_from_row)?;
    let affected: Vec<WebhookHookRecord> = rows.collect::<Result<_, _>>()?;
    affected
        .iter()
        .filter_map(|hook| hook.hook_id.as_deref())
        .map(|hook_id| apply_state(tx, hook_id, WebhookHookState::TargetMissing))
        .collect()
}

fn apply_state(
    tx: &Connection,
    hook_id: &str,
    state: WebhookHookState,
) -> Result<WebhookHookRecord, StoreError> {
    let row = require_hook(tx, hook_id)?;
    if row.state == state {
        return Ok(row);
    }
    if !row.state.may_become(state) {
        return Err(error(WebhookHookError::Conflict));
    }
    tx.execute(
        "UPDATE webhook_hooks SET state=?2, revision=?3 WHERE hook_id=?1",
        params![hook_id, state.as_str(), sql_u64(next_revision(tx)?)?],
    )?;
    require_hook(tx, hook_id)
}

fn apply_rotation(
    tx: &Connection,
    hook_id: &str,
    credential: &WebhookCredentialMeta,
) -> Result<WebhookHookRecord, StoreError> {
    let row = require_hook(tx, hook_id)?;
    if row.state.is_final() {
        return Err(error(WebhookHookError::Conflict));
    }
    // Rotations can commit v2 then v3 and reply v3 then v2: a superseded
    // reply keeps the current credential and revision.
    if row.credential.key_version >= credential.key_version {
        return Ok(row);
    }
    let previous = credential
        .previous_valid_until_ms
        .map(sql_u64)
        .transpose()?;
    tx.execute(
        "UPDATE webhook_hooks SET key_version=?2, rotated_at_ms=?3,
         previous_valid_until_ms=?4, credential_issued=1, revision=?5 WHERE hook_id=?1",
        params![
            hook_id,
            sql_u64(credential.key_version)?,
            sql_u64(credential.rotated_at_ms)?,
            previous,
            sql_u64(next_revision(tx)?)?,
        ],
    )?;
    require_hook(tx, hook_id)
}

fn stored_operation(
    conn: &Connection,
    operation_id: &str,
) -> Result<Option<WebhookHookOperation>, StoreError> {
    let row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT kind, hook_id, result FROM webhook_hook_operations WHERE operation_id=?1",
            [operation_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    row.map(|(kind, hook_id, result)| {
        Ok(WebhookHookOperation {
            operation_id: operation_id.to_owned(),
            kind: kind.parse().map_err(error)?,
            hook_id,
            result: serde_json::from_str(&result).map_err(|_| error(WebhookHookError::Invalid))?,
        })
    })
    .transpose()
}

#[cfg(test)]
mod tests;
