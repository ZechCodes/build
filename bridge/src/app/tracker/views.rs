//! What a client reads.
//!
//! The record holds `project_path`, because a `proj-N` id is minted per boot
//! and is not durable. The wire holds `project_id`, because that is what every
//! other verb is addressed by. This module is the one place the swap happens,
//! so no surface above it ever sees a path and no record below it ever sees an
//! id.

use crate::alert::AttentionLevel;
use crate::store::CarriedAlerts;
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
    // Who chose the level decides what Build does with it; no client shows it.
    object.remove("level_set_by");
    object.insert("level".to_string(), json!(task.level()));
    object.insert("project_id".to_string(), json!(project_id));
    value
}

/// One task as a read that holds its timeline answers it — `tasks.get`, and
/// each row of `tasks.list`: `task_json`, and the `unread_count` its level
/// gives it (#104, #424), so the Tasks tab and the rail's badges read it off
/// the list without a timeline each: what is unread on a followed task, the
/// open alerts on one at `alerts`. A muted task carries none.
pub(in crate::app) fn read_task_json(
    project_id: &str,
    task: &Task,
    timeline: &[TimelineEntry],
    open_alerts: u64,
) -> Value {
    let mut value = task_json(project_id, task);
    put_ask_attention(task, timeline, &mut value);
    if task.level() != AttentionLevel::Muted {
        value["unread_count"] = json!(task_unread(task, timeline, open_alerts));
    }
    if task.watched {
        let session = super::inbox::task_activity_session(task, timeline);
        value["session_started_ms"] = json!(session.session_started_ms);
        value["last_activity_ms"] = json!(session.last_activity_ms);
    }
    value
}

/// The number on a task's row, by its level.
pub(super) fn task_unread(task: &Task, timeline: &[TimelineEntry], open_alerts: u64) -> u64 {
    match task.level() {
        AttentionLevel::Messages => super::inbox::unread_since_mark(task, timeline) as u64,
        AttentionLevel::Alerts => open_alerts,
        AttentionLevel::Muted => 0,
    }
}

/// Whether an open ask waits on a task that is still active.
pub(super) fn has_pending_asks(task: &Task, timeline: &[TimelineEntry]) -> bool {
    !task.is_finished()
        && timeline
            .iter()
            .any(|entry| matches!(entry, TimelineEntry::Comment(comment) if comment.ask_pending))
}

pub(super) fn put_ask_attention(task: &Task, timeline: &[TimelineEntry], row: &mut Value) {
    row["has_pending_asks"] = json!(has_pending_asks(task, timeline));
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
            Actor::Build => comment.mentions_user && comment.review_notice.is_some(),
            Actor::Agent { .. } | Actor::User => false,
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
    alerts: &CarriedAlerts,
    readers: &crate::store::CommentReaders,
    open_alerts: u64,
) -> Value {
    json!({
        "task": read_task_json(project_id, task, timeline, open_alerts),
        "timeline": timeline_json(timeline, alerts, readers),
    })
}

/// Project side tables onto comments without rewriting their stored words.
pub(super) fn timeline_json(
    timeline: &[TimelineEntry],
    alerts: &CarriedAlerts,
    readers: &crate::store::CommentReaders,
) -> Value {
    let mut entries = json!(timeline);
    crate::app::alerts::attach_carried(&mut entries, alerts);
    if readers.is_empty() {
        return entries;
    }
    for entry in entries.as_array_mut().expect("timeline is an array") {
        if let Some(agents) = entry["id"].as_str().and_then(|id| readers.get(id)) {
            entry["readers"] = json!(agents);
        }
    }
    entries
}

/// The ids of the comments in a timeline, which are what can carry an alert.
pub(super) fn comment_ids(timeline: &[TimelineEntry]) -> Vec<&str> {
    timeline
        .iter()
        .filter_map(|entry| match entry {
            TimelineEntry::Comment(comment) => Some(comment.id.as_str()),
            TimelineEntry::Event(_) => None,
        })
        .collect()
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
