//! Outcomes the hosted service refused for good (#1518).
//!
//! An `outcome_ack` of `refused` or `invalid` does not confirm an outcome, so
//! the inbox row stays unreported. This table keeps the refusal visible for
//! reconciliation (the reason only, never payload) and lets the socket's
//! reporter step past it: a refused outcome is offered again at most once
//! per [`REJECTED_OUTCOME_RETRY_MS`], and never holds back the outcomes
//! behind it. Nothing here touches the call itself, so no handler reruns.

use super::webhook_inbox::{WebhookCallId, WebhookCallState, WebhookFailureCode, WebhookOutcome};
use super::{Store, StoreError};
use rusqlite::types::Type;
use rusqlite::{params, Connection, Row};
use std::fmt;
use std::str::FromStr;

/// How long a refused outcome waits before it is offered again.
pub const REJECTED_OUTCOME_RETRY_MS: u64 = 3_600_000;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS webhook_outcome_rejections (
 device_id TEXT NOT NULL,
 device_epoch INTEGER NOT NULL,
 delivery_id TEXT NOT NULL,
 reason TEXT NOT NULL,
 first_rejected_at_ms INTEGER NOT NULL,
 last_rejected_at_ms INTEGER NOT NULL,
 attempts INTEGER NOT NULL,
 PRIMARY KEY (device_id, device_epoch, delivery_id)
) STRICT, WITHOUT ROWID;";

pub(super) fn install(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Why the hosted service refused an outcome. Redacted to the ack's word.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutcomeRejectionReason {
    Refused,
    Invalid,
}

impl OutcomeRejectionReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Refused => "refused",
            Self::Invalid => "invalid",
        }
    }
}

impl FromStr for OutcomeRejectionReason {
    type Err = String;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "refused" => Ok(Self::Refused),
            "invalid" => Ok(Self::Invalid),
            _ => Err(format!("unknown outcome rejection reason {value:?}")),
        }
    }
}

impl fmt::Display for OutcomeRejectionReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One outcome the hosted service refused, for reconciliation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookOutcomeRejection {
    pub id: WebhookCallId,
    pub reason: OutcomeRejectionReason,
    pub first_rejected_at_ms: u64,
    pub last_rejected_at_ms: u64,
    pub attempts: u64,
}

impl Store {
    /// Record that the hosted service refused this call's outcome. Repeats
    /// count up and keep the latest reason.
    pub fn webhook_record_outcome_rejection(
        &self,
        id: &WebhookCallId,
        reason: OutcomeRejectionReason,
        now_ms: u64,
    ) -> Result<(), StoreError> {
        let epoch = sql_u64(id.device_epoch)?;
        let now = sql_u64(now_ms)?;
        self.in_transaction(|tx| {
            tx.execute(
                "INSERT INTO webhook_outcome_rejections
                 (device_id, device_epoch, delivery_id, reason,
                  first_rejected_at_ms, last_rejected_at_ms, attempts)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5, 1)
                 ON CONFLICT (device_id, device_epoch, delivery_id) DO UPDATE SET
                  reason=excluded.reason, last_rejected_at_ms=excluded.last_rejected_at_ms,
                  attempts=attempts+1",
                params![id.device_id, epoch, id.delivery_id, reason.as_str(), now],
            )?;
            Ok(())
        })
    }

    /// Every refused outcome whose call is still unreported, oldest refusal
    /// first.
    pub fn webhook_outcome_rejections(
        &self,
        limit: usize,
    ) -> Result<Vec<WebhookOutcomeRejection>, StoreError> {
        self.with_read(|read| {
            let conn = read.connection();
            let rows = conn
                .prepare_cached(
                    "SELECT r.device_id, r.device_epoch, r.delivery_id, r.reason,
                     r.first_rejected_at_ms, r.last_rejected_at_ms, r.attempts
                     FROM webhook_outcome_rejections r JOIN webhook_inbox i
                     USING (device_id, device_epoch, delivery_id)
                     WHERE i.reported=0
                     ORDER BY r.first_rejected_at_ms, r.device_id, r.device_epoch, r.delivery_id
                     LIMIT ?1",
                )?
                .query_map([limit as i64], rejection_from_row)?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })?
    }

    /// Unreported outcomes to offer the hosted service now, oldest first:
    /// the inbox's unreported outcomes, minus those refused within the last
    /// [`REJECTED_OUTCOME_RETRY_MS`].
    pub fn webhook_outcomes_to_report(
        &self,
        now_ms: u64,
        limit: usize,
    ) -> Result<Vec<WebhookOutcome>, StoreError> {
        self.with_read(|read| {
            let retry_before = sql_u64(now_ms.saturating_sub(REJECTED_OUTCOME_RETRY_MS))?;
            let conn = read.connection();
            let rows = conn
                .prepare_cached(
                    "SELECT i.device_id, i.device_epoch, i.delivery_id, i.hook_id,
                     i.handler_revision, i.state, i.failure_code, i.settled_at_ms, i.operation_id
                     FROM webhook_inbox i LEFT JOIN webhook_outcome_rejections r
                     USING (device_id, device_epoch, delivery_id)
                     WHERE i.reported=0 AND i.state IN ('delivered','script_failed','refused')
                     AND (r.last_rejected_at_ms IS NULL OR r.last_rejected_at_ms<=?1)
                     ORDER BY i.settled_at_ms, i.device_id, i.device_epoch, i.delivery_id
                     LIMIT ?2",
                )?
                .query_map(params![retry_before, limit as i64], outcome_from_row)?
                .collect::<Result<_, _>>()?;
            Ok(rows)
        })?
    }
}

