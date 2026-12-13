//! Private custody observations and delivery receipts. Nothing here projects
//! into task history or user attention.
use super::{ReadTransaction, Store, StoreError};
use crate::tracker::Assignee;
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};

pub(crate) const PAGE: usize = 32;

pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS task_custody_receipts (
    task_id TEXT PRIMARY KEY REFERENCES tracker_tasks(id) ON DELETE CASCADE ON UPDATE CASCADE,
    episode TEXT NOT NULL,
    sent_ms INTEGER NOT NULL,
    count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_custody_active ON tracker_tasks(project_key,id)
WHERE state='open' AND status IN ('in_progress','in_review');
CREATE INDEX IF NOT EXISTS task_custody_transitions ON tracker_events(task_id,at DESC,id DESC)
WHERE CASE WHEN json_valid(record) THEN json_extract(record,'$.kind') IN
    ('moved','assigned','unassigned','dispatched','closed','reopened','placed','unblocked') END;
"#;

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CustodyTask {
    pub id: String,
    pub number: u64,
    pub title: String,
    pub status: String,
    pub assignee: Option<Assignee>,
    pub parent_id: Option<String>,
    pub filing_agent: Option<String>,
    pub assignment_agent: Option<String>,
    pub assignment_generation: Option<i64>,
    pub assignment_state: Option<String>,
    pub target_user: bool,
    pub transition: Option<String>,
    pub entered_ms: i64,
    pub activity_ms: i64,
    pub pending_ask: bool,
    pub required_children: bool,
    pub waiting_on_review: bool,
    pub blocked: bool,
    pub review: Option<CustodyReview>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CustodyReview {
    pub status: String,
    pub snapshot: Option<String>,
    pub version: i64,
    pub author: Option<String>,
    pub merging: bool,
    pub approval_id: Option<String>,
    pub approved_ms: Option<i64>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CustodyReceipt {
    pub episode: String,
    pub sent_ms: i64,
    pub count: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CustodyFacts {
    pub project: String,
    pub task: CustodyTask,
    pub parent: Option<CustodyTask>,
    pub receipt: Option<CustodyReceipt>,
    pub dependents: Vec<(u64, String)>,
}

pub(crate) struct CustodyDelivery<'a> {
    pub facts: &'a CustodyFacts,
    pub receipt: CustodyReceipt,
}

impl Store {
    pub(crate) fn custody_wakeup(&self) -> std::sync::Arc<tokio::sync::Notify> {
        self.writer.custody_wakeup.clone()
    }

    pub(crate) fn custody_page(
        &self,
        project: &str,
        after: &str,
    ) -> Result<Vec<CustodyFacts>, StoreError> {
        let mut reader = self
            .read_pool()
            .try_acquire()
            .ok_or(StoreError::TaskStallReadBusy)?;
        reader.read(|tx| {
            let conn = tx.connection();
            let mut page = conn.prepare_cached(
                "SELECT id FROM tracker_tasks WHERE project_key=?1 AND id>?2
                 AND state='open' AND status IN ('in_progress','in_review') ORDER BY id LIMIT ?3",
            )?;
            let ids = page
                .query_map(params![project, after, PAGE], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            ids.into_iter()
                .map(|id| {
                    facts(conn, project, &id)?
                        .ok_or_else(|| rusqlite::Error::QueryReturnedNoRows.into())
                })
                .collect()
        })?
    }
}

impl CustodyDelivery<'_> {
    /// The conversation and receipt share a transaction. If a writer changed
    /// the assignment, approval or waits during observation, neither lands.
    pub(super) fn persist(&self, tx: &Transaction<'_>) -> Result<(), StoreError> {
        let current = facts(tx, &self.facts.project, &self.facts.task.id)?;
        if current.as_ref() != Some(self.facts) {
            return Err(StoreError::CustodyChanged);
        }
        tx.prepare_cached(
            "INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) VALUES(?1,?2,?3,?4)
             ON CONFLICT(task_id) DO UPDATE SET episode=?2,sent_ms=?3,count=?4",
        )?
        .execute(params![
            self.facts.task.id,
            self.receipt.episode,
            self.receipt.sent_ms,
            self.receipt.count
        ])?;
        Ok(())
    }
}

fn facts(conn: &Connection, project: &str, id: &str) -> Result<Option<CustodyFacts>, StoreError> {
    let read = ReadTransaction::new(conn);
    let Some(task) = card(&read, project, id)? else {
        return Ok(None);
    };
    let parent = if task.review.is_some() {
        task.parent_id
            .as_deref()
            .map(|id| card(&read, project, id))
            .transpose()?
            .flatten()
    } else {
        None
    };
    let receipt = conn
        .prepare_cached("SELECT episode,sent_ms,count FROM task_custody_receipts WHERE task_id=?1")?
        .query_row([id], |row| {
            Ok(CustodyReceipt {
                episode: row.get(0)?,
                sent_ms: row.get(1)?,
                count: row.get(2)?,
            })
        })
        .optional()?;
    let mut dependents = downstream(conn, project, id)?;
    if let Some(work) = &parent {
        dependents.extend(downstream(conn, project, &work.id)?);
    }
    dependents.sort_unstable_by_key(|(number, _)| *number);
    dependents.dedup_by_key(|(number, _)| *number);
    dependents.truncate(DOWNSTREAM_LIMIT + 1);
    Ok(Some(CustodyFacts {
        project: project.into(),
        task,
        parent,
        receipt,
        dependents,
    }))
}

// All subqueries are task-keyed. Forward dependency resolution comes from
// the same snapshot and helper as tracker task reads.
const CARD: &str = r#"
SELECT t.id,t.number,substr(json_extract(t.record,'$.title'),1,512),t.status,
       json_extract(t.record,'$.assignee'),json_extract(t.record,'$.links.parent_task_id'),
       json_extract(t.record,'$.created_by.agent_id'),
       json_extract(i.record,'$.actor.agent_id'),i.generation,i.state,
       json_extract(i.record,'$.target.kind') IS 'user',
       e.id,
       COALESCE(task_summary_message_millis(e.at),task_summary_message_millis(t.created_at),0),
       COALESCE(c.last_activity_ms,task_summary_message_millis(t.created_at),0),
       EXISTS(SELECT 1 FROM tracker_comments a WHERE a.task_id=t.id AND
           CASE WHEN json_valid(a.record) THEN json_extract(a.record,'$.ask_pending')=1 END),
       json_extract(r.record,'$.pull_request.status'),
       json_extract(r.record,'$.pull_request.latest_published_snapshot_id'),r.version,
       json_extract(r.record,'$.pull_request.author'),
       EXISTS(SELECT 1 FROM review_merge_intents m WHERE m.task_id=t.id AND m.state='running'),
       EXISTS(SELECT 1 FROM tracker_tasks child
           WHERE child.project_key=t.project_key AND child.state='open' AND child.status<>'done'
           AND CASE WHEN json_valid(child.record) THEN json_extract(child.record,'$.links.parent_task_id') END=t.id
           AND json_extract(child.record,'$.later') IS NOT 1
           AND NOT EXISTS(SELECT 1 FROM reviews cr WHERE cr.task_id=child.id
                          AND json_extract(cr.record,'$.mode')='pull_request')),
       EXISTS(SELECT 1 FROM tracker_tasks child JOIN reviews cr ON cr.task_id=child.id
           WHERE child.project_key=t.project_key AND child.state='open' AND child.status IN ('in_progress','in_review')
           AND CASE WHEN json_valid(child.record) THEN json_extract(child.record,'$.links.parent_task_id') END=t.id
           AND json_extract(cr.record,'$.pull_request.status') IN ('open','approved')),
       t.state,v.comment_id,task_summary_message_millis(v.created_at)
FROM tracker_tasks t LEFT JOIN tracker_delivery_intents i ON i.task_id=t.id AND i.state<>'cancelled'
LEFT JOIN reviews r ON r.task_id=t.id AND json_extract(r.record,'$.mode')='pull_request'
LEFT JOIN review_verdict_deliveries v ON v.comment_id=(SELECT comment_id FROM review_verdict_deliveries
    WHERE task_id=t.id AND json_extract(r.record,'$.pull_request.status')='approved'
    AND json_extract(record,'$.snapshot_id')=json_extract(r.record,'$.pull_request.latest_published_snapshot_id')
    AND json_extract(record,'$.verdict')='approve'
    ORDER BY created_at DESC,comment_id DESC LIMIT 1)
LEFT JOIN tracker_task_summary_context c ON c.task_id=t.id
LEFT JOIN tracker_events e ON e.id=(SELECT id FROM tracker_events WHERE task_id=t.id
    AND CASE WHEN json_valid(record) THEN json_extract(record,'$.kind') IN
       ('moved','assigned','unassigned','dispatched','closed','reopened','placed','unblocked') END
    ORDER BY at DESC,id DESC LIMIT 1)
WHERE t.project_key=?1 AND t.id=?2
"#;

fn card(
    read: &ReadTransaction<'_>,
    project: &str,
    id: &str,
) -> Result<Option<CustodyTask>, StoreError> {
    let conn = read.connection();
    let mut statement = conn.prepare_cached(CARD)?;
    let mut rows = statement.query(params![project, id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let assignee = row
        .get::<_, Option<String>>(4)?
        .map(|raw| super::tracker::decode(&raw, "tracker_tasks/assignee", id))
        .transpose()?;
    let status: String = row.get(3)?;
    let state: String = row.get(22)?;
    let review = row
        .get::<_, Option<String>>(15)?
        .map(|status| review(row, status))
        .transpose()?;
    let summary = read.waiting_on_summary(project, id)?;
    Ok(Some(CustodyTask {
        id: row.get(0)?,
        number: row.get(1)?,
        title: row.get(2)?,
        status: if state == "closed" { state } else { status },
        assignee,
        parent_id: row.get(5)?,
        filing_agent: row.get(6)?,
        assignment_agent: row.get(7)?,
        assignment_generation: row.get(8)?,
        assignment_state: row.get(9)?,
        target_user: row.get(10)?,
        transition: row.get(11)?,
        entered_ms: row.get(12)?,
        activity_ms: row.get(13)?,
        pending_ask: row.get(14)?,
        required_children: row.get(20)?,
        waiting_on_review: row.get(21)?,
        blocked: summary.blocked,
        review,
    }))
}

fn review(row: &Row<'_>, status: String) -> rusqlite::Result<CustodyReview> {
    Ok(CustodyReview {
        status,
        snapshot: row.get(16)?,
        version: row.get(17)?,
        author: row.get(18)?,
        merging: row.get(19)?,
        approval_id: row.get(23)?,
        approved_ms: row.get(24)?,
    })
}

pub(crate) const DOWNSTREAM_LIMIT: usize = 5;

fn downstream(
    conn: &Connection,
    project: &str,
    id: &str,
) -> Result<Vec<(u64, String)>, StoreError> {
    let mut query = conn.prepare_cached(
        "SELECT t.number,substr(json_extract(t.record,'$.title'),1,256)
         FROM tracker_task_dependencies d JOIN tracker_tasks t ON t.id=d.task_id
         WHERE d.waiting_on_task_id=?1 AND t.project_key=?2 AND t.state='open' AND t.status<>'done'
         ORDER BY d.task_number LIMIT ?3",
    )?;
    let rows = query.query_map(params![id, project, DOWNSTREAM_LIMIT + 1], |row| {
        Ok((row.get(0)?, row.get(1)?))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}
