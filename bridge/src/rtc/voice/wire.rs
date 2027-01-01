//! How a voice channel's messages are written: sealed, or under DTLS alone.
//!
//! Everything that decides who may talk stays sealed under the app session's
//! key: the begin, the challenge, the proof and the bridge's answer to it. A
//! client that asks for it inside its sealed proof then speaks plain frames, and
//! so does the bridge once it has accepted that proof. Each side returns to
//! sealed messages after its own end message, so the next session proves itself
//! from the start.
//!
//! Which form comes next is always known from what was said before it. Nothing
//! is ever read both ways, and a message in the wrong form ends the channel.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::admission::{ClientMessage, ServerMessage};
use crate::carrier::voice_codec::VoiceCodec;
use crate::rtc::binding::{ClearCodec, ClearFrame};

/// What a proof may ask the session's messages to be written as.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub(super) enum ClearPayloads {
    #[serde(rename = "dtls-json-v1")]
    DtlsJson,
}

/// One direction of one voice session, under DTLS alone. Its frames name the
/// session's one-use challenge and count up from one.
struct Plain {
    attempt: String,
    codec: ClearCodec,
}

impl Plain {
    fn new(attempt: &str, challenge: &str) -> Option<Self> {
        Some(Self {
            attempt: attempt.to_owned(),
            codec: ClearCodec::new(challenge).ok()?,
        })
    }

    fn read(&mut self, text: &str) -> Option<ClientMessage> {
        let frame: ClearFrame = serde_json::from_str(text).ok()?;
        let frame = self.codec.admit(frame).ok()?;
        if frame.frame_type != "data" {
            return None;
        }
        match serde_json::from_value(frame.payload).ok()? {
            ClientMessage::Begin { .. } | ClientMessage::Proof(_) => None,
            ClientMessage::End { attempt } if attempt != self.attempt => None,
            message => Some(message),
        }
    }
}

/// Both directions of one peer's voice channel, each in its own form.
#[derive(Default)]
pub(super) struct VoiceWire {
    incoming: Mutex<Option<Plain>>,
    outgoing: Mutex<Option<Plain>>,
}

impl VoiceWire {
    /// The client message `text` carries for this session, or nothing.
    pub(super) fn read(&self, codec: &VoiceCodec, text: &str) -> Option<ClientMessage> {
        let mut incoming = self.incoming.lock().unwrap();
        let Some(plain) = incoming.as_mut() else {
            let message = serde_json::from_value(codec.open(text)?).ok()?;
            if let ClientMessage::Proof(proof) = &message {
                if let Some((attempt, challenge)) = proof.asks_for_clear() {
                    *incoming = Some(Plain::new(attempt, challenge)?);
                }
            }
            return Some(message);
        };
        let message = codec.opening().while_open(|| plain.read(text)).flatten()?;
        if matches!(message, ClientMessage::End { .. }) {
            *incoming = None;
        }
        Some(message)
    }

    /// `message` as the text this channel sends next. A written message must be
    /// sent: the next one counts on from it.
    pub(super) fn write(&self, codec: &VoiceCodec, message: &ServerMessage<'_>) -> Option<String> {
        let mut outgoing = self.outgoing.lock().unwrap();
        let payload = serde_json::to_value(message).ok()?;
        let Some(plain) = outgoing.as_mut() else {
            let sealed = codec.seal(payload)?;
            if let ServerMessage::Accepted { attempt, .. } = message {
                *outgoing = Some(self.accepted(attempt)?);
            }
            return Some(sealed);
        };
        let text = codec
            .opening()
            .while_open(|| plain.codec.encode_text("data", payload).ok())
            .flatten()?;
        if matches!(message, ServerMessage::End { .. }) {
            *outgoing = None;
        }
        Some(text)
    }

    /// The bridge's half of the session whose proof the client just made.
    fn accepted(&self, attempt: &str) -> Option<Plain> {
        let incoming = self.incoming.lock().unwrap();
        let proven = incoming.as_ref().filter(|it| it.attempt == attempt)?;
        Plain::new(attempt, proven.codec.binding_id())
    }
}

#[cfg(test)]
#[path = "wire_tests.rs"]
mod tests;
