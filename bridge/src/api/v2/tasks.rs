//! Task collection contract. Repeated values are canonicalized as a set.

use super::{
    Error, Execution, Input, Operation, Query, TASK_COMMENTS_CAPABILITY, TASK_DETAIL_CAPABILITY,
    TASK_LIST_CAPABILITY, TASK_TIMELINE_CAPABILITY,
};
use crate::store::sync::{TASK_TIMELINE_DEFAULT_LIMIT, TASK_TIMELINE_MAX_LIMIT};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(super) const OPERATIONS: &[Operation] = &[
    Operation {
        id: TASK_LIST_CAPABILITY,
        method: "GET",
        path: "/v2/projects/{project}/tasks",
        scope: "bridge:read",
        execution: Execution::SqlRead,
        response_max_bytes: 1_048_576,
        parse: ListTasks::parse,
        handle: crate::app::read_context::ReadService::v2_task_list,
    },
    Operation {
        id: TASK_DETAIL_CAPABILITY,
        method: "GET",
        path: "/v2/tasks/{task}",
        scope: "bridge:read",
        execution: Execution::SqlRead,
        response_max_bytes: 1_048_576,
        parse: task_detail,
        handle: crate::app::read_context::ReadService::v2_task_detail,
    },
    Operation {
        id: TASK_TIMELINE_CAPABILITY,
        method: "GET",
        path: "/v2/tasks/{task}/timeline",
        scope: "bridge:read",
        execution: Execution::SqlRead,
        response_max_bytes: 1_048_576,
        parse: task_timeline,
        handle: crate::app::read_context::ReadService::v2_task_history,
    },
    Operation {
        id: TASK_COMMENTS_CAPABILITY,
        method: "GET",
        path: "/v2/tasks/{task}/comments",
        scope: "bridge:read",
        execution: Execution::SqlRead,
        response_max_bytes: 1_048_576,
        parse: task_comments,
        handle: crate::app::read_context::ReadService::v2_task_history,
    },
];

fn task_detail(path: BTreeMap<&'static str, String>, query: Query) -> Result<Input, Error> {
    query.check_empty()?;
    Ok(Input::GetTask(task_id(path)?))
}

fn task_id(mut path: BTreeMap<&'static str, String>) -> Result<String, Error> {
    id(path.remove("task").ok_or(Error::InvalidTarget)?).map_err(|_| Error::InvalidTarget)
}

fn task_timeline(path: BTreeMap<&'static str, String>, query: Query) -> Result<Input, Error> {
    TaskHistory::parse(task_id(path)?, query, HistoryCollection::Timeline)
}

