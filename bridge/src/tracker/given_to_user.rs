//! Work given to the user is followed (#533): one rule for a task assigned to
//! them, a review opened for them, and what an older bridge left in between.

use super::{Actor, Assignee, Task, TaskEvent, TaskEventKind};
use crate::alert::{AttentionLevel, LevelSetBy};

impl Task {
    /// Whether this is the user's to do at a level they did not pick and that
    /// does not show it to them.
    pub(crate) fn is_unfollowed_work_for_the_user(&self) -> bool {
        let (level, set_by) = self.level_and_chooser();
        self.assignee == Some(Assignee::User)
            && level != AttentionLevel::Messages
            && set_by != LevelSetBy::User
    }

    /// Write down an unwatch from before levels as the user's choice (#559).
    /// The record alone reads as muted by Build, which is what a task nobody
    /// chose a level for says too; the timeline tells the two apart.
    pub(crate) fn keep_unwatched_by_the_user(&mut self) -> bool {
        self.level_and_chooser() == (AttentionLevel::Muted, LevelSetBy::Build)
            && self.set_level(AttentionLevel::Muted, LevelSetBy::User)
    }

    /// Move work given to the user to Messages, answering the `watched` event
    /// that says so. Record it before the assignment: news counts from here,
    /// so the assignment is the first thing on the task they have not read.
    pub(crate) fn follow_work_for_the_user(&mut self, now: &str) -> Option<TaskEvent> {
        if !self.is_unfollowed_work_for_the_user() {
            return None;
        }
        self.set_level(AttentionLevel::Messages, LevelSetBy::Build);
        let watched = TaskEvent::new(
            &self.id,
            Actor::Build,
            TaskEventKind::Watched,
            serde_json::json!({ "by": "assignment" }),
            now,
        );
        self.watch_started_after = Some(watched.id.clone());
        Some(watched)
    }
}

impl TaskEvent {
    /// `actor` gave the task to `assignee`.
    pub(crate) fn assigned(task_id: &str, actor: &Actor, assignee: &Assignee, now: &str) -> Self {
        let payload = serde_json::json!({ "assignee": assignee });
        Self::new(
            task_id,
            actor.clone(),
            TaskEventKind::Assigned,
            payload,
            now,
        )
    }
}
