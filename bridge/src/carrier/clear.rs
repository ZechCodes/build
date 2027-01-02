//! Sessions on a channel whose payloads DTLS alone encrypts.
//!
//! A sealed envelope proves who sent it. A clear frame proves nothing, so it is
//! admitted only through a [`ClearBinding`], and the only way to get one is
//! [`FrameIntake::bind_clear`]: the client proves it holds the session's key,
//! once, over a fresh challenge that names the peer and the channel it is on.
//! Keys never leave this module's parent.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::{
    exceeds_parameter_budget, AdmissionLane, CarrierBinding, CarrierError, CarrierHandle,
    CarrierKind, FrameIntake, OpenSession, OutboundEnvelope, Outbox, PendingDispatch,
    SessionRegistry, SessionSender, Unsent,
};
use crate::execution::session::{DeliveryError, Opening};
use crate::rtc::binding::{
    data_frame_bytes, fresh_token, BindProof, BindingError, ChannelRole, ClearCodec, ClearFrame,
    Transcript,
};
use crate::timing::WaitTimer;
use crate::transport::{self, Envelope, Frame};

/// Why a channel could not be bound. Always fatal to the channel.
#[derive(Debug, thiserror::Error)]
pub(crate) enum BindError {
    #[error("the session is not open on the signed-in device")]
    Session,
    #[error("the channel has closed")]
    ChannelClosed,
    #[error(transparent)]
    Proof(#[from] BindingError),
}

/// The signed-in session a peer was negotiated by: this opening of it, on the
/// device its rendezvous verified.
#[derive(Clone)]
pub(crate) struct SignedInSession {
    session_id: String,
    opening: Opening,
    device: Arc<str>,
}

impl SignedInSession {
    /// Nothing for a session no rendezvous vouched for: it stays sealed.
    pub(crate) fn of(signaling: &SessionSender) -> Option<Self> {
        Some(Self {
            session_id: signaling.session_id().to_owned(),
            opening: signaling.opening(),
            device: signaling.verified_device()?.into(),
        })
    }

    /// Whether `open` may prove itself for `role` on this session's peer: the
    /// app channel is this very opening's, and a terminal channel carries a
    /// session of its own on the same verified device.
    fn admits(&self, role: ChannelRole, open: &OpenSession) -> bool {
        let own = open.still_open.is(&self.opening);
        open.still_open.is_open()
            && open.verified_device.as_deref() == Some(&*self.device)
            && match role {
                ChannelRole::App => own,
                ChannelRole::Term => !own,
            }
    }
}

/// One challenge, waiting for its one answer.
pub(crate) struct PendingBind {
    session_id: String,
    opening: Opening,
    proof: BindProof,
}

impl PendingBind {
    pub(crate) fn session_id(&self) -> &str {
        &self.session_id
    }
}

/// A channel's proven hold on one opening of one session, and the sequence its
/// next frame must carry.
pub(crate) struct ClearBinding {
    session_id: String,
    opening: Opening,
    codec: ClearCodec,
}

impl ClearBinding {
    /// `frame`, if it is exactly the next one of this binding.
    pub(crate) fn next(&mut self, frame: ClearFrame) -> Result<ClearFrame, BindingError> {
        self.codec.admit(frame)
    }
}

impl SessionSender {
    /// A sender for one binding of a clear channel.
    pub(super) fn clear(
        session_id: &str,
        binding_id: Arc<str>,
        out: Outbox,
        opening: Opening,
    ) -> Self {
        let session = session_id.to_owned();
        let output_opening = opening.clone();
        Self::queued(session_id, opening, move |payload, queue, slot| {
            output_opening
                .while_open(|| {
                    let unsent = match queue {
                        Some(queue) => {
                            let bytes = data_frame_bytes(&binding_id, &payload)
                                .map_err(|_| DeliveryError::InvalidPayload)?;
                            Unsent::reserve(queue, bytes)?
                        }
                        None => Unsent::default(),
                    };
                    out.send_reply(
                        OutboundEnvelope::Clear {
                            session_id: session.clone(),
                            binding_id: binding_id.clone(),
                            payload,
                            unsent,
                        },
                        slot,
                    )
                })
                .unwrap_or(Err(DeliveryError::Closed))
        })
    }
}

impl SessionRegistry {
    fn challenge(
        &self,
        session_id: &str,
        peer: &SignedInSession,
        role: ChannelRole,
        transcript: &Transcript,
        carrier: &CarrierHandle,
    ) -> Result<PendingBind, BindError> {
        let sessions = self.sessions.lock().unwrap();
        let open = sessions
            .get(session_id)
            .filter(|open| peer.admits(role, open))
            .ok_or(BindError::Session)?;
        let challenge = fresh_token();
        let pending = PendingBind {
            session_id: session_id.to_owned(),
            opening: open.still_open.clone(),
            proof: BindProof::new(session_id, transcript, role, &challenge)?,
        };
        carrier.control(
            session_id,
            json!({
                "type": "channel_challenge_v1",
                "session_id": session_id,
                "challenge": challenge,
            }),
            None,
        )?;
        Ok(pending)
    }

