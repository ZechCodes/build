//! Private custody observations and delivery receipts. Nothing here projects
//! into task history or user attention.
use super::{waiting_on::forward_dependencies, ReadTransaction, Store, StoreError};
use crate::tracker::{Assignee, TRIAGE_PLACEMENT};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};

#[cfg(test)]
mod tests;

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
CREATE INDEX IF NOT EXISTS task_custody_parked_receipts ON task_custody_receipts(task_id)
WHERE substr(episode,1,13)='["[\"parked\"';
-- Parked receipts a write may have ended, settled from the final state just
-- before the writer commits (#1571). `waiter_id` names the one waiter whose
-- change raised the mark, or is empty when any of the task's waits may end.
CREATE TABLE IF NOT EXISTS task_custody_wait_ends (
    task_id TEXT NOT NULL,
    waiter_id TEXT NOT NULL,
    PRIMARY KEY(task_id, waiter_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS task_custody_comments_by_author ON tracker_comments(task_id,
    CASE WHEN json_valid(record) THEN json_extract(record,'$.author.agent_id') END,
    created_at,id);
"#;

/// A parked episode `["parked",...]` is addressed as the JSON string inside
/// `[episode,agent]`; the receipt index and the episode-ending sweep share
/// the prefix.
const PARKED_RECEIPT: &str = r#"substr(episode,1,13)='["[\"parked\"'"#;

// Share the partial-index predicate with the locked read. The index is
// installed after the existing task summary projection has been initialized.
macro_rules! linked_review_wait {
    () => {
        r#"json_extract(record,'$.state')='open'
           AND json_extract(record,'$.status') IN ('in_progress','in_review')
           AND (json_extract(record,'$.review_summary.status') IN ('open','approved')
                OR (json_extract(record,'$.review_summary.status')='changes_requested'
                    AND json_extract(record,'$.assignee.kind') IS NOT 'user'))"#
    };
}

// A held dependent `w` (In progress or In review, assigned, or with a held
// assignment still being delivered) whose edge `d` to prerequisite `t` is
// still unresolved. Shared by the parked page and the card's edge reads.
fn held_wait_sql() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            "w.state='open' AND w.status<>'done'
             AND (w.status IN ('in_progress','in_review')
                  OR CASE WHEN json_valid(w.record) THEN json_extract(w.record,'$.assignee') END
                     IS NOT NULL
                  OR {})
             AND {}",
            pending_held("w"),
            super::waiting_on::unresolved_sql("d", "t")
        )
    })
}

// A held assignment not yet delivered (#1571): a deferred `new_workspace`
// assignment has no assignee until dispatch, but somebody is taking it.
fn pending_held(task: &str) -> String {
    format!(
        "EXISTS(SELECT 1 FROM tracker_task_query_sources q WHERE q.task_id={task}.id AND q.pending_held=1)"
    )
}

// Open Backlog or Ready tasks that something waits on, by project: the
// parked pass starts here, so it never reads another project's edges.
macro_rules! parked_candidate {
    () => {
        r#"json_extract(record,'$.state')='open'
           AND json_extract(record,'$.status') IN ('backlog','ready')
           AND json_extract(record,'$.dependencies.blocks_count')>0"#
    };
}

// `task_custody_parked` was an earlier build's parked index on tracker_tasks
// (#1571); nothing reads it now, so it is dropped rather than left to shadow.
const SUMMARY_SCHEMA: &str = concat!(
    "CREATE INDEX IF NOT EXISTS task_custody_review_wait
     ON tracker_task_summaries(project_key,json_extract(record,'$.links.parent_task_id'))
     WHERE ",
    linked_review_wait!(),
    ";
     DROP INDEX IF EXISTS task_custody_parked;
     CREATE INDEX IF NOT EXISTS task_custody_parked_summaries
     ON tracker_task_summaries(project_key,task_id) WHERE ",
    parked_candidate!(),
    ";"
);

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CustodyTask {
    pub id: String,
    pub number: i64,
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
    /// Something happened to the task since custody notices arrived (#476).
    pub touched: bool,
    pub pending_ask: bool,
    pub required_children: bool,
    pub waiting_on_review: bool,
    pub blocked: bool,
    /// A held assignment not yet delivered: somebody is taking the task.
    pub pending_held: bool,
    /// Backlog or Ready, and this held dependent's unresolved wait is one
    /// that nothing would ever move while the task stays unheld (#1571). For
    /// a task not touched since the baseline, only a touched dependent's.
    pub held_wait: Option<HeldWait>,
    pub review: Option<CustodyReview>,
}

