//! Turns what people were already waiting on into alerts, once, when a store
//! from before alerts opens. Watch settings need no step of their own: a row
//! without a level is read as the one its `watched` flag meant.
//!
//! Every batch commits with its position, and an alert's id names what it came
//! from, so an upgrade that stops half way goes on from there. None of it
//! makes a sound or leaves the user: they had all of it already.
//!
//! An older bridge may run again after that, and it writes no alerts. So every
//! open also catches up with what one left behind (`reconcile`).

use super::super::writer::StoreWriter;
use super::super::StoreError;
use super::{close, conditions, load, raising, settle};
use crate::agent::Agent;
use crate::alert::{AlertResolution, AlertState};
use crate::thread::{ThreadItem, ThreadMessage};
use crate::tracker::{Actor, TaskComment};
use rusqlite::{Connection, OptionalExtension, Transaction};

const DONE: &str = "done";
const BATCH: usize = 128;

/// Where the upgrade has got to: tasks first, then agents.
enum Position {
    Tasks(String),
    Agents(String),
    Done,
}

impl Position {
    fn parse(stored: &str) -> Self {
        match stored.split_once(':') {
            Some(("agents", after)) => Self::Agents(after.into()),
            Some(("tasks", after)) => Self::Tasks(after.into()),
            _ if stored == DONE => Self::Done,
            _ => Self::Tasks(String::new()),
        }
    }

    fn stored(&self) -> String {
        match self {
            Self::Tasks(after) => format!("tasks:{after}"),
            Self::Agents(after) => format!("agents:{after}"),
            Self::Done => DONE.into(),
        }
    }
}

fn position(conn: &Connection) -> Result<Position, StoreError> {
    let stored: Option<String> = conn
        .prepare_cached("SELECT value FROM meta WHERE key='alerts_backfill'")?
        .query_row([], |row| row.get(0))
        .optional()?;
    Ok(Position::parse(&stored.unwrap_or_default()))
}

/// Whether what is raised now was there before alerts were.
pub(super) fn migrating(conn: &Connection) -> Result<bool, StoreError> {
    Ok(!matches!(position(conn)?, Position::Done) || reconciling(conn)?)
}

/// The mark is a temporary table inside the reconcile's own transaction, so an
/// open with nothing to do writes nothing to the store.
fn reconciling(conn: &Connection) -> Result<bool, StoreError> {
    Ok(conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE name='alerts_reconciling')",
        )?
        .query_row([], |row| row.get(0))?)
}

pub(in crate::store) fn migrate(writer: &StoreWriter) -> Result<(), StoreError> {
    while writer.transaction(migrate_batch)? {}
    let rerouting = writer.alerts.rerouting();
    writer.transaction(|tx| {
        tx.execute_batch("CREATE TEMP TABLE alerts_reconciling(mark)")?;
        reconcile(tx, rerouting)?;
        tx.execute_batch("DROP TABLE temp.alerts_reconciling")?;
        Ok(())
    })
}

/// Catch up with what an older bridge wrote: questions with no alert, and open
/// alerts whose question or condition is over. It reads what is still pending
/// or open and the newest message of each agent, never the whole history.
///
/// A plain reply to an offer does not name it, so that offer stays open.
fn reconcile(tx: &Transaction<'_>, rerouting: bool) -> Result<(), StoreError> {
    close_ended_asks(tx)?;
    close_answered_offers(tx)?;
    raise_missing_asks(tx)?;
    raise_missing_offers(tx)?;
    conditions::retire_assignment_asks(tx)?;
    conditions::catch_up(tx)?;
    settle::catch_up(tx, rerouting)
}

/// An older bridge ends an ask by taking its mark off the comment, whether the
/// user replied, dismissed it or finished the task.
fn close_ended_asks(tx: &Transaction<'_>) -> Result<(), StoreError> {
    let ended = tx
        .prepare_cached(
            "SELECT alert.id FROM alerts AS alert
             JOIN tracker_comments AS comment ON comment.id=alert.source_item
             WHERE alert.state='open' AND alert.holder_agent IS NULL
             AND json_extract(alert.record,'$.kind')='ask'
             AND CASE WHEN json_valid(comment.record)
              THEN COALESCE(json_extract(comment.record,'$.ask_pending'),0)<>1 END",
        )?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for id in &ended {
        let Some(mut row) = load(tx, id)? else {
            continue;
        };
        let cleared = AlertResolution {
            by: Actor::User,
            at: super::super::now_rfc3339(),
            option_ids: Vec::new(),
            text: None,
            reason: None,
        };
        close(tx, &mut row, AlertState::Cleared, cleared)?;
    }
    Ok(())
}

