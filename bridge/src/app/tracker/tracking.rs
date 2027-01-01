//! Who is watching a task, and what one agent is on (spec: Tasks →
//! Tracking).
//!
//! Tracking is a set on the task and two verbs over it. What tracking is FOR
//! — the notices a change delivers — is [`super::notices`]; this file is only
//! the membership and the per-agent read.

use super::{StoredAnswer, TaskWrite};
use crate::alert::{AttentionLevel, LevelSetBy};
use crate::api::ApiError;
use crate::app::{require_str, AppState};
use crate::snooze::Snooze;
use crate::store::{StoreError, TrackerTaskPublication};
use crate::tracker::{Actor, Task, TaskEventKind};
use serde_json::{json, Value};

impl AppState {
    /// Add or remove one tracker, writing the event only when something
    /// actually changed.
    ///
    /// `because` is what put the agent on the list when it was not the agent
    /// asking — `"assignment"`, today — so a timeline reader can tell a
    /// request from a consequence.
    pub(in crate::app) fn set_tracking(
        &mut self,
        project_id: &str,
        task: Task,
        agent_id: &str,
        tracking: bool,
        actor: Actor,
        because: Option<&str>,
    ) -> Result<Value, String> {
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(actor.clone(), task);
        let changed = if tracking {
            write.task.track(agent_id)?
        } else {
            write.task.untrack(agent_id)
        };
        if !changed {
            // Nothing moved, so nothing is written and nothing is pushed: a
            // set does not record being told twice, and a timeline that said
            // otherwise would be claiming a second fact for one truth.
            return Ok(json!({
                "task": self.task_json_with_live_identities(project_id, &write.task)?,
            }));
        }
        let mut payload = json!({ "agent_id": agent_id });
        if let (Some(because), Some(payload)) = (because, payload.as_object_mut()) {
            payload.insert("by".to_string(), json!(because));
        }
        let kind = if tracking {
            TaskEventKind::Tracked
        } else {
            TaskEventKind::Untracked
        };
        write.event(&actor, kind, payload, &now);
        self.commit_task_write(project_id, write, &now)
    }