    /// Check the proof against the session's own key and bind the channel to
    /// it. The acknowledgment is queued under the same lock that makes the
    /// session reachable here, so nothing the session pushes can precede it.
    fn bind_clear(
        &self,
        pending: &PendingBind,
        envelope: &Envelope,
        carrier: &CarrierHandle,
    ) -> Result<ClearBinding, BindError> {
        let mut sessions = self.sessions.lock().unwrap();
        if carrier.released.load(Ordering::SeqCst) {
            return Err(BindError::ChannelClosed);
        }
        let open = sessions
            .get_mut(&pending.session_id)
            .filter(|open| open.still_open.is(&pending.opening) && open.still_open.is_open())
            .ok_or(BindError::Session)?;
        pending.proof.verify(&open.key, envelope, false)?;
        let binding_id: Arc<str> = fresh_token().into();
        let acknowledgment = pending.proof.seal(&open.key, true, Some(&binding_id))?;
        let codec = ClearCodec::new(&binding_id)?;
        carrier.control(
            &pending.session_id,
            json!({
                "type": "channel_bound_v1",
                "session_id": pending.session_id,
                "envelope": acknowledgment,
            }),
            Some(binding_id.clone()),
        )?;
        let replaced = open
            .carriers
            .insert(carrier.id, CarrierBinding::clear(binding_id));
        if let Some(replaced) = replaced {
            replaced.release();
            carrier.wake_large_reads();
        }
        crate::rtc::diagnostic(&pending.session_id, "carrier_bound kind=Channel clear=true");
        Ok(ClearBinding {
            session_id: pending.session_id.clone(),
            opening: pending.opening.clone(),
            codec,
        })
    }

    /// The sender answering one frame of `binding`, while its session is open.
    fn clear_sender(
        &self,
        binding: &ClearBinding,
        carrier: &CarrierHandle,
    ) -> Result<SessionSender, CarrierError> {
        let unknown = || CarrierError::UnknownSession(binding.session_id.clone());
        let sessions = self.sessions.lock().unwrap();
        if carrier.released.load(Ordering::SeqCst) {
            return Err(unknown());
        }
        let open = sessions
            .get(&binding.session_id)
            .filter(|open| open.still_open.is(&binding.opening))
            .ok_or_else(unknown)?;
        let riding = open
            .carriers
            .get(&carrier.id)
            .filter(|riding| riding.clear.as_deref() == Some(binding.codec.binding_id()))
            .ok_or_else(unknown)?;
        let mut sender = open.sender(&binding.session_id, carrier, riding);
        sender.set_request_order(crate::execution::session::next_request_order());
        Ok(sender)
    }
}

impl CarrierBinding {
    fn clear(binding_id: Arc<str>) -> Self {
        Self {
            clear: Some(binding_id),
            ..Self::new(CarrierKind::Channel)
        }
    }
}

impl CarrierHandle {
    /// Open one DataChannel wire that carries clear frames once it is bound.
    pub(crate) fn open_clear_channel() -> (Self, mpsc::UnboundedReceiver<OutboundEnvelope>) {
        let (mut carrier, envelopes) = Self::open_as(CarrierKind::Channel);
        carrier.clear = true;
        (carrier, envelopes)
    }

