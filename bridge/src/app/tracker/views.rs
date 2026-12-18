//! What a client reads.
//!
//! The record holds `project_path`, because a `proj-N` id is minted per boot
//! and is not durable. The wire holds `project_id`, because that is what every
//! other verb is addressed by. This module is the one place the swap happens,
//! so no surface above it ever sees a path and no record below it ever sees an
//! id.

use crate::tracker::summary::{after, entry_id};
use crate::tracker::{Actor, Task, TaskEventKind, TimelineEntry, COLUMNS};
use serde_json::{json, Value};

/// One task as every tracker verb answers it.
pub(in crate::app) fn task_json(project_id: &str, task: &Task) -> Value {
    let mut value = serde_json::to_value(task).expect("a task always serializes");
    let object = value.as_object_mut().expect("a task serializes as object");
    object.remove("project_path");
    object.remove("activity_session");
    object.remove("ask_attention_after");
    object.insert("project_id".to_string(), json!(project_id));
    value
}

/// One task as a read that holds its timeline answers it — `tasks.get`, and
/// each row of `tasks.list`: `task_json`, and on a watched task the
/// `unread_count` its inbox row says (#104), so the Tasks tab and the rail's
/// badges read it off the list without a timeline each. A task nobody
/// watches never shows a count, so it carries none.
pub(in crate::app) fn read_task_json(
    project_id: &str,
    task: &Task,
    timeline: &[TimelineEntry],
) -> Value {
    let mut value = task_json(project_id, task);
    put_ask_attention(task, timeline, &mut value);
    if task.watched {
        value["unread_count"] = Value::from(super::inbox::unread_since_mark(task, timeline));
        let session = super::inbox::task_activity_session(task, timeline);
        value["session_started_ms"] = json!(session.session_started_ms);
        value["last_activity_ms"] = json!(session.last_activity_ms);
    }
    value
}

pub(super) fn put_ask_attention(task: &Task, timeline: &[TimelineEntry], row: &mut Value) {
    row["has_pending_asks"] = json!(
        !task.is_finished()
            && timeline.iter().any(
                |entry| matches!(entry, TimelineEntry::Comment(comment) if comment.ask_pending)
            )
    );
    row["has_unread_transient_mentions"] = json!(
        !task.is_finished()
            && task.watched
            && timeline
                .iter()
                .filter(|entry| after(task.read_through.as_deref(), entry_id(entry)))
                .filter(|entry| after(task.ask_attention_after.as_deref(), entry_id(entry)))
                .any(transient_mention)
    );
}

fn transient_mention(entry: &TimelineEntry) -> bool {
    match entry {
        TimelineEntry::Comment(comment) => match &comment.author {
            Actor::Agent { .. } => comment.notifies_user && !comment.mentions_user,
            Actor::Build => comment.mentions_user && comment.review_notice.is_some(),
            Actor::User => false,
        },
        TimelineEntry::Event(event) => {
            event.kind == TaskEventKind::Created
                && event.mentions_user
                && matches!(&event.actor, Actor::Agent { .. })
        }
    }
}

/// A task and its whole timeline — what `tasks.get` answers.
///
/// A timeline entry is the record itself with one more key naming which it is
/// (the spread form), so a client reads a comment's own fields off the entry
/// rather than reaching through a wrapper.
pub(in crate::app) fn task_with_timeline_json(
    project_id: &str,
    task: &Task,
    timeline: &[TimelineEntry],
) -> Value {
    json!({
        "task": read_task_json(project_id, task, timeline),
        "timeline": timeline
            .iter()
            .map(|entry| serde_json::to_value(entry).expect("a timeline entry serializes"))
            .collect::<Vec<_>>(),
    })
}

/// The board's columns, in board order.
pub(in crate::app) fn columns_json(project_id: &str) -> Value {
    json!({
        "project_id": project_id,
        "columns": COLUMNS
            .iter()
            .map(|column| json!({ "id": column.id, "name": column.name }))
            .collect::<Vec<_>>(),
    })
}
