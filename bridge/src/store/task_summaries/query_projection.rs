//! Exact query facts and additive counts maintained in canonical transactions.
use super::query_sources;
use super::query_timestamps::QueryTimestamp;
use super::{ReadTransaction, Store, StoreError};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(super) const TABLES: &str = r#"
CREATE TABLE IF NOT EXISTS tracker_task_query_facts (
 task_id TEXT PRIMARY KEY,project_key TEXT NOT NULL,number INTEGER NOT NULL,
 updated_ms INTEGER NOT NULL,anchor_ms INTEGER NOT NULL,priority_rank INTEGER NOT NULL,
 done_ms INTEGER,unfinished INTEGER NOT NULL,watched INTEGER NOT NULL,
 attention_asked INTEGER NOT NULL,attention_legacy INTEGER NOT NULL,blocked INTEGER NOT NULL,
 held INTEGER NOT NULL,undelivered INTEGER NOT NULL,review_mode TEXT,assignee_agent_id TEXT,
 unread_total INTEGER NOT NULL, contribution_agent TEXT,
 invalid_updated INTEGER NOT NULL DEFAULT 0, invalid_anchor INTEGER NOT NULL DEFAULT 0,invalid_done INTEGER NOT NULL DEFAULT 0, assignee_kind TEXT, invalid_markers INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS tracker_task_query_number ON tracker_task_query_facts(project_key,number DESC);
CREATE INDEX IF NOT EXISTS tracker_task_query_updated ON tracker_task_query_facts(project_key,updated_ms DESC,number DESC);
CREATE INDEX IF NOT EXISTS tracker_task_query_priority ON tracker_task_query_facts(project_key,priority_rank DESC,number DESC);
CREATE INDEX IF NOT EXISTS tracker_task_query_anchor ON tracker_task_query_facts(project_key,anchor_ms ASC,number DESC);
CREATE INDEX IF NOT EXISTS tracker_task_query_done ON tracker_task_query_facts(project_key,done_ms DESC,number DESC);
CREATE INDEX IF NOT EXISTS tracker_task_query_invalid_updated ON tracker_task_query_facts(project_key) WHERE invalid_updated=1;
CREATE INDEX IF NOT EXISTS tracker_task_query_invalid_anchor ON tracker_task_query_facts(project_key) WHERE invalid_anchor=1;
CREATE INDEX IF NOT EXISTS tracker_task_query_invalid_done ON tracker_task_query_facts(project_key) WHERE invalid_done=1;
CREATE INDEX IF NOT EXISTS tracker_task_query_invalid_markers ON tracker_task_query_facts(project_key) WHERE invalid_markers=1;
CREATE TABLE IF NOT EXISTS tracker_task_query_sources (
 task_id TEXT PRIMARY KEY,updated_source TEXT,created_source TEXT,input_done_source TEXT,
 assignee_kind TEXT,assignee_agent_id TEXT,creator_kind TEXT NOT NULL,creator_agent_id TEXT,status TEXT NOT NULL,status_truncated INTEGER NOT NULL,
 labels_json TEXT NOT NULL,unfinished INTEGER NOT NULL,in_review INTEGER NOT NULL,status_done INTEGER NOT NULL,
 read_through TEXT,watch_started_after TEXT,dismissed_through TEXT,dismissed_ulid TEXT,invalid_markers INTEGER NOT NULL,pending_present INTEGER NOT NULL DEFAULT 0,pending_held INTEGER NOT NULL DEFAULT 0,
 CHECK(length(CAST(updated_source AS BLOB))<=38),CHECK(length(CAST(created_source AS BLOB))<=38),CHECK(length(CAST(input_done_source AS BLOB))<=38),
 CHECK(length(CAST(creator_agent_id AS BLOB))<=128),CHECK(length(CAST(assignee_agent_id AS BLOB))<=128),CHECK(length(CAST(status AS BLOB))<=128),CHECK(length(CAST(labels_json AS BLOB))<=8192),CHECK(length(CAST(dismissed_ulid AS BLOB))<=128),CHECK(length(CAST(read_through AS BLOB))<=128),CHECK(length(CAST(watch_started_after AS BLOB))<=128),CHECK(length(CAST(dismissed_through AS BLOB))<=128)
);
CREATE TABLE IF NOT EXISTS tracker_task_query_memberships (
 task_id TEXT NOT NULL,kind TEXT NOT NULL,value TEXT NOT NULL,project_key TEXT NOT NULL,number INTEGER NOT NULL,
 PRIMARY KEY(task_id,kind,value)
);
CREATE INDEX IF NOT EXISTS tracker_task_query_membership_lookup ON tracker_task_query_memberships(project_key,kind,value,number DESC);
CREATE TABLE IF NOT EXISTS tracker_task_query_counts (
 project_key TEXT NOT NULL,bucket TEXT NOT NULL,unfinished_open_count INTEGER NOT NULL,watched_unread_total INTEGER NOT NULL,
 PRIMARY KEY(project_key,bucket)
);
CREATE INDEX IF NOT EXISTS tracker_summary_meaningful ON tracker_task_summary_facts(task_id,ulid) WHERE meaningful=1;
INSERT OR IGNORE INTO meta(key,value) VALUES('task_query_generation','0');
"#;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskCounts {
    pub unfinished_open_count: u64,
    pub watched_unread_total: u64,
}

