//! Durable inputs and atomic marker transitions for the stalled task service.

use super::{Store, StoreError};
use crate::tracker::{Actor, Assignee, TaskComment, TaskEvent, TaskEventKind};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde_json::json;
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TaskStallFact {
    pub id: String,
    pub row_version: crate::tracker::TaskRowVersion,
    pub number: u64,
    pub title: String,
    pub status: String,
    /// Closest open ancestor. A closed intermediate does not hide an open child.
    pub parent_id: Option<String>,
    pub assignee: Option<Assignee>,
    pub blocked: bool,
    pub stalled: Option<String>,
    pub last_activity_ms: i64,
    /// Something happened to the task since custody notices arrived (#476).
    /// Reports leave the others out; they are still marked.
    pub touched: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TaskStallChange {
    pub task_id: String,
    /// A real elapsed duration to mark, or `None` to clear a marker.
    pub idle_secs: Option<u64>,
}

impl Store {
    /// An activity-only observation changes one private field on the agent.
    /// Device and owner projections do not expose the stall clock.
    /// With skip_busy_writer, false leaves the clock to the next attempt.
    pub(crate) fn save_agent_stall_activity(
        &self,
        owner: &str,
        agent_id: &str,
        at_ms: i64,
        skip_busy_writer: bool,
    ) -> Result<bool, StoreError> {
        let save = |tx: &Transaction<'_>| {
            let written = tx.execute(
                "UPDATE agents SET record=json_set(record, '$.last_turn_activity_ms', ?3)
                 WHERE owner_id=?1 AND id=?2",
                params![owner, agent_id, at_ms],
            )?;
            if written == 0 {
                return Err(rusqlite::Error::QueryReturnedNoRows.into());
            }
            Ok(())
        };
        if skip_busy_writer {
            self.writer
                .try_transaction(save)
                .map(|saved| saved.is_some())
        } else {
            self.in_transaction(save).map(|()| true)
        }
    }

    /// Called without AppState or an owner reservation. Release the writer
    /// before validating the observation for another attempt.
    pub(crate) fn wait_for_stall_activity_writer(&self) {
        drop(self.connection());
    }

    pub(crate) fn task_stall_facts(
        &self,
        project_key: &str,
    ) -> Result<Vec<TaskStallFact>, StoreError> {
        let mut read = self
            .read_pool()
            .try_acquire()
            .ok_or(StoreError::TaskStallReadBusy)?;
        read.read(|tx| facts(tx.connection(), project_key))?
    }

    /// A comment, graph change or competing sweep between observation and
    /// commit invalidates the decision for this project.
    pub(crate) fn apply_task_stall_sweep(
        &self,
        project_key: &str,
        expected: &[TaskStallFact],
        changes: &[TaskStallChange],
        at: &str,
    ) -> Result<bool, StoreError> {
        self.in_transaction(|tx| {
            if facts(tx, project_key)? != expected {
                return Ok(false);
            }
            for change in changes {
                set_marker(tx, project_key, &change.task_id, change.idle_secs, at, None)?;
            }
            Ok(true)
        })
    }

    /// Legacy task-scoped push for writers whose receipt only carries the
    /// changed task. Observed writers carry the exact cleared IDs instead.
    pub(crate) fn task_stall_ancestor_ids(
        &self,
        project_key: &str,
        task_id: &str,
    ) -> Result<Vec<String>, StoreError> {
        self.with_read(|read| read.task_stall_ancestor_ids(project_key, task_id))?
    }
}

