//! Which stored notices were written to wake their agent.
//!
//! A notice from Build waits out its settle window before it wakes an idle
//! agent, and the queue that waits is only in memory. One row here, written in
//! the transaction that stores the notice, lets the next start tell a notice
//! whose wake was lost from one nobody was to be woken for — which is every
//! message stored before this table existed.
//!
//! A row is only ever read together with its message: once the message has
//! been given to the agent, or is gone, the row means nothing and is dropped.
use super::conversations::decode_thread_item_text;
use super::{Store, StoreError};
use crate::agent::Agent;
use crate::alert::AlertNoticeReceipt;
use crate::thread::{NoticeWake, ThreadItem, ThreadMessage};
use rusqlite::{params, Connection, Transaction};

/// `alert_id` is empty on a notice about no alert, and a notice that lists
/// several has a row for each. `handed` says the agent held that alert when
/// it was told of it, rather than that it no longer does. `at_once` says the
/// agent was waiting to hear the notice, so its wake skips the settle window.
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS notice_wakes (
    conversation_id TEXT NOT NULL,
    sequence        INTEGER NOT NULL,
    alert_id        TEXT NOT NULL,
    message_id      TEXT NOT NULL,
    agent_id        TEXT NOT NULL,
    handed          INTEGER NOT NULL,
    at_once         INTEGER NOT NULL,
    resume_workspace INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, sequence, alert_id)
) WITHOUT ROWID;
";

/// The message a row of `notice_wakes` is about, while it still waits to be
/// given to its agent: [`ThreadMessage::awaits_legacy_delivery`] as the
/// database reads it.
const WAITING_MESSAGE: &str = "thread_items.agent_id = notice_wakes.conversation_id
       AND thread_items.sequence = notice_wakes.sequence
       AND thread_items.message = 1
       AND json_extract(item, '$.data.id') = notice_wakes.message_id
       AND json_extract(item, '$.data.role') = 'user'
       AND json_extract(item, '$.data.operation_id') IS NULL
       AND json_extract(item, '$.data.seen_at') IS NULL
       AND IFNULL(json_extract(item, '$.data.delivery_status'), 'queued') = 'queued'";

