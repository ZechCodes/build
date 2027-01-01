//! Watched tasks as inbox rows (spec: Tasks → Watching).
//!
//! The user watches a task and it appears in the inbox beside the
//! conversations, ordered by when it last moved. One row per watched task,
//! carrying what the row draws and nothing else: the task itself is a click
//! away, and a row that carried the body would be the inbox re-rendering the
//! task page in miniature.
//!
//! The row's subtitle is the reader-facing voice of the same line an agent
//! gets as a notice ([`super::notices::notice_line`]). One composer, two
//! audiences: the facts cannot drift apart because there is one place that
//! decides them.

use super::notices::{notice_line, ActorWords, NoticeVoice};
use crate::app::AppState;
use crate::store::{DeliveryIntent, TrackerTaskObservation};
use crate::tracker::summary::{after, attention_bookkeeping, entry_actor, entry_at};
pub(crate) use crate::tracker::summary::{
    entry_id, event_counts_as_unread, task_activity_session, unread_since_mark, when,
};
use crate::tracker::{Actor, Assignee, Task, TaskAgentIdentity, TimelineEntry};
use serde_json::{json, Value};
use std::sync::Arc;

impl AppState {
    /// Every watched task, as inbox rows.
    ///
    /// Rows for tasks only: the conversations beside them are the board's own
    /// and are built where they always were. They land in the same list so the
    /// interleave by `anchor` costs nothing on either side.
    #[cfg(test)]
    pub(in crate::app) fn watched_task_rows(&self) -> Vec<Value> {
        let projects: Vec<String> = self
            .projects
            .iter()
            .map(|project| project.id.clone())
            .collect();
        projects
            .into_iter()
            .flat_map(|project| {
                self.watched_task_rows_for_project(&project)
                    .expect("watched task fixture is readable")
            })
            .collect()
    }

    pub(in crate::app) fn watched_task_rows_for_project(
        &self,
        project_id: &str,
    ) -> Result<Vec<Value>, String> {
        let Some(store) = &self.store else {
            return Ok(Vec::new());
        };
        let path = self.tracker_project_path(project_id)?;
        let observations = store
            .watched_tracker_task_observations(&path)
            .map_err(|error| error.to_string())?;
        Ok(observations
            .iter()
            .filter_map(|observation| self.watched_task_observation_row(project_id, observation))
            .collect())
    }

    /// Render a committed observation and honor the active review publication hold.
    /// An absent row means unwatching or no meaningful activity.
    pub(in crate::app) fn watched_task_observation_row(
        &self,
        project_id: &str,
        observation: &TrackerTaskObservation,
    ) -> Option<Value> {
        let mut row = render_task_row(project_id, observation, |agent, _| {
            self.observed_task_actor_label(agent, observation.task.identities.get(agent))
        })?;
        if let Some(accepted) = observation
            .review
            .as_ref()
            .and_then(|review| self.held_workspace_review_summary(review))
        {
            // An unrelated task write can still update this row while merge
            // or close owns publication of the review's two summaries.
            row["review_summary"] = accepted.clone();
        }
        Some(row)
    }
}

/// Only the last actor's display name depends on the live roster. Do not
/// retain SQL task bodies, attachments or whole timelines through install.
pub(in crate::app) struct PreparedWatchedTask {
    row: Arc<Value>,
    actor: Option<Box<AgentLabel>>,
    review: Option<crate::reviews::model::ReviewSummary>,
}

struct AgentLabel {
    id: String,
    identity: Option<TaskAgentIdentity>,
    notice: Option<crate::thread::TaskNotice>,
}

impl PreparedWatchedTask {
    pub(in crate::app) fn render(
        project: &str,
        observation: &TrackerTaskObservation,
        prior: Option<&Arc<Value>>,
    ) -> Option<Self> {
        let mut actor = None;
        let row = render_task_row(project, observation, |agent, last| {
            actor = Some(Box::new(AgentLabel {
                id: agent.to_owned(),
                identity: observation.task.identities.get(agent).cloned(),
                notice: super::notices::notice_of_entry(last),
            }));
            // Optimistically keep the accepted label for the off-lock
            // comparison. It is always checked again before installation.
            prior
                .and_then(|row| row["last_event"]["actor"].as_str())
                .unwrap_or_default()
                .to_owned()
        })?;
        let row = match prior {
            Some(old) if old.as_ref() == &row => Arc::clone(old),
            _ => Arc::new(row),
        };
        Some(Self {
            row,
            actor,
            review: observation.review.clone(),
        })
    }

    pub(in crate::app) fn install(mut self, app: &AppState) -> Arc<Value> {
        if let Some(actor) = self.actor {
            let current = app.observed_task_actor_label(&actor.id, actor.identity.as_ref());
            if self.row["last_event"]["actor"] != current {
                let event = &mut Arc::make_mut(&mut self.row)["last_event"];
                if let Some(notice) = actor.notice {
                    event["text"] = Value::String(super::notices::reader_line(&notice, &current));
                }
                event["actor"] = Value::String(current);
            }
        }
        if let Some(accepted) = self
            .review
            .as_ref()
            .and_then(|review| app.held_workspace_review_summary(review))
        {
            if &self.row["review_summary"] != accepted {
                Arc::make_mut(&mut self.row)["review_summary"] = accepted.clone();
            }
        }
        self.row
    }
}