fn sql_u64(value: u64) -> Result<i64, StoreError> {
    i64::try_from(value)
        .map_err(|_| StoreError::WebhookInbox(super::webhook_inbox::WebhookInboxError::Invalid))
}

fn u64_at(row: &Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    u64::try_from(value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(index, Type::Integer, Box::new(error))
    })
}

fn parsed_at<T>(row: &Row<'_>, index: usize) -> rusqlite::Result<T>
where
    T: FromStr,
    T::Err: std::error::Error + Send + Sync + 'static,
{
    let value: String = row.get(index)?;
    value.parse().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(error))
    })
}

fn call_id_at(row: &Row<'_>) -> rusqlite::Result<WebhookCallId> {
    Ok(WebhookCallId {
        device_id: row.get(0)?,
        device_epoch: u64_at(row, 1)?,
        delivery_id: row.get(2)?,
    })
}

fn rejection_from_row(row: &Row<'_>) -> rusqlite::Result<WebhookOutcomeRejection> {
    let reason: String = row.get(3)?;
    let reason = reason.parse().map_err(|error: String| {
        rusqlite::Error::FromSqlConversionFailure(3, Type::Text, error.into())
    })?;
    Ok(WebhookOutcomeRejection {
        id: call_id_at(row)?,
        reason,
        first_rejected_at_ms: u64_at(row, 4)?,
        last_rejected_at_ms: u64_at(row, 5)?,
        attempts: u64_at(row, 6)?,
    })
}

fn outcome_from_row(row: &Row<'_>) -> rusqlite::Result<WebhookOutcome> {
    let failure_code: Option<String> = row.get(6)?;
    let failure_code = failure_code
        .map(|code| code.parse::<WebhookFailureCode>())
        .transpose()
        .map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(6, Type::Text, Box::new(error))
        })?;
    Ok(WebhookOutcome {
        id: call_id_at(row)?,
        hook_id: row.get(3)?,
        handler_revision: row.get(4)?,
        state: parsed_at::<WebhookCallState>(row, 5)?,
        failure_code,
        settled_at_ms: u64_at(row, 7)?,
        operation_id: row.get(8)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::webhook_inbox::*;

    fn call(delivery_id: &str) -> SealedWebhookCall {
        SealedWebhookCall {
            id: WebhookCallId {
                device_id: "dev-1".into(),
                device_epoch: 1,
                delivery_id: delivery_id.into(),
            },
            binding: WebhookBinding {
                hook_id: "hook-1".into(),
                handler_revision: "rev-1".into(),
                key_version: 1,
                target: WebhookTarget {
                    entity_id: "project-1".into(),
                    agent_id: "agent-1".into(),
                },
            },
            received_at_ms: 1_000,
            sealed: b"sealed".to_vec(),
        }
    }

    fn settle_refused(store: &Store, delivery_id: &str, at_ms: u64) -> WebhookCallId {
        let call = call(delivery_id);
        store.webhook_accept(&call).unwrap();
        let claimed = store.webhook_claim_next(at_ms, 60_000).unwrap().unwrap();
        assert_eq!(claimed.id, call.id);
        store
            .webhook_settle(
                &claimed.id,
                claimed.attempt,
                WebhookSettlement::Refused(WebhookFailureCode::HookRevoked),
                at_ms,
            )
            .unwrap();
        call.id
    }

    #[test]
    fn a_rejected_outcome_is_recorded_skipped_for_an_hour_and_never_blocks_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let first = settle_refused(&store, "first", 10);
        let second = settle_refused(&store, "second", 20);
        let now = 100_000;
        store
            .webhook_record_outcome_rejection(&first, OutcomeRejectionReason::Invalid, now)
            .unwrap();

        let offered = store.webhook_outcomes_to_report(now, 1).unwrap();
        assert_eq!(
            offered.iter().map(|o| &o.id).collect::<Vec<_>>(),
            vec![&second]
        );
        assert_eq!(store.webhook_unreported_outcomes(10).unwrap().len(), 2);

        let later = now + REJECTED_OUTCOME_RETRY_MS;
        let offered = store.webhook_outcomes_to_report(later, 10).unwrap();
        assert_eq!(
            offered.iter().map(|o| &o.id).collect::<Vec<_>>(),
            vec![&first, &second]
        );

        store
            .webhook_record_outcome_rejection(&first, OutcomeRejectionReason::Refused, later)
            .unwrap();
        assert_eq!(
            store.webhook_outcome_rejections(10).unwrap(),
            vec![WebhookOutcomeRejection {
                id: first.clone(),
                reason: OutcomeRejectionReason::Refused,
                first_rejected_at_ms: now,
                last_rejected_at_ms: later,
                attempts: 2,
            }]
        );

        store.webhook_mark_outcome_reported(&first).unwrap();
        assert!(store.webhook_outcome_rejections(10).unwrap().is_empty());
    }
}