pub(super) fn install(connection: &Connection) -> Result<(), StoreError> {
    connection.execute_batch(SCHEMA)?;
    let mut query = connection.prepare("PRAGMA table_info(notice_wakes)")?;
    let columns = query
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    drop(query);
    if !columns.iter().any(|column| column == "resume_workspace") {
        connection.execute(
            "ALTER TABLE notice_wakes ADD COLUMN resume_workspace INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

/// A message joined `agent`'s conversation: remember whom it is to wake.
pub(super) fn item_inserted(
    tx: &Transaction<'_>,
    agent: &Agent,
    item: &ThreadItem,
) -> Result<(), StoreError> {
    let ThreadItem::Message(message) = item else {
        return Ok(());
    };
    let Some(wake) = &message.wake else {
        return Ok(());
    };
    forget_given(tx, Some(&agent.id))?;
    let mut insert = tx.prepare_cached(
        "INSERT OR REPLACE INTO notice_wakes
             (conversation_id, sequence, alert_id, message_id, agent_id, handed, at_once, resume_workspace)
         VALUES (?1, ?2, ?3, ?4, ?5,
             EXISTS (SELECT 1 FROM alerts
                     WHERE id = ?3 AND state = 'open' AND holder_agent = ?5), ?6, ?7)",
    )?;
    for alert_id in alerts_told_of(message) {
        insert.execute(params![
            agent.id,
            message.sequence as i64,
            alert_id,
            message.id,
            wake.agent_id,
            wake.at_once,
            wake.resume_workspace
        ])?;
    }
    Ok(())
}

/// The alerts whose holding the message speaks of, or one empty id.
fn alerts_told_of(message: &ThreadMessage) -> Vec<&str> {
    let mut alerts: Vec<_> = message
        .settles_alert_notices
        .iter()
        .filter_map(|receipt| match receipt {
            AlertNoticeReceipt::Notice { holding, .. } => holding.as_deref(),
            AlertNoticeReceipt::Post { .. } => None,
        })
        .collect();
    if alerts.is_empty() {
        alerts.push("");
    }
    alerts
}

/// Drop the rows whose message no longer waits, in one conversation or all.
fn forget_given(tx: &Transaction<'_>, conversation_id: Option<&str>) -> Result<(), StoreError> {
    let scope = match conversation_id {
        Some(_) => "conversation_id = ?1",
        None => "?1 IS NULL",
    };
    tx.prepare_cached(&format!(
        "DELETE FROM notice_wakes WHERE {scope}
           AND NOT EXISTS (SELECT 1 FROM thread_items WHERE {WAITING_MESSAGE})"
    ))?
    .execute([conversation_id])?;
    Ok(())
}

/// A stored notice still waiting for the agent it was written to wake.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct WaitingNotice {
    pub wake: NoticeWake,
    pub message: ThreadMessage,
}

impl Store {
    pub(crate) fn comment_resume_waiting(
        &self,
        conversation: &str,
        agent: &str,
    ) -> Result<bool, StoreError> {
        self.with_read(|read| {
            Ok(read.connection().query_row(
                &format!(
                    "SELECT EXISTS (
                    SELECT 1 FROM notice_wakes JOIN thread_items ON {WAITING_MESSAGE}
                    WHERE notice_wakes.conversation_id = ?1 AND notice_wakes.agent_id = ?2
                        AND notice_wakes.resume_workspace = 1
                )"
                ),
                params![conversation, agent],
                |row| row.get(0),
            )?)
        })?
    }

    /// The notices whose agents are still to be woken, oldest first in each
    /// conversation.
    ///
    /// An ask handed to an agent counts only while the agent holds it. That it
    /// no longer does counts only if the agent was given the ask: told both at
    /// once, it has nothing left to do.
    pub(crate) fn waiting_notices(&self) -> Result<Vec<WaitingNotice>, StoreError> {
        self.with_read(|read| {
            let mut statement = read.connection().prepare_cached(&format!(
                "WITH waiting AS (
                    SELECT notice_wakes.*, thread_items.item
                    FROM notice_wakes JOIN thread_items ON {WAITING_MESSAGE}
                 )
                 SELECT agent_id, at_once, resume_workspace, conversation_id, item
                 FROM waiting AS wake
                 WHERE alert_id = ''
                    OR EXISTS (SELECT 1 FROM alerts
                               WHERE alerts.id = wake.alert_id
                                 AND state = 'open'
                                 AND holder_agent = wake.agent_id)
                    OR (handed = 0 AND NOT EXISTS (
                            SELECT 1 FROM waiting AS ask
                            WHERE ask.conversation_id = wake.conversation_id
                              AND ask.agent_id = wake.agent_id
                              AND ask.alert_id = wake.alert_id
                              AND ask.handed = 1))
                 GROUP BY conversation_id, sequence
                 ORDER BY conversation_id, sequence"
            ))?;
            let rows = statement.query_map([], |row| {
                let wake = NoticeWake {
                    agent_id: row.get(0)?,
                    at_once: row.get(1)?,
                    resume_workspace: row.get(2)?,
                };
                Ok((wake, row.get(3)?, row.get(4)?))
            })?;
            let mut waiting = Vec::new();
            for row in rows {
                let (wake, conversation_id, item): (NoticeWake, String, String) = row?;
                let decoded = decode_thread_item_text(&conversation_id, vec![item])?;
                waiting.extend(decoded.into_iter().filter_map(|item| match item {
                    ThreadItem::Message(message) => Some(WaitingNotice {
                        wake: wake.clone(),
                        message,
                    }),
                    ThreadItem::Event(_) => None,
                }));
            }
            Ok(waiting)
        })?
    }

    pub(crate) fn prune_delivered_notice_wakes(&self) -> Result<(), StoreError> {
        self.in_transaction(|tx| forget_given(tx, None))
    }
}
