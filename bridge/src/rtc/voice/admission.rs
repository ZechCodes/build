//! Who may talk on a peer's voice channel, and the messages it carries.
//!
//! Being on this peer's DTLS association grants nothing. Each voice session
//! answers a fresh challenge, sealed under the app session's key and naming
//! everything it is for, before the one voice slot is asked for.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::Instant;

use super::wire::ClearPayloads;
use crate::carrier::voice_codec::VoiceCodec;
use crate::rtc::binding::{fresh_token, validate_token};
use crate::voice::{ToolDefinitions, VoiceDestination, VoiceSelection, TOOL_REQUEST_BYTES};

const PROOF_LIFETIME: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(tag = "domain", deny_unknown_fields)]
pub(super) enum ClientMessage {
    #[serde(rename = "voice_begin_v1")]
    Begin { attempt: String },
    #[serde(rename = "voice_proof_v1")]
    Proof(Box<Proof>),
    /// One `build.voice.v1` message, exactly as the HTTPS socket carries it.
    #[serde(rename = "voice_frame_v1")]
    Frame { attempt: String, frame: String },
    #[serde(rename = "voice_pong_v1")]
    Pong { attempt: String },
    #[serde(rename = "voice_end_v1")]
    End { attempt: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Proof {
    role: String,
    device_id: String,
    session_id: String,
    bridge_epoch: String,
    attempt: String,
    challenge: String,
    peer: String,
    #[serde(default)]
    tools: Option<Value>,
    #[serde(default, deserialize_with = "present_value")]
    service_id: Option<Value>,
    #[serde(default, deserialize_with = "present_value")]
    binding: Option<Value>,
    #[serde(default, deserialize_with = "present_value")]
    local_debug: Option<Value>,
    /// Asks that the session's own messages travel under DTLS alone. A name
    /// this bridge does not know makes the proof unreadable, never sealed.
    #[serde(default)]
    payload_protocol: Option<ClearPayloads>,
}

impl Proof {
    /// The attempt and challenge of a proof whose sender now writes plain
    /// frames, whether or not the proof turns out to fit.
    pub(super) fn asks_for_clear(&self) -> Option<(&str, &str)> {
        self.payload_protocol
            .map(|_| (self.attempt.as_str(), self.challenge.as_str()))
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "domain")]
pub(super) enum ServerMessage<'a> {
    #[serde(rename = "voice_challenge_v1")]
    Challenge {
        attempt: &'a str,
        challenge: &'a str,
        bridge_epoch: &'a str,
        peer: &'a str,
    },
    /// The proof fits, and the bridge writes plain frames from here to its end
    /// message. Only a proof that asked for them is answered with this.
    #[serde(rename = "voice_accepted_v1")]
    Accepted {
        attempt: &'a str,
        payload_protocol: ClearPayloads,
    },
    #[serde(rename = "voice_frame_v1")]
    Frame { attempt: &'a str, frame: &'a str },
    #[serde(rename = "voice_ping_v1")]
    Ping { attempt: &'a str },
    #[serde(rename = "voice_end_v1")]
    End {
        attempt: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<&'static str>,
    },
}

pub(super) struct Admitted {
    pub(super) attempt: String,
    pub(super) tools: ToolDefinitions,
    pub(super) destination: Option<VoiceDestination>,
    pub(super) legacy: Option<VoiceSelection>,
    pub(super) local_debug: bool,
    pub(super) payloads: Option<ClearPayloads>,
}

pub(super) enum Step {
    /// Late traffic of a session that already ended.
    Nothing,
    /// `Admission::challenge` has the reply.
    Challenge,
    Refuse {
        attempt: String,
    },
    Admit(Admitted),
    /// Not something a client of this protocol sends.
    Malformed,
}

struct Pending {
    attempt: String,
    challenge: String,
    expires: Instant,
    legacy: Option<VoiceSelection>,
}

/// Admission on one peer allocation, between voice sessions.
pub(super) struct Admission {
    /// Names this allocation, so a proof made on another peer does not fit.
    peer: String,
    bridge_epoch: String,
    pending: Option<Pending>,
}

impl Admission {
    pub(super) fn new(bridge_epoch: &str) -> Self {
        Self {
            peer: fresh_token(),
            bridge_epoch: bridge_epoch.to_owned(),
            pending: None,
        }
    }

    pub(super) fn challenge(&self) -> Option<ServerMessage<'_>> {
        self.pending
            .as_ref()
            .map(|pending| ServerMessage::Challenge {
                attempt: &pending.attempt,
                challenge: &pending.challenge,
                bridge_epoch: &self.bridge_epoch,
                peer: &self.peer,
            })
    }

    pub(super) fn step(
        &mut self,
        message: ClientMessage,
        codec: &VoiceCodec,
        now: Instant,
        legacy: Option<&VoiceSelection>,
    ) -> Step {
        match message {
            ClientMessage::Begin { attempt } => self.begin(attempt, now, legacy.cloned()),
            ClientMessage::Proof(proof) => self.prove(*proof, codec, now),
            ClientMessage::End { attempt } => {
                self.pending.take_if(|pending| pending.attempt == attempt);
                Step::Nothing
            }
            ClientMessage::Frame { .. } | ClientMessage::Pong { .. } => Step::Nothing,
        }
    }

    fn begin(&mut self, attempt: String, now: Instant, legacy: Option<VoiceSelection>) -> Step {
        if validate_token(&attempt).is_err() {
            return Step::Malformed;
        }
        self.pending = Some(Pending {
            attempt,
            challenge: fresh_token(),
            expires: now + PROOF_LIFETIME,
            legacy,
        });
        Step::Challenge
    }

    /// Any proof spends the challenge, whether or not it fits.
    fn prove(&mut self, proof: Proof, codec: &VoiceCodec, now: Instant) -> Step {
        let pending = self.pending.take();
        let Proof {
            role,
            device_id,
            session_id,
            bridge_epoch,
            attempt,
            challenge,
            peer,
            tools,
            service_id,
            binding,
            local_debug,
            payload_protocol,
        } = proof;
        let answers = pending.as_ref().is_some_and(|pending| {
            pending.attempt == attempt && pending.challenge == challenge && now < pending.expires
        });
        let bound = role == "voice"
            && device_id == codec.device()
            && session_id == codec.session_id()
            && bridge_epoch == self.bridge_epoch
            && peer == self.peer;
        if !answers || !bound {
            return Step::Refuse { attempt };
        }
        let (Some(tools), Ok(destination)) = (
            read_tools(tools),
            VoiceDestination::parse(service_id.as_ref(), binding.as_ref()),
        ) else {
            return Step::Refuse { attempt };
        };
        let Ok(local_debug) =
            VoiceDestination::debug_consent(destination.as_ref(), local_debug.as_ref())
        else {
            return Step::Refuse { attempt };
        };
        Step::Admit(Admitted {
            attempt,
            tools,
            destination,
            legacy: pending.and_then(|pending| pending.legacy),
            local_debug,
            payloads: payload_protocol,
        })
    }
}

fn present_value<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

fn read_tools(tools: Option<Value>) -> Option<ToolDefinitions> {
    let Some(tools) = tools else {
        return Some(ToolDefinitions::default());
    };
    if tools.to_string().len() > TOOL_REQUEST_BYTES {
        return None;
    }
    serde_json::from_value(tools).ok()
}

#[cfg(test)]
#[path = "admission_tests.rs"]
mod tests;
