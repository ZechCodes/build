//! "All required sub-tasks of #N are done" (Sub-tasks Plan 3.3.2).
//!
//! The parent's column stays manual. When a write takes its last open
//! required child to Done, Build tells the parent's assignee once, and only
//! when that assignee is an agent other than whoever made the write and is
//! not waiting on assignment delivery. The parent's trackers hear nothing:
//! the child events on the parent are quiet.

use super::{StoredAnswer, TaskWrite};
use crate::app::transactions::AgentWrite;
use crate::app::AppState;
use crate::templates::{fill, MESSAGE_SUBTASKS_REQUIRED_DONE};
use crate::tracker::{Actor, Task, TaskEventKind, DONE_STATUS};

impl AppState {
    pub(in crate::app) fn tell_parent_when_required_done(&mut self, write: &TaskWrite) {
        AgentWrite::inline(self).tell_parent_when_required_done_reserved(write);
    }
}

impl AgentWrite<'_> {
    pub(super) fn tell_parent_when_required_done_reserved(&mut self, write: &TaskWrite) {
        let parent_id = match self
            .tracker_store()
            .and_then(|store| parent_with_finished_children(store, write))
        {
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
        let Some(agent_id) = parent_notice_agent(&parent, &write.actor) else {
            return;
        };
        match self.pending_task_delivery_holder(&parent) {
            Ok(holder) if holder.as_deref() == Some(agent_id) => return,
            Ok(_) => {}
            Err(error) => {
                eprintln!("read pending holder of parent #{}: {error}", parent.number);
                return;
            }
        }
        let Some(entity_id) = self.entity_of_agent(agent_id) else {
            return;
        };
        if let Err(why) = self.post_parent_notice(&entity_id, agent_id, &parent) {
            eprintln!(
                "tell {agent_id} sub-tasks of #{} are done: {why}",
                parent.number
            );
        }
    }
}

pub(super) fn parent_with_finished_children(
    store: &crate::store::Store,
    write: &TaskWrite,
) -> Result<Option<String>, String> {
    if write.task.links.parent_task_id.is_none() || !moved_to_done(write) {
        return Ok(None);
    }
    store.parent_with_all_required_done(&write.task.id).stored()
}

pub(super) fn parent_notice_agent<'a>(parent: &'a Task, actor: &Actor) -> Option<&'a str> {
    parent
        .assignee
        .as_ref()
        .and_then(crate::tracker::Assignee::agent_id)
        .filter(|agent| actor.agent_id() != Some(*agent))
}

impl AgentWrite<'_> {
    pub(super) fn post_parent_notice(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        parent: &Task,
    ) -> Result<(), String> {
        let number = parent.number.to_string();
        let body = fill(
            MESSAGE_SUBTASKS_REQUIRED_DONE,
            &[("number", number.as_str())],
        );
        let envelope = super::notices::notice_envelope(parent);
        self.write_build_notice(entity_id, agent_id, ("task_notice", None), |thread, now| {
            thread.post_user_from_build(body, now);
            thread.wear_task(envelope);
        })
    }
}

fn moved_to_done(write: &TaskWrite) -> bool {
    write.events.iter().any(|event| {
        event.kind == TaskEventKind::Moved
            && event.payload.get("to").and_then(serde_json::Value::as_str) == Some(DONE_STATUS)
    })
}