    fn control(
        &self,
        session_id: &str,
        message: Value,
        binds: Option<Arc<str>>,
    ) -> Result<(), BindError> {
        self.out
            .send(OutboundEnvelope::Control {
                session_id: session_id.to_owned(),
                message,
                binds,
                unsent: Unsent::default(),
            })
            .map_err(|_| BindError::ChannelClosed)
    }
}

impl FrameIntake {
    /// Ask the peer's own app session to prove itself on its app channel.
    pub(crate) fn challenge_app(
        &self,
        peer: &SignedInSession,
        transcript: &Transcript,
        carrier: &CarrierHandle,
    ) -> Result<PendingBind, BindError> {
        self.registry.challenge(
            &peer.session_id,
            peer,
            ChannelRole::App,
            transcript,
            carrier,
        )
    }

    /// Ask the terminal session a client named to prove itself.
    pub(crate) fn challenge_term(
        &self,
        session_id: &str,
        peer: &SignedInSession,
        transcript: &Transcript,
        carrier: &CarrierHandle,
    ) -> Result<PendingBind, BindError> {
        self.registry
            .challenge(session_id, peer, ChannelRole::Term, transcript, carrier)
    }

    /// Spend `pending` on the one proof that answers it. A channel carries one
    /// session, so the one it was bound to before lets go of it.
    pub(crate) fn bind_clear(
        &self,
        pending: PendingBind,
        envelope: &Envelope,
        previous: Option<&ClearBinding>,
        carrier: &CarrierHandle,
    ) -> Result<ClearBinding, BindError> {
        let bound = self.registry.bind_clear(&pending, envelope, carrier)?;
        if let Some(left) = previous.filter(|left| left.session_id != bound.session_id) {
            self.close_ended(self.registry.release_session(&left.session_id, carrier));
        }
        Ok(bound)
    }

    pub(crate) async fn accept_clear_resource(
        &self,
        binding: &ClearBinding,
        payload: Value,
        carrier: &CarrierHandle,
    ) -> Result<(), CarrierError> {
        let arrived = WaitTimer::start();
        let sender = self.registry.clear_sender(binding, carrier)?;
        let execution = self.execution();
        if let Some(read) = crate::api::v2::rtc::prepare(&execution, sender, payload, arrived) {
            if carrier.is_app() {
                self.admit(carrier, AdmissionLane::Sql, PendingDispatch::Resource(read));
            } else {
                read.submit(&execution).await;
            }
        }
        Ok(())
    }

    /// One frame [`ClearBinding::next`] took. `text` is the JSON it was read
    /// from. A frame whose session has ended is refused and the carrier
    /// carries on, as with a sealed one.
    pub(crate) async fn accept_clear(
        &self,
        binding: &ClearBinding,
        frame: ClearFrame,
        text: &str,
        carrier: &CarrierHandle,
        app: bool,
    ) -> Result<(), CarrierError> {
        let arrived = WaitTimer::start();
        let sender = self
            .registry
            .clear_sender(binding, carrier)?
            .for_clear_app(app);
        let frame = Frame {
            session_id: binding.session_id.clone(),
            message_id: String::new(),
            frame_type: frame.frame_type,
            sender: transport::SENDER_CLIENT.into(),
            created_at: String::new(),
            payload: frame.payload,
        };
        let oversized = exceeds_parameter_budget(&frame, text.as_bytes());
        self.accept_admitted(frame, sender, oversized, carrier, arrived)
            .await
    }
}

#[cfg(test)]
impl SessionSender {
    /// [`observable`](Self::observable) on a clear channel. What comes third is
    /// its binding.
    pub(crate) fn observable_clear(session_id: &str) -> super::testing::Wire {
        let (out, pushes) = mpsc::unbounded_channel();
        let binding_id = fresh_token();
        let sender = Self::clear(
            session_id,
            binding_id.as_str().into(),
            Outbox::new(out),
            Opening::new(),
        );
        (sender, pushes, binding_id)
    }
}

#[cfg(test)]
impl FrameIntake {
    /// The sender a handler would be given for `session_id`.
    pub(crate) fn sender_of(&self, session_id: &str) -> SessionSender {
        let sessions = self.registry.sessions.lock().unwrap();
        let open = &sessions[session_id];
        let riding = open.carriers.values().next().expect("something carries it");
        open.sender(session_id, &CarrierHandle::open().0, riding)
    }
}