impl super::ReadTransaction<'_> {
    pub(crate) fn task_stall_ancestor_ids(
        &self,
        project_key: &str,
        task_id: &str,
    ) -> Result<Vec<String>, StoreError> {
        let mut statement = self.connection().prepare_cached(&format!(
            "{ANCESTORS}
            SELECT t.id FROM parents a JOIN tracker_tasks t ON t.id=a.id
            WHERE t.id<>?1 AND t.project_key=?3 AND EXISTS(
                SELECT 1 FROM (
                    SELECT at, record FROM tracker_events WHERE task_id=t.id
                    ORDER BY at DESC,id DESC LIMIT 8
                )
                WHERE json_extract(record, '$.kind')='stall_cleared'
                    AND json_extract(record, '$.payload.activity_task_id')=?1
                    AND task_summary_message_millis(t.updated_at) - task_summary_message_millis(at) BETWEEN 0 AND 1
            )"
        ))?;
        let rows = statement.query_map(params![task_id, true, project_key], |row| row.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

const FACTS: &str = r#"
WITH RECURSIVE open_tasks(id, parent_id) AS MATERIALIZED (
    SELECT id, json_extract(record, '$.links.parent_task_id')
    FROM tracker_tasks WHERE project_key=?1 AND state='open' AND status<>'done'
), ancestors(task_id, parent_id) AS (
    SELECT id, parent_id FROM open_tasks WHERE parent_id IS NOT NULL
    UNION
    SELECT a.task_id, json_extract(parent.record, '$.links.parent_task_id')
    FROM ancestors a JOIN tracker_tasks parent ON parent.id=a.parent_id
    WHERE parent.project_key=?1 AND (parent.state<>'open' OR parent.status='done')
)
SELECT t.id, t.number, substr(json_extract(t.record, '$.title'), 1, 1024), t.status,
    (SELECT candidate.id FROM ancestors a JOIN open_tasks candidate ON candidate.id=a.parent_id
     WHERE a.task_id=t.id),
    json_extract(t.record, '$.assignee'), json_extract(t.record, '$.stalled'),
    EXISTS(SELECT 1 FROM tracker_task_dependencies d CROSS JOIN tracker_tasks p ON p.id=d.waiting_on_task_id
        WHERE d.task_id=t.id AND %UNRESOLVED%),
    task_summary_message_millis(t.created_at),
    (SELECT MAX(task_summary_message_millis(created_at)) FROM tracker_comments WHERE task_id=t.id),
    (SELECT MAX(task_summary_message_millis(at)) FROM tracker_events WHERE task_id=t.id
        AND CASE WHEN json_valid(record) THEN json_extract(record, '$.kind') IN
            ('assigned','unassigned','moved','linked','unlinked','placed','reopened','closed',
             'dispatched','blocked','unblocked','subtask_added','subtask_finished') END),
    (SELECT MAX(task_summary_message_millis(CASE WHEN p.state='closed'
        THEN json_extract(p.record, '$.closed_at') ELSE json_extract(p.record, '$.done_at') END))
     FROM tracker_task_dependencies d CROSS JOIN tracker_tasks p ON p.id=d.waiting_on_task_id
     WHERE d.task_id=t.id AND (p.state='closed' OR p.status='done')),
    t.row_version, %TOUCHED%
FROM open_tasks o JOIN tracker_tasks t ON t.id=o.id
ORDER BY t.number"#;

fn facts(conn: &Connection, project: &str) -> Result<Vec<TaskStallFact>, StoreError> {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let sql = SQL.get_or_init(|| {
        FACTS
            .replace(
                "%UNRESOLVED%",
                &crate::store::waiting_on::unresolved_sql("d", "p"),
            )
            .replace("%TOUCHED%", &super::task_custody::touched_sql("t"))
    });
    let mut statement = conn.prepare_cached(sql)?;
    let mut rows = statement.query([project])?;
    let mut facts = Vec::new();
    while let Some(row) = rows.next()? {
        let task_id: String = row.get(0)?;
        let assignee: Option<String> = row.get(5)?;
        let observations: [Option<i64>; 4] = [row.get(8)?, row.get(9)?, row.get(10)?, row.get(11)?];
        let last_activity_ms = observations.into_iter().flatten().max().unwrap_or(i64::MAX);
        facts.push(TaskStallFact {
            row_version: row.get(12).map(crate::tracker::TaskRowVersion)?,
            number: row.get::<_, i64>(1)? as u64,
            title: row.get(2)?,
            status: row.get(3)?,
            parent_id: row.get(4)?,
            assignee: assignee
                .map(|raw| super::tracker::decode(&raw, "tracker_tasks/assignee", &task_id))
                .transpose()?,
            stalled: row.get(6)?,
            blocked: row.get(7)?,
            last_activity_ms,
            touched: row.get(13)?,
            id: task_id,
        });
    }
    Ok(facts)
}

fn clears_stall(kind: TaskEventKind) -> bool {
    matches!(
        kind,
        TaskEventKind::Assigned
            | TaskEventKind::Unassigned
            | TaskEventKind::Moved
            | TaskEventKind::Linked
            | TaskEventKind::Unlinked
            | TaskEventKind::Placed
            | TaskEventKind::Reopened
            | TaskEventKind::Closed
            | TaskEventKind::Dispatched
            | TaskEventKind::Blocked
            | TaskEventKind::Unblocked
            | TaskEventKind::SubtaskAdded
            | TaskEventKind::SubtaskFinished
    )
}

struct TaskTouch<'a> {
    at: &'a str,
    activity_task_id: &'a str,
    traverses_finished_source: bool,
}

/// Collect only newly inserted activity, and visit each affected branch once.
#[derive(Default)]
pub(super) struct TaskStallTouches<'a>(BTreeMap<&'a str, TaskTouch<'a>>);

impl<'a> TaskStallTouches<'a> {
    pub(super) fn comment(&mut self, comment: &'a TaskComment) {
        self.0.insert(
            &comment.task_id,
            TaskTouch {
                at: &comment.created_at,
                activity_task_id: &comment.task_id,
                traverses_finished_source: false,
            },
        );
    }

    pub(super) fn event(&mut self, event: &'a TaskEvent) {
        if !clears_stall(event.kind) {
            return;
        }
        use TaskEventKind::{Closed, SubtaskAdded, SubtaskFinished};
        let descendant_transition = matches!(event.kind, SubtaskAdded | SubtaskFinished);
        let activity_task_id = if descendant_transition {
            event.payload["task_id"].as_str().unwrap_or(&event.task_id)
        } else {
            &event.task_id
        };
        let old_touch = self.0.get(event.task_id.as_str());
        let traverses_finished_source = descendant_transition
            || event.kind == Closed
            || old_touch.is_some_and(|touch| touch.traverses_finished_source);
        self.0.insert(
            &event.task_id,
            TaskTouch {
                at: &event.at,
                activity_task_id,
                traverses_finished_source,
            },
        );
    }

    pub(super) fn clear(self, tx: &Transaction) -> Result<(), StoreError> {
        for (task_id, touch) in self.0 {
            clear_for_task_activity(tx, task_id, touch)?;
        }
        Ok(())
    }
}

const ANCESTORS: &str = "WITH RECURSIVE parents(id, project_key) AS (
    SELECT id, project_key FROM tracker_tasks WHERE id=?1
    UNION
    SELECT parent.id, parent.project_key FROM parents a
    JOIN tracker_tasks t ON t.id=a.id
    JOIN tracker_tasks parent ON parent.project_key=a.project_key
        AND parent.id=json_extract(t.record, '$.links.parent_task_id')
    WHERE t.id<>?1 OR ?2 OR (t.state='open' AND t.status<>'done')
)";