/// One qualifying wait on a parked prerequisite: the dependent and the edge's
/// row. A wait added again after the prerequisite had no waiters is a new row.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct HeldWait {
    pub waiter: String,
    pub edge: i64,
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
    pub dependents: Vec<(i64, String)>,
    pub more_dependents: bool,
}

pub(crate) struct CustodyDelivery<'a> {
    pub facts: &'a CustodyFacts,
    pub receipt: CustodyReceipt,
}

const ACTIVE_PAGE: &str = "SELECT id FROM tracker_tasks INDEXED BY task_custody_active
     WHERE project_key=?1 AND id>?2 AND state='open' AND status IN ('in_progress','in_review')
     ORDER BY id LIMIT ?3";

// Parked prerequisites that held work waits on, from this project's Backlog
// and Ready tasks that something waits on: Backlog tasks nothing waits on
// and other projects' edges cost nothing.
fn parked_page_sql() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            "SELECT p.id FROM (SELECT task_id FROM tracker_task_summaries
               INDEXED BY task_custody_parked_summaries
               WHERE project_key=?1 AND task_id>?2 AND {}) s
             CROSS JOIN tracker_tasks p ON p.id=s.task_id
             WHERE p.state='open' AND p.status IN ('backlog','ready')
             AND CASE WHEN json_valid(p.record) THEN json_extract(p.record,'$.assignee') END IS NULL
             AND NOT {} AND {}
             ORDER BY s.task_id LIMIT ?3",
            parked_candidate!(),
            pending_held("p"),
            has_held_wait("p.id")
        )
    })
}

// `prerequisite` is an outer column; the outer row must not be aliased `t`,
// `d` or `w`, which the held-wait predicate uses.
fn has_held_wait(prerequisite: &str) -> String {
    format!(
        "EXISTS(SELECT 1 FROM tracker_task_dependencies d INDEXED BY tracker_dependencies_reverse
           JOIN tracker_tasks t ON t.id=d.waiting_on_task_id
           JOIN tracker_tasks w ON w.id=d.task_id
           WHERE d.waiting_on_task_id={prerequisite} AND {})",
        held_wait_sql()
    )
}

// Ends one parked receipt if its task still has no qualifying wait: the
// writer's recheck of a candidate the reader found, one task's edges only.
fn end_parked_receipt_sql() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            "DELETE FROM task_custody_receipts WHERE task_id=?1 AND {PARKED_RECEIPT} AND NOT {}",
            has_held_wait("task_custody_receipts.task_id")
        )
    })
}

// Parked receipts in the project whose task has no qualifying wait now: the
// run of waits they counted is over, so the next wait starts its own episode.
fn ended_parked_sql() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            "SELECT r.task_id FROM task_custody_receipts r INDEXED BY task_custody_parked_receipts
             JOIN tracker_tasks p ON p.id=r.task_id
             WHERE {PARKED_RECEIPT} AND p.project_key=?1 AND NOT {}",
            has_held_wait("p.id")
        )
    })
}

