//! The user's own messages in one conversation, for the markers beside a chat.
//!
//! Many stored messages have the user's role without being the user's words:
//! another agent's message, a Build notice, an assignment with nothing added.
//! The app decides which rows it draws as the user's; this is the same rule,
//! and `fixtures/api/user-messages.json` holds the cases both sides run.

use serde::{Deserialize, Serialize};

use super::{
    MessageDeliveryStatus, MessageRole, MessageSource, TaskEnvelope, Thread, ThreadItem,
    ThreadMessage,
};

/// The default and the most messages one page reads.
pub const USER_MESSAGE_PAGE: usize = 500;

/// Where one of the user's messages is, without what it says.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserMessageMark {
    pub id: String,
    pub sequence: u64,
    pub created_at: String,
}

/// One forward page of marks, oldest first.
#[derive(Debug, PartialEq, Eq)]
pub struct UserMessagePage {
    pub messages: Vec<UserMessageMark>,
    /// The last sequence this page accounts for. It can be past the last mark,
    /// because an automatic task message is read and then left out.
    pub through_sequence: Option<u64>,
    pub has_more: bool,
}

/// A message on the user's side, and its mark unless Build wrote it.
pub struct UserMessageCandidate {
    pub sequence: u64,
    pub mark: Option<UserMessageMark>,
}

impl UserMessagePage {
    /// Cut a page from up to `limit + 1` candidates in order.
    pub fn cut(mut candidates: Vec<UserMessageCandidate>, limit: usize) -> Self {
        let has_more = candidates.len() > limit;
        candidates.truncate(limit);
        Self {
            through_sequence: candidates.last().map(|candidate| candidate.sequence),
            messages: candidates
                .into_iter()
                .filter_map(|candidate| candidate.mark)
                .collect(),
            has_more,
        }
    }
}

impl From<&ThreadMessage> for UserMessageMark {
    fn from(message: &ThreadMessage) -> Self {
        Self {
            id: message.id.clone(),
            sequence: message.sequence,
            created_at: message.created_at.clone(),
        }
    }
}

impl Thread {
    /// The resident form of the store's read of the same name.
    pub fn user_messages_after(&self, after_sequence: u64, limit: usize) -> UserMessagePage {
        let candidates = self
            .items
            .iter()
            .filter_map(|item| match item {
                ThreadItem::Message(message) => Some(message),
                _ => None,
            })
            .filter(|message| message.sequence > after_sequence && message.is_on_the_users_side())
            .take(limit + 1)
            .map(|message| UserMessageCandidate {
                sequence: message.sequence,
                mark: message.user_message_mark(),
            })
            .collect();
        UserMessagePage::cut(candidates, limit)
    }
}

impl ThreadMessage {
    /// Whether no field names another writer, and the chat draws a row for it.
    /// The store's `USER_MESSAGE_SQL` is this rule over a stored row.
    fn is_on_the_users_side(&self) -> bool {
        let another_writer = self.from_build
            || self.from_agent.is_some()
            || self.task_action.is_some()
            || self.sent_to.is_some();
        self.role == MessageRole::User && !another_writer && self.has_a_row()
    }

    fn has_a_row(&self) -> bool {
        let old_completion =
            self.source == MessageSource::Completion && self.body.contains("Completion report");
        !old_completion
            && self.answers_options_of.is_none()
            && self.delivery_status != Some(MessageDeliveryStatus::Dismissed)
    }

    /// This message's mark, unless Build wrote it about a task. Only a message
    /// on the user's side may be asked.
    pub(crate) fn user_message_mark(&self) -> Option<UserMessageMark> {
        let automatic = self
            .from_task
            .as_deref()
            .is_some_and(|task| self.is_automatic_task_message(task));
        (!automatic).then(|| self.into())
    }

    /// Whether Build wrote this whole message when it handed `task` over: a
    /// dependency notice, a review verdict, or an assignment nobody added to.
    fn is_automatic_task_message(&self, task: &TaskEnvelope) -> bool {
        let authored = !self.attachments.is_empty()
            || !self.links.is_empty()
            || !self.options.is_empty()
            || self.from_webhook.is_some();
        if task.task_id.is_empty() || authored {
            return false;
        }
        let operation = self.operation_id.as_deref().unwrap_or_default();
        operation.starts_with("task-dependency-notice-")
            || is_review_verdict(operation)
            || is_bare_assignment(&self.body, operation, task)
    }
}

