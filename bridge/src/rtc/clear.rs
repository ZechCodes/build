//! The peer side of `dtls-json-v1`: app and terminal channels whose payloads
//! DTLS alone encrypts.
//!
//! What a sealed envelope used to prove on every message is proven once per
//! channel instead. [`ClearPeer`] is what the sealed signaling agreed: which
//! signed-in session negotiated this peer, and the transcript of that exchange,
//! DTLS fingerprints included. [`ClearChannel`] reads one channel, and nothing
//! on it reaches the intake before its session has answered a fresh challenge
//! over that transcript. Everything that goes wrong here closes the channel;
//! nothing falls back to another codec.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::time::Instant;

use super::binding::{
    fingerprint, fresh_token, BindingError, ChannelRole, ClearCodec, ClearFrame, ControlTag,
    OfferBinding, Transcript, CLEAR_PROTOCOL, MAX_CONTROL_BYTES,
};
use super::{chunk, ChannelReader, RidingChannel, RtcError};
use crate::carrier::clear::{ClearBinding, PendingBind, SignedInSession};
use crate::carrier::{self, OutboundEnvelope, SessionSender};
use crate::transport::Envelope;

/// How long a challenge waits for its proof. The client gives up at the same
/// moment, so neither end holds an unproven channel open.
const BIND_TIMEOUT: Duration = Duration::from_secs(10);

/// A peer whose channels carry clear frames. Fixed by its first offer: an ICE
/// restart continues it or is refused.
pub(super) struct ClearPeer {
    session: SignedInSession,
    peer_nonce: String,
    peer_token: String,
    negotiation: AtomicU64,
    /// The first exchange, which every proof on this peer names. Set before the
    /// answer is applied, so before any channel can open.
    transcript: OnceLock<Transcript>,
    app_bound: AtomicBool,
}

impl ClearPeer {
    /// The peer a first offer asks for, or nothing for a session that no
    /// rendezvous vouched for.
    pub(super) fn first(offer: &OfferBinding, signaling: &SessionSender) -> Option<Self> {
        Some(Self {
            session: SignedInSession::of(signaling)?,
            peer_nonce: offer.peer_nonce.clone(),
            peer_token: fresh_token(),
            negotiation: AtomicU64::new(offer.negotiation),
            transcript: OnceLock::new(),
            app_bound: AtomicBool::new(false),
        })
    }

    /// Whether `offer` restarts ICE on this very peer: same nonce, same token,
    /// same client certificate, and newer than what it restarts.
    pub(super) fn continued_by(&self, offer: &OfferBinding, offer_sdp: &str) -> bool {
        self.peer_nonce == offer.peer_nonce
            && offer.peer_token.as_ref() == Some(&self.peer_token)
            && offer.negotiation > self.negotiation.load(Ordering::SeqCst)
            && self.transcript.get().is_some_and(|first| {
                fingerprint(offer_sdp).is_ok_and(|offered| offered == first.offer_fingerprint)
            })
    }

    /// Record the exchange `answer_sdp` completes and say it back to the
    /// client. Both certificates must be the ones this peer began with.
    pub(super) fn answered(
        &self,
        offer: &OfferBinding,
        offer_sdp: &str,
        answer_sdp: &str,
    ) -> Result<AnswerBinding, RtcError> {
        let transcript = Transcript::new(offer_sdp, answer_sdp, &self.peer_nonce, &self.peer_token)
            .map_err(refused)?;
        let first = self.transcript.get_or_init(|| transcript.clone());
        if first.offer_fingerprint != transcript.offer_fingerprint
            || first.answer_fingerprint != transcript.answer_fingerprint
        {
            return Err(RtcError::Refused("the peer's certificate changed".into()));
        }
        Ok(AnswerBinding {
            negotiation: offer.negotiation,
            transcript,
        })
    }

    pub(super) fn begin(&self, negotiation: u64) {
        self.negotiation.store(negotiation, Ordering::SeqCst);
    }

    /// Whether a later control is about this peer's current negotiation.
    pub(super) fn is_current(&self, tag: Option<&ControlTag>) -> bool {
        tag.is_some_and(|tag| {
            tag.peer_token == self.peer_token
                && tag.negotiation == self.negotiation.load(Ordering::SeqCst)
        })
    }

    /// A client that gave up before it accepted an answer knows no token. Once
    /// its app channel is bound it does, and a close must say so.
    pub(super) fn may_close(&self, tag: Option<&ControlTag>) -> bool {
        match tag {
            Some(_) => self.is_current(tag),
            None => !self.app_bound.load(Ordering::SeqCst),
        }
    }