fn task_comments(path: BTreeMap<&'static str, String>, query: Query) -> Result<Input, Error> {
    TaskHistory::parse(task_id(path)?, query, HistoryCollection::Comments)
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum HistoryCollection {
    Timeline,
    Comments,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct HistoryView {
    pub collection: HistoryCollection,
    pub include_task: bool,
    pub include_secret_refs: bool,
}

pub(crate) enum HistoryStart {
    Newest,
    After(String),
    Anchor(String),
    Cursor(String),
}

pub(crate) struct TaskHistory {
    pub task: String,
    pub view: HistoryView,
    pub start: HistoryStart,
    pub limit: usize,
}

impl TaskHistory {
    fn parse(
        task: String,
        mut query: Query,
        collection: HistoryCollection,
    ) -> Result<Input, Error> {
        let mut view = HistoryView {
            collection,
            include_task: false,
            include_secret_refs: false,
        };
        if let Some(fields) = query.one("include")? {
            for field in fields.split(',') {
                match field {
                    "task" if collection == HistoryCollection::Timeline && !view.include_task => {
                        view.include_task = true;
                    }
                    "secret_refs" if !view.include_secret_refs => view.include_secret_refs = true,
                    _ => return Err(Error::InvalidQuery),
                }
            }
        }
        let start = match (
            query.one("after")?,
            query.one("anchor")?,
            query.one("cursor")?,
        ) {
            (None, None, None) => HistoryStart::Newest,
            (Some(after), None, None) => HistoryStart::After(id(after)?),
            (None, Some(anchor), None) => HistoryStart::Anchor(id(anchor)?),
            (None, None, Some(cursor)) if cursor.len() <= 2048 => HistoryStart::Cursor(cursor),
            (None, None, Some(_)) => return Err(Error::InvalidCursor),
            _ => return Err(Error::InvalidQuery),
        };
        let limit = query
            .one("limit")?
            .map(|limit| {
                limit
                    .parse::<usize>()
                    .ok()
                    .filter(|limit| (1..=TASK_TIMELINE_MAX_LIMIT).contains(limit))
                    .ok_or(Error::InvalidQuery)
            })
            .transpose()?
            .unwrap_or(TASK_TIMELINE_DEFAULT_LIMIT);
        query.check_empty()?;
        Ok(Input::TaskHistory(Self {
            task,
            view,
            start,
            limit,
        }))
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Sort {
    Number,
    #[default]
    NumberDescending,
    Updated,
    UpdatedDescending,
    Priority,
    PriorityDescending,
    Anchor,
    AnchorDescending,
}

#[derive(Debug, Serialize)]
pub(crate) struct ListTasks {
    pub project: String,
    pub filters: Filters,
    pub sort: Sort,
    pub limit: usize,
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct Filters {
    pub number: Vec<i64>,
    pub state: Vec<String>,
    pub status: Vec<String>,
    pub label: Vec<String>,
    pub assignee: Vec<String>,
    pub exclude_assignee: Vec<String>,
    pub watched: Option<bool>,
    pub blocked: Option<bool>,
    pub held: Option<bool>,
    pub undelivered: Option<bool>,
    pub unfinished: Option<bool>,
    pub attention_rule: Option<String>,
    pub done_since: Option<i64>,
    pub workspace: Vec<String>,
    pub tracker: Vec<String>,
    pub review: Vec<String>,
    pub exclude_review: Vec<String>,
    pub parent: Vec<String>,
    pub top_level: Option<bool>,
    pub later: Option<bool>,
}

impl ListTasks {
    fn parse(mut path: BTreeMap<&str, String>, mut query: Query) -> Result<Input, Error> {
        let project = id(path.remove("project").ok_or(Error::InvalidTarget)?)
            .map_err(|_| Error::InvalidTarget)?;
        let sort = match query.one("sort")?.as_deref() {
            None | Some("-number") => Sort::NumberDescending,
            Some("number") => Sort::Number,
            Some("updated") => Sort::Updated,
            Some("-updated") => Sort::UpdatedDescending,
            Some("priority") => Sort::Priority,
            Some("-priority") => Sort::PriorityDescending,
            Some("anchor") => Sort::Anchor,
            Some("-anchor") => Sort::AnchorDescending,
            _ => return Err(Error::InvalidQuery),
        };
        let limit = query
            .one("limit")?
            .map(|limit| {
                limit
                    .parse::<usize>()
                    .ok()
                    .filter(|limit| (1..=500).contains(limit))
                    .ok_or(Error::InvalidQuery)
            })
            .transpose()?
            .unwrap_or(100);
        let cursor = query.one("cursor")?;
        let filters = Filters::parse(&mut query)?;
        query.check_empty()?;
        Ok(Input::ListTasks(Box::new(Self {
            project,
            filters,
            sort,
            limit,
            cursor,
        })))
    }
}

impl Filters {
    fn parse(query: &mut Query) -> Result<Self, Error> {
        Ok(Self {
            number: many(query, "number", |raw| {
                raw.parse::<i64>()
                    .ok()
                    .filter(|n| *n > 0)
                    .ok_or(Error::InvalidQuery)
            })?,
            state: many(query, "state", |raw| member(raw, &["open", "closed"]))?,
            status: many(query, "status", |raw| {
                member(
                    raw,
                    &[
                        "backlog",
                        "ready",
                        "in_progress",
                        "in_review",
                        "done",
                        "closed",
                    ],
                )
            })?,
            label: many(query, "label", |raw| {
                id(raw).map(|label| label.to_ascii_lowercase())
            })?,
            assignee: many(query, "assignee", assignee)?,
            exclude_assignee: many(query, "exclude_assignee", assignee)?,
            watched: flag(query, "watched")?,
            blocked: flag(query, "blocked")?,
            held: flag(query, "held")?,
            undelivered: flag(query, "undelivered")?,
            unfinished: flag(query, "unfinished")?,
            attention_rule: query
                .one("attention_rule")?
                .map(|raw| member(raw, &["asked", "legacy"]))
                .transpose()?,
            done_since: query
                .one("done_since")?
                .map(|raw| raw.parse().map_err(|_| Error::InvalidQuery))
                .transpose()?,
            workspace: many(query, "workspace", id)?,
            tracker: many(query, "tracker", id)?,
            review: many(query, "review", review)?,
            exclude_review: many(query, "exclude_review", review)?,
            parent: many(query, "parent", id)?,
            top_level: flag(query, "top_level")?,
            later: flag(query, "later")?,
        })
    }
}

fn many<T: Ord>(
    query: &mut Query,
    name: &str,
    parse: impl Fn(String) -> Result<T, Error>,
) -> Result<Vec<T>, Error> {
    let mut items = query
        .many(name)
        .into_iter()
        .map(parse)
        .collect::<Result<Vec<_>, _>>()?;
    if items.len() > 100 {
        return Err(Error::InvalidQuery);
    }
    items.sort_unstable();
    items.dedup();
    Ok(items)
}

fn flag(query: &mut Query, name: &str) -> Result<Option<bool>, Error> {
    query
        .one(name)?
        .map(|value| match value.as_str() {
            "true" => Ok(true),
            "false" => Ok(false),
            _ => Err(Error::InvalidQuery),
        })
        .transpose()
}

fn member(raw: String, allowed: &[&str]) -> Result<String, Error> {
    allowed
        .contains(&raw.as_str())
        .then_some(raw)
        .ok_or(Error::InvalidQuery)
}

fn assignee(raw: String) -> Result<String, Error> {
    if let Some(id_value) = raw.strip_prefix("agent:") {
        id(id_value.into())?;
        return Ok(raw);
    }
    member(
        raw,
        &["any", "none", "user", "project_agent", "dispatch_pending"],
    )
}

fn review(raw: String) -> Result<String, Error> {
    member(raw, &["pull_request", "snapshot"])
}

fn id(raw: String) -> Result<String, Error> {
    (!raw.is_empty() && raw.len() <= 128)
        .then_some(raw)
        .ok_or(Error::InvalidQuery)
}