fn close_answered_offers(tx: &Transaction<'_>) -> Result<(), StoreError> {
    let offers = tx
        .prepare_cached(
            "SELECT alert.source_item,agent.id,agent.record FROM alerts AS alert
             JOIN agents AS agent ON agent.id=alert.source_id
             WHERE alert.state='open' AND alert.holder_agent IS NULL
             AND alert.source_item IS NOT NULL",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<Vec<(String, String, String)>, _>>()?;
    for (offer, agent_id, record) in &offers {
        let Some(agent) = readable::<Agent>(record) else {
            continue;
        };
        if let Some((offered, reply)) = answered(tx, agent_id, offer)? {
            let chosen = offered.selected_options;
            raising::offer_answered(tx, &agent.thread.id, offer, chosen, &reply)?;
        }
    }
    Ok(())
}

/// The offer as it now reads and the message that answered it, looked for from
/// the newest message back to the offer itself.
fn answered(
    tx: &Transaction<'_>,
    agent_id: &str,
    offer: &str,
) -> Result<Option<(ThreadMessage, ThreadMessage)>, StoreError> {
    let mut newest_first = tx.prepare_cached(
        "SELECT json_extract(item,'$.data.id'),json_extract(item,'$.data.answers_options_of'),item
         FROM thread_items WHERE agent_id=?1 AND message=1 ORDER BY sequence DESC",
    )?;
    let mut rows = newest_first.query([agent_id])?;
    let mut reply = None;
    while let Some(row) = rows.next()? {
        if row.get::<_, Option<String>>(1)?.as_deref() == Some(offer) {
            reply = message(&row.get::<_, String>(2)?);
        }
        if row.get::<_, Option<String>>(0)?.as_deref() == Some(offer) {
            return Ok(message(&row.get::<_, String>(2)?).zip(reply));
        }
    }
    Ok(None)
}

fn message(raw: &str) -> Option<ThreadMessage> {
    match readable(raw) {
        Some(ThreadItem::Message(message)) => Some(message),
        _ => None,
    }
}

fn raise_missing_asks(tx: &Transaction<'_>) -> Result<(), StoreError> {
    let missing = tx
        .prepare_cached(
            "SELECT record FROM tracker_comments
             WHERE CASE WHEN json_valid(record) THEN json_extract(record,'$.ask_pending')=1 END
             AND NOT EXISTS(SELECT 1 FROM alerts WHERE alerts.id='al-'||tracker_comments.id)",
        )?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for asked in missing.iter().filter_map(|raw| readable(raw)) {
        raising::comment_inserted(tx, &asked)?;
    }
    Ok(())
}

fn raise_missing_offers(tx: &Transaction<'_>) -> Result<(), StoreError> {
    let offering = tx
        .prepare_cached(
            "SELECT agent.owner_id,agent.record FROM agents AS agent
             JOIN thread_items AS newest ON newest.agent_id=agent.id AND newest.sequence=(
              SELECT MAX(sequence) FROM thread_items WHERE agent_id=agent.id AND message=1)
             WHERE CASE WHEN json_valid(newest.item)
              THEN json_array_length(newest.item,'$.data.options')>0 END",
        )?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<(String, String)>, _>>()?;
    for (owner_id, record) in &offering {
        if let Some(agent) = readable::<Agent>(record) {
            migrate_offer(tx, owner_id, &agent)?;
        }
    }
    Ok(())
}

/// One batch. Answers whether there may be more.
pub(in crate::store) fn migrate_batch(tx: &Transaction<'_>) -> Result<bool, StoreError> {
    let next = match position(tx)? {
        Position::Done => return Ok(false),
        Position::Tasks(after) => match migrate_tasks(tx, &after)? {
            Some(last) => Position::Tasks(last),
            None => Position::Agents(String::new()),
        },
        Position::Agents(after) => match migrate_agents(tx, &after)? {
            Some(last) => Position::Agents(last),
            None => Position::Done,
        },
    };
    tx.execute(
        "INSERT OR REPLACE INTO meta (key,value) VALUES('alerts_backfill',?1)",
        [next.stored()],
    )?;
    Ok(true)
}

fn migrate_tasks(tx: &Transaction<'_>, after: &str) -> Result<Option<String>, StoreError> {
    let tasks = tx
        .prepare_cached("SELECT id FROM tracker_tasks WHERE id>?1 ORDER BY id LIMIT ?2")?
        .query_map((after, BATCH as i64), |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for task_id in &tasks {
        conditions::settle_task(tx, task_id)?;
        for asked in pending_asks(tx, task_id)? {
            raising::comment_inserted(tx, &asked)?;
        }
    }
    Ok(tasks.into_iter().next_back())
}

fn pending_asks(tx: &Transaction<'_>, task_id: &str) -> Result<Vec<TaskComment>, StoreError> {
    let records = tx
        .prepare_cached(
            "SELECT record FROM tracker_comments WHERE task_id=?1
             AND CASE WHEN json_valid(record) THEN json_extract(record,'$.ask_pending')=1 END",
        )?
        .query_map([task_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(records.iter().filter_map(|raw| readable(raw)).collect())
}

fn migrate_agents(tx: &Transaction<'_>, after: &str) -> Result<Option<String>, StoreError> {
    let agents = tx
        .prepare_cached("SELECT id,owner_id,record FROM agents WHERE id>?1 ORDER BY id LIMIT ?2")?
        .query_map((after, BATCH as i64), |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .collect::<Result<Vec<(String, String, String)>, _>>()?;
    for (_, owner_id, record) in &agents {
        if let Some(agent) = readable::<Agent>(record) {
            conditions::agent_written(tx, owner_id, &agent)?;
            migrate_offer(tx, owner_id, &agent)?;
        }
    }
    Ok(agents.into_iter().next_back().map(|(id, ..)| id))
}

/// An offer stands until somebody says something, so only the thread's newest
/// message can still be one.
fn migrate_offer(tx: &Transaction<'_>, owner_id: &str, agent: &Agent) -> Result<(), StoreError> {
    let newest: Option<String> = tx
        .prepare_cached(
            "SELECT item FROM thread_items WHERE agent_id=?1 AND message=1
             ORDER BY sequence DESC LIMIT 1",
        )?
        .query_row([&agent.id], |row| row.get(0))
        .optional()?;
    match newest.as_deref().and_then(readable::<ThreadItem>) {
        Some(item @ ThreadItem::Message(_)) => raising::item_inserted(tx, owner_id, agent, &item),
        _ => Ok(()),
    }
}

/// A row that no longer reads has nothing to carry over, and must not keep the
/// store from opening.
fn readable<T: serde::de::DeserializeOwned>(raw: &str) -> Option<T> {
    serde_json::from_str(raw).ok()
}
