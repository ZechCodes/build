//! Same-project dependency graph and durable lifecycle reconciliation (W1).
//! No assignment or delivery authority is inferred from task reads.

mod approval;
mod edges;
mod graph;
mod observed;
mod reads;
mod reconciliation;

use super::{ReadTransaction, Store, StoreError};
use crate::tracker::{Actor, Task, TaskComment, TaskEvent};
use rusqlite::{Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

pub(crate) use approval::unresolved_sql;
pub(crate) use edges::parse_edges;
pub use edges::{ApprovalState, ConditionalEdge, DependencyCondition, WaitingOnEdge};
pub(super) use reads::{closed_approval_prerequisite_ids, is_blocked};
pub(super) use reconciliation::{
    note_activity, note_assignment_change, note_review_change, note_task_write,
    reconcile_repaired_terminal,
};

/// Support databases written by earlier W1 snapshots before the schema batch
/// creates the resolution-cause index. The released schema-15 store has no table.
pub(super) fn ensure_reconciliation_columns(conn: &Connection) -> Result<(), StoreError> {
    let mut statement = conn.prepare("PRAGMA table_info(tracker_dependency_reconcile)")?;
    let columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    if !columns.is_empty() && !columns.iter().any(|column| column == "resolution_changed") {
        conn.execute(
            "ALTER TABLE tracker_dependency_reconcile ADD COLUMN resolution_changed INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    let mut statement = conn.prepare("PRAGMA table_info(tracker_task_dependencies)")?;
    let columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    if !columns.is_empty() && !columns.iter().any(|column| column == "condition") {
        conn.execute(
            "ALTER TABLE tracker_task_dependencies ADD COLUMN condition TEXT NOT NULL DEFAULT 'done' CHECK(condition IN ('done', 'review_approved'))",
            [],
        )?;
    }
    Ok(())
}

/// Resolve only this card's bounded forward edges in the caller's snapshot.
pub(super) fn forward_dependencies(
    conn: &Connection,
    task_id: &str,
) -> Result<Vec<DependencyDigest>, StoreError> {
    reads::forward(conn, task_id)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DependencyDigest {
    pub task_id: String,
    pub number: u64,
    pub title: String,
    pub state: crate::tracker::TaskState,
    pub status: String,
    pub resolved: bool,
    pub resolved_by: Option<String>,
    #[serde(default)]
    pub condition: DependencyCondition,
    #[serde(default)]
    pub approval_state: ApprovalState,
    #[serde(default)]
    pub responsible_actor: Option<crate::tracker::Assignee>,
    #[serde(skip)]
    pub(crate) owner_candidates: [Option<String>; 2],
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DependencySummary {
    pub blocked: bool,
    pub waiting_on: Vec<DependencyDigest>,
    pub blocks_count: u64,
}

#[derive(Debug, Default)]
pub struct DependentsPage {
    pub blocks: Vec<DependencyDigest>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Default)]
pub struct WaitingOnPage {
    pub transitions: Vec<TaskEvent>,
    pub pending: bool,
}

impl Store {
    /// Create plus every edge and event commits as one write. The original
    /// create remains the zero-edge migration/default path.
    pub fn create_tracker_task_waiting_on(
        &self,
        draft: Task,
        events: &[TaskEvent],
        waiting_on: &[String],
    ) -> Result<Task, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            create_task_in_tx(tx, draft, events, &WaitingOnEdge::done_edges(waiting_on))
        })
    }

    /// Seed a fixture in one commit while validating each task and its edges.
    #[cfg(test)]
    pub(crate) fn seed_tracker_tasks_waiting_on_for_test(
        &self,
        drafts: impl IntoIterator<Item = (Task, Vec<String>)>,
    ) -> Result<Vec<Task>, StoreError> {
        self.in_waiting_on_transaction(|tx| {
            drafts
                .into_iter()
                .map(|(draft, blockers)| {
                    create_task_in_tx(tx, draft, &[], &WaitingOnEdge::done_edges(&blockers))
                })
                .collect()
        })
    }

    /// Seed filed tasks and their creation events in one transaction.
    #[cfg(test)]
    pub(crate) fn seed_tracker_tasks_with_activity_for_test(
        &self,
        drafts: impl IntoIterator<Item = (Task, Vec<TaskEvent>)>,
    ) -> Result<(), StoreError> {
        self.in_waiting_on_transaction(|tx| {
            for (draft, events) in drafts {
                create_task_in_tx(tx, draft, &events, &[])?;
            }
            Ok(())
        })
    }

    pub fn edit_waiting_on(
        &self,
        project: &str,
        task_id: &str,
        add: &[String],
        remove: &[String],
        actor: &Actor,
        now: &str,
    ) -> Result<(), StoreError> {
        self.in_waiting_on_transaction(|tx| {
            let task = require_task(tx, project, task_id)?;
            graph::edit(
                tx,
                &task,
                &WaitingOnEdge::done_edges(add),
                remove,
                actor,
                now,
            )
        })
    }

    /// W3 can combine ordinary links/fields and dependency edits without a
    /// partial task or timeline write on graph refusal.
    pub fn save_tracker_task_waiting_on(
        &self,
        task: &Task,
        comments: &[TaskComment],
        events: &[TaskEvent],
        add: &[String],
        remove: &[String],
        actor: &Actor,
    ) -> Result<(), StoreError> {
        self.in_waiting_on_transaction(|tx| {
            save_activity_and_dependencies(
                tx,
                task,
                comments,
                events,
                &WaitingOnEdge::done_edges(add),
                remove,
                actor,
            )
            .map(|_| ())
        })
    }

    /// One bounded fan-out page, including its cursor and transition receipts.
    /// Repeating after restart never repeats a transition already committed.
    pub fn reconcile_waiting_on(&self, limit: usize) -> Result<WaitingOnPage, StoreError> {
        self.reconcile_waiting_on_excluding_projects(limit, &[])
    }

    pub(crate) fn reconcile_waiting_on_excluding_projects(
        &self,
        limit: usize,
        excluded_projects: &[String],
    ) -> Result<WaitingOnPage, StoreError> {
        let excluded = serde_json::to_string(excluded_projects).expect("project keys serialize");
        self.in_waiting_on_transaction(|tx| {
            reconciliation::page(tx, limit.clamp(1, 100), &excluded)
        })
    }

    /// Background admission starts SQLite before probing the app. If either
    /// lane is busy, leave the saved page for a later tick.
    pub(crate) fn try_reconcile_waiting_on(
        &self,
        limit: usize,
        excluded_projects: impl FnOnce() -> Option<Vec<String>>,
    ) -> Result<Option<WaitingOnPage>, StoreError> {
        let attempted = self.writer.try_transaction(|tx| {
            let Some(excluded) = excluded_projects() else {
                return Ok(None);
            };
            let excluded = serde_json::to_string(&excluded).expect("project keys serialize");
            let before = tx.total_changes();
            let page = reconciliation::page(tx, limit.clamp(1, 100), &excluded)?;
            Ok(Some((page, tx.total_changes() != before)))
        })?;
        Ok(attempted.flatten().map(|(page, changed)| {
            if changed {
                self.waiting_on_wakeup.notify_one();
            }
            page
        }))
    }

    /// Browser invalidations are separate from the durable transition outbox
    /// W2 will consume. The service calls this only after committing a page.
    pub fn take_waiting_on_changes(
        &self,
        limit: usize,
    ) -> Result<Vec<(String, String)>, StoreError> {
        self.in_transaction(|tx| take_waiting_on_changes(tx, limit))
    }

    pub(crate) fn try_take_waiting_on_changes(
        &self,
        limit: usize,
    ) -> Result<Option<Vec<(String, String)>>, StoreError> {
        self.writer
            .try_transaction(|tx| take_waiting_on_changes(tx, limit))
    }

    #[cfg(test)]
    /// Where `release` stands, read on a reader so it never waits for the
    /// writer (#681). See [`release_standing`].
    pub(crate) fn unblocked_release_standing(
        &self,
        project: &str,
        task_id: &str,
        release: &str,
    ) -> Result<ReleaseStanding, StoreError> {
        let mut reader = self
            .read_pool()
            .try_acquire()
            .ok_or(StoreError::TaskStallReadBusy)?;
        reader.read(|tx| release_standing(tx.connection(), project, task_id, release))?
    }
}

impl ReadTransaction<'_> {
    pub(crate) fn waiting_on_work(&self) -> Result<(bool, bool), StoreError> {
        Ok(self.connection().query_row(
            "SELECT EXISTS(SELECT 1 FROM tracker_dependency_reconcile),
                    EXISTS(SELECT 1 FROM tracker_dependency_changes)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    }
}

fn take_waiting_on_changes(
    tx: &Transaction<'_>,
    limit: usize,
) -> Result<Vec<(String, String)>, StoreError> {
    let mut statement = tx.prepare(
        "SELECT t.project_key, t.id FROM tracker_dependency_changes c
         JOIN tracker_tasks t ON t.id = c.task_id ORDER BY t.id LIMIT ?1",
    )?;
    let changes: Vec<(String, String)> = statement
        .query_map([limit.clamp(1, 100) as i64], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_, _>>()?;
    for (_, id) in &changes {
        tx.execute(
            "DELETE FROM tracker_dependency_changes WHERE task_id = ?1",
            [id],
        )?;
    }
    Ok(changes)
}

/// Where `release` stands. A release on a task that is closed or Done tells
/// nobody anything any more. A release overtaken by a later `blocked` or
/// `unblocked` transition is stale, even once that wait resolves before its
/// own release is reconciled: the later one counts (#1571). Both are final.
/// A release that is still the latest transition while a wait is unresolved
/// again waits for reconciliation, which either records that wait
/// (superseding it) or finds it resolved again (making it current).
pub(in crate::store) fn release_standing(
    conn: &Connection,
    project: &str,
    task_id: &str,
    release: &str,
) -> Result<ReleaseStanding, StoreError> {
    let live: bool = conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM tracker_tasks WHERE id=?1 AND state='open' AND status<>'done')",
        )?
        .query_row([task_id], |row| row.get(0))?;
    if !live {
        return Ok(ReleaseStanding::Finished);
    }
    let latest: Option<String> = conn
        .prepare_cached(
            "SELECT id FROM tracker_events WHERE task_id=?1
             AND CASE WHEN json_valid(record) THEN json_extract(record,'$.kind') IN ('blocked','unblocked') END
             ORDER BY at DESC,id DESC LIMIT 1",
        )?
        .query_row([task_id], |row| row.get(0))
        .optional()?;
    if latest.as_deref() != Some(release) {
        return Ok(ReleaseStanding::Superseded);
    }
    Ok(if is_blocked(conn, task_id, project)? {
        ReleaseStanding::AwaitingReconciliation
    } else {
        ReleaseStanding::Current
    })
}

/// See [`release_standing`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReleaseStanding {
    Finished,
    Superseded,
    AwaitingReconciliation,
    Current,
}

