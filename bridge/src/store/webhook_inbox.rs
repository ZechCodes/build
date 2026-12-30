//! Durable local inbox for sealed webhook calls.
//!
//! The socket accepts a call with [`Store::webhook_accept`] and acknowledges
//! it only once that returns: acceptance commits with FULL durability, since
//! the acknowledgement lets the relay drop its copy. A runner claims calls
//! oldest first, holds each for one attempt under a lease, and settles it.
//! Success moves the framed agent message into an outbox row with a
//! deterministic operation id in the same transaction, so the downstream
//! thread post can be retried any number of times and its own `operations`
//! receipt deduplicates it. Settled calls drop their sealed bytes and keep
//! a payload-free outcome until it is reported.
//!
//! States: `pending` → `running` → (`delivering` → `delivered` | `refused`)
//! | `script_failed` | `refused`. Local delivery status is not agent
//! execution; once delivered, the operation receipt tracks the agent.

mod model;
mod rows;

pub use model::*;
pub use rows::webhook_operation_id;

use super::{Store, StoreError};
use rows::*;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::collections::BTreeSet;

pub(super) fn install(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

impl Store {
    /// Store a call durably. `Duplicate` means the same call was already
    /// stored; a replay that changes anything but nothing is a `Conflict`.
    /// Either success may be acknowledged.
    pub fn webhook_accept(
        &self,
        call: &SealedWebhookCall,
    ) -> Result<WebhookAcceptance, StoreError> {
        validate_call(call)?;
        let digest = sealed_digest(&call.sealed);
        self.writer
            .durable_transaction(|tx| match stored_fingerprint(tx, &call.id)? {
                Some((binding, stored_digest))
                    if binding == call.binding && stored_digest == digest =>
                {
                    Ok(WebhookAcceptance::Duplicate)
                }
                Some(_) => Err(StoreError::WebhookInbox(WebhookInboxError::Conflict)),
                None => insert_call(tx, call, &digest).map(|()| WebhookAcceptance::Accepted),
            })
    }

    /// Hold the oldest pending call for one attempt until `now_ms + lease_ms`.
    pub fn webhook_claim_next(
        &self,
        now_ms: u64,
        lease_ms: u64,
    ) -> Result<Option<ClaimedWebhookCall>, StoreError> {
        let lease_until = sql_u64(now_ms.saturating_add(lease_ms))?;
        self.in_transaction(|tx| {
            let sql = format!(
                "UPDATE webhook_inbox SET state='running', attempt=attempt+1, lease_until_ms=?1
                 WHERE (device_id, device_epoch, delivery_id) = (
                   SELECT device_id, device_epoch, delivery_id FROM webhook_inbox
                   WHERE state='pending'
                   ORDER BY received_at_ms, device_id, device_epoch, delivery_id LIMIT 1)
                 RETURNING {BINDING_COLUMNS}, attempt, sealed"
            );
            let claimed = tx
                .prepare_cached(&sql)?
                .query_row([lease_until], claimed_from_row)
                .optional()?;
            Ok(claimed)
        })
    }

    /// Settle the attempt a claim returned. A claim that was recovered and
    /// claimed again is stale and cannot settle.
    pub fn webhook_settle(
        &self,
        id: &WebhookCallId,
        attempt: u32,
        settlement: WebhookSettlement,
        now_ms: u64,
    ) -> Result<(), StoreError> {
        let (device, epoch, delivery) = id_params(id)?;
        let now = sql_u64(now_ms)?;
        self.in_transaction(|tx| {
            let held: Option<u32> = tx
                .prepare_cached(&format!(
                    "SELECT attempt FROM webhook_inbox WHERE {KEY_MATCH} AND state='running'"
                ))?
                .query_row(params![device, epoch, delivery], |r| r.get(0))
                .optional()?;
            if held != Some(attempt) {
                return Err(stale());
            }
            let keyed = Keyed { tx, id, now };
            match settlement {
                WebhookSettlement::Succeeded { agent_input } => keyed.queue_message(agent_input),
                WebhookSettlement::ScriptFailed(code) => {
                    keyed.finish(WebhookCallState::ScriptFailed, code)
                }
                WebhookSettlement::Refused(code) => keyed.finish(WebhookCallState::Refused, code),
            }
        })
    }

    /// Return calls whose lease ran out. Returns how many calls changed.
    pub fn webhook_recover_expired(&self, now_ms: u64) -> Result<usize, StoreError> {
        self.recover_running(now_ms, false)
    }

    /// At startup every running call was interrupted, whatever its lease.
    pub fn webhook_recover_after_restart(&self, now_ms: u64) -> Result<usize, StoreError> {
        self.recover_running(now_ms, true)
    }

    fn recover_running(&self, now_ms: u64, all: bool) -> Result<usize, StoreError> {
        let now = sql_u64(now_ms)?;
        let interrupted = "state='running' AND (?2 OR lease_until_ms<=?1)";
        self.in_transaction(|tx| {
            let given_up = tx.execute(
                &format!(
                    "UPDATE webhook_inbox SET state='script_failed', failure_code=?3,
                     settled_at_ms=?1, sealed=NULL, lease_until_ms=NULL
                     WHERE {interrupted} AND attempt>=?4"
                ),
                params![
                    now,
                    all,
                    WebhookFailureCode::HandlerInterrupted.as_str(),
                    MAX_ATTEMPTS
                ],
            )?;
            let returned = tx.execute(
                &format!(
                    "UPDATE webhook_inbox SET state='pending', lease_until_ms=NULL
                     WHERE {interrupted}"
                ),
                params![now, all],
            )?;
            Ok(given_up + returned)
        })
    }

    /// Messages ready for their thread post now, in rotation order. Only the
    /// oldest message of each target is ever ready, so a target's messages
    /// post in the order they were queued; one waiting out a retry holds
    /// back its own target and no other.
    pub fn webhook_pending_messages(
        &self,
        now_ms: u64,
        limit: usize,
    ) -> Result<Vec<PendingWebhookMessage>, StoreError> {
        self.with_read(|read| {
            let sql = format!(
                "SELECT {BINDING_COLUMNS}, agent_input, operation_id FROM webhook_inbox m
                 WHERE state='delivering' AND COALESCE(retry_at_ms, 0)<=?1 AND {IS_TARGET_HEAD}
                 ORDER BY queue_position LIMIT ?2"
            );
            let conn = read.connection();
            let messages = conn
                .prepare_cached(&sql)?
                .query_map(
                    params![sql_u64(now_ms)?, limit as i64],
                    pending_message_from_row,
                )?
                .collect::<Result<_, _>>()?;
            Ok(messages)
        })?
    }

    /// Record that the thread post for `operation_id` landed. Repeating it
    /// is harmless; a different operation id is refused.
    pub fn webhook_mark_delivered(
        &self,
        id: &WebhookCallId,
        operation_id: &str,
        now_ms: u64,
    ) -> Result<(), StoreError> {
        let (device, epoch, delivery) = id_params(id)?;
        let now = sql_u64(now_ms)?;
        self.in_transaction(|tx| {
            let current: Option<(String, Option<String>)> = tx
                .prepare_cached(&format!(
                    "SELECT state, operation_id FROM webhook_inbox WHERE {KEY_MATCH}"
                ))?
                .query_row(params![device, epoch, delivery], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()?;
            let Some((state, Some(stored))) = current else {
                return Err(stale());
            };
            match (state.as_str(), stored == operation_id) {
                ("delivered", true) => Ok(()),
                ("delivering", true) => {
                    tx.execute(
                        &format!(
                            "UPDATE webhook_inbox SET state='delivered', settled_at_ms=?4,
                             agent_input=NULL, queue_position=NULL, retry_at_ms=NULL
                             WHERE {KEY_MATCH}"
                        ),
                        params![device, epoch, delivery, now],
                    )?;
                    Keyed { tx, id, now }.pass_the_turn()
                }
                _ => Err(stale()),
            }
        })
    }

    /// Record a failed post. The message keeps its place in its target's
    /// order, waits out a backoff that grows with each failure, and goes to
    /// the back of the rotation; after `MAX_POST_FAILURES` it settles as
    /// refused with `delivery_failed`.
    pub fn webhook_retry_message(
        &self,
        id: &WebhookCallId,
        now_ms: u64,
    ) -> Result<WebhookRetry, StoreError> {
        let now = sql_u64(now_ms)?;
        self.in_transaction(|tx| {
            let keyed = Keyed { tx, id, now };
            let failures = keyed.count_post_failure()?;
            if failures >= MAX_POST_FAILURES {
                keyed.finish(
                    WebhookCallState::Refused,
                    WebhookFailureCode::DeliveryFailed,
                )?;
                keyed.pass_the_turn()?;
                return Ok(WebhookRetry::GaveUp);
            }
            let retry_at_ms = now_ms.saturating_add(post_retry_delay_ms(failures));
            keyed.wait_until(retry_at_ms)?;
            Ok(WebhookRetry::Later { retry_at_ms })
        })
    }

    /// Hand a claim back untried, as if it had never been made: the target
    /// lookup that must precede the script did not answer, so the attempt
    /// it took is returned with it.
    pub fn webhook_release_claim(
        &self,
        id: &WebhookCallId,
        attempt: u32,
    ) -> Result<(), StoreError> {
        let (device, epoch, delivery) = id_params(id)?;
        self.in_transaction(|tx| {
            let released = tx.execute(
                &format!(
                    "UPDATE webhook_inbox SET state='pending', attempt=attempt-1,
                     lease_until_ms=NULL WHERE {KEY_MATCH} AND state='running' AND attempt=?4"
                ),
                params![device, epoch, delivery, attempt],
            )?;
            (released == 1).then_some(()).ok_or_else(stale)
        })
    }

    /// Refuse a queued message instead of posting it, for example because
    /// its target agent no longer exists.
    pub fn webhook_refuse_message(
        &self,
        id: &WebhookCallId,
        code: WebhookFailureCode,
        now_ms: u64,
    ) -> Result<(), StoreError> {
        let now = sql_u64(now_ms)?;
        self.in_transaction(|tx| {
            let keyed = Keyed { tx, id, now };
            keyed.require_state(WebhookCallState::Delivering)?;
            keyed.finish(WebhookCallState::Refused, code)?;
            keyed.pass_the_turn()
        })
    }

    /// Settled outcomes not yet reported, oldest first. Payload-free.
    pub fn webhook_unreported_outcomes(
        &self,
        limit: usize,
    ) -> Result<Vec<WebhookOutcome>, StoreError> {
        self.with_read(|read| {
            let sql = format!(
                "SELECT device_id, device_epoch, delivery_id, hook_id, handler_revision, state,
                 failure_code, settled_at_ms, operation_id FROM webhook_inbox
                 WHERE reported=0 AND state IN {TERMINAL_STATES}
                 ORDER BY settled_at_ms, device_id, device_epoch, delivery_id LIMIT ?1"
            );
            let conn = read.connection();
            let outcomes = conn
                .prepare_cached(&sql)?
                .query_map([limit as i64], outcome_from_row)?
                .collect::<Result<_, _>>()?;
            Ok(outcomes)
        })?
    }

    /// Record that a settled outcome was reported. Repeating it is harmless.
    pub fn webhook_mark_outcome_reported(&self, id: &WebhookCallId) -> Result<(), StoreError> {
        let (device, epoch, delivery) = id_params(id)?;
        let changed = self.in_transaction(|tx| {
            Ok(tx.execute(
                &format!(
                    "UPDATE webhook_inbox SET reported=1
                     WHERE {KEY_MATCH} AND state IN {TERMINAL_STATES}"
                ),
                params![device, epoch, delivery],
            )?)
        })?;
        if changed == 0 {
            return Err(stale());
        }
        Ok(())
    }

    /// Unsettled calls for one hook on one device.
    pub fn webhook_pending_summary(
        &self,
        device_id: &str,
        hook_id: &str,
    ) -> Result<WebhookPendingSummary, StoreError> {
        self.with_read(|read| {
            let sql = format!(
                "SELECT COUNT(*), MIN(received_at_ms) FROM webhook_inbox
                 WHERE device_id=?1 AND hook_id=?2 AND state IN {UNSETTLED_STATES}"
            );
            let conn = read.connection();
            let (count, oldest): (i64, Option<i64>) = conn
                .prepare_cached(&sql)?
                .query_row(params![device_id, hook_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(WebhookPendingSummary {
                count: count as u64,
                oldest_received_at_ms: oldest.map(|value| value as u64),
            })
        })?
    }

    /// Recipient key versions that calls still sealed under them need. A
    /// failed read is an error, never an empty set: an empty set would let
    /// the keyring delete keys a backlog still needs.
    pub fn webhook_retained_key_versions(&self) -> Result<BTreeSet<u64>, StoreError> {
        self.with_read(|read| retained_key_versions(read.connection()))?
    }

    /// Run `prune` with the retained key versions while still holding the
    /// writer, so no receipt commits between the scan and the prune. A failed
    /// scan returns the error without running `prune`. `prune` must not touch
    /// this store, await or use the network: it runs under the writer lock,
    /// which makes the lock order writer → key store.
    ///
    /// A receipt blocked behind the prune commits after it. The keyring's
    /// retention covers that one: see `webhook_runner`'s module docs.
    pub fn webhook_with_retained_key_versions<T>(
        &self,
        prune: impl FnOnce(&BTreeSet<u64>) -> T,
    ) -> Result<T, StoreError> {
        let conn = self.connection();
        let versions = retained_key_versions(&conn)?;
        Ok(prune(&versions))
    }

    /// Forget reported outcomes settled before `settled_before_ms`. A replay
    /// of a forgotten call is accepted again, so callers choose a horizon
    /// well past the relay's retention.
    pub fn webhook_prune_reported(&self, settled_before_ms: u64) -> Result<usize, StoreError> {
        let before = sql_u64(settled_before_ms)?;
        self.in_transaction(|tx| {
            Ok(tx.execute(
                "DELETE FROM webhook_inbox WHERE reported=1 AND settled_at_ms<?1",
                [before],
            )?)
        })
    }

    #[cfg(test)]
    fn webhook_sealed_bytes_for_test(&self, id: &WebhookCallId) -> Option<Vec<u8>> {
        self.webhook_column_for_test(id, "sealed")
    }

    #[cfg(test)]
    fn webhook_agent_input_for_test(&self, id: &WebhookCallId) -> Option<String> {
        self.webhook_column_for_test(id, "agent_input")
    }

    #[cfg(test)]
    fn webhook_column_for_test<T: rusqlite::types::FromSql>(
        &self,
        id: &WebhookCallId,
        column: &str,
    ) -> Option<T> {
        self.with_read(|read| {
            let (device, epoch, delivery) = id_params(id).unwrap();
            read.connection()
                .query_row(
                    &format!("SELECT {column} FROM webhook_inbox WHERE {KEY_MATCH}"),
                    params![device, epoch, delivery],
                    |r| r.get(0),
                )
                .unwrap()
        })
        .unwrap_or_default()
    }
}

/// One keyed row inside a writer transaction.
struct Keyed<'a, 'tx> {
    tx: &'a Transaction<'tx>,
    id: &'a WebhookCallId,
    now: i64,
}

impl Keyed<'_, '_> {
    fn require_state(&self, expected: WebhookCallState) -> Result<(), StoreError> {
        let (device, epoch, delivery) = id_params(self.id)?;
        let state: Option<WebhookCallState> = self
            .tx
            .prepare_cached(&format!(
                "SELECT state FROM webhook_inbox WHERE {KEY_MATCH}"
            ))?
            .query_row(params![device, epoch, delivery], |r| state_at(r, 0))
            .optional()?;
        (state == Some(expected)).then_some(()).ok_or_else(stale)
    }

    /// Success: the message and its operation id land with the settlement.
    fn queue_message(&self, agent_input: String) -> Result<(), StoreError> {
        if agent_input.len() > MAX_AGENT_INPUT_BYTES {
            return self.finish(
                WebhookCallState::ScriptFailed,
                WebhookFailureCode::HandlerOutputTooLarge,
            );
        }
        let (device, epoch, delivery) = id_params(self.id)?;
        self.tx.execute(
            &format!(
                "UPDATE webhook_inbox SET state='delivering', agent_input=?4, operation_id=?5,
                 queue_seq={NEXT_QUEUE_SEQ}, queue_position={NEXT_QUEUE_POSITION},
                 sealed=NULL, lease_until_ms=NULL WHERE {KEY_MATCH}"
            ),
            params![
                device,
                epoch,
                delivery,
                agent_input,
                webhook_operation_id(self.id)
            ],
        )?;
        Ok(())
    }

    /// A terminal failure: drop every payload and keep only the outcome.
    fn finish(&self, state: WebhookCallState, code: WebhookFailureCode) -> Result<(), StoreError> {
        let (device, epoch, delivery) = id_params(self.id)?;
        self.tx.execute(
            &format!(
                "UPDATE webhook_inbox SET state=?4, failure_code=?5, settled_at_ms=?6,
                 sealed=NULL, agent_input=NULL, operation_id=NULL, lease_until_ms=NULL,
                 queue_position=NULL, retry_at_ms=NULL WHERE {KEY_MATCH}"
            ),
            params![
                device,
                epoch,
                delivery,
                state.as_str(),
                code.as_str(),
                self.now
            ],
        )?;
        Ok(())
    }

    /// One more failed post for this queued message; returns the new count.
    fn count_post_failure(&self) -> Result<u32, StoreError> {
        let (device, epoch, delivery) = id_params(self.id)?;
        let failures: Option<u32> = self
            .tx
            .prepare_cached(&format!(
                "UPDATE webhook_inbox SET post_failures=post_failures+1
                 WHERE {KEY_MATCH} AND state='delivering' RETURNING post_failures"
            ))?
            .query_row(params![device, epoch, delivery], |r| r.get(0))
            .optional()?;
        failures.ok_or_else(stale)
    }

    /// Hold this queued message until `retry_at_ms`, at the back of the
    /// rotation so every other target goes first.
    fn wait_until(&self, retry_at_ms: u64) -> Result<(), StoreError> {
        let (device, epoch, delivery) = id_params(self.id)?;
        self.tx.execute(
            &format!(
                "UPDATE webhook_inbox SET retry_at_ms=?4, queue_position={NEXT_QUEUE_POSITION}
                 WHERE {KEY_MATCH}"
            ),
            params![device, epoch, delivery, sql_u64(retry_at_ms)?],
        )?;
        Ok(())
    }

    /// This row has left the queue: its target's next message, if any, takes
    /// its turn at the back of the rotation, so a target with a backlog gets
    /// one post per round and never holds the front. `queue_seq` is unique
    /// among queued rows (each is one past the largest), so it names one row.
    fn pass_the_turn(&self) -> Result<(), StoreError> {
        let (device, epoch, delivery) = id_params(self.id)?;
        self.tx.execute(
            &format!(
                "UPDATE webhook_inbox SET queue_position={NEXT_QUEUE_POSITION}
                 WHERE state='delivering' AND queue_seq=(
                   SELECT MIN(o.queue_seq) FROM webhook_inbox o, webhook_inbox done
                   WHERE done.device_id=?1 AND done.device_epoch=?2 AND done.delivery_id=?3
                   AND o.state='delivering'
                   AND o.target_entity_id=done.target_entity_id
                   AND o.target_agent_id=done.target_agent_id)"
            ),
            params![device, epoch, delivery],
        )?;
        Ok(())
    }
}

fn stored_fingerprint(
    tx: &Transaction<'_>,
    id: &WebhookCallId,
) -> Result<Option<(WebhookBinding, Vec<u8>)>, StoreError> {
    let (device, epoch, delivery) = id_params(id)?;
    let sql =
        format!("SELECT {BINDING_COLUMNS}, sealed_digest FROM webhook_inbox WHERE {KEY_MATCH}");
    let stored = tx
        .prepare_cached(&sql)?
        .query_row(params![device, epoch, delivery], |row| {
            let (_, binding, _) = identity_from_row(row)?;
            Ok((binding, row.get(9)?))
        })
        .optional()?;
    Ok(stored)
}

fn insert_call(
    tx: &Transaction<'_>,
    call: &SealedWebhookCall,
    digest: &[u8],
) -> Result<(), StoreError> {
    let (device, epoch, delivery) = id_params(&call.id)?;
    let binding = &call.binding;
    tx.prepare_cached(&format!(
        "INSERT INTO webhook_inbox ({BINDING_COLUMNS}, sealed, sealed_digest, state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'pending')"
    ))?
    .execute(params![
        device,
        epoch,
        delivery,
        binding.hook_id,
        binding.handler_revision,
        sql_u64(binding.key_version)?,
        binding.target.entity_id,
        binding.target.agent_id,
        sql_u64(call.received_at_ms)?,
        call.sealed,
        digest,
    ])?;
    Ok(())
}

fn claimed_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ClaimedWebhookCall> {
    let (id, binding, received_at_ms) = identity_from_row(row)?;
    Ok(ClaimedWebhookCall {
        id,
        binding,
        received_at_ms,
        attempt: row.get(9)?,
        sealed: row.get(10)?,
    })
}

fn pending_message_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PendingWebhookMessage> {
    let (id, binding, received_at_ms) = identity_from_row(row)?;
    Ok(PendingWebhookMessage {
        id,
        binding,
        received_at_ms,
        agent_input: row.get(9)?,
        operation_id: row.get(10)?,
    })
}

fn outcome_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<WebhookOutcome> {
    Ok(WebhookOutcome {
        id: WebhookCallId {
            device_id: row.get(0)?,
            device_epoch: u64_at(row, 1)?,
            delivery_id: row.get(2)?,
        },
        hook_id: row.get(3)?,
        handler_revision: row.get(4)?,
        state: state_at(row, 5)?,
        failure_code: optional_code_at(row, 6)?,
        settled_at_ms: u64_at(row, 7)?,
        operation_id: row.get(8)?,
    })
}

fn retained_key_versions(conn: &Connection) -> Result<BTreeSet<u64>, StoreError> {
    let sql =
        format!("SELECT DISTINCT key_version FROM webhook_inbox WHERE state IN {SEALED_STATES}");
    let versions = conn
        .prepare_cached(&sql)?
        .query_map([], |row| u64_at(row, 0))?
        .collect::<Result<_, _>>()?;
    Ok(versions)
}

#[cfg(test)]
mod tests;
