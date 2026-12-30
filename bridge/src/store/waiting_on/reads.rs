use super::{
    approval, invalid, ApprovalState, DependencyCondition, DependencyDigest, DependencySummary,
    DependentsPage, WaitingOnEdge,
};
use crate::store::ReadTransaction;
use crate::store::{Store, StoreError};
use crate::tracker::{Assignee, TaskState, DONE_STATUS};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::OnceLock;

const DIGEST_COLUMNS: &str = "t.id, t.number, json_extract(t.record, '$.title'), t.state, t.status";

fn digest(
    row: &rusqlite::Row<'_>,
    condition: DependencyCondition,
    approval_state: ApprovalState,
    resolved_by: Option<String>,
) -> rusqlite::Result<DependencyDigest> {
    let state: String = row.get(3)?;
    Ok(DependencyDigest {
        task_id: row.get(0)?,
        number: row.get::<_, i64>(1)? as u64,
        title: row.get(2)?,
        state: TaskState::parse(&state).unwrap_or_default(),
        status: row.get(4)?,
        resolved: resolved_by.is_some(),
        resolved_by,
        condition,
        approval_state,
        responsible_actor: None,
        owner_candidates: Default::default(),
    })
}

fn forward_digest(row: &rusqlite::Row<'_>) -> rusqlite::Result<DependencyDigest> {
    digest(
        row,
        DependencyCondition::from_storage(&row.get::<_, String>(5)?),
        ApprovalState::from_storage(&row.get::<_, String>(6)?),
        row.get(7)?,
    )
}

