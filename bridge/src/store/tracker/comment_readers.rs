//! A comment's audience is frozen when it lands. Receipts update only this
//! side table, outside task activity, unread accounting and delivery.
use crate::store::{ReadTransaction, Store, StoreError};
use crate::tracker::{Actor, CommentReader, Task, TaskComment};
use rusqlite::{params, Transaction};
use std::collections::HashMap;

/// One statement per returned batch. Drive the joins from the supplied IDs,
/// regardless of how many older comments the task has. An absent audience is
/// a legacy row, not an empty list we can start counting today.
const RECORD: &str = "
    INSERT INTO tracker_comment_readers(comment_id,agent_id,name,read_at)
    SELECT a.comment_id, ?3, ?4, ?5
    FROM json_each(?1) AS ids
    CROSS JOIN tracker_comment_audiences AS a ON a.comment_id = ids.value
    CROSS JOIN tracker_comments AS c ON c.id = a.comment_id
    WHERE c.task_id = ?2 AND a.author_id IS NOT ?3
    ON CONFLICT(comment_id,agent_id) DO UPDATE SET read_at = excluded.read_at
    WHERE tracker_comment_readers.read_at IS NULL
    RETURNING comment_id";

const READERS: &str = "
    SELECT a.comment_id, r.agent_id, r.name, r.read_at
    FROM json_each(?1) AS ids
    CROSS JOIN tracker_comment_audiences AS a ON a.comment_id = ids.value
    LEFT JOIN tracker_comment_readers AS r ON r.comment_id = a.comment_id
    ORDER BY a.comment_id, r.agent_id";

pub(crate) type CommentReaders = HashMap<String, Vec<CommentReader>>;

impl Store {
    /// The alert or reply may only carry an excerpt. Compare one group at
    /// a time, using the immutable comment text, never the rest of the notice.
    pub(crate) fn complete_comment_excerpts(
        &self,
        task: &str,
        rows: &[(String, String)],
    ) -> Result<Vec<String>, StoreError> {
        self.with_read(|read| {
            let rows = serde_json::to_string(rows).expect("comment excerpts serialize");
            let connection = read.connection();
            let mut query = connection.prepare_cached(
                "SELECT c.id FROM json_each(?1) AS excerpt
                 CROSS JOIN tracker_comments c ON c.id = json_extract(excerpt.value, '$[0]')
                 WHERE c.task_id = ?2 AND json_extract(c.record, '$.body') <> ''
                   AND json_extract(c.record, '$.body') = json_extract(excerpt.value, '$[1]')",
            )?;
            let ids = query.query_map(params![rows, task], |row| row.get(0))?;
            Ok(ids.collect::<Result<_, _>>()?)
        })?
    }

    /// Returns exactly the IDs whose reader changed, after the commit.
    pub(crate) fn record_comment_reads(
        &self,
        task_id: &str,
        agent_id: &str,
        name: &str,
        read_at: &str,
        comment_ids: &[String],
    ) -> Result<Vec<String>, StoreError> {
        if comment_ids.is_empty() {
            return Ok(Vec::new());
        }
        let ids = serde_json::to_string(comment_ids).expect("comment ids serialize");
        self.in_transaction(|tx| {
            let mut insert = tx.prepare_cached(RECORD)?;
            let changed = insert
                .query_map(params![ids, task_id, agent_id, name, read_at], |row| {
                    row.get(0)
                })?;
            Ok(changed.collect::<Result<_, _>>()?)
        })
    }

    pub(crate) fn comment_readers(&self, ids: &[&str]) -> Result<CommentReaders, StoreError> {
        self.with_read(|read| read.comment_readers(ids))?
    }
}

impl ReadTransaction<'_> {
    pub(crate) fn comment_readers(&self, ids: &[&str]) -> Result<CommentReaders, StoreError> {
        let mut readers = CommentReaders::new();
        if ids.is_empty() {
            return Ok(readers);
        }
        let ids = serde_json::to_string(ids).expect("comment ids serialize");
        let mut query = self.connection().prepare_cached(READERS)?;
        let mut rows = query.query([ids])?;
        while let Some(row) = rows.next()? {
            let agents = readers.entry(row.get(0)?).or_default();
            if let Some(agent_id) = row.get(1)? {
                agents.push(CommentReader {
                    agent_id,
                    name: row.get(2)?,
                    read_at: row.get(3)?,
                });
            }
        }
        Ok(readers)
    }
}

/// A bulk append needs only one task lookup. The stored identities include
/// the workspace name even for an agent with no name of its own.
#[derive(Default)]
pub(super) struct Audience {
    task: Option<Task>,
}

impl Audience {
    pub(super) fn capture(
        &mut self,
        tx: &Transaction<'_>,
        comment: &TaskComment,
        coordinator: Option<&(String, String)>,
    ) -> Result<(), StoreError> {
        if matches!(comment.author, Actor::Build) {
            return Ok(());
        }
        let task = match &self.task {
            Some(task) if task.id == comment.task_id => task,
            _ => self
                .task
                .insert(super::require_tracker_task(tx, &comment.task_id)?),
        };
        tx.prepare_cached(
            "INSERT INTO tracker_comment_audiences(comment_id,author_id) VALUES(?1,?2)",
        )?
        .execute(params![comment.id, comment.author.agent_id()])?;
        let mut add = tx.prepare_cached(
            "INSERT INTO tracker_comment_readers(comment_id,agent_id,name) VALUES(?1,?2,?3)",
        )?;
        for id in task.trackers_to_notify(&comment.author) {
            let name = coordinator
                .filter(|(agent, _)| agent == &id)
                .map_or_else(|| reader_name(task, &id), |(_, name)| name.as_str());
            add.execute(params![comment.id, id, name])?;
        }
        Ok(())
    }
}

fn reader_name<'a>(task: &'a Task, id: &'a str) -> &'a str {
    let identity = task.identities.get(id);
    CommentReader::display_name(
        id,
        identity.and_then(|agent| agent.name.as_deref()),
        identity.and_then(|agent| agent.workspace_name.as_deref()),
        identity.and_then(|agent| agent.project_role),
    )
}
