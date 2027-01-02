//! Transport-independent REST operations. Adapters authenticate an Opening
//! before using the matched declaration to admit application work.

mod error;
mod event_views;
mod request;
mod route;
pub(crate) mod rtc;
pub(crate) mod tasks;
#[cfg(test)]
mod tests;
pub(crate) mod threads;

pub(crate) use error::{Error, RequestId, Response};
pub(crate) use request::{request_id, request_priority, validate_body, validate_headers};
use route::{match_path, Query};
use std::collections::BTreeMap;

pub(crate) const TASK_LIST_CAPABILITY: &str = "v2.tasks.list";
pub(crate) const TASK_DETAIL_CAPABILITY: &str = "v2.tasks.detail";
pub(crate) const TASK_TIMELINE_CAPABILITY: &str = "v2.tasks.timeline";
pub(crate) const TASK_COMMENTS_CAPABILITY: &str = "v2.tasks.comments";
pub(crate) const REQUEST_FRAMING_CAPABILITY: &str = "v2.request";
pub(crate) const MAX_TARGET_BYTES: usize = 8192;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Execution {
    SqlRead,
}

pub(crate) enum Input {
    ListTasks(Box<tasks::ListTasks>),
    GetTask(String),
    TaskHistory(tasks::TaskHistory),
    ListMessages(threads::ListMessages),
    EventView(crate::application_events::watch::Target),
}

type Handler = fn(
    &crate::app::read_context::ReadService,
    Input,
    Option<crate::store::ReadConnection>,
) -> Result<serde_json::Value, Error>;

pub(crate) struct Operation {
    pub id: &'static str,
    pub method: &'static str,
    pub path: &'static str,
    pub scope: &'static str,
    pub execution: Execution,
    pub response_max_bytes: usize,
    pub handle: Handler,
    pub parse: fn(BTreeMap<&'static str, String>, Query) -> Result<Input, Error>,
}

const FAMILIES: &[&[Operation]] = &[
    tasks::OPERATIONS,
    threads::OPERATIONS,
    event_views::OPERATIONS,
];

pub(crate) fn operations() -> impl Iterator<Item = &'static Operation> {
    FAMILIES.iter().flat_map(|family| family.iter())
}

pub(crate) struct Matched {
    pub operation: &'static Operation,
    pub input: Input,
    pub priority: crate::timing::Priority,
    pub if_none_match: Option<request::IfNoneMatch>,
}

impl Matched {
    pub(crate) fn read_headers(&mut self, headers: &axum::http::HeaderMap) -> Result<(), Error> {
        self.priority = request_priority(headers)?;
        if matches!(self.input, Input::GetTask(_)) {
            self.if_none_match = request::if_none_match(headers)?;
        }
        Ok(())
    }
}

pub(crate) fn match_request(method: &str, target: &str) -> Result<Matched, Error> {
    let (path, query) = route::split_target(target)?;
    let mut allowed = Vec::new();
    for operation in operations() {
        let Some(fields) = match_path(operation.path, &path) else {
            continue;
        };
        if operation.method == method {
            let input = (operation.parse)(fields, Query::parse(query)?)?;
            return Ok(Matched {
                operation,
                input,
                priority: crate::timing::Priority::Foreground,
                if_none_match: None,
            });
        }
        allowed.push(operation.method);
    }
    if allowed.is_empty() {
        return Err(Error::NotFound);
    }
    Err(Error::MethodNotAllowed(allowed))
}