pub(super) fn forward(conn: &Connection, id: &str) -> Result<Vec<DependencyDigest>, StoreError> {
    static SQL: OnceLock<String> = OnceLock::new();
    let sql = SQL.get_or_init(|| {
        let state = approval::state(&approval::review_id("t"));
        let resolved = approval::resolution_sql("d.condition", "t", &state);
        format!("SELECT {DIGEST_COLUMNS}, d.condition, CASE WHEN d.condition='review_approved' THEN {state} ELSE 'no_review' END, {resolved}
                 FROM tracker_task_dependencies d JOIN tracker_tasks t ON t.id=d.waiting_on_task_id
                 WHERE d.task_id=?1 ORDER BY d.position")
    });
    let mut statement = conn.prepare_cached(sql)?;
    let rows = statement
        .query_map([id], forward_digest)?
        .collect::<Result<_, _>>()?;
    Ok(rows)
}

pub(in crate::store) fn is_blocked(
    conn: &Connection,
    id: &str,
    project: &str,
) -> Result<bool, StoreError> {
    is_blocked_on(conn, id, project, None)
}

pub(super) fn is_blocked_on(
    conn: &Connection,
    id: &str,
    project: &str,
    prerequisite: Option<&str>,
) -> Result<bool, StoreError> {
    static SQL: OnceLock<String> = OnceLock::new();
    let sql = SQL.get_or_init(|| {
        let unresolved = approval::unresolved_sql("d", "t");
        format!("SELECT EXISTS(SELECT 1 FROM tracker_task_dependencies d JOIN tracker_tasks t ON t.id=d.waiting_on_task_id
                 WHERE d.task_id=?1 AND t.project_key=?2 AND (?3 IS NULL OR t.id=?3) AND {unresolved})")
    });
    Ok(conn
        .prepare_cached(sql)?
        .query_row(params![id, project, prerequisite], |row| row.get(0))?)
}

fn responsible_actor(
    conn: &Connection,
    project: &str,
    edge: &mut DependencyDigest,
    review_id: Option<&str>,
) -> Result<(), StoreError> {
    if edge.resolved {
        return Ok(());
    }
    let prerequisite = super::require_task(conn, project, &edge.task_id)?;
    if edge.approval_state == ApprovalState::Approved {
        let merge_task = work_for_merge(conn, project, prerequisite, review_id)?;
        edge.responsible_actor = merge_task
            .assignee
            .filter(|assignee| *assignee == Assignee::User)
            .or(Some(Assignee::ProjectAgent));
        if edge.responsible_actor != Some(Assignee::User) {
            let assignment = crate::store::delivery_intents::current(conn, &merge_task.id)?;
            edge.owner_candidates = [
                assignment.and_then(|intent| intent.actor.agent_id().map(str::to_owned)),
                merge_task.created_by.agent_id().map(str::to_owned),
            ];
        }
        return Ok(());
    }
    if prerequisite.assignee == Some(Assignee::User) {
        edge.responsible_actor = Some(Assignee::User);
        return Ok(());
    }
    if edge.approval_state == ApprovalState::ChangesRequested {
        if let Some(author) = review_id
            .map(|id| review_author(conn, id))
            .transpose()?
            .flatten()
        {
            edge.responsible_actor = Some(author);
            return Ok(());
        }
    }
    let actor_task = match review_id
        .filter(|id| edge.approval_state == ApprovalState::Pending && *id != prerequisite.id)
    {
        Some(id) => super::require_task(conn, project, id)?,
        None => prerequisite,
    };
    edge.responsible_actor = actor_task.assignee.or(Some(Assignee::ProjectAgent));
    if edge.responsible_actor == Some(Assignee::ProjectAgent) {
        edge.owner_candidates[1] = actor_task.created_by.agent_id().map(str::to_owned);
    }
    Ok(())
}

fn review_author(conn: &Connection, review_id: &str) -> Result<Option<Assignee>, StoreError> {
    let author: Option<String> = conn
        .prepare_cached(
            "SELECT json_extract(record,'$.pull_request.author') FROM reviews WHERE task_id=?1",
        )?
        .query_row([review_id], |row| row.get(0))
        .optional()?
        .flatten();
    if let Some(agent_id) = author {
        return Ok(Some(Assignee::Agent { agent_id }));
    }
    let actor: Option<String> = conn.prepare_cached(
        "SELECT json_extract(record,'$.author') FROM review_snapshots WHERE task_id=?1 ORDER BY number DESC LIMIT 1",
    )?.query_row([review_id], |row| row.get(0)).optional()?.flatten();
    actor
        .as_deref()
        .map(|raw| {
            crate::store::tracker::decode::<crate::tracker::Actor>(
                raw,
                "review_snapshots",
                review_id,
            )
        })
        .transpose()
        .map(|actor| {
            actor.and_then(|actor| match actor {
                crate::tracker::Actor::User => Some(Assignee::User),
                crate::tracker::Actor::Agent { agent_id } => Some(Assignee::Agent { agent_id }),
                crate::tracker::Actor::Build => None,
            })
        })
}

fn work_for_merge(
    conn: &Connection,
    project: &str,
    prerequisite: crate::tracker::Task,
    review_id: Option<&str>,
) -> Result<crate::tracker::Task, StoreError> {
    let Some(parent) = prerequisite
        .links
        .parent_task_id
        .as_deref()
        .filter(|_| review_id == Some(prerequisite.id.as_str()))
    else {
        return Ok(prerequisite);
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT record FROM tracker_tasks WHERE id=?1 AND project_key=?2",
            params![parent, project],
            |row| row.get(0),
        )
        .optional()?;
    match raw {
        Some(raw) => crate::store::tracker::decode(&raw, "tracker_tasks", parent),
        None => Ok(prerequisite),
    }
}

pub(in crate::store) fn closed_approval_prerequisite_ids(
    conn: &Connection,
    id: &str,
) -> Result<Vec<String>, StoreError> {
    Ok(forward(conn, id)?
        .into_iter()
        .filter(|edge| {
            edge.condition == DependencyCondition::ReviewApproved
                && edge.resolved_by.as_deref() == Some("close")
        })
        .map(|edge| edge.task_id)
        .collect())
}

impl Store {
    pub(crate) fn proposed_dependency(
        &self,
        project: &str,
        edge: &WaitingOnEdge,
    ) -> Result<Option<DependencyDigest>, StoreError> {
        self.with_read(|read| {
            static SQL: OnceLock<String> = OnceLock::new();
            let sql = SQL.get_or_init(|| {
                let review = approval::review_id("t");
                let state = approval::state(&review);
                let resolved = approval::resolution_sql("?3", "t", &state);
                format!(
                    "SELECT {DIGEST_COLUMNS}, ?3, {state}, {resolved}, {review}
                    FROM tracker_tasks t WHERE t.project_key=?1 AND t.id=?2"
                )
            });
            let conn = read.connection();
            let row = conn
                .prepare_cached(sql)?
                .query_row(
                    params![project, edge.task_id(), edge.condition().as_str()],
                    |row| Ok((forward_digest(row)?, row.get::<_, Option<String>>(8)?)),
                )
                .optional()?;
            let Some((mut digest, review_id)) = row else {
                return Ok(None);
            };
            responsible_actor(conn, project, &mut digest, review_id.as_deref())?;
            Ok(Some(digest))
        })?
    }

    pub fn waiting_on_summary(
        &self,
        project: &str,
        id: &str,
    ) -> Result<DependencySummary, StoreError> {
        self.with_read(|read| read.waiting_on_summary(project, id))?
    }

    /// Batch forward facts and reverse counts, without timeline reads or
    /// repeating bodies, and bounded bind counts for long task lists.
    pub fn waiting_on_summaries(
        &self,
        project: &str,
        ids: &[String],
    ) -> Result<HashMap<String, DependencySummary>, StoreError> {
        self.with_read(|read| read.waiting_on_summaries(project, ids))?
    }

    pub fn waiting_on_blocks(
        &self,
        project: &str,
        id: &str,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<DependentsPage, StoreError> {
        self.with_read(|read| read.waiting_on_blocks(project, id, limit, cursor))?
    }
}

fn parse_cursor(cursor: Option<&str>, scope: &str) -> Result<u64, StoreError> {
    let Some(cursor) = cursor else { return Ok(0) };
    if cursor.len() > 256 {
        return Err(invalid("invalid reverse cursor"));
    }
    let bytes = URL_SAFE_NO_PAD
        .decode(cursor)
        .map_err(|_| invalid("invalid reverse cursor"))?;
    let (made_in, after): (String, u64) =
        serde_json::from_slice(&bytes).map_err(|_| invalid("invalid reverse cursor"))?;
    if made_in != scope || after > i64::MAX as u64 {
        return Err(invalid("reverse cursor belongs to another list"));
    }
    Ok(after)
}

fn read_chunk(
    conn: &Connection,
    project: &str,
    ids: &[String],
    summaries: &mut HashMap<String, DependencySummary>,
) -> Result<(), StoreError> {
    let marks = vec!["?"; ids.len()].join(",");
    let binds = std::iter::once(project)
        .chain(ids.iter().map(String::as_str))
        .collect::<Vec<_>>();
    let mut statement = conn.prepare(&format!(
        "SELECT t.id, t.state, t.status,
        (SELECT COUNT(*) FROM tracker_task_dependencies d WHERE d.waiting_on_task_id = t.id)
        FROM tracker_tasks t WHERE t.project_key = ? AND t.id IN ({marks})"
    ))?;
    let rows = statement.query_map(rusqlite::params_from_iter(&binds), |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, i64>(3)? as u64,
        ))
    })?;
    let mut unfinished = std::collections::HashSet::new();
    for row in rows {
        let (id, state, status, count) = row?;
        if state == "open" && status != DONE_STATUS {
            unfinished.insert(id.clone());
        }
        summaries.insert(
            id,
            DependencySummary {
                blocks_count: count,
                ..Default::default()
            },
        );
    }
    read_forward_chunk(conn, project, ids, summaries)?;
    for id in unfinished {
        if let Some(summary) = summaries.get_mut(&id) {
            summary.blocked = summary.waiting_on.iter().any(|d| !d.resolved);
        }
    }
    Ok(())
}

