use super::{MessageRole, ThreadMessage};
use serde::{Deserialize, Serialize};

const REPLY_EXCERPT_CHARS: usize = 160;

/// A snapshot of an earlier message in the same conversation. Its original
/// sequence lets a client find it even when it is outside the loaded page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageReply {
    pub message_id: String,
    pub sequence: u64,
    pub author: String,
    pub excerpt: String,
}

impl MessageReply {
    pub(crate) fn from_message(message: &ThreadMessage, chat_agent_name: Option<&str>) -> Self {
        let excerpt = reply_excerpt(&message.body);
        Self {
            message_id: message.id.clone(),
            sequence: message.sequence,
            author: author(message, chat_agent_name).to_string(),
            excerpt: if excerpt.is_empty() {
                attachment_label(message).to_string()
            } else {
                excerpt
            },
        }
    }
}

fn author<'a>(message: &'a ThreadMessage, chat_agent_name: Option<&'a str>) -> &'a str {
    if message.from_webhook.is_some() {
        return "Webhook";
    }
    if message.from_build {
        return "Build";
    }
    if let Some(sender) = message.from_agent.as_deref() {
        return sender.name.as_deref().unwrap_or("Agent");
    }
    match message.role {
        MessageRole::User => "You",
        MessageRole::Agent => chat_agent_name.unwrap_or("Agent"),
    }
}

fn attachment_label(message: &ThreadMessage) -> &'static str {
    if message
        .attachments
        .iter()
        .any(crate::voice_message::is_voice_message)
    {
        "Voice message"
    } else if !message.attachments.is_empty() {
        "Attachment"
    } else if !message.secrets.is_empty() {
        "Secret attachment"
    } else {
        ""
    }
}

/// Collapse line breaks and bound the excerpt without splitting Unicode.
pub(crate) fn reply_excerpt(body: &str) -> String {
    let mut excerpt = String::new();
    let mut remaining = REPLY_EXCERPT_CHARS;
    for word in body.split_whitespace() {
        let separator = (!excerpt.is_empty()).then_some(' ');
        for character in separator.into_iter().chain(word.chars()) {
            if remaining == 0 {
                excerpt.pop();
                excerpt.push('…');
                return excerpt;
            }
            excerpt.push(character);
            remaining -= 1;
        }
    }
    excerpt
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_reply_excerpt_is_single_line_and_unicode_safe() {
        assert_eq!(reply_excerpt("  First\n\t route  "), "First route");
        let limit = "🧵".repeat(REPLY_EXCERPT_CHARS);
        assert_eq!(reply_excerpt(&limit), limit);
        let longer = format!("{limit} beyond the limit");
        let expected = format!("{}…", "🧵".repeat(REPLY_EXCERPT_CHARS - 1));
        assert_eq!(reply_excerpt(&longer), expected);
    }
}