impl Store {
    pub fn task_query_basis(&self) -> Result<String, StoreError> {
        ReadTransaction::new(&self.connection()).task_query_basis()
    }
    pub fn task_counts(
        &self,
        project: &str,
        agents: &[String],
    ) -> Result<Vec<TaskCounts>, StoreError> {
        ReadTransaction::new(&self.connection()).task_counts(project, agents)
    }
    pub fn task_snoozed_unread(
        &self,
        project: &str,
    ) -> Result<Vec<(Option<String>, u64)>, StoreError> {
        ReadTransaction::new(&self.connection()).task_snoozed_unread(project)
    }
}
impl ReadTransaction<'_> {
    pub fn task_query_basis(&self) -> Result<String, StoreError> {
        let generation: String = self.connection().query_row(
            "SELECT value FROM meta WHERE key='task_query_generation'",
            [],
            |r| r.get(0),
        )?;
        let incarnation = format!("{:x}", Sha256::digest(self.tracker_list_key()?.as_bytes()));
        Ok(format!("{incarnation}:{generation}"))
    }
    pub fn task_counts(
        &self,
        project: &str,
        agents: &[String],
    ) -> Result<Vec<TaskCounts>, StoreError> {
        if agents.len() > 100 {
            return Err(StoreError::TaskSummaryInvalid(
                "at most 100 explicit agent buckets supported".into(),
            ));
        }
        if self.task_query_markers_unsupported(project)? {
            return Err(StoreError::TaskSummaryInvalid(
                "task query activity markers exceed 128 bytes".into(),
            ));
        }
        let mut statement=self.connection().prepare_cached("SELECT unfinished_open_count,watched_unread_total FROM tracker_task_query_counts WHERE project_key=?1 AND bucket=?2")?;
        std::iter::once("")
            .chain(agents.iter().map(String::as_str))
            .map(|bucket| {
                Ok(statement
                    .query_row(params![project, bucket], |r| {
                        Ok(TaskCounts {
                            unfinished_open_count: r.get::<_, i64>(0)?.try_into().map_err(|e| {
                                rusqlite::Error::FromSqlConversionFailure(
                                    0,
                                    rusqlite::types::Type::Integer,
                                    Box::new(e),
                                )
                            })?,
                            watched_unread_total: r.get::<_, i64>(1)?.try_into().map_err(|e| {
                                rusqlite::Error::FromSqlConversionFailure(
                                    1,
                                    rusqlite::types::Type::Integer,
                                    Box::new(e),
                                )
                            })?,
                        })
                    })
                    .optional()?
                    .unwrap_or(TaskCounts {
                        unfinished_open_count: 0,
                        watched_unread_total: 0,
                    }))
            })
            .collect()
    }
    /// The unread news `task_counts` totals that sits on snoozed tasks, summed
    /// by the snooze's end. Ends already over are the caller's to drop.
    pub fn task_snoozed_unread(
        &self,
        project: &str,
    ) -> Result<Vec<(Option<String>, u64)>, StoreError> {
        let mut statement = self.connection().prepare_cached(
            "SELECT NULLIF(m.value,''),SUM(f.unread_total)
             FROM tracker_task_query_memberships m
             JOIN tracker_task_query_facts f ON f.task_id=m.task_id
             WHERE m.project_key=?1 AND m.kind='snooze' AND f.unread_total>0
             GROUP BY m.value",
        )?;
        let rows = statement.query_map([project], |row| {
            Ok((row.get(0)?, row.get::<_, i64>(1)?.unsigned_abs()))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

fn contribute(conn: &Connection, id: &str, sign: i64) -> Result<(), StoreError> {
    conn.execute("INSERT INTO tracker_task_query_counts(project_key,bucket,unfinished_open_count,watched_unread_total)
 SELECT project_key,bucket,?2*unfinished,?2*unread_total FROM
 (SELECT project_key,'' bucket,unfinished,unread_total FROM tracker_task_query_facts WHERE task_id=?1
 UNION ALL SELECT project_key,contribution_agent,unfinished,unread_total FROM tracker_task_query_facts WHERE task_id=?1 AND contribution_agent IS NOT NULL) WHERE unfinished<>0 OR unread_total<>0
 ON CONFLICT(project_key,bucket) DO UPDATE SET unfinished_open_count=unfinished_open_count+excluded.unfinished_open_count,watched_unread_total=watched_unread_total+excluded.watched_unread_total",params![id,sign])?;
    if sign < 0 {
        conn.execute("DELETE FROM tracker_task_query_counts WHERE project_key=(SELECT project_key FROM tracker_task_query_facts WHERE task_id=?1) AND bucket IN ('',COALESCE((SELECT contribution_agent FROM tracker_task_query_facts WHERE task_id=?1),'')) AND unfinished_open_count=0 AND watched_unread_total=0",[id])?;
    }
    Ok(())
}
fn advance(conn: &Connection) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='task_query_generation'",
        [],
    )?;
    Ok(())
}
pub(super) fn remove(conn: &Connection, id: &str) -> Result<(), StoreError> {
    contribute(conn, id, -1)?;
    conn.execute(
        "DELETE FROM tracker_task_query_sources WHERE task_id=?1",
        [id],
    )?;
    let changed = conn.execute(
        "DELETE FROM tracker_task_query_facts WHERE task_id=?1",
        [id],
    )?;
    conn.execute(
        "DELETE FROM tracker_task_query_memberships WHERE task_id=?1",
        [id],
    )?;
    if changed > 0 {
        advance(conn)?;
    }
    Ok(())
}

const QUERY_FACT_REFRESH: &str = r#"INSERT INTO tracker_task_query_facts
 SELECT task_id,project_key,number,COALESCE(?3,0),
 ?4,
 CASE json_extract(record,'$.priority') WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END,
 ?5,unfinished,watched,
 unfinished AND (json_extract(record,'$.has_pending_asks')=1 OR user_ready
 OR json_extract(record,'$.has_unread_transient_mentions')=1),
 unfinished AND (?11 OR user_ready OR
 (watched AND COALESCE(json_extract(record,'$.unread_count'),0)>0 AND COALESCE(json_extract(record,'$.unread_agent_comments'),0)>0
 AND CASE WHEN ?9 IS NULL THEN
 EXISTS(SELECT 1 FROM tracker_task_summary_facts f INDEXED BY tracker_summary_meaningful WHERE f.task_id=s.task_id AND f.meaningful=1)
 ELSE EXISTS(SELECT 1 FROM tracker_task_summary_facts f INDEXED BY tracker_summary_meaningful WHERE f.task_id=s.task_id AND f.meaningful=1 AND f.ulid>?9) END)),
 blocked,(?12 IS NOT NULL OR ?15),
 undelivered,?2,
 ?13,
 CASE WHEN unfinished AND watched THEN COALESCE(json_extract(record,'$.unread_count'),0) ELSE 0 END,
 CASE WHEN ?12='agent' AND length(CAST(?13 AS BLOB))>0 THEN ?13 END,?6,?7,?8,?12,?16
 FROM (SELECT *,?10 unfinished,
 COALESCE(json_extract(record,'$.watched'),0) watched,COALESCE(json_extract(record,'$.dependencies.blocked'),0) blocked,
 COALESCE(?12='user',0) AND NOT COALESCE(json_extract(record,'$.dependencies.blocked'),0)
 AND COALESCE(json_extract(record,'$.review_summary.status'),'') NOT IN ('changes_requested','approved') user_ready,
 ?14 undelivered
 FROM tracker_task_summaries WHERE task_id=?1) s"#;

/// Answers whether the task's Needs you rule (`attention_asked`) changed, so
/// the producer refreshes the parent's `asks_open` only when it moved.
pub(super) fn refresh(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    let record: Option<String> = conn
        .query_row(
            "SELECT record FROM tracker_task_summaries WHERE task_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    let record: Value = record
        .map(|raw| super::super::tracker::decode(&raw, "tracker_task_summaries", id))
        .transpose()?
        .unwrap_or(Value::Null);
    let source = query_sources::load(conn, id)?;
    let updated = query_sources::parse(source.updated.as_deref());
    let anchor = anchor(
        &record,
        query_sources::parse(source.created.as_deref()),
        updated,
    );
    let done = query_sources::done(conn, id, &source)?;
    let (review_mode, asked_before): (Option<String>, Option<bool>) = conn
        .query_row(
            "SELECT review_mode,attention_asked FROM tracker_task_query_facts WHERE task_id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .unwrap_or((None, None));
    // The old contribution stays available until all subtracts have landed.
    contribute(conn, id, -1)?;
    conn.execute(
        "DELETE FROM tracker_task_query_facts WHERE task_id=?1",
        [id],
    )?;
    patch_ask_fields(conn, id, source.unfinished)?;
    conn.prepare_cached(QUERY_FACT_REFRESH)?.execute(params![
        id,
        review_mode,
        millis(updated).unwrap_or(0),
        millis(anchor).unwrap_or(i64::MAX),
        millis(done),
        invalid(updated),
        invalid(anchor),
        invalid(done),
        source.dismissed_ulid,
        source.unfinished,
        source.in_review,
        source.assignee_kind,
        source.assignee_agent_id,
        source.pending_present,
        source.pending_held,
        source.invalid_markers
    ])?;
    contribute(conn, id, 1)?;
    advance(conn)?;
    let asked_after: Option<bool> = conn
        .query_row(
            "SELECT attention_asked FROM tracker_task_query_facts WHERE task_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(asked_before != asked_after)
}

fn patch_ask_fields(conn: &Connection, id: &str, unfinished: bool) -> Result<(), StoreError> {
    conn.prepare_cached(
        "UPDATE tracker_task_summaries SET record=json_set(record,
         '$.has_pending_asks',json(CASE WHEN ?2 AND EXISTS(SELECT 1 FROM tracker_comments
             WHERE task_id=?1 AND CASE WHEN json_valid(record) THEN json_extract(record,'$.ask_pending')=1 END)
             THEN 'true' ELSE 'false' END),
         '$.has_unread_transient_mentions',json(CASE WHEN ?2 AND (
             SELECT (c.read_ulid IS NULL OR f.ulid>c.read_ulid)
               AND COALESCE(f.ulid>(SELECT substr(json_extract(record,'$.ask_attention_after'),4)
                                   FROM tracker_tasks WHERE id=?1),1)
             FROM tracker_task_summary_context c
             JOIN tracker_task_summary_facts f INDEXED BY tracker_summary_transient_mentions ON f.task_id=c.task_id
             WHERE c.task_id=?1 AND c.watched=1 AND f.mentions=1
             ORDER BY f.ulid DESC LIMIT 1)
             THEN 'true' ELSE 'false' END),
         '$.ask_resolution',(SELECT revision FROM tracker_ask_resolutions WHERE task_id=?1))
         WHERE task_id=?1",
    )?.execute(params![id, unfinished])?;
    Ok(())
}

/// Canonical relations are reduced only on task writes, using the typed task
/// already available to the producer. History/metadata writes never parse bodies.
pub(super) fn refresh_relations(
    conn: &Connection,
    task: &crate::tracker::Task,
) -> Result<(), StoreError> {
    conn.execute(
        "DELETE FROM tracker_task_query_memberships WHERE task_id=?1",
        [&task.id],
    )?;
    let mut statement=conn.prepare_cached("INSERT OR IGNORE INTO tracker_task_query_memberships(task_id,kind,value,project_key,number) VALUES(?1,?2,?3,?4,?5)")?;
    let placement = placement_memberships(task);
    let snooze = snooze_membership(task);
    for (kind, values) in [
        ("workspace", &task.links.workspace_ids),
        ("tracker", &task.trackers),
        ("placement", &placement),
        ("snooze", &snooze),
    ] {
        for value in values {
            statement.execute(params![
                task.id,
                kind,
                value,
                task.project_path,
                i64::try_from(task.number).unwrap_or(i64::MAX)
            ])?;
        }
    }
    Ok(())
}

/// The end of the task's snooze, or an empty value for one without an end.
fn snooze_membership(task: &crate::tracker::Task) -> Vec<String> {
    let snooze = task.snooze.as_ref();
    snooze
        .map(|snooze| snooze.until.clone().unwrap_or_default())
        .into_iter()
        .collect()
}

/// Sub-task selector facts, derived from the typed task on its own writes:
/// `parent:<id>` for a direct child, `top_level` for a parentless task that is
/// not later, `later` for a later item that is still open and not Done.
fn placement_memberships(task: &crate::tracker::Task) -> Vec<String> {
    let parent = task.links.parent_task_id.as_ref();
    let later_item = task.later && !task.is_finished();
    parent
        .map(|id| format!("{PARENT_MEMBERSHIP}{id}"))
        .into_iter()
        .chain((parent.is_none() && !task.later).then(|| TOP_LEVEL_MEMBERSHIP.to_string()))
        .chain(later_item.then(|| LATER_MEMBERSHIP.to_string()))
        .collect()
}
pub(super) const PARENT_MEMBERSHIP: &str = "parent:";
pub(super) const TOP_LEVEL_MEMBERSHIP: &str = "top_level";
pub(super) const LATER_MEMBERSHIP: &str = "later";
pub(super) fn refresh_review_mode(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE tracker_task_query_facts SET review_mode=(SELECT COALESCE(json_extract(record,'$.mode'),'snapshot') FROM reviews WHERE task_id=?1) WHERE task_id=?1",[id])?;
    Ok(())
}

fn anchor(record: &Value, created: QueryTimestamp, updated: QueryTimestamp) -> QueryTimestamp {
    let pair = record["session_started_ms"]
        .as_i64()
        .zip(record["last_activity_ms"].as_i64());
    if let Some((start, _last)) = pair.filter(|(start, last)| {
        (-9007199254740991..=9007199254740991).contains(start)
            && (-9007199254740991..=9007199254740991).contains(last)
            && start <= last
    }) {
        return QueryTimestamp::Known(start);
    }
    match created {
        QueryTimestamp::Unknown => updated,
        other => other,
    }
}
fn millis(timestamp: QueryTimestamp) -> Option<i64> {
    match timestamp {
        QueryTimestamp::Known(millis) => Some(millis),
        _ => None,
    }
}
fn invalid(timestamp: QueryTimestamp) -> bool {
    matches!(timestamp, QueryTimestamp::Unsupported)
}

#[cfg(test)]
#[path = "query_projection_cost_tests.rs"]
mod cost_tests;
