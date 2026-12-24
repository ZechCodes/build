//! The session codec a peer's voice channel seals with.
//!
//! Voice is not a carrier: it never enters `FrameIntake::accept`, never binds a
//! session to a wire and never keeps one alive. All it borrows is the key of
//! the opening it was granted for, and that key stays in here.

use serde_json::Value;

use super::{session_route, FrameIntake, SessionRegistry, SessionSender};
use crate::execution::session::Opening;
use crate::transport::{self, Envelope, FrameFields, OuterFields};

/// One greeted opening of one verified peer, as its voice channel sees it.
pub(crate) struct VoiceCodec {
    session_id: String,
    key: String,
    device: String,
    opening: Opening,
}

impl VoiceCodec {
    /// A codec for a detached opening, for tests of what is said over it.
    #[cfg(test)]
    pub(crate) fn for_test(session_id: &str, key: &str, device: &str) -> Self {
        Self {
            session_id: session_id.to_owned(),
            key: key.to_owned(),
            device: device.to_owned(),
            opening: SessionSender::detached(session_id).opening(),
        }
    }

    pub(crate) fn device(&self) -> &str {
        &self.device
    }

    pub(crate) fn session_id(&self) -> &str {
        &self.session_id
    }

    pub(crate) fn is_live(&self) -> bool {
        self.opening.is_open()
    }

    pub(crate) fn opening(&self) -> &Opening {
        &self.opening
    }

    /// `payload` as the envelope text a voice channel sends, or nothing once
    /// the opening ended.
    pub(crate) fn seal(&self, payload: Value) -> Option<String> {
        self.opening
            .while_open(|| {
                let envelope = transport::encrypt_frame(
                    &self.key,
                    &OuterFields {
                        session_id: self.session_id.clone(),
                        route_to: session_route(&self.session_id),
                    },
                    &FrameFields {
                        frame_type: transport::DATA_FRAME_TYPE.into(),
                        sender: transport::SENDER_DEVICE.into(),
                        payload,
                        message_id: None,
                        created_at: None,
                    },
                    None,
                )
                .ok()?;
                serde_json::to_string(&envelope).ok()
            })
            .flatten()
    }

    /// The payload the client sealed for this opening. Nothing else opens: not
    /// another session's envelope, nor one of the bridge's own reflected back.
    pub(crate) fn open(&self, text: &str) -> Option<Value> {
        if !self.is_live() {
            return None;
        }
        let envelope: Envelope = serde_json::from_str(text).ok()?;
        if envelope.session_id != self.session_id {
            return None;
        }
        let frame = transport::decrypt_envelope(&self.key, &envelope).ok()?;
        let from_client = frame.sender == transport::SENDER_CLIENT
            && frame.frame_type == transport::DATA_FRAME_TYPE;
        from_client.then_some(frame.payload)
    }
}

impl SessionRegistry {
    fn voice_codec(&self, opening: &SessionSender) -> Option<VoiceCodec> {
        let session_id = opening.session_id();
        let sessions = self.sessions.lock().unwrap();
        let open = sessions.get(session_id)?;
        let device = open.verified_device.as_deref()?;
        let greeted_on_a_channel = open.still_open.is(&opening.opening())
            && open.still_open.has_greeted()
            && open.rides_a_channel();
        greeted_on_a_channel.then(|| VoiceCodec {
            session_id: session_id.to_owned(),
            key: open.key.clone(),
            device: device.to_owned(),
            opening: open.still_open.clone(),
        })
    }
}

impl FrameIntake {
    /// The codec for voice on the exact opening `opening` belongs to. A session
    /// id is not enough: the opening must be live, verified as this device's
    /// owner, greeted, and carried by an authenticated DataChannel.
    pub(crate) fn voice_codec(&self, opening: &SessionSender) -> Option<VoiceCodec> {
        self.registry.voice_codec(opening)
    }
}

#[cfg(test)]
#[path = "voice_codec_tests.rs"]
mod tests;