pub(super) fn task_ancestor_ids(
    conn: &rusqlite::Connection,
    task_id: &str,
) -> Result<Vec<String>, StoreError> {
    let mut statement =
        conn.prepare_cached(&format!("{ANCESTORS} SELECT id FROM parents WHERE id<>?1"))?;
    let rows = statement.query_map(params![task_id, true], |row| row.get(0))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// A finishing move can clear its own marker after the column changed.
/// SubtaskFinished is separately appended to its parent by the task writer.
fn clear_for_task_activity(
    tx: &Transaction,
    task_id: &str,
    touch: TaskTouch<'_>,
) -> Result<(), StoreError> {
    let mut statement = tx.prepare_cached(&format!(
        "{ANCESTORS}
        SELECT t.id,t.project_key FROM parents a JOIN tracker_tasks t ON t.id=a.id
        WHERE json_extract(t.record, '$.stalled') IS NOT NULL",
    ))?;
    let marked = statement
        .query_map(params![task_id, touch.traverses_finished_source], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    for (id, project) in marked {
        set_marker(
            tx,
            &project,
            &id,
            None,
            touch.at,
            Some(touch.activity_task_id),
        )?;
        super::sync::flag_task_stall_clear(tx, &id)?;
    }
    Ok(())
}

fn set_marker(
    tx: &Transaction,
    project: &str,
    id: &str,
    idle_secs: Option<u64>,
    at: &str,
    activity_task_id: Option<&str>,
) -> Result<(), StoreError> {
    let marker = idle_secs.map(|_| at);
    let current: Option<String> = tx
        .prepare_cached(
            "SELECT updated_at FROM tracker_tasks
        WHERE id=?1 AND project_key=?2 AND json_extract(record, '$.stalled') IS NOT ?3",
        )?
        .query_row(params![id, project, marker], |row| row.get(0))
        .optional()?;
    let Some(current) = current else {
        return Ok(());
    };
    super::sync::touch_task(tx, id, true)?;
    let updated = marker_update_time(at, &current);
    tx.prepare_cached(
        "UPDATE tracker_tasks SET updated_at=?3, record=CASE WHEN ?2 IS NULL
            THEN json_remove(json_set(record, '$.updated_at', ?3), '$.stalled')
            ELSE json_set(record, '$.stalled', ?2, '$.updated_at', ?3) END WHERE id=?1",
    )?
    .execute(params![id, marker, updated])?;
    super::task_summaries::task_refresh(tx, id)?;
    let (kind, payload) = match idle_secs {
        Some(seconds) => (TaskEventKind::Stalled, json!({"idle_secs": seconds})),
        None => (
            TaskEventKind::StallCleared,
            activity_task_id
                .map_or_else(|| json!({}), |task_id| json!({"activity_task_id": task_id})),
        ),
    };
    let event = TaskEvent::new(id, Actor::Build, kind, payload, at);
    super::tracker::append_activity(tx, &[], &[event])
}

/// List/detail cache ordering compares timestamps at millisecond precision.
fn marker_update_time(at: &str, previous: &str) -> String {
    use crate::session_summary::message_millis;
    let Some((at_ms, previous_ms)) = message_millis(at).zip(message_millis(previous)) else {
        return at.to_owned();
    };
    if at_ms > previous_ms {
        return at.to_owned();
    }
    time::OffsetDateTime::from_unix_timestamp_nanos((i128::from(previous_ms) + 1) * 1_000_000)
        .ok()
        .and_then(|next| {
            next.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_else(|| at.to_owned())
}
