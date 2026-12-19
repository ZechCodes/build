//! Pending state is stored with each ask comment. The task-level token lets
//! readers recognize when retained timeline pages may contain resolved asks.
use super::{
    task_summaries, ReadTransaction, Store, StoreError, StoreWriter, TrackerTaskPublication,
};
use crate::tracker::{Actor, TaskComment};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

const TABLES: &str = "
CREATE INDEX IF NOT EXISTS tracker_comments_pending_asks ON tracker_comments(task_id, created_at, id)
 WHERE CASE WHEN json_valid(record) THEN json_extract(record,'$.ask_pending')=1 END;
CREATE INDEX IF NOT EXISTS tracker_comments_user_replies ON tracker_comments(task_id, created_at, id)
 WHERE CASE WHEN json_valid(record) THEN json_extract(record,'$.author.kind')='user' END;
CREATE TABLE IF NOT EXISTS tracker_ask_resolutions (
 task_id TEXT PRIMARY KEY REFERENCES tracker_tasks(id) ON DELETE CASCADE,
 revision TEXT NOT NULL
) WITHOUT ROWID;";

const HAS_LATER_REPLY: &str = "
SELECT EXISTS(SELECT 1 FROM tracker_comments
 WHERE task_id=?1 AND (created_at,id)>(?2,?3)
 AND CASE WHEN json_valid(record) THEN json_extract(record,'$.author.kind')='user' END)";

pub(super) fn install(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(TABLES)?;
    Ok(())
}

