//! "All required sub-tasks of #N are done" (Sub-tasks Plan 3.3.2).
//!
//! The parent's column stays manual. When a write takes its last open
//! required child to Done, Build tells the parent's assignee once, and only
//! when that assignee is an agent other than whoever made the write. The
//! parent's trackers hear nothing: the child events on the parent are quiet.

use super::TaskWrite;
use crate::app::AppState;
use crate::templates::{fill, MESSAGE_SUBTASKS_REQUIRED_DONE};
use crate::tracker::{TaskEventKind, DONE_STATUS};

impl AppState {
    pub(in crate::app) fn tell_parent_when_required_done(&mut self, write: &TaskWrite) {
        if write.task.links.parent_task_id.is_none() || !moved_to_done(write) {
            return;
        }
        let parent_id = match self.tracker_store().and_then(|store| {
            store
                .parent_with_all_required_done(&write.task.id)
                .map_err(|error| error.to_string())
        }) {
            Ok(Some(parent_id)) => parent_id,
            Ok(None) => return,
            Err(error) => {
                eprintln!("read sub-task counts of #{}: {error}", write.task.number);
                return;
            }
        };
        let Ok((_, parent)) = self.tracker_task(&parent_id) else {
            return;
        };
        let Some(agent_id) = parent
            .assignee
            .as_ref()
            .and_then(crate::tracker::Assignee::agent_id)
            .filter(|agent_id| write.actor.agent_id() != Some(*agent_id))
            .map(str::to_string)
        else {
            return;
        };
        let Some(entity_id) = self.entity_of_agent(&agent_id) else {
            return;
        };
        let number = parent.number.to_string();
        let body = fill(
            MESSAGE_SUBTASKS_REQUIRED_DONE,
            &[("number", number.as_str())],
        );
        let envelope = super::notices::notice_envelope(&parent);
        if let Err(why) =
            self.post_from_build_and_wake(&entity_id, &agent_id, "task_notice", |thread, now| {
                thread.post_user_from_build(body, now);
                thread.wear_task(envelope);
            })
        {
            eprintln!("tell {agent_id} sub-tasks of #{number} are done: {why}");
        }
    }
}

fn moved_to_done(write: &TaskWrite) -> bool {
    write.events.iter().any(|event| {
        event.kind == TaskEventKind::Moved
            && event.payload.get("to").and_then(serde_json::Value::as_str) == Some(DONE_STATUS)
    })
}
