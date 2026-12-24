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
    unprompted_turn: Option<u64>,
    user_is_speaking: bool,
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
    }

    /// Asking for an answer counts as speaking.
    pub(super) fn user_asked(&mut self) {
        self.source = Source::User;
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