// A parked episode is one unbroken run of qualifying waits, ended the moment
// the run empties, between sweeps too (#1571). A write that may end one marks
// the prerequisite: an unlinked edge, a held waiter that stopped qualifying
// (closed, Done, moved back, unassigned, or a held handoff that lapsed), or a
// recorded change to the prerequisite that can move its resolution: Done or
// closed changing, or a review verdict that resolves or re-opens an approval
// wait. A rename or other edit to the prerequisite marks nothing. A write to a waiter that was not
// held marks nothing. The writer then settles each mark from the
// transaction's final state, so a value that drops and returns inside one
// transaction (a replaced handoff) never ends an episode. Only prerequisites
// with a parked receipt are marked.
fn wait_end_triggers() -> Vec<(&'static str, String)> {
    let mark = |prerequisites: &str, waiter: &str| {
        format!(
            "INSERT OR IGNORE INTO task_custody_wait_ends(task_id,waiter_id)
             SELECT task_id,{waiter} FROM task_custody_receipts
             WHERE task_id IN ({prerequisites}) AND {PARKED_RECEIPT};"
        )
    };
    let waits_of = |task: &str| {
        format!("SELECT waiting_on_task_id FROM tracker_task_dependencies WHERE task_id={task}")
    };
    // The waiter row holds its waits: open, not Done, and taken by someone.
    let held = |row: &str, id: &str| {
        format!(
            "{row}.state='open' AND {row}.status<>'done'
             AND ({row}.status IN ('in_progress','in_review')
                  OR CASE WHEN json_valid({row}.record) THEN json_extract({row}.record,'$.assignee') END
                     IS NOT NULL
                  OR EXISTS(SELECT 1 FROM tracker_task_query_sources q
                            WHERE q.task_id={id} AND q.pending_held=1))"
        )
    };
    vec![
        (
            "task_custody_wait_unlinked",
            format!(
                "CREATE TRIGGER task_custody_wait_unlinked
                 AFTER DELETE ON tracker_task_dependencies BEGIN {} END",
                mark("OLD.waiting_on_task_id", "''")
            ),
        ),
        (
            "task_custody_waiter_released",
            format!(
                "CREATE TRIGGER task_custody_waiter_released
                 AFTER UPDATE OF state,status,record ON tracker_tasks
                 WHEN ({}) AND NOT ({})
                 BEGIN {} END",
                held("OLD", "OLD.id"),
                held("NEW", "NEW.id"),
                mark(&waits_of("NEW.id"), "NEW.id")
            ),
        ),
        (
            "task_custody_handoff_lapsed",
            format!(
                "CREATE TRIGGER task_custody_handoff_lapsed
                 AFTER UPDATE OF pending_held ON tracker_task_query_sources
                 WHEN OLD.pending_held=1 AND NEW.pending_held=0 BEGIN {} END",
                mark(&waits_of("NEW.task_id"), "NEW.task_id")
            ),
        ),
        (
            "task_custody_prerequisite_changed",
            format!(
                "CREATE TRIGGER task_custody_prerequisite_changed
                 AFTER INSERT ON tracker_dependency_reconcile
                 WHEN NEW.resolution_changed=1 OR NEW.self_done=1 BEGIN {} END",
                mark("NEW.source_task_id", "''")
            ),
        ),
    ]
}

/// Replaces a trigger only when its stored definition differs, so reopening
/// an up-to-date store leaves the schema untouched.
fn install_wait_end_triggers(conn: &Connection) -> Result<(), StoreError> {
    for (name, sql) in wait_end_triggers() {
        let stored: Option<String> = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?1",
                [name],
                |row| row.get(0),
            )
            .optional()?;
        if stored.as_deref() != Some(sql.as_str()) {
            conn.execute_batch(&format!("DROP TRIGGER IF EXISTS {name}; {sql};"))?;
        }
    }
    Ok(())
}

// Ends each marked parked receipt whose task has no qualifying wait in the
// final state, then clears the marks. A mark naming its waiter is settled by
// that one edge first: while the waiter still qualifies, the episode goes on
// and the task's other dependents are never read.
fn settle_wait_ends_sql() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            "DELETE FROM task_custody_receipts
             WHERE task_id IN (
               SELECT e.task_id FROM task_custody_wait_ends e
               WHERE NOT EXISTS(SELECT 1 FROM tracker_task_dependencies d
                   JOIN tracker_tasks t ON t.id=d.waiting_on_task_id
                   JOIN tracker_tasks w ON w.id=d.task_id
                   WHERE d.task_id=e.waiter_id AND d.waiting_on_task_id=e.task_id AND {}))
             AND {PARKED_RECEIPT} AND NOT {}",
            held_wait_sql(),
            has_held_wait("task_custody_receipts.task_id")
        )
    })
}

/// Runs in every writer transaction just before it commits.
pub(super) fn settle_wait_ends(conn: &Connection) -> Result<(), StoreError> {
    let marked: bool = conn
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM task_custody_wait_ends)")?
        .query_row([], |row| row.get(0))?;
    if marked {
        conn.prepare_cached(settle_wait_ends_sql())?.execute([])?;
        conn.prepare_cached("DELETE FROM task_custody_wait_ends")?
            .execute([])?;
    }
    Ok(())
}

/// Installs the custody indexes and triggers that read the task summary
/// projection; runs once that projection exists.
pub(super) fn install_summary_schema(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(SUMMARY_SCHEMA)?;
    install_wait_end_triggers(conn)?;
    Ok(())
}

