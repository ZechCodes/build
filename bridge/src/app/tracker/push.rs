//! Browser push for task news (#191, #200).
//!
//! A task adds to the unread counter exactly as its row counts it
//! ([`super::inbox::unread_since_mark`], #183): news that is not the user's own
//! doing, on a task the user watches, while it is neither Done nor closed.
//! A write that adds to it fires one notify, unless the user has the task
//! snoozed: then it still counts as unread and is never pushed. The api sees
//! only the task's opaque id and the generic `task` kind; the words the browser
//! shows — the task's number and title, and who said what — go only inside
//! content sealed to each notification key (`notify::seal`), and never into a
//! log.

use super::inbox::event_counts_as_unread;
use super::TaskWrite;
use crate::alert::AttentionLevel;
use crate::app::AppState;
use crate::notify::content::{first_line, task_url, PushContent};
use crate::tracker::{Actor, TaskComment, TaskEvent, TaskEventKind};

impl AppState {
    /// Push once for a write that adds to the counter, inside the task's
    /// debounce window. Runs after the write is durable, and a push that
    /// cannot be sent only logs.
    pub(in crate::app) fn push_task_news(&mut self, write: &TaskWrite) {
        if !write.adds_to_the_unread_counter() {
            return;
        }
        // Asked before the window is spent, as Mute is for an agent.
        let snoozes = self.device_signals.snoozes().clone();
        if snoozes.silences(write.task.snooze.as_ref()) {
            return;
        }
        if self
            .device_signals
            .should_notify(&write.task.id, crate::notify::unix_seconds())
        {
            let content = self.task_push_content(write).map(Into::into);
            self.spawn_notify(
                write.task.id.clone(),
                crate::notify::TASK_KIND,
                snoozes.departure(&write.task.id),
                content,
            );
        }
    }

    /// `#<number> <title>`, then who said what. `None` when the write's news
    /// has no words, so the push goes out generic.
    fn task_push_content(&self, write: &TaskWrite) -> Option<PushContent> {
        let title = format!("#{} {}", write.task.number, write.task.title);
        let body = self.task_news_line(write)?;
        PushContent::new(&title, &body, task_url(&write.task.id))
    }

    /// The newest comment from somebody else, as `<name>: <first line>`;
    /// without one, the newest news event from somebody else, in a phrase.
    fn task_news_line(&self, write: &TaskWrite) -> Option<String> {
        let comment_line = write
            .comments
            .iter()
            .rev()
            .filter(|comment| is_ordinary_news(comment))
            .find_map(|comment| {
                let said = first_line(&comment.body)?;
                Some(format!(
                    "{}: {said}",
                    self.push_actor_name(write, &comment.author)
                ))
            });
        comment_line.or_else(|| {
            let event = write
                .events
                .iter()
                .rev()
                .find(|event| is_event_news(event))?;
            let phrase = news_phrase(event)?;
            Some(format!(
                "{} {phrase}",
                self.push_actor_name(write, &event.actor)
            ))
        })
    }

    /// Who acted, by the name the reader knows them by: the agent's own name,
    /// else the one the task remembers for it, else its workspace's.
    fn push_actor_name(&self, write: &TaskWrite, actor: &Actor) -> String {
        let Actor::Agent { agent_id } = actor else {
            return match actor {
                Actor::User => "You".to_string(),
                _ => "Build".to_string(),
            };
        };
        let remembered = write.task.identities.get(agent_id);
        self.agent_display_name(actor)
            .or_else(|| remembered.and_then(|identity| identity.name.clone()))
            .or_else(|| remembered.and_then(|identity| identity.workspace_name.clone()))
            .unwrap_or_else(|| "An agent".to_string())
    }
}

/// What a news event did, as the words after its actor's name. `None` for an
/// event with no words here, which sends no content.
pub(in crate::app) fn news_phrase(event: &TaskEvent) -> Option<String> {
    let phrase = match event.kind {
        TaskEventKind::Moved => return Some(moved_phrase(event)),
        TaskEventKind::Assigned => "assigned it",
        TaskEventKind::Unassigned => "unassigned it",
        TaskEventKind::Closed => "closed it",
        TaskEventKind::Reopened => "reopened it",
        TaskEventKind::Created => "filed it for you",
        TaskEventKind::ReviewCompleted => "completed the review",
        _ => return None,
    };
    Some(phrase.to_string())
}

fn moved_phrase(event: &TaskEvent) -> String {
    let column = event
        .payload
        .get("to")
        .and_then(serde_json::Value::as_str)
        .and_then(|to| {
            crate::tracker::COLUMNS
                .iter()
                .find(|column| column.id == to)
        });
    match column {
        Some(column) => format!("moved it to {}", column.name),
        None => "moved it".to_string(),
    }
}

fn assigned_to_the_user(event: &TaskEvent) -> bool {
    event.payload["assignee"]["kind"] == "user"
}

impl TaskWrite {
    /// Whether this write put news on the timeline that no alert announces,
    /// for a user who follows the task.
    fn adds_to_the_unread_counter(&self) -> bool {
        self.reaches_a_watching_user() && self.carries_news_from_somebody_else()
    }

    /// Whether the user is watching the task while it can still have news.
    pub(super) fn reaches_a_watching_user(&self) -> bool {
        self.task.watched && !self.task.is_finished()
    }

    /// Whether a comment of this write reaches the user at the task's level.
    pub(super) fn shows_the_user(&self, comment: &TaskComment) -> bool {
        match self.task.level() {
            AttentionLevel::Messages => true,
            AttentionLevel::Alerts => comment.raises_an_alert(),
            AttentionLevel::Muted => false,
        }
    }

    fn carries_news_from_somebody_else(&self) -> bool {
        self.comments.iter().any(is_ordinary_news) || self.events.iter().any(is_event_news)
    }
}

/// A comment that raised an alert is announced by the alert.
fn is_ordinary_news(comment: &TaskComment) -> bool {
    !matches!(comment.author, Actor::User) && !comment.raises_an_alert()
}

/// Work handed to the user is announced by Build's own ask about it.
fn is_event_news(event: &TaskEvent) -> bool {
    !matches!(event.actor, Actor::User)
        && event_counts_as_unread(event)
        && !assigned_to_the_user(event)
}
