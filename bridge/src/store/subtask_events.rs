//! What a child's write says on its parent's timeline (Sub-tasks Plan 2,
//! #1217).
//!
//! `subtask_added` when a task comes to sit under a parent, and
//! `subtask_finished` when a child reaches Done or is closed. Both are written
//! from the one row write every task change goes through, inside the child's
//! transaction, so they cannot drift from the child's state whichever path
//! moved it (a tool, a review merge, a dispatch report).
//!
//! They are bookkeeping on the parent: Build is the actor, they do not count
//! as unread or as activity, and no tracker hears about them. The child's own
//! timeline says who did what.

use super::tracker::append_activity;
use super::StoreError;
use crate::tracker::{Actor, Task, TaskEvent, TaskEventKind};
use rusqlite::{OptionalExtension, Transaction};
use serde_json::json;

/// Write the parent's events for one child row write. `before` is the row
/// this write replaces, `None` for a new task.
pub(super) fn note_child_write(
    tx: &Transaction,
    before: Option<&Task>,
    task: &Task,
) -> Result<(), StoreError> {
    let Some(parent) = task.links.parent_task_id.as_deref() else {
        return Ok(());
    };
    let events: Vec<TaskEvent> = [added(before, task), finished(before, task)]
        .into_iter()
        .flatten()
        .map(|(kind, payload)| {
            TaskEvent::new(parent, Actor::Build, kind, payload, &task.updated_at)
        })
        .collect();
    if events.is_empty() || !parent_exists(tx, parent)? {
        return Ok(());
    }
    append_activity(tx, &[], &events)
}

fn added(before: Option<&Task>, task: &Task) -> Option<(TaskEventKind, serde_json::Value)> {
    let parent = task.links.parent_task_id.as_deref();
    (before.and_then(|before| before.links.parent_task_id.as_deref()) != parent).then(|| {
        (
            TaskEventKind::SubtaskAdded,
            json!({ "task_id": task.id, "number": task.number, "later": task.later }),
        )
    })
}

/// Once per finish: a child that was already Done or closed under this
/// parent, or that only now came to sit under it, is not finishing now.
fn finished(before: Option<&Task>, task: &Task) -> Option<(TaskEventKind, serde_json::Value)> {
    let finish = outcome(task)?;
    let before = before?;
    if before.links.parent_task_id != task.links.parent_task_id || outcome(before).is_some() {
        return None;
    }
    Some((
        TaskEventKind::SubtaskFinished,
        json!({ "task_id": task.id, "number": task.number, "outcome": finish }),
    ))
}

fn outcome(task: &Task) -> Option<&'static str> {
    task.terminal_status()
}

fn parent_exists(tx: &Transaction, parent: &str) -> Result<bool, StoreError> {
    Ok(tx
        .prepare_cached("SELECT 1 FROM tracker_tasks WHERE id=?1")?
        .query_row([parent], |_| Ok(()))
        .optional()?
        .is_some())
}

/// The parent a just-finished child leaves with every required sub-task
/// Done (3.3.2), when the child is itself a required one: not Later and not
/// a review child. Read off the summary counts, so a store whose summaries
/// are still rebuilding answers none.
const PARENT_ALL_REQUIRED_DONE: &str = "SELECT p.task_id FROM tracker_task_summaries c
    JOIN tracker_task_summaries p ON p.task_id=json_extract(c.record,'$.links.parent_task_id')
    WHERE c.task_id=?1
        AND COALESCE(json_extract(c.record,'$.later'),0)=0
        AND COALESCE(json_type(c.record,'$.review_summary'),'')<>'object'
        AND COALESCE(json_extract(c.record,'$.legacy_review'),0)<>1
        AND json_extract(p.record,'$.subtasks.required')>0
        AND json_extract(p.record,'$.subtasks.required')=json_extract(p.record,'$.subtasks.required_done')";

impl super::Store {
    /// Use the board's required-child counts, maintained in the task write
    /// transaction. A leaf has a summary row with no counts.
    pub(crate) fn has_unfinished_required_subtasks(
        &self,
        parent_id: &str,
    ) -> Result<bool, StoreError> {
        self.with_read(|read| has_unfinished_required_subtasks(read.connection(), parent_id))?
    }

    pub fn parent_with_all_required_done(
        &self,
        child_id: &str,
    ) -> Result<Option<String>, StoreError> {
        self.with_read(|read| parent_with_all_required_done(read.connection(), child_id))?
    }
}

pub(super) fn parent_with_all_required_done(
    conn: &rusqlite::Connection,
    child_id: &str,
) -> Result<Option<String>, StoreError> {
    Ok(conn
        .prepare_cached(PARENT_ALL_REQUIRED_DONE)?
        .query_row([child_id], |row| row.get(0))
        .optional()?)
}

pub(super) fn has_unfinished_required_subtasks(
    conn: &rusqlite::Connection,
    parent_id: &str,
) -> Result<bool, StoreError> {
    Ok(conn
        .prepare_cached(
            "SELECT COALESCE(json_extract(record,'$.subtasks.required') >
                json_extract(record,'$.subtasks.required_done'),0)
             FROM tracker_task_summaries WHERE task_id=?1",
        )?
        .query_row([parent_id], |row| row.get(0))?)
}
