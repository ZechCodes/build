//! Detail-only attachment coverage. Reads borrow the already authorized task snapshot.
use super::{read::TaskReadContext, StoredAnswer, TaskReadFence};
use crate::app::AppState;
use crate::store::{sync::TASK_TIMELINE_MAX_LIMIT, ReadTransaction};
use crate::thread::MessageSecret;
use crate::tracker::TaskComment;
use serde_json::{json, Value};
use std::collections::HashMap;

impl AppState {
    pub(crate) fn tasks_secret_detail(&self, params: &Value) -> Result<Value, String> {
        let context = self.task_read_context();
        self.tracker_store()?.read_task_projection(|read| {
            context.validate_scope(read, "tasks.secretDetail", params)?;
            context.tasks_secret_detail(read, params)
        })
    }
}

impl TaskReadContext {
    pub(in crate::app) fn tasks_secret_detail(
        &self,
        source: &ReadTransaction<'_>,
        params: &Value,
    ) -> Result<Value, String> {
        self.tasks_get_paged(source, params, true)
    }

    pub(in crate::app) fn mcp_task_detail(
        &self,
        source: &ReadTransaction<'_>,
        project: &str,
        params: &Value,
    ) -> Result<Value, String> {
        // The reader list is app metadata. Keep MCP answers at their original size.
        let mut detail = self.whole_task(source, params, false)?;
        let task_id = detail["task"]["id"].as_str().expect("task ID").to_owned();
        let timeline = detail["timeline"].as_array_mut().expect("task timeline");
        for entry in timeline.iter_mut() {
            if let Some(alert) = entry.get_mut("alert").and_then(Value::as_object_mut) {
                alert.remove("snooze");
            }
        }
        // MCP get_task retains its complete timeline. Each descriptor query
        // covers at most one bounded batch of comment owners.
        let mut pages = timeline.chunks_mut(TASK_TIMELINE_MAX_LIMIT);
        let first = pages.next().unwrap_or_default();
        let body = mcp_timeline_secrets(source, project, &task_id, first, true)?;
        for page in pages {
            mcp_timeline_secrets(source, project, &task_id, page, false)?;
        }
        detail["task"]["secrets"] = json!(body);
        Ok(detail)
    }

    pub(in crate::app) fn mcp_comment(
        &self,
        source: &ReadTransaction<'_>,
        project: &str,
        id: &str,
    ) -> Result<(Value, TaskComment, TaskReadFence), String> {
        let unknown = || format!("There is no comment {id} on this project's tasks.");
        let comment = source
            .load_tracker_comment(id)
            .stored()?
            .ok_or_else(unknown)?;
        let params = json!({"task_id":comment.task_id});
        let fence = self
            .validate_scope(source, "tasks.secretDetail", &params)
            .map_err(|_| unknown())?;
        if fence.project_id() != project {
            return Err(unknown());
        }
        let task = source
            .load_tracker_task(&comment.task_id)
            .stored()?
            .ok_or_else(unknown)?;
        let mut found = source
            .task_secret_descriptors(project, &task.id, false, &[id])
            .stored()?;
        let mut value = AppState::comment_read_value(&task, &comment);
        value["secrets"] = json!(found.comments.remove(id).unwrap_or_default());
        Ok((value, comment, fence))
    }
}

fn mcp_timeline_secrets(
    source: &ReadTransaction<'_>,
    project: &str,
    task: &str,
    timeline: &mut [Value],
    body: bool,
) -> Result<Vec<MessageSecret>, String> {
    let comments: Vec<_> = timeline.iter().filter_map(comment_id).collect();
    let found = source
        .task_secret_descriptors(project, task, body, &comments)
        .stored()?;
    project_comment_descriptors(timeline.iter_mut(), found.comments);
    Ok(found.body)
}

fn comment_id(entry: &Value) -> Option<&str> {
    if entry["type"] == "comment" {
        entry["id"].as_str()
    } else {
        None
    }
}

pub(super) fn project_comment_descriptors<'a>(
    entries: impl Iterator<Item = &'a mut Value>,
    mut comments: HashMap<String, Vec<MessageSecret>>,
) {
    for entry in entries {
        if let Some(id) = comment_id(entry) {
            entry["secrets"] = json!(comments.remove(id).unwrap_or_default());
        }
    }
}
