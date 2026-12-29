//! A chat's inbox date and its completion can come from different messages.
//! A handoff reopens the chat but only a chat turn can change its date.
//! The store reads both below the tail and retention keeps them without bodies.

use super::{MessageOutcome, MessageRole, MessageSource, Thread, ThreadItem, ThreadMessage};

/// The newest sent message determines whether the chat is still over.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SentMessageFacts {
    pub sequence: u64,
    /// When it was sent, as stored.
    pub created_at: String,
    /// The agent's own Complete: an agent message whose outcome is Completed.
    pub completed: bool,
}

impl SentMessageFacts {
    pub fn of(message: &ThreadMessage) -> Option<Self> {
        (!message.from_build || message.task_ask_answer.is_some()).then(|| SentMessageFacts {
            sequence: message.sequence,
            created_at: message.created_at.clone(),
            completed: message.role == MessageRole::Agent
                && message.reported_outcome() == Some(MessageOutcome::Completed),
        })
    }
}

/// A user message or the agent's own post in this conversation.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ChatTurn {
    pub sequence: u64,
    pub created_at: String,
}

impl ThreadMessage {
    /// Resident equivalent of the store's CHAT_TURN_SQL. Before thread_post,
    /// only plain replies are distinguishable from automatic agent-side rows.
    pub(crate) fn is_chat_turn(&self) -> bool {
        if self.from_build {
            // Build delivers a task answer as a notice, but only the user
            // answering this agent's own ask leaves this marker.
            return self.task_ask_answer.is_some();
        }
        match self.role {
            MessageRole::User => {
                self.from_agent.is_none() && self.from_task.is_none() && self.task_notice.is_none()
            }
            MessageRole::Agent => {
                self.sent_to.is_none()
                    && self.task_action.is_none()
                    && (self.thread_post || self.is_plain_reply())
            }
        }
    }

    fn is_plain_reply(&self) -> bool {
        self.outcome.is_none()
            && !self.done
            && self.source == MessageSource::Chat
            && self.links.is_empty()
    }
}

/// Keep the old top-level shape so an older reader can still read completion.
/// A pre-upgrade summary has no evidence of who wrote the pruned message.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct MessageSummary {
    #[serde(flatten)]
    pub sent: SentMessageFacts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_turn: Option<ChatTurn>,
}

/// When the user ended the chat, and how far it had got.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(super) struct UserCompletion {
    at: String,
    after_sequence: u64,
}

impl Thread {
    /// The newest sent message, resident or not. A resident message wins a tie
    /// with the stored summary, since an outcome is marked on it in place.
    pub fn latest_sent_message(&self) -> Option<SentMessageFacts> {
        let resident = self.items.iter().rev().find_map(|item| match item {
            ThreadItem::Message(message) => SentMessageFacts::of(message),
            _ => None,
        });
        let stored = self
            .stored_message_summary
            .as_ref()
            .map(|summary| &summary.sent);
        match (resident, stored) {
            (Some(current), Some(saved)) if saved.sequence > current.sequence => {
                Some(saved.clone())
            }
            (None, saved) => saved.cloned(),
            (current, _) => current,
        }
    }

    fn latest_chat_turn(&self) -> Option<ChatTurn> {
        let stored = self
            .stored_message_summary
            .as_ref()
            .and_then(|summary| summary.chat_turn.as_ref());
        // Only a newer creation can move the inbox date. A read receipt
        // or change of outcome on an existing post keeps its original date.
        let through = stored.map_or(0, |turn| turn.sequence);
        self.items
            .iter()
            .rev()
            .take_while(|item| item.sequence() > through)
            .find_map(|item| match item {
                ThreadItem::Message(message) if message.is_chat_turn() => Some(ChatTurn {
                    sequence: message.sequence,
                    created_at: message.created_at.clone(),
                }),
                _ => None,
            })
            .or_else(|| stored.cloned())
    }

    /// The inbox sort date. A newer sent message can still reopen the chat.
    pub fn last_message_at(&self) -> Option<String> {
        self.latest_chat_turn().map(|turn| turn.created_at)
    }

    /// When the chat ended: the agent's Complete while it is still the newest
    /// sent message, or else the user's own ending. Anything sent after
    /// supersedes either.
    pub fn completed_at(&self) -> Option<String> {
        let latest = self.latest_sent_message();
        if let Some(complete) = latest.as_ref().filter(|facts| facts.completed) {
            return Some(complete.created_at.clone());
        }
        let last_word = latest.map_or(0, |facts| facts.sequence);
        self.user_completion
            .as_ref()
            .filter(|ending| last_word <= ending.after_sequence)
            .map(|ending| ending.at.clone())
    }

