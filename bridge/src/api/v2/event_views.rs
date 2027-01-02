//! Reads for the open views that carry their small changes.

use std::collections::BTreeMap;

use super::{Error, Execution, Input, Operation, Query};
use crate::{
    app::read_context::ReadService,
    application_events::watch::{valid_id, Target},
    store::ReadConnection,
};

pub(super) const OPERATIONS: &[Operation] = &[
    Operation {
        id: "v2.tasks.timeline.live",
        method: "GET",
        path: "/v2/tasks/{task}/timeline",
        scope: "bridge:read",
        execution: Execution::SqlRead,
        response_max_bytes: 1024 * 1024,
        handle,
        parse: task,
    },
    Operation {
        id: "v2.agents.status",
        method: "GET",
        path: "/v2/agents/{agent}",
        scope: "bridge:read",
        execution: Execution::SqlRead,
        response_max_bytes: 64 * 1024,
        handle,
        parse: agent,
    },
];

fn task(mut path: BTreeMap<&str, String>, mut query: Query) -> Result<Input, Error> {
    let task_id = path
        .remove("task")
        .filter(|id| valid_id(id))
        .ok_or(Error::InvalidTarget)?;
    if query
        .one("include")?
        .as_deref()
        .is_some_and(|include| include != "task")
    {
        return Err(Error::InvalidQuery);
    }
    query.check_empty()?;
    Ok(Input::EventView(Target::Task { task_id }))
}

fn agent(mut path: BTreeMap<&str, String>, query: Query) -> Result<Input, Error> {
    let agent_id = path
        .remove("agent")
        .filter(|id| valid_id(id))
        .ok_or(Error::InvalidTarget)?;
    query.check_empty()?;
    Ok(Input::EventView(Target::Agent { agent_id }))
}

fn handle(
    reads: &ReadService,
    input: Input,
    connection: Option<ReadConnection>,
) -> Result<serde_json::Value, Error> {
    let Input::EventView(target) = input else {
        return Err(Error::Internal);
    };
    reads.v2_event_view(&target, connection)
}