fn read_forward_chunk(
    conn: &Connection,
    project: &str,
    ids: &[String],
    summaries: &mut HashMap<String, DependencySummary>,
) -> Result<(), StoreError> {
    let marks = vec!["?"; ids.len()].join(",");
    let review = approval::review_id("t");
    let state = approval::state(&review);
    let resolved = approval::resolution_sql("d.condition", "t", &state);
    let mut statement = conn.prepare_cached(&format!(
        "SELECT {DIGEST_COLUMNS}, d.condition, {state}, {resolved}, d.task_id, {review}
        FROM tracker_task_dependencies d JOIN tracker_tasks t ON t.id=d.waiting_on_task_id
        WHERE t.project_key=? AND d.task_id IN ({marks}) ORDER BY d.position"
    ))?;
    let binds = std::iter::once(project).chain(ids.iter().map(String::as_str));
    let rows = statement.query_map(rusqlite::params_from_iter(binds), |r| {
        Ok((
            r.get::<_, String>(8)?,
            forward_digest(r)?,
            r.get::<_, Option<String>>(9)?,
        ))
    })?;
    for row in rows {
        let (id, mut digest, review_id) = row?;
        if let Some(summary) = summaries.get_mut(&id) {
            responsible_actor(conn, project, &mut digest, review_id.as_deref())?;
            summary.waiting_on.push(digest);
        }
    }
    Ok(())
}