fn create_task_in_tx(
    tx: &rusqlite::Transaction,
    draft: Task,
    events: &[TaskEvent],
    waiting_on: &[WaitingOnEdge],
) -> Result<Task, StoreError> {
    let number = super::tracker::next_task_number(tx, &draft.project_path)?;
    let task = Task { number, ..draft };
    super::tracker::write_tracker_task(tx, &task)?;
    super::tracker::append_activity(tx, &[], events)?;
    graph::edit(
        tx,
        &task,
        waiting_on,
        &[],
        &task.created_by,
        &task.created_at,
    )
    .map_err(|error| match error {
        StoreError::WaitingOnActiveTask => StoreError::WaitingOnActiveCreation,
        error => error,
    })?;
    require_task(tx, &task.project_path, &task.id)
}

fn save_activity_and_dependencies(
    tx: &rusqlite::Transaction,
    task: &Task,
    comments: &[TaskComment],
    events: &[TaskEvent],
    add: &[WaitingOnEdge],
    remove: &[String],
    actor: &Actor,
) -> Result<(Task, Vec<TaskEvent>), StoreError> {
    require_task(tx, &task.project_path, &task.id)?;
    let (current, additional) = super::reviews::lifecycle::save_activity_in_tx(
        tx,
        task,
        comments,
        events,
        actor,
        None,
        &task.updated_at,
    )?;
    graph::edit(tx, &current, add, remove, actor, &task.updated_at)?;
    Ok((require_task(tx, &task.project_path, &task.id)?, additional))
}

fn invalid(message: &str) -> StoreError {
    StoreError::WaitingOnInvalid(message.into())
}

fn require_task(conn: &Connection, project: &str, id: &str) -> Result<Task, StoreError> {
    let (raw, version): (String, i64) = conn
        .query_row(
            "SELECT record, row_version FROM tracker_tasks WHERE id = ?1 AND project_key = ?2",
            rusqlite::params![id, project],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| invalid("task not found in project"))?;
    super::tracker::decode_task(&raw, id, version)
}

fn changed(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute(
        "INSERT OR IGNORE INTO tracker_dependency_changes(task_id) VALUES (?1)",
        [id],
    )?;
    Ok(())
}