    /// Name this peer and negotiation on a candidate pushed to the client.
    pub(super) fn tag(&self) -> ControlTag {
        ControlTag {
            peer_token: self.peer_token.clone(),
            negotiation: self.negotiation.load(Ordering::SeqCst),
        }
    }
}

/// What the client must see in the answer before it will send a clear frame.
#[derive(Debug)]
pub struct AnswerBinding {
    negotiation: u64,
    transcript: Transcript,
}

/// The answer to an offer, and what it agreed about payloads.
#[derive(Debug)]
pub struct Answer {
    pub sdp: String,
    pub binding: Option<AnswerBinding>,
}

impl Answer {
    pub fn sealed(sdp: String) -> Self {
        Self { sdp, binding: None }
    }

    /// The `rtc.offer` reply. A sealed one is what it has always been.
    pub fn into_reply(self) -> Value {
        let Some(AnswerBinding {
            negotiation,
            transcript,
        }) = self.binding
        else {
            return json!({ "sdp": self.sdp });
        };
        json!({
            "sdp": self.sdp,
            "payload_protocol": CLEAR_PROTOCOL,
            "negotiation": negotiation,
            "peer_nonce": transcript.peer_nonce,
            "peer_token": transcript.peer_token,
            "offer_hash": transcript.offer_hash,
            "answer_hash": transcript.answer_hash,
            "offer_fingerprint": transcript.offer_fingerprint,
            "answer_fingerprint": transcript.answer_fingerprint,
        })
    }
}

pub(super) fn refused(error: BindingError) -> RtcError {
    RtcError::Refused(error.to_string())
}

/// The bind controls a client sends. No session key, and nothing else in them.
#[derive(Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
enum ClientControl {
    #[serde(rename = "channel_bind_begin_v1")]
    Begin {
        session_id: String,
        peer_token: String,
    },
    #[serde(rename = "channel_bind_v1")]
    Bind {
        session_id: String,
        envelope: Envelope,
    },
}

/// A challenge on the wire and when it stops counting.
struct Challenge {
    bind: PendingBind,
    expires: Instant,
}

/// One clear channel's inbound half. A terminal channel keeps its binding while
/// a replacement proves itself.
pub(super) struct ClearChannel {
    riding: RidingChannel,
    peer: Arc<ClearPeer>,
    role: ChannelRole,
    bound: Option<ClearBinding>,
    challenged: Option<Challenge>,
    resource_v2: bool,
}

impl ClearChannel {
    pub(super) fn new(riding: RidingChannel, peer: Arc<ClearPeer>, role: ChannelRole) -> Self {
        Self {
            riding,
            peer,
            role,
            bound: None,
            challenged: None,
            resource_v2: false,
        }
    }

    fn transcript(&self) -> Result<&Transcript, &'static str> {
        self.peer.transcript.get().ok_or("bind_before_answer")
    }

    fn await_proof(&mut self, bind: PendingBind) {
        self.challenged = Some(Challenge {
            bind,
            expires: Instant::now() + BIND_TIMEOUT,
        });
    }

    fn begin(&mut self, session_id: &str, peer_token: &str) -> Result<(), &'static str> {
        if self.role != ChannelRole::Term || peer_token != self.peer.peer_token {
            return Err("bind_begin_refused");
        }
        let bind = self
            .riding
            .intake
            .challenge_term(
                session_id,
                &self.peer.session,
                self.transcript()?,
                &self.riding.carrier,
            )
            .map_err(|_| "bind_begin_refused")?;
        self.await_proof(bind);
        Ok(())
    }

    fn bind(&mut self, session_id: &str, envelope: &Envelope) -> Result<(), &'static str> {
        let pending = self
            .challenged
            .take()
            .filter(|challenge| challenge.expires > Instant::now())
            .map(|challenge| challenge.bind)
            .filter(|bind| bind.session_id() == session_id)
            .ok_or("bind_unexpected")?;
        let bound = self
            .riding
            .intake
            .bind_clear(pending, envelope, self.bound.as_ref(), &self.riding.carrier)
            .map_err(|_| "bind_refused")?;
        self.bound = Some(bound);
        self.resource_v2 = false;
        if self.role == ChannelRole::App {
            self.peer.app_bound.store(true, Ordering::SeqCst);
        }
        Ok(())
    }

    fn control(&mut self, text: &str) -> Result<(), &'static str> {
        if text.len() > MAX_CONTROL_BYTES {
            return Err("control_oversized");
        }
        match serde_json::from_str(text).map_err(|_| "message_invalid")? {
            ClientControl::Begin {
                session_id,
                peer_token,
            } => self.begin(&session_id, &peer_token),
            ClientControl::Bind {
                session_id,
                envelope,
            } => self.bind(&session_id, &envelope),
        }
    }

    async fn frame(&mut self, frame: ClearFrame, text: &str) -> Result<(), &'static str> {
        let binding = self.bound.as_mut().ok_or("payload_before_bind")?;
        let frame = binding.next(frame).map_err(|_| "payload_out_of_order")?;
        let closes = frame.frame_type == crate::transport::CLOSE_FRAME_TYPE;
        if !closes && frame.payload["type"] == crate::api::v2::REQUEST_FRAMING_CAPABILITY {
            if !self.resource_v2 {
                return Err("resource_protocol_not_negotiated");
            }
            return self
                .riding
                .intake
                .accept_clear_resource(binding, frame.payload, &self.riding.carrier)
                .await
                .map_err(|_| "resource_binding_ended");
        }
        let greeting = frame.payload["method"] == "session.hello";
        let app = self.role == ChannelRole::App;
        let offers = app
            && greeting
            && frame.payload["params"]["resource_protocol"]
                == crate::api::v2::REQUEST_FRAMING_CAPABILITY
            && self.riding.intake.execution().offers_v2();
        let accepted = self
            .riding
            .intake
            .accept_clear(binding, frame, text, &self.riding.carrier, app)
            .await;
        if let Err(refused) = accepted {
            carrier::drop_frame_error(&refused);
        } else if greeting {
            self.resource_v2 = offers;
        }
        if closes {
            self.bound = None;
        }
        Ok(())
    }
}