const BASELINE_KEY: &str = "task_custody_baseline_ms";

/// Saves, once per store, the moment custody notices arrived (#476). Tasks
/// that were already still then send nothing until something happens to them.
/// A store created by this build has no such tasks, so its baseline is 0.
pub(super) fn save_baseline(conn: &Connection, new_store: bool) -> Result<(), StoreError> {
    let baseline = if new_store {
        0
    } else {
        crate::agent::now_ms() as i64
    };
    conn.execute(
        "INSERT OR IGNORE INTO meta(key,value) VALUES(?1,?2)",
        params![BASELINE_KEY, baseline.to_string()],
    )?;
    Ok(())
}

// Whether `task` was created, commented on or changed since the baseline: one
// seek each on its events and comments. Build's own marks on a still task or a
// quiet workspace, and the startup pass that moves strays into Later, write
// events too, but nobody touched those tasks.
pub(super) fn touched_sql(task: &str) -> String {
    format!(
        "MAX(COALESCE(task_summary_message_millis({task}.created_at),0),
             COALESCE((SELECT task_summary_message_millis(at) FROM tracker_events
                 WHERE task_id={task}.id AND CASE WHEN json_valid(record) THEN
                     json_extract(record,'$.payload.by') IS NOT '{TRIAGE_PLACEMENT}'
                     AND json_extract(record,'$.kind') NOT IN
                         ('stalled','workspace_idle','workspace_pruned') ELSE 1 END
                 ORDER BY at DESC,id DESC LIMIT 1),0),
             COALESCE((SELECT task_summary_message_millis(created_at) FROM tracker_comments
                 WHERE task_id={task}.id ORDER BY created_at DESC,id DESC LIMIT 1),0))
         >= COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key='{BASELINE_KEY}'),0)"
    )
}

fn touched(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let sql = SQL.get_or_init(|| {
        format!(
            "SELECT {} FROM tracker_tasks t WHERE t.id=?1",
            touched_sql("t")
        )
    });
    Ok(conn
        .prepare_cached(sql)?
        .query_row([id], |row| row.get(0))?)
}

/// Which held wait a card reads: discover the first one, recheck the one a
/// delivery observed, or none, for a review's parent work card.
#[derive(Clone, Copy)]
enum WaitRead<'a> {
    Discover,
    Recheck(Option<&'a HeldWait>),
    Skip,
}

/// Which custody candidates a page reads. Each keeps its own cursor, so
/// neither kind re-reads the other's rows on every page.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CustodyPass {
    Active,
    Parked,
}

impl Store {
    pub(crate) fn custody_wakeup(&self) -> std::sync::Arc<tokio::sync::Notify> {
        self.writer.custody_wakeup.clone()
    }

    /// Active work and parked prerequisites after `after`, one page of each
    /// merged by id. The service sweeps each pass with its own cursor.
    #[cfg(test)]
    pub(crate) fn custody_page(
        &self,
        project: &str,
        after: &str,
    ) -> Result<Vec<CustodyFacts>, StoreError> {
        let mut page = self.custody_pass_page(project, CustodyPass::Active, after)?;
        page.extend(self.custody_pass_page(project, CustodyPass::Parked, after)?);
        page.sort_by(|a, b| a.task.id.cmp(&b.task.id));
        page.dedup_by(|a, b| a.task.id == b.task.id);
        page.truncate(PAGE);
        Ok(page)
    }

    pub(crate) fn custody_pass_page(
        &self,
        project: &str,
        pass: CustodyPass,
        after: &str,
    ) -> Result<Vec<CustodyFacts>, StoreError> {
        let mut reader = self
            .read_pool()
            .try_acquire()
            .ok_or(StoreError::TaskStallReadBusy)?;
        reader.read(|tx| {
            let conn = tx.connection();
            page_ids(conn, project, pass, after)?
                .into_iter()
                .map(|id| {
                    facts(conn, project, &id, None)?
                        .ok_or_else(|| rusqlite::Error::QueryReturnedNoRows.into())
                })
                .collect()
        })?
    }

