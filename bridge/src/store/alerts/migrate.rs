//! Turns what people were already waiting on into alerts, once, when a store
//! from before alerts opens. Watch settings need no step of their own: a row
//! without a level is read as the one its `watched` flag meant.
//!
//! Every batch commits with its position, and an alert's id names what it came
//! from, so an upgrade that stops half way goes on from there. None of it
//! makes a sound or leaves the user: they had all of it already.

use super::super::writer::StoreWriter;
use super::super::StoreError;
use super::{conditions, raising};
use crate::agent::Agent;
use crate::thread::ThreadItem;
use crate::tracker::TaskComment;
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
    Ok(!matches!(position(conn)?, Position::Done))
}

pub(in crate::store) fn migrate(writer: &StoreWriter) -> Result<(), StoreError> {
    while writer.transaction(migrate_batch)? {}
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
