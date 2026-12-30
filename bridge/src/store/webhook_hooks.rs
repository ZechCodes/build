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

use super::webhook_inbox::{WebhookBinding, WebhookCallId, WebhookFailureCode, WebhookTarget};
use super::{Store, StoreError};
use rows::*;
use rusqlite::{params, Connection, OptionalExtension};

/// The inbox call and the local run chosen for it. Use the same binding
/// checks at preflight and when accepting the post.
#[derive(Debug, Clone)]
pub(crate) struct WebhookPostAdmission {
    pub(crate) call: WebhookCallId,
    pub(crate) binding: WebhookBinding,
    pub(crate) project_id: String,
}

impl WebhookPostAdmission {
    pub(super) fn check(&self, tx: &rusqlite::Transaction<'_>) -> Result<(), StoreError> {
        let hook = select_for_delivery(tx, &self.binding.hook_id)?;
        let run = hook
            .resolve(&self.call, &self.binding, &self.project_id)
            .map_err(StoreError::WebhookPostRefused)?;
        if run != self.binding.target {
            return Err(StoreError::WebhookPostRefused(
                WebhookFailureCode::TargetMismatch,
            ));
        }
        Ok(())
    }
}

impl DeliveryHook {
    pub(crate) fn resolve(
        self,
        id: &WebhookCallId,
        binding: &WebhookBinding,
        project_id: &str,
    ) -> Result<WebhookTarget, WebhookFailureCode> {
        let Self::Found(hook) = self else {
            return Err(WebhookFailureCode::HookRevoked);
        };
        if hook.device_id != id.device_id || hook.device_epoch != id.device_epoch {
            return Err(WebhookFailureCode::HookRevoked);
        }
        match hook.state {
            WebhookHookState::Active => {}
            WebhookHookState::TargetMissing => return Err(WebhookFailureCode::TargetMissing),
            _ => return Err(WebhookFailureCode::HookRevoked),
        }
        if hook.project_id != project_id
            || hook.target.agent_id != binding.target.agent_id
            || hook.handler_revision != binding.handler_revision
        {
            return Err(WebhookFailureCode::TargetMismatch);
        }
        Ok(hook.target)
    }
}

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
            if target_retired(tx, &hook.target)? {
                return Err(error(WebhookHookError::TargetGone));
            }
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
            if !row.awaits_hook_id() || claimed {
                return Err(error(WebhookHookError::Conflict));
            }
            // A reservation whose target was retired meanwhile keeps that
            // state: the caller revokes the hosted hook it now has an id for.
            let state = match row.state {
                WebhookHookState::Registering => WebhookHookState::Active,
                retired => retired,
            };
            tx.execute(
                "UPDATE webhook_hooks SET hook_id=?2, state=?5, created_at_ms=?3,
                 key_version=1, rotated_at_ms=?3, previous_valid_until_ms=NULL, revision=?4
                 WHERE registration_key=?1",
                params![
                    registration_key,
                    hook_id,
                    created,
                    sql_u64(next_revision(tx)?)?,
                    state.as_str(),
                ],
            )?;
            require_hook(tx, hook_id)
        })
    }

    /// Drop a reservation the hosted service holds no hook for. An activated
    /// hook is never abandoned; it is deleted instead.
    pub fn webhook_hook_abandon(&self, registration_key: &str) -> Result<(), StoreError> {
        self.in_transaction(
            |tx| match select_one(tx, "registration_key=?1", registration_key)? {
                None => Ok(()),
                Some(row) if row.awaits_hook_id() => {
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

    pub async fn webhook_hook(
        &self,
        hook_id: &str,
    ) -> Result<Option<WebhookHookRecord>, StoreError> {
        self.webhook_read(|tx| select_one(tx, "hook_id=?1", hook_id))
            .await
    }

    /// The committed hook snapshot for the runner's preflight checks.
    /// Post acceptance rechecks the hook inside the receipt transaction.
    ///
    /// An `Err` is a failure to prepare or run the query or read the store,
    /// never a missing hook or a damaged row: a row that was read but holds
    /// values this version cannot use is [`DeliveryHook::Unreadable`].
    pub fn webhook_hook_for_delivery(&self, hook_id: &str) -> Result<DeliveryHook, StoreError> {
        self.with_read(|read| select_for_delivery(read.connection(), hook_id))?
    }

    /// Activated hooks in creation order, optionally one project's.
    pub async fn webhook_hooks_page(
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
        self.webhook_read(|tx| {
            let mut statement = tx.prepare(&format!(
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
        })
        .await
    }

    pub async fn webhook_hooks_revision(&self) -> Result<u64, StoreError> {
        let revision: i64 = self
            .webhook_read(|tx| {
                Ok(tx.query_row(
                    "SELECT revision FROM webhook_hooks_revision WHERE id=1",
                    [],
                    |row| row.get(0),
                )?)
            })
            .await?;
        u64::try_from(revision).map_err(|_| error(WebhookHookError::Invalid))
    }

    /// One snapshot from the read pool, so settings reads never queue behind
    /// the writer.
    async fn webhook_read<T>(
        &self,
        work: impl FnOnce(&Connection) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut read = self.read_pool().acquire().await;
        read.read(|tx| work(tx.connection()))?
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

    /// The target agent is gone: its live hooks stop dispatching, and a
    /// registration still in flight for it will find it gone. An unfinished
    /// reservation is kept, marked, because the hosted side may already hold
    /// its hook. Returns the hooks it changed.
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

    /// Settle the registry against the agents that exist at boot, before any
    /// registration can be in flight: another pairing's unfinished hooks are
    /// replaced, hooks whose target is gone are marked as on removal, and the
    /// retired-target markers, needed only while a registration may race a
    /// removal, are cleared. Returns the hooks it changed.
    pub fn webhook_hooks_reconcile_boot(
        &self,
        device_id: &str,
        live: &std::collections::HashSet<WebhookTarget>,
    ) -> Result<Vec<WebhookHookRecord>, StoreError> {
        self.in_transaction(|tx| {
            let mut changed = replace_other_pairings(tx, device_id)?;
            for target in held_targets(tx, device_id)? {
                if !live.contains(&target) {
                    changed.extend(mark_targets_missing(
                        tx,
                        &target.entity_id,
                        Some(&target.agent_id),
                    )?);
                }
            }
            tx.execute("DELETE FROM webhook_retired_targets", [])?;
            Ok(changed)
        })
    }

    /// `device_id`'s retired hooks whose hosted revocation is unconfirmed:
    /// reservations that may name a hosted hook, and recorded hooks whose
    /// delete has not committed. Another pairing's rows are never listed.
    pub async fn webhook_hooks_awaiting_revocation(
        &self,
        device_id: &str,
    ) -> Result<Vec<WebhookHookRecord>, StoreError> {
        self.webhook_read(|tx| {
            let mut statement = tx.prepare(&format!(
                "SELECT {COLUMNS} FROM webhook_hooks WHERE device_id=?1
                 AND state='target_missing' ORDER BY registration_key"
            ))?;
            let rows = statement.query_map([device_id], record_from_row)?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .await
    }

    /// The expected pending count a deletion under `operation_id` was first
    /// sent with, recorded now as `expected_pending` if it is new: a retry
    /// must repeat the request the hosted side may already have committed.
    pub fn webhook_hook_delete_request(
        &self,
        operation_id: &str,
        hook_id: &str,
        expected_pending: u64,
    ) -> Result<u64, StoreError> {
        validate_identifier(operation_id)?;
        let expected = sql_u64(expected_pending)?;
        self.writer.durable_transaction(|tx| {
            let stored: Option<(String, i64)> = tx
                .query_row(
                    "SELECT hook_id, expected_pending FROM webhook_hook_delete_requests
                     WHERE operation_id=?1",
                    [operation_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            let (stored_hook, stored_expected) = match stored {
                Some(found) => found,
                None => {
                    tx.execute(
                        "INSERT INTO webhook_hook_delete_requests
                         (operation_id, hook_id, expected_pending) VALUES (?1, ?2, ?3)",
                        params![operation_id, hook_id, expected],
                    )?;
                    (hook_id.to_owned(), expected)
                }
            };
            if stored_hook != hook_id {
                return Err(error(WebhookHookError::Conflict));
            }
            u64::try_from(stored_expected).map_err(|_| error(WebhookHookError::Invalid))
        })
    }

    /// Forget a deletion request the hosted side refused without committing,
    /// so the operation may be sent again with another count.
    pub fn webhook_hook_forget_delete_request(&self, operation_id: &str) -> Result<(), StoreError> {
        self.in_transaction(|tx| {
            tx.execute(
                "DELETE FROM webhook_hook_delete_requests WHERE operation_id=?1",
                [operation_id],
            )?;
            Ok(())
        })
    }

    /// Commit a finished user operation together with its effect, once. A
    /// repeat of the same operation is a no-op; the same id for another
    /// change is a conflict.
    pub fn webhook_hook_finish_operation(
        &self,
        operation: &WebhookHookOperation,
        state: Option<WebhookHookState>,
        rotation: Option<&WebhookCredentialMeta>,
    ) -> Result<bool, StoreError> {
        validate_identifier(&operation.operation_id)?;
        self.in_transaction(|tx| {
            if let Some(existing) = stored_operation(tx, &operation.operation_id)? {
                let same = existing.kind == operation.kind && existing.hook_id == operation.hook_id;
                return same
                    .then_some(false)
                    .ok_or(error(WebhookHookError::Conflict));
            }
            if let Some(state) = state {
                apply_state(tx, &operation.hook_id, state)?;
            }
            if let Some(credential) = rotation {
                apply_rotation(tx, &operation.hook_id, credential)?;
            }
            tx.execute(
                "DELETE FROM webhook_hook_delete_requests WHERE operation_id=?1",
                [&operation.operation_id],
            )?;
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
            Ok(true)
        })
    }

    /// This bridge's progress on some of a hook's calls, by delivery id: the
    /// inbox state, attempt, failure code and settlement time, never the
    /// sealed body or agent input. Ids the inbox doesn't hold are absent; a
    /// delivery id kept across pairing epochs reads from the newest one.
    pub async fn webhook_call_progress(
        &self,
        hook_id: &str,
        delivery_ids: &[String],
    ) -> Result<std::collections::HashMap<String, WebhookCallProgress>, StoreError> {
        self.webhook_read(|tx| {
            let mut statement = tx.prepare_cached(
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
        })
        .await
    }

    pub async fn webhook_hook_operation(
        &self,
        operation_id: &str,
    ) -> Result<Option<WebhookHookOperation>, StoreError> {
        self.webhook_read(|tx| stored_operation(tx, operation_id))
            .await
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

/// Mark the hooks and unfinished reservations of `entity_id`'s agents (only
/// `agent_id` when given) target-missing, and remember the target as retired
/// so a registration racing this one cannot reserve it afterwards. Returns
/// the activated hooks it changed.
fn mark_targets_missing(
    tx: &Connection,
    entity_id: &str,
    agent_id: Option<&str>,
) -> Result<Vec<WebhookHookRecord>, StoreError> {
    const TARGETED: &str = "target_entity_id=?1 AND (?2 IS NULL OR target_agent_id=?2)";
    tx.execute(
        "INSERT OR IGNORE INTO webhook_retired_targets (entity_id, agent_id) VALUES (?1, ?2)",
        params![entity_id, agent_id.unwrap_or(WHOLE_ENTITY)],
    )?;
    let mut statement = tx.prepare(&format!(
        "SELECT {COLUMNS} FROM webhook_hooks WHERE {TARGETED}
         AND state IN {LABEL_HOLDING} ORDER BY created_at_ms, registration_key"
    ))?;
    let rows = statement.query_map(params![entity_id, agent_id], record_from_row)?;
    let affected: Vec<WebhookHookRecord> = rows.collect::<Result<_, _>>()?;
    let mut changed = Vec::new();
    for hook in affected {
        let marked = force_state(tx, &hook.registration_key, WebhookHookState::TargetMissing)?;
        if marked.hook_id.is_some() {
            changed.push(marked);
        }
    }
    Ok(changed)
}

/// Whether a removal retired `target` (or its whole entity) since boot.
fn target_retired(tx: &Connection, target: &WebhookTarget) -> Result<bool, StoreError> {
    Ok(tx
        .query_row(
            "SELECT 1 FROM webhook_retired_targets WHERE entity_id=?1 AND agent_id IN (?2, ?3)",
            params![target.entity_id, target.agent_id, WHOLE_ENTITY],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// Every unfinished hook of another pairing becomes `pairing_replaced`: it
/// stays visible, and no change reaches it again.
fn replace_other_pairings(
    tx: &Connection,
    device_id: &str,
) -> Result<Vec<WebhookHookRecord>, StoreError> {
    let mut statement = tx.prepare(&format!(
        "SELECT {COLUMNS} FROM webhook_hooks WHERE device_id<>?1
         AND state NOT IN ('revoked', 'pairing_replaced') ORDER BY created_at_ms, registration_key"
    ))?;
    let rows = statement.query_map([device_id], record_from_row)?;
    let replaced: Vec<WebhookHookRecord> = rows.collect::<Result<_, _>>()?;
    let mut changed = Vec::new();
    for hook in replaced {
        let marked = force_state(
            tx,
            &hook.registration_key,
            WebhookHookState::PairingReplaced,
        )?;
        if marked.hook_id.is_some() {
            changed.push(marked);
        }
    }
    Ok(changed)
}

/// The targets `device_id`'s reservations and live hooks name.
fn held_targets(tx: &Connection, device_id: &str) -> Result<Vec<WebhookTarget>, StoreError> {
    let mut statement = tx.prepare(&format!(
        "SELECT DISTINCT target_entity_id, target_agent_id FROM webhook_hooks
         WHERE device_id=?1 AND state IN {LABEL_HOLDING}"
    ))?;
    let rows = statement.query_map([device_id], |row| {
        Ok(WebhookTarget {
            entity_id: row.get(0)?,
            agent_id: row.get(1)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// A state the registry assigns itself, whatever the row held.
fn force_state(
    tx: &Connection,
    registration_key: &str,
    state: WebhookHookState,
) -> Result<WebhookHookRecord, StoreError> {
    tx.execute(
        "UPDATE webhook_hooks SET state=?2, revision=?3 WHERE registration_key=?1",
        params![
            registration_key,
            state.as_str(),
            sql_u64(next_revision(tx)?)?
        ],
    )?;
    let hook = select_one(tx, "registration_key=?1", registration_key)?
        .ok_or(error(WebhookHookError::NotFound))?;
    forget_final_deletes(tx, hook)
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
    forget_final_deletes(tx, require_hook(tx, hook_id)?)
}

/// A hook nothing can change again needs no unconfirmed delete request:
/// those are kept only so a retry repeats what the hosted side may hold.
fn forget_final_deletes(
    tx: &Connection,
    hook: WebhookHookRecord,
) -> Result<WebhookHookRecord, StoreError> {
    if let (true, Some(hook_id)) = (hook.state.is_final(), hook.hook_id.as_deref()) {
        tx.execute(
            "DELETE FROM webhook_hook_delete_requests WHERE hook_id=?1",
            [hook_id],
        )?;
    }
    Ok(hook)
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