    /// The agent's latest comment on the task: a holder's own account of
    /// where the work stands, read for the agent the notice names (#1571).
    /// Read from a reader once a notice is due, never under the writer.
    pub(crate) fn custody_holder_note(
        &self,
        task_id: &str,
        agent_id: &str,
    ) -> Result<Option<String>, StoreError> {
        let mut reader = self
            .read_pool()
            .try_acquire()
            .ok_or(StoreError::TaskStallReadBusy)?;
        reader.read(|tx| latest_comment_by(tx.connection(), task_id, agent_id))?
    }

    /// Recheck a cold candidate before provisioning its recipient.
    pub(crate) fn custody_observation_is_current(
        &self,
        observed: &CustodyFacts,
    ) -> Result<bool, StoreError> {
        let mut reader = self
            .read_pool()
            .try_acquire()
            .ok_or(StoreError::TaskStallReadBusy)?;
        reader.read(|tx| observed.is_current(tx.connection()))?
    }

    /// Ends the parked episodes in `project` whose prerequisite has no
    /// qualifying wait now. Found on a reader; the writer runs only when one
    /// ended, and rechecks only those tasks.
    pub(crate) fn end_parked_custody(&self, project: &str) -> Result<(), StoreError> {
        let ended = {
            let mut reader = self
                .read_pool()
                .try_acquire()
                .ok_or(StoreError::TaskStallReadBusy)?;
            reader.read(|tx| ended_parked(tx.connection(), project))??
        };
        if ended.is_empty() {
            return Ok(());
        }
        self.in_transaction(|tx| {
            let mut end = tx.prepare_cached(end_parked_receipt_sql())?;
            for id in &ended {
                end.execute([id])?;
            }
            Ok(())
        })
    }
}