/// `review-verdict:tc-<id>:<revision>`, in any case.
fn is_review_verdict(operation: &str) -> bool {
    let operation = operation.to_ascii_lowercase();
    let mut parts = operation.split(':');
    let (kind, comment, revision) = (parts.next(), parts.next(), parts.next());
    let made_of = |text: &str, allowed: fn(&u8) -> bool| {
        !text.is_empty() && text.as_bytes().iter().all(allowed)
    };
    kind == Some("review-verdict")
        && comment
            .and_then(|comment| comment.strip_prefix("tc-"))
            .is_some_and(|id| made_of(id, u8::is_ascii_alphanumeric))
        && revision.is_some_and(|revision| made_of(revision, u8::is_ascii_digit))
        && parts.next().is_none()
}

/// An assignment line, with only the text Build itself adds under one.
fn is_bare_assignment(body: &str, operation: &str, task: &TaskEnvelope) -> bool {
    let line = body.split('\n').next().unwrap_or_default();
    let assignment = format!(" assigned you Build task #{} — {}", task.number, task.title);
    if task.number == 0 || line.len() <= assignment.len() || !line.ends_with(&assignment) {
        return false;
    }
    if operation.strip_prefix("review-open-") == Some(task.task_id.as_str())
        || operation.starts_with("review-revision-")
    {
        return true;
    }
    let details = without_removed_prerequisites(body[line.len()..].trim());
    details.is_empty() || is_closed_prerequisites(details)
}

/// `text` inside `prefix` and `suffix`, when there is any.
fn between<'a>(text: &'a str, prefix: &str, suffix: &str) -> Option<&'a str> {
    text.strip_prefix(prefix)?
        .strip_suffix(suffix)
        .filter(|inner| !inner.is_empty())
}

fn without_removed_prerequisites(details: &str) -> &str {
    let (line, rest) = details.split_once("\n\n").unwrap_or((details, ""));
    let removed = !line.contains('\n')
        && between(
            line,
            "Prerequisite edges were removed: ",
            ". Removing an edge does not mark its task Done.",
        )
        .is_some();
    if removed {
        rest
    } else {
        details
    }
}

fn is_closed_prerequisites(details: &str) -> bool {
    let Some((list, instruction)) = details
        .strip_prefix("Prerequisites closed without Done:\n")
        .and_then(|rest| rest.split_once("\n\n"))
    else {
        return false;
    };
    let names_a_task = |line: &str| {
        line.strip_prefix("- #")
            .and_then(|rest| rest.split_once(" — "))
            .is_some_and(|(number, title)| {
                !title.is_empty()
                    && !number.is_empty()
                    && number.bytes().all(|byte| byte.is_ascii_digit())
            })
    };
    list.split('\n').all(names_a_task)
        && !instruction.contains('\n')
        && between(
            instruction,
            "Read each listed task with get_task",
            "decision needed.",
        )
        .is_some()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// One shared case as a stored message, and whether it has a marker.
    pub(crate) fn shared_cases() -> Vec<(String, ThreadMessage, bool)> {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../fixtures/api/user-messages.json"))
                .expect("the shared cases parse");
        cases
            .into_iter()
            .zip(1u64..)
            .map(|(case, sequence)| {
                let mut message = case["message"].clone();
                message["id"] = format!("message-{sequence}").into();
                message["sequence"] = sequence.into();
                message["created_at"] = "2026-10-23T12:00:00Z".into();
                let name = case["name"].as_str().expect("a case is named").to_string();
                let message = serde_json::from_value(message)
                    .unwrap_or_else(|error| panic!("{name}: {error}"));
                (name, message, case["listed"].as_bool().expect("listed"))
            })
            .collect()
    }

    pub(crate) fn shared_conversation() -> (Thread, Vec<u64>) {
        let mut thread = Thread::for_agent("a");
        let mut listed = Vec::new();
        for (_, message, is_listed) in shared_cases() {
            if is_listed {
                listed.push(message.sequence);
            }
            thread.items.push(ThreadItem::Message(message));
        }
        (thread, listed)
    }

    #[test]
    fn the_shared_cases_agree_with_the_app() {
        for (name, message, listed) in shared_cases() {
            let mark = message
                .is_on_the_users_side()
                .then(|| message.user_message_mark())
                .flatten();
            assert_eq!(mark.is_some(), listed, "{name}");
        }
    }

    #[test]
    fn pages_cover_the_conversation_once_and_say_how_far_they_read() {
        let (thread, listed) = shared_conversation();
        let mut found = Vec::new();
        let mut after = 0;
        loop {
            let page = thread.user_messages_after(after, 2);
            found.extend(page.messages.iter().map(|mark| mark.sequence));
            let Some(through) = page.through_sequence else {
                break;
            };
            assert!(through > after);
            after = through;
            if !page.has_more {
                break;
            }
        }
        assert_eq!(found, listed);
    }
}