#[async_trait]
impl ChannelReader for ClearChannel {
    /// The app channel's session is the one that negotiated, so it is asked at
    /// once. A terminal's is named by the client when it opens one.
    fn opened(&mut self) -> Result<(), &'static str> {
        if self.role != ChannelRole::App {
            return Ok(());
        }
        let bind = self
            .riding
            .intake
            .challenge_app(&self.peer.session, self.transcript()?, &self.riding.carrier)
            .map_err(|_| "challenge_refused")?;
        self.await_proof(bind);
        Ok(())
    }

    async fn accept(
        &mut self,
        reassembler: &mut chunk::Reassembler,
        message: &[u8],
    ) -> Result<(), &'static str> {
        let text = std::str::from_utf8(message).map_err(|_| "message_invalid")?;
        let Some(text) = reassembler.accept(text).map_err(|_| "reassembly_failed")? else {
            return Ok(());
        };
        match serde_json::from_str::<ClearFrame>(&text) {
            Ok(frame) => self.frame(frame, &text).await,
            Err(_) => self.control(&text),
        }
    }

    fn deadline(&self) -> Option<Instant> {
        self.challenged.as_ref().map(|challenge| challenge.expires)
    }
}

/// How a channel's writer turns what is bound for it into text.
pub(super) enum ChannelText {
    Sealed,
    /// The binding every payload now belongs to, once there is one.
    Clear(Option<ClearCodec>),
}

impl ChannelText {
    pub(super) fn of(clear: bool) -> Self {
        if clear {
            Self::Clear(None)
        } else {
            Self::Sealed
        }
    }

    /// Nothing for what this channel does not carry: a sealed envelope on a
    /// clear channel, the reverse, or a payload whose binding was replaced.
    pub(super) fn write(&mut self, outbound: OutboundEnvelope) -> Option<String> {
        match (self, outbound) {
            (Self::Sealed, OutboundEnvelope::Frame(envelope)) => {
                serde_json::to_string(&envelope).ok()
            }
            (
                Self::Sealed,
                OutboundEnvelope::SessionAccept {
                    session_id,
                    envelope,
                    ..
                },
            ) => Some(carrier::session_accept_message(&session_id, &envelope).to_string()),
            (
                Self::Clear(codec),
                OutboundEnvelope::Clear {
                    binding_id,
                    payload,
                    ..
                },
            ) => codec
                .as_mut()
                .filter(|codec| codec.binding_id() == &*binding_id)?
                .encode_text(crate::transport::DATA_FRAME_TYPE, payload)
                .ok(),
            (Self::Clear(codec), OutboundEnvelope::Control { message, binds, .. }) => {
                if let Some(binding_id) = binds {
                    *codec = ClearCodec::new(&binding_id).ok();
                }
                Some(message.to_string())
            }
            _ => None,
        }
    }
}
