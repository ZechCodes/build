//! Putting a task somewhere (#1217): under a parent, back at the top, and in
//! or out of Later.
//!
//! The one place a placement is applied, whichever entry asked for it, so the
//! parent checks in [`AppState::link_parent`] and the `placed` event a reader
//! sees are the same for the user's `tasks.update` and an agent's
//! `place_task`.

use super::{StoredAnswer, TaskWrite};
use crate::app::AppState;
use crate::tracker::{
    ParentChange, Placement, Task, TaskEvent, TaskEventKind, TimelineEntry, MAX_LINKS_PER_KIND,
};
use serde_json::{Map, Value};

impl AppState {
    /// A task about to be filed, placed where its filing asked, with the
    /// events its timeline starts with: `created`, then `placed` when it was
    /// put anywhere. Refused before anything is written when the parent is.
    pub(in crate::app) fn placed_draft(
        &mut self,
        draft: Task,
        created: TaskEvent,
        placement: &Placement,
        now: &str,
    ) -> Result<(Task, Vec<TaskEvent>), String> {
        let mut write = TaskWrite::by(created.actor.clone(), draft);
        write.events.push(created);
        self.apply_placement(&mut write, placement, now)?;
        let mut draft = write.task;
        let entries: Vec<TimelineEntry> = write
            .events
            .iter()
            .cloned()
            .map(TimelineEntry::Event)
            .collect();
        self.capture_task_identities(&mut draft, &entries);
        Ok((draft, write.events))
    }

    /// Apply `placement` to the task being written, refusing a parent the
    /// parent checks refuse, and write one `placed` event carrying only what
    /// changed. A placement that changes nothing writes nothing.
    pub(in crate::app) fn apply_placement(
        &mut self,
        write: &mut TaskWrite,
        placement: &Placement,
        now: &str,
    ) -> Result<(), String> {
        Self::apply_placement_with(write, placement, now, |id| {
            self.tracker_store()?.load_tracker_task(id).stored()
        })
    }

    pub(super) fn apply_placement_with(
        write: &mut TaskWrite,
        placement: &Placement,
        now: &str,
        load_parent: impl FnMut(&str) -> Result<Option<Task>, String>,
    ) -> Result<(), String> {
        let mut payload = Map::new();
        if let Some(parent) = &placement.parent {
            Self::place_parent(write, parent, &mut payload, load_parent)?;
        }
        if let Some(later) = placement.later.filter(|later| *later != write.task.later) {
            write.task.later = later;
            payload.insert("later".to_string(), Value::Bool(later));
        }
        if !payload.is_empty() {
            let actor = write.actor.clone();
            write.event(&actor, TaskEventKind::Placed, Value::Object(payload), now);
        }
        Ok(())
    }

    fn place_parent(
        write: &mut TaskWrite,
        parent: &ParentChange,
        payload: &mut Map<String, Value>,
        load_parent: impl FnMut(&str) -> Result<Option<Task>, String>,
    ) -> Result<(), String> {
        let from = write.task.links.parent_task_id.clone();
        let moved = match parent {
            ParentChange::Under(parent_id) => {
                Self::link_parent_with(write, parent_id, load_parent)?
            }
            ParentChange::TopLevel => write.task.links.parent_task_id.take().is_some(),
        };
        if moved {
            crate::tracker::record_parent_move(
                payload,
                write.task.links.parent_task_id.as_deref(),
                from.as_deref(),
            );
        }
        Ok(())
    }

    /// The parent checks a new task filed under `parent_id` meets, for an
    /// entry that writes the task itself later (a review opened with
    /// `for_task_id`, whose store publication writes the `placed` event).
    /// Run before anything is reserved.
    pub(in crate::app) fn check_new_child_placement(
        &mut self,
        project_path: &str,
        actor: &crate::tracker::Actor,
        parent_id: &str,
    ) -> Result<(), String> {
        let now = crate::store::now_rfc3339();
        let draft = Task::drafted(project_path, "", actor.clone(), &now);
        let mut write = TaskWrite::by(actor.clone(), draft);
        self.apply_placement(&mut write, &Placement::under(parent_id), &now)
    }

    /// The top-level task `task` is part of: itself when it has no parent.
    ///
    /// Bounded like the cycle check, and stopping at a parent that is missing
    /// or of another project rather than following it there: the parent
    /// checks keep both out, and a walk that trusted them blindly would be
    /// the one place a stray record could lead.
    pub(in crate::app) fn top_level_ancestor(&mut self, task: Task) -> Result<Task, String> {
        let mut at = task;
        for _ in 0..=MAX_LINKS_PER_KIND {
            let Some(parent_id) = at.links.parent_task_id.clone() else {
                break;
            };
            let Some(parent) = self
                .tracker_store()?
                .load_tracker_task(&parent_id)
                .stored()?
            else {
                break;
            };
            if parent.project_path != at.project_path {
                break;
            }
            at = parent;
        }
        Ok(at)
    }
}