impl ReadTransaction<'_> {
    pub fn waiting_on_summary(
        &self,
        project: &str,
        id: &str,
    ) -> Result<DependencySummary, StoreError> {
        self.waiting_on_summaries(project, &[id.to_string()])?
            .remove(id)
            .ok_or_else(|| invalid("task not found in project"))
    }
    pub fn waiting_on_summaries(
        &self,
        project: &str,
        ids: &[String],
    ) -> Result<HashMap<String, DependencySummary>, StoreError> {
        let conn = self.connection();
        let mut summaries = HashMap::new();
        for chunk in ids.chunks(500) {
            read_chunk(conn, project, chunk, &mut summaries)?;
        }
        Ok(summaries)
    }
    pub fn waiting_on_blocks(
        &self,
        project: &str,
        id: &str,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<DependentsPage, StoreError> {
        let key = self.tracker_list_key()?;
        let scope = format!(
            "{:x}",
            Sha256::digest(serde_json::json!([key, project, id]).to_string().as_bytes())
        );
        let after = parse_cursor(cursor, &scope)?;
        let conn = self.connection();
        let exists = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM tracker_tasks WHERE id = ?1 AND project_key = ?2)",
            params![id, project],
            |row| row.get::<_, bool>(0),
        )?;
        if !exists {
            return Err(invalid("task not found in project"));
        }
        let take = limit.clamp(1, 100);
        let resolved = approval::resolution_sql("'done'", "t", "'no_review'");
        let mut statement = conn.prepare(&format!("SELECT {DIGEST_COLUMNS}, {resolved} FROM tracker_task_dependencies d JOIN tracker_tasks t ON t.id = d.task_id
            WHERE d.waiting_on_task_id = ?1 AND d.task_number > ?2 AND t.project_key = ?3 ORDER BY d.task_number LIMIT ?4"))?;
        let mut blocks: Vec<_> = statement
            .query_map(
                params![id, after as i64, project, (take + 1) as i64],
                |row| {
                    digest(
                        row,
                        DependencyCondition::Done,
                        ApprovalState::NoReview,
                        row.get(5)?,
                    )
                },
            )?
            .collect::<Result<_, _>>()?;
        let next_cursor = if blocks.len() > take {
            blocks.truncate(take);
            Some(
                URL_SAFE_NO_PAD.encode(
                    serde_json::json!([scope, blocks.last().expect("nonempty page").number])
                        .to_string(),
                ),
            )
        } else {
            None
        };
        Ok(DependentsPage {
            blocks,
            next_cursor,
        })
    }
}
