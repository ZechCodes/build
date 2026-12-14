//! The newest message somebody sent in a conversation, for the inbox.
//!
//! "Sent" is the human's and the agents' words: every message except Build's
//! own notices (`from_build`), the same set the session times count. A
//! conversation is resident only as its tail, so the newest sent message may
//! sit below it; the store reads it at load and retention folds it in before
//! trimming, the way the other durable summaries survive. When retention
//! deletes the message from the store, it records these facts in its place.

use super::{MessageOutcome, MessageRole, Thread, ThreadItem, ThreadMessage};

/// What the inbox reads off the newest sent message. Retention keeps exactly
/// this, never the body, when it prunes the message itself.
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
        (!message.from_build).then(|| SentMessageFacts {
            sequence: message.sequence,
            created_at: message.created_at.clone(),
            completed: message.role == MessageRole::Agent
                && message.reported_outcome() == Some(MessageOutcome::Completed),
        })
    }
}

impl Thread {
    /// The newest sent message, resident or not. A resident message wins a tie
    /// with the stored summary, since an outcome is marked on it in place.
    pub fn latest_sent_message(&self) -> Option<SentMessageFacts> {
        let resident = self.items.iter().rev().find_map(|item| match item {
            ThreadItem::Message(message) => SentMessageFacts::of(message),
            _ => None,
        });
        match (resident, &self.latest_sent_message_summary) {
            (Some(resident), Some(stored)) if stored.sequence > resident.sequence => {
                Some(stored.clone())
            }
            (None, stored) => stored.clone(),
            (resident, _) => resident,
        }
    }

    /// When the chat was sent its last word: the inbox's `last_message_at`.
    pub fn last_message_at(&self) -> Option<String> {
        self.latest_sent_message().map(|facts| facts.created_at)
    }

    /// When the agent finished, while its Complete is still the newest sent
    /// message. Anything sent after it supersedes it.
    pub fn completed_at(&self) -> Option<String> {
        self.latest_sent_message()
            .filter(|facts| facts.completed)
            .map(|facts| facts.created_at)
    }

    /// Install what the store read below the resident tail.
    pub fn adopt_latest_sent_message(&mut self, stored: Option<SentMessageFacts>) {
        self.latest_sent_message_summary = stored;
    }

    /// Keep the newest sent message before a trim can drop it.
    pub(super) fn remember_latest_sent_message(&mut self) {
        self.latest_sent_message_summary = self.latest_sent_message();
    }

    /// A removed message no longer dates the chat. What preceded it is either
    /// resident or reloaded from the store at the next load.
    pub(super) fn forget_sent_message(&mut self, sequence: u64) {
        if self
            .latest_sent_message_summary
            .as_ref()
            .is_some_and(|stored| stored.sequence == sequence)
        {
            self.latest_sent_message_summary = None;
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
        thread.post_user_from_build("Build restarted", LATER);
        assert_eq!(thread.last_message_at().as_deref(), Some(AT));
        thread.post_agent("hi", None, LATER);
        assert_eq!(thread.last_message_at().as_deref(), Some(LATER));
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
    fn an_outcome_marked_in_place_completes_the_newest_message() {
        let mut thread = Thread::for_agent("agent-a");
        let id = thread.post_agent("shipped", None, AT);
        assert_eq!(thread.completed_at(), None);
        assert!(thread.mark_agent_message_outcome(&id, MessageOutcome::Completed, "shipped", None));
        assert_eq!(thread.completed_at().as_deref(), Some(AT));
    }

    #[test]
    fn stored_summary_answers_below_the_tail_and_loses_to_newer_resident_words() {
        let mut thread = Thread::for_agent("agent-a");
        thread.adopt_latest_sent_message(Some(SentMessageFacts {
            sequence: 40,
            created_at: AT.into(),
            completed: true,
        }));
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
        thread.post_user_from_build("Build restarted", "2026-12-14T12:00:00Z");
        let first = thread.items.first().map(ThreadItem::sequence).unwrap();
        let last = thread.last_sequence();
        thread.apply_retention_boundary(first, last, 0);
        assert_eq!(thread.last_message_at().as_deref(), Some(LATER));
        thread.remove_doc_comment(&id).expect("an open comment");
        assert_eq!(thread.last_message_at().as_deref(), Some(AT));
    }
}
