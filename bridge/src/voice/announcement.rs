//! One short line of typed text for the model to say aloud, and the record of
//! which replies nobody asked for.

use serde::Deserialize;
use serde_json::{json, Value};

use super::wire::Protocol;

const TEXT_BYTES: usize = 512;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Announcement {
    #[serde(rename = "type")]
    _kind: MessageType,
    #[serde(rename = "role")]
    _role: Role,
    content: [InputText; 1],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InputText {
    #[serde(rename = "type")]
    _kind: ContentType,
    text: String,
}

#[derive(Deserialize)]
enum MessageType {
    #[serde(rename = "message")]
    Message,
}

#[derive(Deserialize)]
enum Role {
    #[serde(rename = "user")]
    User,
}

#[derive(Deserialize)]
enum ContentType {
    #[serde(rename = "input_text")]
    InputText,
}

impl Announcement {
    pub(super) fn validate(self) -> Result<Self, Protocol> {
        let text = self.text();
        if text.trim().is_empty() || text.len() > TEXT_BYTES || text.chars().any(char::is_control) {
            return Err(Protocol);
        }
        Ok(self)
    }

    pub(super) fn text(&self) -> &str {
        &self.content[0].text
    }

    pub(super) fn provider_item(&self) -> Value {
        json!({
            "type":"message", "role":"user",
            "content":[{"type":"input_text", "text":self.text()}]
        })
    }
}

/// Tells replies the user asked for from replies Build asked for. The first
/// turn after an announcement speaks it, whoever interrupts. Every later turn
/// stays unprompted until the user has spoken, so a tool result can't turn an
/// announcement into a request.
#[derive(Default)]
pub(super) struct Prompting {
    source: Source,
    update: Update,
    unprompted_turn: Option<u64>,
    user_is_speaking: bool,
}

/// What became of the last announcement. The server keeps one that it was too
/// busy for, and adds it to the next reply that Build asks for.
#[derive(Default)]
enum Update {
    #[default]
    Settled,
    Sent,
    Kept,
}

#[derive(Default)]
enum Source {
    #[default]
    User,
    Requested,
    Announcing,
}

impl Prompting {
    pub(super) fn announced(&mut self) {
        self.source = Source::Requested;
        self.update = Update::Sent;
    }

    /// Whether the reply that speaks an announcement has still to begin.
    pub(super) fn announcement_is_due(&self) -> bool {
        matches!(self.source, Source::Requested)
    }

    pub(super) fn server_was_busy(&mut self) {
        if matches!(self.update, Update::Sent) {
            self.source = Source::Announcing;
            self.update = Update::Kept;
        }
    }

    /// Build asks for an answer. If the user pressed for it since the last
    /// announcement, that counts as speaking.
    pub(super) fn answering(&mut self, user_asked: bool) {
        if matches!(std::mem::take(&mut self.update), Update::Kept) {
            self.source = Source::Requested;
        } else if user_asked {
            self.source = Source::User;
        }
    }

    pub(super) fn turn_began(&mut self, turn: u64) {
        self.unprompted_turn = match self.source {
            Source::User => None,
            Source::Requested | Source::Announcing => {
                self.source = Source::Announcing;
                Some(turn)
            }
        };
    }

    pub(super) fn speech_started(&mut self) {
        self.user_is_speaking = true;
        if matches!(self.source, Source::Announcing) {
            self.source = Source::User;
        }
    }

    pub(super) fn speech_stopped(&mut self) {
        self.user_is_speaking = false;
    }

    pub(super) fn user_is_speaking(&self) -> bool {
        self.user_is_speaking
    }

    pub(super) fn is_unprompted(&self, turn: u64) -> bool {
        self.unprompted_turn == Some(turn)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_update_the_server_was_too_busy_for_is_spoken_by_the_next_answer() {
        let mut prompting = Prompting::default();
        prompting.announced();
        assert!(prompting.announcement_is_due());
        prompting.server_was_busy();
        assert!(!prompting.announcement_is_due(), "no reply will speak it");
        // The model answers speech by itself without it.
        prompting.speech_started();
        prompting.turn_began(1);
        assert!(!prompting.is_unprompted(1));
        prompting.answering(true);
        prompting.turn_began(2);
        assert!(prompting.is_unprompted(2));
        prompting.answering(true);
        prompting.server_was_busy();
        prompting.turn_began(3);
        assert!(!prompting.is_unprompted(3));
    }

    #[test]
    fn an_answer_asked_for_before_the_update_was_spoken_is_not_the_users() {
        let mut prompting = Prompting::default();
        prompting.announced();
        prompting.turn_began(1);
        prompting.answering(false);
        prompting.turn_began(2);
        assert!(prompting.is_unprompted(2));
        prompting.answering(true);
        prompting.turn_began(3);
        assert!(!prompting.is_unprompted(3));
    }
}