fn ended_parked(conn: &Connection, project: &str) -> Result<Vec<String>, StoreError> {
    Ok(conn
        .prepare_cached(ended_parked_sql())?
        .query_map([project], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?)
}

fn page_ids(
    conn: &Connection,
    project: &str,
    pass: CustodyPass,
    after: &str,
) -> Result<Vec<String>, StoreError> {
    let sql = match pass {
        CustodyPass::Active => ACTIVE_PAGE,
        CustodyPass::Parked => parked_page_sql(),
    };
    Ok(conn
        .prepare_cached(sql)?
        .query_map(params![project, after, PAGE as i64], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?)
}

impl CustodyDelivery<'_> {
    /// The conversation and receipt share a transaction. If a writer changed
    /// the assignment, approval or waits during observation, neither lands.
    pub(super) fn persist(&self, tx: &Transaction<'_>) -> Result<(), StoreError> {
        if !self.facts.is_current(tx)? {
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

impl CustodyFacts {
    fn is_current(&self, conn: &Connection) -> Result<bool, StoreError> {
        let current = facts(conn, &self.project, &self.task.id, Some(&self.task))?;
        Ok(current.is_some_and(|current| {
            current.task == self.task
                && current.parent == self.parent
                && current.receipt == self.receipt
        }))
    }
}

/// `observed` is the card a delivery was decided on: the locked recheck
/// revalidates its qualifying wait by key and skips the dependents list.
fn facts(
    conn: &Connection,
    project: &str,
    id: &str,
    observed: Option<&CustodyTask>,
) -> Result<Option<CustodyFacts>, StoreError> {
    let read = ReadTransaction::new(conn);
    let wait = observed.map_or(WaitRead::Discover, |task| {
        WaitRead::Recheck(task.held_wait.as_ref())
    });
    let Some(task) = card(&read, project, id, wait)? else {
        return Ok(None);
    };
    // A review's parent supplies its custodian; its own waits never matter.
    let parent = if task.review.is_some() {
        task.parent_id
            .as_deref()
            .map(|id| card(&read, project, id, WaitRead::Skip))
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
    let (dependents, more_dependents) = if observed.is_none() {
        pending_dependents(&read, project, id, parent.as_ref())?
    } else {
        (Vec::new(), false)
    };
    Ok(Some(CustodyFacts {
        project: project.into(),
        task,
        parent,
        receipt,
        dependents,
        more_dependents,
    }))
}

// All subqueries are task-keyed. Forward dependency resolution comes from
// the same snapshot and helper as tracker task reads.
const CARD: &str = concat!(
    r#"
SELECT t.id,t.number,substr(json_extract(t.record,'$.title'),1,512),t.status,
       json_extract(t.record,'$.assignee'),json_extract(t.record,'$.links.parent_task_id'),
       json_extract(t.record,'$.created_by.agent_id'),
       json_extract(i.record,'$.actor.agent_id'),i.generation,i.state,
       json_extract(i.record,'$.target.kind') IS 'user',
       e.id,
       COALESCE(task_summary_message_millis(e.at),task_summary_message_millis(t.created_at),0),
       COALESCE(c.last_activity_ms,task_summary_message_millis(t.created_at),0),
       (t.state='open' AND t.status NOT IN ('done','closed')
           AND EXISTS(SELECT 1 FROM tracker_comments a WHERE a.task_id=t.id AND
               CASE WHEN json_valid(a.record) THEN json_extract(a.record,'$.ask_pending')=1 END)),
       json_extract(r.record,'$.pull_request.status'),
       json_extract(r.record,'$.pull_request.latest_published_snapshot_id'),r.version,
       json_extract(r.record,'$.pull_request.author'),
       EXISTS(SELECT 1 FROM review_merge_intents m WHERE m.task_id=t.id AND m.state='running'),
       COALESCE(json_extract(summary.record,'$.subtasks.required')
                > json_extract(summary.record,'$.subtasks.required_done'),0),
       EXISTS(SELECT 1 FROM tracker_task_summaries INDEXED BY task_custody_review_wait
           WHERE project_key=?1 AND json_extract(record,'$.links.parent_task_id')=?2
           AND "#,
    linked_review_wait!(),
    r#"),
       t.state,v.comment_id,task_summary_message_millis(v.created_at),
       COALESCE((SELECT pending_held FROM tracker_task_query_sources WHERE task_id=t.id),0)
FROM tracker_tasks t LEFT JOIN tracker_delivery_intents i ON i.task_id=t.id AND i.state<>'cancelled'
LEFT JOIN reviews r ON r.task_id=t.id AND json_extract(r.record,'$.mode')='pull_request'
LEFT JOIN review_verdict_deliveries v ON v.comment_id=(SELECT comment_id FROM review_verdict_deliveries
    WHERE task_id=t.id AND json_extract(r.record,'$.pull_request.status')='approved'
    AND json_extract(record,'$.snapshot_id')=json_extract(r.record,'$.pull_request.latest_published_snapshot_id')
    AND json_extract(record,'$.verdict')='approve'
    ORDER BY created_at DESC,comment_id DESC LIMIT 1)
LEFT JOIN tracker_task_summaries summary ON summary.task_id=t.id
LEFT JOIN tracker_task_summary_context c ON c.task_id=t.id
LEFT JOIN tracker_events e ON e.id=(SELECT id FROM tracker_events WHERE task_id=t.id
    AND CASE WHEN json_valid(record) THEN json_extract(record,'$.kind') IN
       ('moved','assigned','unassigned','dispatched','closed','reopened','placed','unblocked') END
    ORDER BY at DESC,id DESC LIMIT 1)
WHERE t.project_key=?1 AND t.id=?2
"#
);

fn card(
    read: &ReadTransaction<'_>,
    project: &str,
    id: &str,
    wait: WaitRead<'_>,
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
    let blocked = state == "open" && status != "done" && waiting_for(conn, id, None)?;
    let touched = touched(conn, id)?;
    let held_wait = if state == "open" && matches!(status.as_str(), "backlog" | "ready") {
        held_wait(conn, id, touched, wait)?
    } else {
        None
    };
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
        touched,
        pending_ask: row.get(14)?,
        required_children: row.get(20)?,
        waiting_on_review: row.get(21)?,
        blocked,
        pending_held: row.get(25)?,
        held_wait,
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

const DOWNSTREAM_LIMIT: usize = 5;

fn pending_dependents(
    read: &ReadTransaction<'_>,
    project: &str,
    id: &str,
    parent: Option<&CustodyTask>,
) -> Result<PendingDependents, StoreError> {
    let (mut waiting, mut more) = downstream(read, project, id)?;
    if let Some(work) = parent {
        let (work_waiting, work_more) = downstream(read, project, &work.id)?;
        waiting.extend(work_waiting);
        more |= work_more;
    }
    waiting.sort_unstable_by_key(|(number, _)| *number);
    waiting.dedup_by_key(|(number, _)| *number);
    more |= waiting.len() > DOWNSTREAM_LIMIT;
    waiting.truncate(DOWNSTREAM_LIMIT);
    Ok((waiting, more))
}

type PendingDependents = (Vec<(i64, String)>, bool);

fn downstream(
    read: &ReadTransaction<'_>,
    project: &str,
    prerequisite: &str,
) -> Result<PendingDependents, StoreError> {
    let mut query = read.connection().prepare_cached(
        "SELECT t.id,t.number,substr(json_extract(t.record,'$.title'),1,256)
         FROM tracker_task_dependencies d JOIN tracker_tasks t ON t.id=d.task_id
         WHERE d.waiting_on_task_id=?1 AND t.project_key=?2 AND t.state='open' AND t.status<>'done'
         ORDER BY d.task_number LIMIT ?3",
    )?;
    let mut candidates = query
        .query_map(params![prerequisite, project, PAGE as i64 + 1], |row| {
            Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let more = candidates.len() > PAGE;
    candidates.truncate(PAGE);
    let mut waiting = Vec::new();
    for (id, number, title) in candidates {
        if waiting_for(read.connection(), &id, Some(prerequisite))? {
            waiting.push((number, title));
        }
    }
    Ok((waiting, more))
}

/// The first held dependent still waiting on `id`, or, when rechecking a
/// delivery, whether the observed wait still qualifies, read by its key.
fn held_wait(
    conn: &Connection,
    id: &str,
    touched: bool,
    wait: WaitRead<'_>,
) -> Result<Option<HeldWait>, StoreError> {
    let row = |row: &Row<'_>| {
        Ok(HeldWait {
            waiter: row.get(0)?,
            edge: row.get(1)?,
        })
    };
    Ok(match wait {
        WaitRead::Recheck(Some(wait)) => conn
            .prepare_cached(held_wait_by_key_sql())?
            .query_row(params![id, touched, wait.waiter, wait.edge], row),
        WaitRead::Discover | WaitRead::Recheck(None) => conn
            .prepare_cached(first_held_wait_sql())?
            .query_row(params![id, touched], row),
        WaitRead::Skip => return Ok(None),
    }
    .optional()?)
}

fn first_held_wait_sql() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            "SELECT d.task_id,d.rowid FROM tracker_task_dependencies d
               INDEXED BY tracker_dependencies_reverse
             JOIN tracker_tasks t ON t.id=d.waiting_on_task_id
             JOIN tracker_tasks w ON w.id=d.task_id
             WHERE d.waiting_on_task_id=?1 AND {} AND (?2 OR {})
             ORDER BY d.task_number,d.task_id LIMIT 1",
            held_wait_sql(),
            touched_sql("w")
        )
    })
}

fn held_wait_by_key_sql() -> &'static str {
    static SQL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SQL.get_or_init(|| {
        format!(
            "SELECT d.task_id,d.rowid FROM tracker_task_dependencies d
             JOIN tracker_tasks t ON t.id=d.waiting_on_task_id
             JOIN tracker_tasks w ON w.id=d.task_id
             WHERE d.task_id=?3 AND d.waiting_on_task_id=?1 AND d.rowid=?4 AND {}
             AND (?2 OR {})",
            held_wait_sql(),
            touched_sql("w")
        )
    })
}

const HOLDER_NOTE_LIMIT: i64 = 600;

fn latest_comment_by(
    conn: &Connection,
    task_id: &str,
    agent_id: &str,
) -> Result<Option<String>, StoreError> {
    Ok(conn
        .prepare_cached(
            "SELECT substr(json_extract(record,'$.body'),1,?3) FROM tracker_comments
             INDEXED BY task_custody_comments_by_author
             WHERE task_id=?1 AND CASE WHEN json_valid(record) THEN
                 json_extract(record,'$.author.agent_id') END=?2
             ORDER BY created_at DESC,id DESC LIMIT 1",
        )?
        .query_row(params![task_id, agent_id, HOLDER_NOTE_LIMIT], |row| {
            row.get::<_, Option<String>>(0)
        })
        .optional()?
        .flatten())
}

fn waiting_for(
    conn: &Connection,
    id: &str,
    prerequisite: Option<&str>,
) -> Result<bool, StoreError> {
    Ok(forward_dependencies(conn, id)?.iter().any(|edge| {
        !edge.resolved && prerequisite.is_none_or(|prerequisite| edge.task_id == prerequisite)
    }))
}
