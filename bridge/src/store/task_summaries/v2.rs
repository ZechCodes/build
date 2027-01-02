//! Read the existing materialized task projection with the v2 keyset order.

use super::{params, ReadTransaction, StoreError};
use crate::api::v2::tasks::{Filters, Sort};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct Position {
    pub value: i64,
    pub id: String,
}

impl Sort {
    fn sql(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::Number => ("f.number", "ASC", ">"),
            Self::NumberDescending => ("f.number", "DESC", "<"),
            Self::Updated => ("f.updated_ms", "ASC", ">"),
            Self::UpdatedDescending => ("f.updated_ms", "DESC", "<"),
            Self::Priority => ("f.priority_rank", "ASC", ">"),
            Self::PriorityDescending => ("f.priority_rank", "DESC", "<"),
            Self::Anchor => ("f.anchor_ms", "ASC", ">"),
            Self::AnchorDescending => ("f.anchor_ms", "DESC", "<"),
        }
    }
}

impl ReadTransaction<'_> {
    pub(crate) fn v2_task_positions(
        &self,
        project: &str,
        filters: &Filters,
        sort: Sort,
        after: Option<&Position>,
        limit: usize,
    ) -> Result<Vec<(u64, Position)>, StoreError> {
        let (column, direction, compare) = sort.sql();
        let predicates = predicates(filters);
        let seek = after.map_or(String::new(), |_| {
            format!("AND ({column}, f.task_id) {compare} (?3, ?4)")
        });
        let sql = format!(
            "SELECT f.number, {column}, f.task_id
             FROM tracker_task_query_facts f JOIN tracker_task_query_sources s USING(task_id)
             WHERE f.project_key=?1 {predicates} {seek}
             ORDER BY {column} {direction}, f.task_id {direction} LIMIT ?5"
        );
        let mut stmt = self.connection().prepare_cached(&sql)?;
        let values = serde_json::to_string(filters).expect("task filters serialize");
        let rows = stmt.query_map(
            params![
                project,
                values,
                after.map(|p| p.value),
                after.map(|p| &p.id),
                limit.min(super::MAX_SUMMARY_CANDIDATES) as i64
            ],
            |row| {
                let number: i64 = row.get(0)?;
                let number = u64::try_from(number)
                    .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(0, number))?;
                Ok((
                    number,
                    Position {
                        value: row.get(1)?,
                        id: row.get(2)?,
                    },
                ))
            },
        )?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }
}

fn predicates(f: &Filters) -> String {
    let mut clauses = Vec::new();
    for (active, expression) in [
        (!f.number.is_empty(), "f.number IN (SELECT value FROM json_each(?2,'$.number'))"),
        (!f.state.is_empty(), "(CASE s.status WHEN 'closed' THEN 'closed' ELSE 'open' END) IN (SELECT value FROM json_each(?2,'$.state'))"),
        (!f.status.is_empty(), "s.status IN (SELECT value FROM json_each(?2,'$.status'))"),
        (!f.label.is_empty(), "EXISTS(SELECT 1 FROM json_each(s.labels_json) l JOIN json_each(?2,'$.label') w ON l.value=w.value COLLATE NOCASE)"),
        (!f.assignee.is_empty(), ASSIGNEE),
        (!f.exclude_assignee.is_empty(), EXCLUDE_ASSIGNEE),
        (!f.workspace.is_empty(), "EXISTS(SELECT 1 FROM tracker_task_query_memberships m JOIN json_each(?2,'$.workspace') w ON w.value=m.value WHERE m.task_id=f.task_id AND m.kind='workspace')"),
        (!f.tracker.is_empty(), "EXISTS(SELECT 1 FROM tracker_task_query_memberships m JOIN json_each(?2,'$.tracker') w ON w.value=m.value WHERE m.task_id=f.task_id AND m.kind='tracker')"),
        (!f.review.is_empty(), "f.review_mode IN (SELECT value FROM json_each(?2,'$.review'))"),
        (!f.exclude_review.is_empty(), "(f.review_mode IS NULL OR f.review_mode NOT IN (SELECT value FROM json_each(?2,'$.exclude_review')))"),
        (!f.parent.is_empty(), PARENT),
        (f.top_level.is_some(), "EXISTS(SELECT 1 FROM tracker_task_query_memberships m WHERE m.task_id=f.task_id AND m.kind='placement' AND m.value='top_level')=json_extract(?2,'$.top_level')"),
        (f.later.is_some(), "EXISTS(SELECT 1 FROM tracker_task_query_memberships m WHERE m.task_id=f.task_id AND m.kind='placement' AND m.value='later')=json_extract(?2,'$.later')"),
        (f.watched.is_some(), "f.watched=json_extract(?2,'$.watched')"),
        (f.blocked.is_some(), "f.blocked=json_extract(?2,'$.blocked')"),
        (f.held.is_some(), "f.held=json_extract(?2,'$.held')"),
        (f.undelivered.is_some(), "f.undelivered=json_extract(?2,'$.undelivered')"),
        (f.unfinished.is_some(), "f.unfinished=json_extract(?2,'$.unfinished')"),
        (f.attention_rule.is_some(), "CASE json_extract(?2,'$.attention_rule') WHEN 'asked' THEN f.attention_asked ELSE f.attention_legacy END"),
        (f.done_since.is_some(), "f.done_ms>=json_extract(?2,'$.done_since') AND s.status_done"),
    ] {
        if active {
            clauses.push(expression);
        }
    }
    if clauses.is_empty() {
        String::new()
    } else {
        format!("AND {}", clauses.join(" AND "))
    }
}

const ASSIGNEE: &str = "EXISTS(SELECT 1 FROM json_each(?2,'$.assignee') a WHERE CASE a.value
 WHEN 'any' THEN s.assignee_kind IS NOT NULL OR s.pending_present WHEN 'none' THEN s.assignee_kind IS NULL AND NOT s.pending_present
 WHEN 'dispatch_pending' THEN s.pending_present WHEN 'user' THEN s.assignee_kind='user'
 WHEN 'project_agent' THEN s.assignee_kind='project_agent'
 ELSE s.assignee_kind='agent' AND ('agent:'||s.assignee_agent_id)=a.value END)";
const EXCLUDE_ASSIGNEE: &str =
    "NOT EXISTS(SELECT 1 FROM json_each(?2,'$.exclude_assignee') a WHERE CASE a.value
 WHEN 'any' THEN s.assignee_kind IS NOT NULL OR s.pending_present WHEN 'none' THEN s.assignee_kind IS NULL AND NOT s.pending_present
 WHEN 'dispatch_pending' THEN s.pending_present WHEN 'user' THEN s.assignee_kind='user'
 WHEN 'project_agent' THEN s.assignee_kind='project_agent'
 ELSE s.assignee_kind='agent' AND ('agent:'||s.assignee_agent_id)=a.value END)";
const PARENT: &str = "EXISTS(SELECT 1 FROM json_each(?2,'$.parent') w
 JOIN tracker_task_query_facts p ON p.task_id=w.value AND p.project_key=f.project_key
 JOIN tracker_task_query_memberships m ON m.task_id=f.task_id AND m.kind='placement' AND m.value='parent:'||p.task_id)";