fn render_task_row(
    project_id: &str,
    observation: &TrackerTaskObservation,
    agent_label: impl FnOnce(&str, &TimelineEntry) -> String,
) -> Option<Value> {
    #[cfg(test)]
    crate::app::snapshot_projection::work_counts::watched_task();
    let task = &observation.task;
    let timeline = &observation.timeline;
    // An open ask is answered from its row in an app that predates alerts, so
    // it has one whatever the level.
    let followed_or_asked = task.watched || super::views::has_pending_asks(task, timeline);
    if !followed_or_asked && task.inbox_pinned_at.is_none() {
        return None;
    }
    let last = timeline
        .iter()
        .rev()
        .find(|entry| !attention_bookkeeping(entry))?;
    let actor = match entry_actor(last) {
        Actor::User => "you".to_owned(),
        Actor::Build => "Build".to_owned(),
        Actor::Agent { agent_id } => agent_label(agent_id, last),
    };
    let at = entry_at(last).to_string();
    let session = task_activity_session(task, timeline);
    let blocked = observation.dependencies.blocked;
    let author_turn = observation.review.as_ref().is_some_and(|review| {
        matches!(
            review.status,
            crate::reviews::model::PullRequestStatus::ChangesRequested
                | crate::reviews::model::PullRequestStatus::Approved
        )
    });
    let assigned_to_user =
        matches!(task.assignee, Some(Assignee::User)) && !blocked && !author_turn;
    let mut row = json!({
        "kind": "tracker_task",
        "task_id": task.id,
        "number": task.number,
        "project_id": project_id,
        "title": task.title,
        "status": task.status,
        "assignee": task.assignee,
        "assigned_to_user": assigned_to_user,
        "last_event": {
            "text": reader_line_for(task, last, &actor),
            "actor": actor,
            "at": at,
        },
        // The two the inbox interleaves by. Both the same instant: a row's
        // anchor IS when it last moved, and the existing rows send both.
        "anchor": at,
        "last_activity": at,
        "session_started_ms": session.session_started_ms,
        "last_activity_ms": session.last_activity_ms,
        "unread": super::views::task_unread(task, timeline, observation.open_alerts),
        "level": task.level(),
        // Clients predating pins still hide a row included only for its pin.
        "muted": !followed_or_asked,
        "done_until_next": task_is_done_until_next(task, timeline),
    });
    if let Some(stalled) = &task.stalled {
        row["stalled"] = json!(stalled);
    }
    if let Some(at) = &task.inbox_pinned_at {
        row["inbox_pinned_at"] = json!(at);
    }
    if let Some(snooze) = &task.snooze {
        row["snooze"] = json!(snooze);
    }
    if let Some(summary) = &observation.review {
        row["review_summary"] = json!(summary);
    }
    if let Some(parent) = &observation.parent {
        row["parent"] = json!({ "id": parent.id, "number": parent.number, "title": parent.title });
    }
    super::views::put_ask_attention(task, timeline, &mut row);
    extend_observed_waiting_summary(observation, &mut row);
    Some(row)
}

/// What the row's subtitle says: the reader's voice of the same line an
/// agent would be sent about this event.
fn reader_line_for(task: &Task, entry: &TimelineEntry, actor: &str) -> String {
    let Some(notice) = super::notices::notice_of_entry(entry) else {
        // A timeline entry the notice vocabulary has no word for — a
        // tracking change, today. The row still needs a subtitle, and
        // when it last moved is the honest one.
        return "Updated".to_string();
    };
    notice_line(
        &notice,
        task,
        &ActorWords {
            to_agent: String::new(),
            to_reader: actor.to_owned(),
        },
        NoticeVoice::Reader,
    )
}

/// Whether the user cleared this row and nothing has happened since.
fn task_is_done_until_next(task: &Task, timeline: &[TimelineEntry]) -> bool {
    let Some(cleared) = task.dismissed_through.as_deref() else {
        return false;
    };
    !timeline
        .iter()
        .filter(|entry| !attention_bookkeeping(entry))
        .any(|entry| after(Some(cleared), entry_id(entry)))
}

pub(super) fn extend_observed_waiting_summary(
    observation: &TrackerTaskObservation,
    row: &mut Value,
) {
    row["dependencies"] = json!(observation.dependencies);
    row["dependencies"]["blocks"] = json!(observation.blocks.blocks);
    if let Some(cursor) = &observation.blocks.next_cursor {
        row["dependencies"]["blocks_next_cursor"] = json!(cursor);
    }
    if let Some(assignment) = observation.delivery.as_ref().and_then(deferred_assignment) {
        row["deferred_assignment"] = assignment;
    }
}

pub(super) fn deferred_assignment(intent: &DeliveryIntent) -> Option<Value> {
    let state = match intent.state.as_str() {
        "provisioning" => "queued",
        state @ ("waiting" | "queued" | "failed") => state,
        _ => return None,
    };
    Some(json!({"id":intent.id,"target":intent.target,"state":state,"error":intent.error}))
}