    /// The user says this chat is finished. Answers when it ended, which for a
    /// chat already over is when it first did.
    pub fn complete_for_user(&mut self, now: &str) -> String {
        if let Some(ended) = self.completed_at() {
            return ended;
        }
        self.user_completion = Some(UserCompletion {
            at: now.to_string(),
            after_sequence: self.last_sequence(),
        });
        now.to_string()
    }

    pub(crate) fn message_summary(&self) -> Option<MessageSummary> {
        self.latest_sent_message().map(|sent| MessageSummary {
            sent,
            chat_turn: self.latest_chat_turn(),
        })
    }

    /// Keep both dates before a trim can drop either message.
    pub(crate) fn remember_message_summary(&mut self) {
        self.stored_message_summary = self.message_summary();
    }

    /// Removing an open comment can invalidate the inbox date even when
    /// a handoff still supplies the completion facts.
    pub(super) fn forget_sent_message(&mut self, sequence: u64) {
        let Some(summary) = &mut self.stored_message_summary else {
            return;
        };
        if summary.sent.sequence == sequence {
            self.stored_message_summary = None;
        } else if summary
            .chat_turn
            .as_ref()
            .is_some_and(|turn| turn.sequence == sequence)
        {
            summary.chat_turn = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::thread::MessageOutcome;

    const AT: &str = "2026-12-14T10:00:00Z";
    const LATER: &str = "2026-12-14T11:00:00Z";

    #[test]
    fn last_message_at_is_the_newest_sent_message_and_skips_build_notices() {
        let mut thread = Thread::for_agent("agent-a");
        assert_eq!(thread.last_message_at(), None);
        thread.post_user("hello", None, AT);
        thread.read_unread(LATER);
        thread.post_user_from_build("Build restarted", LATER);
        assert_eq!(thread.last_message_at().as_deref(), Some(AT));
        thread.post_agent("hi", None, LATER);
        assert_eq!(thread.last_message_at().as_deref(), Some(LATER));
    }

    #[test]
    fn handoffs_reopen_the_chat_without_redating_it() {
        use crate::thread::{AgentIdentity, NewPost};
        let mut thread = Thread::for_agent("agent-a");
        thread.post_outcome(MessageOutcome::Completed, "done", None, AT);
        thread.wear_thread_post(NewPost::Said);
        thread.post_user_from_agent("a handoff", AgentIdentity::new("b"), LATER);
        assert_eq!(thread.completed_at(), None);
        assert_eq!(thread.last_message_at().as_deref(), Some(AT));
        thread.complete_for_user(LATER);
        thread.post_agent_sent("a reply", AgentIdentity::new("b"), LATER);
        assert_eq!(thread.completed_at(), None);
        assert_eq!(thread.last_message_at().as_deref(), Some(AT));
        thread.apply_retention_boundary(thread.last_sequence(), thread.last_sequence(), 1);
        assert_eq!(
            thread.clone_without_items().last_message_at().as_deref(),
            Some(AT)
        );
    }

    #[test]
    fn task_traffic_and_automatic_reports_leave_an_undated_chat_undated() {
        use serde_json::json;
        let mut thread = Thread::for_agent("agent-a");
        thread.post_user("assigned", None, AT);
        thread.wear_task(
            serde_json::from_value(json!({
                "task_id":"t", "title":"task", "number":1, "links":{}
            }))
            .unwrap(),
        );
        assert_eq!(thread.last_message_at(), None);
        thread.post_user("changed", None, AT);
        thread.wear_task_notice(
            serde_json::from_value(json!({
                "actor":{"kind":"user"}, "action":"edited"
            }))
            .unwrap(),
        );
        assert_eq!(thread.last_message_at(), None);
        thread.post_agent_task_action(
            "moved",
            serde_json::from_value(json!({
                "task_id":"t", "title":"task", "number":1, "action":"moved"
            }))
            .unwrap(),
            AT,
        );
        assert_eq!(thread.last_message_at(), None);
        thread.post_outcome(MessageOutcome::Failed, "provider failed", None, AT);
        assert_eq!(thread.last_message_at(), None);
        thread.push_event(
            crate::thread::ThreadEventKind::Committed,
            Some("activity".into()),
            None,
            None,
            LATER,
        );
        assert_eq!(thread.last_message_at(), None);
    }

    #[test]
    fn completed_at_holds_only_while_the_complete_is_newest() {
        let mut thread = Thread::for_agent("agent-a");
        thread.post_user("do it", None, AT);
        thread.post_outcome(MessageOutcome::Blocked, "stuck", None, AT);
        assert_eq!(thread.completed_at(), None);
        thread.post_outcome(MessageOutcome::Completed, "done", None, LATER);
        assert_eq!(thread.completed_at().as_deref(), Some(LATER));
        // A Build notice is not a sent message and does not resume the chat.
        thread.post_user_from_build("Build restarted", "2026-12-14T12:00:00Z");
        assert_eq!(thread.completed_at().as_deref(), Some(LATER));
        thread.post_user("one more thing", None, "2026-12-14T13:00:00Z");
        assert_eq!(thread.completed_at(), None);
    }

    #[test]
    fn the_users_ending_stands_until_the_next_sent_message() {
        let mut thread = Thread::for_agent("agent-a");
        thread.post_agent("which one?", None, AT);
        assert_eq!(thread.complete_for_user(LATER), LATER);
        assert_eq!(thread.complete_for_user("2026-12-14T12:00:00Z"), LATER);
        thread.post_user_from_build("Build restarted", "2026-12-14T12:00:00Z");
        assert_eq!(thread.completed_at().as_deref(), Some(LATER));
        let mut saved: Thread =
            serde_json::from_value(serde_json::to_value(&thread).unwrap()).unwrap();
        assert_eq!(saved.completed_at().as_deref(), Some(LATER));
        saved.post_user("actually", None, "2026-12-14T13:00:00Z");
        assert_eq!(saved.completed_at(), None);
    }

    #[test]
    fn a_chat_the_agent_ended_keeps_the_agents_time() {
        let mut thread = Thread::for_agent("agent-a");
        thread.post_outcome(MessageOutcome::Completed, "done", None, AT);
        assert_eq!(thread.complete_for_user(LATER), AT);
        let mut silent = Thread::for_agent("agent-b");
        assert_eq!(silent.complete_for_user(LATER), LATER);
        assert_eq!(silent.completed_at().as_deref(), Some(LATER));
    }

    #[test]
    fn an_outcome_marked_in_place_completes_the_newest_message() {
        let mut thread = Thread::for_agent("agent-a");
        let id = thread.post_agent("shipped", None, AT);
        thread.wear_thread_post(crate::thread::NewPost::Said);
        assert_eq!(thread.completed_at(), None);
        assert!(thread.mark_agent_message_outcome(&id, MessageOutcome::Completed, "shipped", None));
        assert_eq!(thread.completed_at().as_deref(), Some(AT));
        assert_eq!(thread.last_message_at().as_deref(), Some(AT));
    }

    #[test]
    fn stored_summary_answers_below_the_tail_and_loses_to_newer_resident_words() {
        let mut thread = Thread::for_agent("agent-a");
        thread.stored_message_summary = Some(MessageSummary {
            sent: SentMessageFacts {
                sequence: 40,
                created_at: AT.into(),
                completed: true,
            },
            chat_turn: Some(ChatTurn {
                sequence: 40,
                created_at: AT.into(),
            }),
        });
        assert_eq!(thread.completed_at().as_deref(), Some(AT));
        thread.advance_sequence_to(40);
        thread.post_user_from_build("Build restarted", LATER);
        assert_eq!(thread.last_message_at().as_deref(), Some(AT));
        thread.post_user("again", None, LATER);
        assert_eq!(thread.last_message_at().as_deref(), Some(LATER));
        assert_eq!(thread.completed_at(), None);
    }

    #[test]
    fn retention_keeps_the_newest_sent_message_it_trims() {
        let mut thread = Thread::for_agent("agent-a");
        thread.post_outcome(MessageOutcome::Completed, "done", None, AT);
        thread.post_user_from_build("Build restarted", LATER);
        let last = thread.last_sequence();
        thread.apply_retention_boundary(last, last, 1);
        assert_eq!(thread.completed_at().as_deref(), Some(AT));
        assert_eq!(
            thread.clone_without_items().completed_at().as_deref(),
            Some(AT)
        );
    }

    #[test]
    fn removing_the_newest_sent_comment_forgets_its_date() {
        let mut thread = Thread::for_agent("agent-a");
        thread.post_user("look at this", None, AT);
        let id = thread.post_doc_comment("task-1", "stage", "plan.md", None, "nit", LATER);
        thread.post_agent_sent("out", crate::thread::AgentIdentity::new("other"), LATER);
        thread.post_user_from_build("Build restarted", "2026-12-14T12:00:00Z");
        let first = thread.items.first().map(ThreadItem::sequence).unwrap();
        let last = thread.last_sequence();
        thread.apply_retention_boundary(first, last, 0);
        assert_eq!(thread.last_message_at().as_deref(), Some(LATER));
        thread.remove_doc_comment(&id).expect("an open comment");
        assert_eq!(thread.last_message_at().as_deref(), Some(AT));
    }
}