    /// `tasks.watch` — the user wants this task in their inbox.
    ///
    /// Idempotent and quiet about it: watching a second
    /// time is not a second fact, and a timeline that said so would be
    /// claiming two.
    pub(crate) fn tasks_watch(&mut self, params: &Value) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let (project_id, task) = self.tracker_task(&task_id)?;
        self.set_watching(&project_id, task, true, Actor::User)
    }

    /// `tasks.unwatch` — take it out of the inbox. This is also what Mute
    /// means on a row: the row's absence from the next push is the answer.
    pub(crate) fn tasks_unwatch(&mut self, params: &Value) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let (project_id, task) = self.tracker_task(&task_id)?;
        self.set_watching(&project_id, task, false, Actor::User)
    }

    /// `tasks.set_level` — how much of this task reaches the user.
    pub(crate) fn tasks_set_level(
        &mut self,
        task_id: &str,
        level: AttentionLevel,
    ) -> Result<Value, String> {
        let (project_id, task) = self.tracker_task(task_id)?;
        self.set_task_level(&project_id, task, level, Actor::User)
    }

    /// Start or stop the user watching, writing the event only when something
    /// actually changed.
    pub(in crate::app) fn set_watching(
        &mut self,
        project_id: &str,
        task: Task,
        watching: bool,
        actor: Actor,
    ) -> Result<Value, String> {
        self.set_task_level(
            project_id,
            task,
            AttentionLevel::from_watch(watching),
            actor,
        )
    }

    /// Choose how much of a task reaches the user. The timeline records only a
    /// change in whether the task is followed.
    pub(in crate::app) fn set_task_level(
        &mut self,
        project_id: &str,
        task: Task,
        level: AttentionLevel,
        actor: Actor,
    ) -> Result<Value, String> {
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(actor, task);
        if !record_level(&mut write, level, &now) {
            return Ok(json!({
                "task": self.task_json_with_live_identities(project_id, &write.task)?,
            }));
        }
        self.commit_task_write(project_id, write, &now)
    }

    /// Dismiss one ask and publish the committed attention state.
    pub(crate) fn tasks_dismiss_ask(
        &mut self,
        task_id: &str,
        comment_id: &str,
    ) -> Result<Value, ApiError> {
        let (project_id, task) = self.tracker_task(task_id).map_err(ApiError::classify)?;
        let observation = self
            .tracker_store()
            .map_err(ApiError::classify)?
            .dismiss_task_ask(
                &task.project_path,
                task_id,
                comment_id,
                &crate::store::now_rfc3339(),
            )
            .map_err(dismiss_ask_error)?;
        self.finish_ask_dismissal(&project_id, task, comment_id, observation)
    }

    pub(super) fn finish_ask_dismissal(
        &self,
        project_id: &str,
        task: Task,
        comment_id: &str,
        observation: Option<TrackerTaskPublication>,
    ) -> Result<Value, ApiError> {
        let task = match observation {
            Some(publication) => {
                // Resolving an ask changes attention, while project counts
                // depend only on task existence and open status.
                self.publish_observed_task_rows(project_id, &publication);
                if let Some(parent) = &publication.current.task.links.parent_task_id {
                    self.changes
                        .note_tasks(project_id, std::slice::from_ref(parent));
                }
                self.observed_task_json(project_id, &publication.current)
            }
            None => self
                .task_json_with_live_identities(project_id, &task)
                .map_err(ApiError::classify)?,
        };
        Ok(json!({ "task": task, "comment_id": comment_id }))
    }

    pub(crate) fn set_task_inbox_pin(
        &mut self,
        task_id: &str,
        pinned: bool,
    ) -> Result<Value, String> {
        let (project, task) = self.tracker_task(task_id)?;
        let row = if task.inbox_pinned_at.is_some() == pinned {
            self.task_json_with_live_identities(&project, &task)?
        } else {
            let publication = self
                .tracker_store()?
                .save_task_inbox_pin(task, pinned)
                .stored()?;
            self.publish_observed_task_rows(&project, &publication);
            self.observed_task_json(&project, &publication.current)
        };
        Ok(json!({ "task": row }))
    }

    /// `tasks.snooze` / `tasks.unsnooze`. No event: like reading, it is the
    /// user's own arrangement and nothing that happened to the task.
    pub(crate) fn set_task_snooze(
        &mut self,
        task_id: &str,
        snooze: Option<Snooze>,
    ) -> Result<Value, String> {
        let (project_id, task) = self.tracker_task(task_id)?;
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(Actor::User, task);
        if write.task.snooze == snooze {
            return Ok(json!({
                "task": self.task_json_with_live_identities(&project_id, &write.task)?,
            }));
        }
        write.task.snooze.clone_from(&snooze);
        let answer = self.commit_task_write(&project_id, write, &now)?;
        self.device_signals.snoozes().record(task_id, snooze);
        Ok(answer)
    }

    /// `tasks.read_through` — the user has read this task as far as
    /// `event_id`.
    ///
    /// Advanced by the task page on open and on reaching the end, the way a
    /// conversation's read mark is. Never moved backwards: a reader who opens
    /// an old task after a newer one has still read the newer one, and a mark
    /// that walked back would make everything unread again.
    pub(crate) fn tasks_read_through(&mut self, params: &Value) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let event_id = require_str(params, "event_id")?;
        let (project_id, task) = self.tracker_task(&task_id)?;
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(Actor::User, task);
        let already_read =
            |read: &str| super::inbox::when(read) >= super::inbox::when(event_id.as_str());
        if write.task.read_through.as_deref().is_some_and(already_read) {
            return Ok(json!({
                "task": self.task_json_with_live_identities(&project_id, &write.task)?,
            }));
        }
        write.task.read_through = Some(event_id);
        // No event: reading is not something that happened TO the task, and a
        // timeline that recorded every scroll would be a timeline nobody could
        // read.
        self.commit_task_write(&project_id, write, &now)
    }
}

fn record_level(write: &mut TaskWrite, level: AttentionLevel, now: &str) -> bool {
    let watched = write.task.watched;
    if !write.task.set_level(level, LevelSetBy::of(&write.actor)) {
        return false;
    }
    if write.task.watched != watched {
        let kind = if watched {
            TaskEventKind::Unwatched
        } else {
            TaskEventKind::Watched
        };
        let actor = write.actor.clone();
        write.event(&actor, kind, json!({}), now);
    }
    true
}

pub(super) fn dismiss_ask_error(error: StoreError) -> ApiError {
    match error {
        StoreError::TaskSummaryInvalid(_) => ApiError::not_found("Unknown task ask comment"),
        error => ApiError::classify(error.to_string()),
    }
}