pub(super) fn on_comment_inserted(
    tx: &Transaction<'_>,
    comment: &TaskComment,
) -> Result<(), StoreError> {
    let position = params![comment.task_id, comment.created_at, comment.id];
    match &comment.author {
        Actor::User => {
            let resolved = tx
                .prepare_cached(
                    "UPDATE tracker_comments SET record=json_remove(record,'$.ask_pending')
                 WHERE task_id=?1 AND (created_at,id)<(?2,?3)
                 AND CASE WHEN json_valid(record) THEN json_extract(record,'$.ask_pending')=1 END",
                )?
                .execute(position)?;
            if resolved != 0 {
                advance_resolution(tx, &comment.task_id)?;
            }
        }
        Actor::Agent { .. } if comment.mentions_user => {
            let active: bool = tx.prepare_cached(
                "SELECT state='open' AND status NOT IN ('done','closed') FROM tracker_tasks WHERE id=?1",
            )?.query_row([&comment.task_id], |row| row.get(0))?;
            if !active {
                return Ok(());
            }
            let answered: bool = tx
                .prepare_cached(HAS_LATER_REPLY)?
                .query_row(position, |r| r.get(0))?;
            if !answered {
                tx.prepare_cached("UPDATE tracker_comments SET record=json_set(record,'$.ask_pending',json('true')) WHERE id=?1")?.execute([&comment.id])?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn latest_transient_mention(
    tx: &Transaction<'_>,
    task: &str,
) -> Result<Option<String>, StoreError> {
    Ok(tx.prepare_cached(
        "SELECT id FROM tracker_task_summary_facts WHERE task_id=?1 AND mentions=1 ORDER BY ulid DESC LIMIT 1",
    )?.query_row([task], |row| row.get(0)).optional()?)
}

pub(super) fn clear_finished_asks(tx: &Transaction<'_>, task: &str) -> Result<(), StoreError> {
    let resolved = tx.prepare_cached(
        "UPDATE tracker_comments SET record=json_remove(record,'$.ask_pending') WHERE task_id=?1
         AND CASE WHEN json_valid(record) THEN json_extract(record,'$.ask_pending')=1 END",
    )?.execute([task])?;
    if resolved != 0 {
        super::sync::touch_task(tx, task, true)?;
        advance_resolution(tx, task)?;
    }
    Ok(())
}

fn advance_resolution(tx: &Transaction<'_>, task_id: &str) -> Result<(), StoreError> {
    tx.prepare_cached(
        "INSERT INTO tracker_ask_resolutions(task_id,revision) VALUES (?1,?2)
         ON CONFLICT(task_id) DO UPDATE SET revision=excluded.revision",
    )?
    .execute(params![task_id, uuid::Uuid::new_v4().simple().to_string()])?;
    Ok(())
}

#[cfg(test)]
thread_local! {
    static BEFORE_DISMISS_ASK: std::cell::RefCell<Option<crate::test_support::off_lock::OffLockGate>> =
        const { std::cell::RefCell::new(None) };
}

impl Store {
    #[cfg(test)]
    pub(crate) fn pause_next_dismiss_ask_for_test(
        gate: crate::test_support::off_lock::OffLockGate,
    ) {
        BEFORE_DISMISS_ASK.with(|next| *next.borrow_mut() = Some(gate));
    }

    pub(crate) fn dismiss_task_ask(
        &self,
        project_key: &str,
        task_id: &str,
        comment_id: &str,
    ) -> Result<Option<TrackerTaskPublication>, StoreError> {
        #[cfg(test)]
        if let Some(gate) = BEFORE_DISMISS_ASK.with(|next| next.take()) {
            gate.arrive();
        }
        self.in_transaction(|tx| {
            let read = ReadTransaction::new(tx);
            let task = read
                .load_tracker_task(task_id)?
                .filter(|task| task.project_path == project_key)
                .ok_or_else(|| StoreError::TaskEditRejected(format!("unknown task_id: {task_id}")))?;
            let ask = read.load_tracker_comment(comment_id)?.filter(|comment| {
                comment.task_id == task_id && comment.mentions_user && matches!(comment.author, Actor::Agent { .. })
            }).ok_or_else(unknown_ask)?;
            if !ask.ask_pending {
                return Ok(None);
            }
            super::sync::touch_task(tx, task_id, true)?;
            tx.execute("UPDATE tracker_comments SET record=json_remove(record,'$.ask_pending') WHERE id=?1", [comment_id])?;
            advance_resolution(tx, task_id)?;
            task_summaries::ask_resolution_changed(tx, task_id)?;
            Ok(Some(TrackerTaskPublication {
                current: read.tracker_task_observation(task)?,
                related: Vec::new(),
                stall_cleared_ancestors: Vec::new(),
            }))
        })
    }

    pub(crate) fn task_ask_resolution(&self, task: &str) -> Result<Option<String>, StoreError> {
        ReadTransaction::new(&self.connection()).task_ask_resolution(task)
    }
}

impl ReadTransaction<'_> {
    pub(crate) fn task_ask_resolution(&self, task: &str) -> Result<Option<String>, StoreError> {
        Ok(self
            .connection()
            .prepare_cached("SELECT revision FROM tracker_ask_resolutions WHERE task_id=?1")?
            .query_row([task], |r| r.get(0))
            .optional()?)
    }
}

fn unknown_ask() -> StoreError {
    StoreError::TaskSummaryInvalid("unknown task ask comment".into())
}

/// Checkpoint the old task scan in the same writer transactions that publish
/// the new state. An interrupted upgrade can resume without reopening any
/// asks that the user has already read or answered.
pub(super) fn migrate(writer: &StoreWriter) -> Result<(), StoreError> {
    let mut position: String = writer
        .connection()
        .query_row(
            "SELECT value FROM meta WHERE key='task_asks_backfill'",
            [],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_default();
    while position != "done" {
        position = writer.transaction(|tx| migrate_batch(tx, &position))?;
    }
    Ok(())
}

fn migrate_batch(tx: &Transaction<'_>, after: &str) -> Result<String, StoreError> {
    let tasks = tx.prepare_cached("SELECT id, json_extract(record,'$.read_through') FROM tracker_tasks WHERE id>?1 ORDER BY id LIMIT 128")?
        .query_map([after], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    for (task, read) in &tasks {
        migrate_task(tx, task, read.as_deref().map(crate::tracker::summary::when))?;
    }
    let position = tasks.last().map_or("done", |(id, _)| id.as_str());
    tx.execute(
        "INSERT OR REPLACE INTO meta (key,value) VALUES('task_asks_backfill',?1)",
        [position],
    )?;
    Ok(position.into())
}

fn migrate_task(tx: &Transaction<'_>, task: &str, read: Option<&str>) -> Result<(), StoreError> {
    // The old mention rule required a watched, unfinished task. Use the
    // rebuilt task facts to preserve that eligibility during the upgrade.
    let has_unread_ask: bool = tx
        .prepare_cached(
            "SELECT EXISTS(
                 SELECT 1 FROM tracker_task_query_facts AS task
                 JOIN tracker_task_summary_facts AS fact ON fact.task_id=task.task_id
                 WHERE task.task_id=?1 AND task.watched=1 AND task.unfinished=1
                   AND fact.mentions=2 AND (?2 IS NULL OR fact.ulid>?2)
             )",
        )?
        .query_row(params![task, read], |r| r.get(0))?;
    if !has_unread_ask {
        return Ok(());
    }
    // Publish eligible mentions even when a later reply already answered them,
    // so cursors see the rebuilt attention state.
    super::sync::touch_task(tx, task, true)?;
    tx.prepare_cached(
        "UPDATE tracker_comments AS ask SET record=json_set(ask.record,'$.ask_pending',json('true'))
         WHERE ask.task_id=?1 AND ask.id IN (
           SELECT id FROM tracker_task_summary_facts
           WHERE task_id=?1 AND mentions=2 AND (?2 IS NULL OR ulid>?2)
         ) AND NOT EXISTS (
           SELECT 1 FROM tracker_comments AS reply
           WHERE reply.task_id=ask.task_id AND (reply.created_at,reply.id)>(ask.created_at,ask.id)
           AND CASE WHEN json_valid(reply.record) THEN json_extract(reply.record,'$.author.kind')='user' END
         )"
    )?.execute(params![task, read])?;
    task_summaries::ask_resolution_changed(tx, task)
}
