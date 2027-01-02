//! The peer connection, as everything above it sees one: one answerer per E2EE
//! session, handed the browser's offer and its candidates, trickling its own
//! back.
//!
//! Signaling rides the rendezvous carrier, and is the only thing that may
//! (strict P2P transport spec, rule 1): `rtc.offer`, `rtc.ice` and `rtc.close`
//! ride the carrier the client sent them on and the bridge's candidates go back
//! over that same carrier — never over the channels they negotiate, which do
//! not exist yet when they are needed. Which wire that carrier is, is not this
//! module's business: today it is the relay socket, and a future direct-network
//! rendezvous is the same path (`carrier.rs`, rule 7).
//!
//! Everything else the client asks for rides the channels this module
//! negotiates. A client whose channels never open has no data path at all —
//! there is no relay to stay on — so it fails closed and blocks that device.
//!
//! How a peer built here reaches a browser is one value, [`IcePolicy`]
//! (`policy.rs`, spec rule 8): mDNS resolution, the interfaces it gathers on,
//! how long a TURN pair waits before it may be accepted, and whether TURN is
//! allowed at all. It is resolved once at startup and read here; nothing in
//! this module decides any of it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use webrtc::data_channel::{
    DataChannel, DataChannelEvent, RTCDataChannelInit, RTCDataChannelState,
};
use webrtc::peer_connection::{
    HostCandidateSweepEvent, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler,
    RTCConfiguration, RTCConfigurationBuilder, RTCIceCandidateInit, RTCIceConnectionState,
    RTCIceGatheringState, RTCIceServer, RTCPeerConnectionIceEvent, RTCPeerConnectionState,
    RTCSessionDescription, RTCSignalingState, RTCStatsReport, RTCStatsReportEntry, StatsSelector,
};

use rtc::ice::mdns::MulticastDnsMode;
use rtc::peer_connection::transport::RTCIceTransportState;

use crate::api::v1::voice_services::ListParams;
use crate::api::ApiError;
use crate::carrier::{self, CarrierHandle, FrameIntake, Opening, OutboundEnvelope, SessionSender};
use crate::device_authority::{DeviceAuthority, HeldPeer, Watching};
use crate::transport_ledger::{TransportEvent, TransportLedger, TransportPath};
use crate::voice::VoiceService;
use binding::{ChannelRole, ControlTag, OfferBinding};
pub use clear::Answer;
use clear::{ChannelText, ClearChannel, ClearPeer};
use voice::{PeerVoice, VoiceChannel};

/// Content-free lifecycle events share a wall clock with browser diagnostics.
/// Debug formatting escapes session ids so a wire value cannot forge log lines.
pub(crate) fn diagnostic(session_id: &str, event: &str) {
    let timestamp = time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000;
    eprintln!("rtc: timestamp_ms={timestamp} session={session_id:?} {event}");
}

pub(crate) fn diagnostic_debug(session_id: &str, event: &str) {
    log::debug!(target: "build_bridge::rtc", "session={session_id:?} {event}");
}

mod assets;
#[cfg(test)]
mod backpressure_tests;
pub mod binding;
mod checks;
pub(crate) mod chunk;
mod clear;
#[cfg(test)]
pub(crate) mod clear_tests;
pub(crate) mod client_hint;
pub mod early_ice;
mod mdns;
mod pair_diagnostics;
mod policy;
mod remote;
#[cfg(test)]
pub(crate) mod secret_management_tests;
#[cfg(test)]
mod superseded_tests;
mod sweep;
#[cfg(test)]
mod sweep_integration_tests;
#[cfg(test)]
mod unauthorized_tests;
pub(crate) mod voice;

pub use policy::{IceMode, IcePolicy, ICE_INTERFACES_ENV, ICE_POLICY_ENV, ICE_RELAY_MIN_WAIT_ENV};

#[cfg(any(test, feature = "testing"))]
pub mod testing;

/// What a peer connection could not do. Fatal to the client's data path, not
/// to the session: a refused offer leaves the session alive on its rendezvous
/// with nothing carrying for it, which is the case rule 3 has the browser
/// block that device on.
#[derive(Debug, thiserror::Error)]
pub enum RtcError {
    #[error("no peer connection for session {0}")]
    NoPeer(String),
    #[error("this bridge has no peer transport")]
    Unavailable,
    #[error("the peer connection refused the offer: {0}")]
    Refused(String),
    #[error("session {0} has ended")]
    Ended(String),
    /// The offer rode a failed peer that was closed in favour of a newer one.
    #[error("the peer of session {0} was closed as superseded")]
    Retired(String),
    /// The peer was closed while the offer waited on it: whatever ended the
    /// connection ends the offer too.
    #[error("the connection of session {0} was closed before this offer was answered")]
    Closed(String),
    /// The api refused this device, or has not vouched for it in too long
    /// (`crate::device_authority`).
    #[error("Build hasn't confirmed that this device is still allowed to connect")]
    Unauthorized,
}

/// What a peer calls when its ICE fails.
pub type IceFailedHook = Arc<dyn Fn() + Send + Sync>;

/// One live peer connection — one per E2EE session, always the answerer.
#[async_trait]
pub trait SessionPeer: Send + Sync {
    fn bind_client_hint(&self, _hint: Option<uuid::Uuid>) {}

    /// Whether ICE has failed with no restart begun since: the peer carries
    /// nothing until its client offers again.
    fn ice_failed(&self) -> bool {
        false
    }

    /// Run `hook` whenever ICE fails from here on.
    fn on_ice_failed(&self, _hook: IceFailedHook) {}

    /// Close this peer if its ICE is still failed, decided where an offer
    /// would wait: an offer answered first may have restarted ICE. Runs
    /// `unregister` before closing, and every later answer is refused with
    /// [`RtcError::Retired`].
    async fn close_if_ice_failed(&self, _unregister: Box<dyn FnOnce() + Send>) -> bool {
        false
    }

    /// Answer the browser's offer.
    ///
    /// The ICE servers ride with every offer and nothing else carries them: the
    /// first call configures the peer, a later one reconfigures it and restarts
    /// ICE, which is how fresh TURN credentials arrive.
    ///
    /// `signaling` is the caller's own sender, passed with every offer and never
    /// owned from construction — it is the carrier the offer arrived on, so a
    /// candidate trickled back goes to the relay socket generation that is live
    /// now rather than the one that was live when the peer was built.
    async fn answer(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
    ) -> Result<String, RtcError>;

    /// [`answer`](Self::answer) an offer that asked to drop the payload layer.
    /// A peer that cannot answers sealed, which every client still takes.
    async fn answer_bound(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
        _offer: Option<OfferBinding>,
    ) -> Result<Answer, RtcError> {
        self.answer(offer_sdp, ice_servers, signaling)
            .await
            .map(Answer::sealed)
    }

    /// Whether a candidate tagged `tag` belongs to this peer's current
    /// negotiation. Only a clear peer's controls are tagged.
    fn takes_candidate(&self, _tag: Option<&ControlTag>) -> bool {
        true
    }

    /// Whether a close tagged `tag` may take this peer down.
    fn takes_close(&self, _tag: Option<&ControlTag>) -> bool {
        true
    }

    async fn add_remote_candidate(&self, candidate: Value) -> Result<(), RtcError>;

    /// Advertise voice only on this peer's own authenticated app channel.
    fn advertise_voice(&self, _sender: &SessionSender, _greeting: &mut Value) {}
    fn advertise_assets(&self, _sender: &SessionSender, _greeting: &mut Value) {}

    /// The registry this peer offered to the caller, if it has greeted.
    fn voice_registry(&self, _sender: &SessionSender) -> Option<Arc<VoiceService>> {
        None
    }

    /// Withdraw all channels as soon as this peer loses its registry entry, before
    /// any asynchronous connection cleanup.
    fn retire_features(&self) {}

    /// Tear this peer connection down for good: every later answer is refused
    /// with [`RtcError::Closed`], so an offer already waiting on this peer
    /// cannot rebuild it out of its registry's sight. Nothing to report: the
    /// session keeps working over the relay either way.
    async fn close(&self);
}

/// The only place a peer implementation is chosen and built.
pub trait SessionPeerFactory: Send + Sync {
    fn open(&self, session_id: &str) -> Result<Arc<dyn SessionPeer>, RtcError>;

    fn open_for_client(
        &self,
        session_id: &str,
        _client_hint: Option<uuid::Uuid>,
    ) -> Result<Arc<dyn SessionPeer>, RtcError> {
        self.open(session_id)
    }
}

/// A session's peer, the opening of the session it was registered for, and the
/// record that keeps the heartbeat asking while it is registered.
type RegisteredPeer = (Opening, Arc<dyn SessionPeer>, HeldPeer);

#[derive(Default)]
struct Registry {
    live: HashMap<String, RegisteredPeer>,
    // Issuer handles identify one sign-in and never become active again.
    refused: std::collections::HashSet<uuid::Uuid>,
}

impl Registry {
    fn refused(&self, opening: &Opening) -> bool {
        opening
            .rtc_session()
            .is_some_and(|id| self.refused.contains(&id))
    }
}

/// Which peer connection each E2EE session has, and when it stops being its.
///
/// **Boundary** the whole lifecycle behind three verbs the signaling arms call
/// and one a session end calls: a session's first offer opens its peer, every
/// later offer reconfigures that same one, and a peer stops being the
/// session's exactly once. **Hides** the map and its lock, the factory, the
/// open-once race, and that a peer's work is async at all — a handler runs on
/// a blocking thread and gets its answer back before it replies.
pub struct SessionPeers {
    factory: Arc<dyn SessionPeerFactory>,
    /// Each session's peer, and the opening of that session it belongs to.
    /// The opening is the fence: a session id is opened, ended and opened
    /// again, and a close or a candidate from an opening that has ended must
    /// not act on the peer the id's next opening negotiated.
    peers: Mutex<Registry>,
    /// The runtime every peer's work is driven on: the daemon's liveness
    /// runtime (`crate::liveness`), so a peer's channels and its close never
    /// share a worker with a task that takes the app lock. `None` drives on
    /// whatever runtime the caller is in — the tests, which have one runtime.
    driver: Option<tokio::runtime::Handle>,
    /// Whether this device may carry connections at all. Read under the map's
    /// lock wherever an offer gets a peer, and the map is emptied under that
    /// lock once it is withdrawn, so no offer slips between the two.
    authority: DeviceAuthority,
    /// The hook every peer's ICE failure runs through holds this, never the
    /// map itself, so a peer cannot keep its registry alive.
    me: Weak<SessionPeers>,
}

/// What the map decided about a peer an offer just built.
enum Registered {
    /// The offer's opening already has a peer: ride it, close the new one.
    Riding(Arc<dyn SessionPeer>),
    /// The offer's opening has ended, or the id is open again under another
    /// opening whose peer is not this offer's to replace: close the new one.
    Ended,
    /// This device's authority was withdrawn meanwhile: close the new one.
    Unauthorized,
    /// The new peer is the session's, and this is the peer the opening it
    /// displaced (an ended one) had left behind, if any.
    Opened(Option<Arc<dyn SessionPeer>>),
}

impl SessionPeers {
    pub fn with_factory(factory: Arc<dyn SessionPeerFactory>) -> Arc<Self> {
        Self::built(factory, None, DeviceAuthority::default())
    }

    /// Run peer work and sign-in checks on the liveness driver.
    /// Device refusal ends every peer. Silence ends only legacy peers.
    pub fn with_authority(
        factory: Arc<dyn SessionPeerFactory>,
        driver: tokio::runtime::Handle,
        authority: DeviceAuthority,
    ) -> Arc<Self> {
        let peers = Self::built(factory, Some(driver.clone()), authority.clone());
        let held = Arc::downgrade(&peers);
        driver.spawn(async move {
            let end = || match held.upgrade() {
                Some(peers) => {
                    peers.close_matching(None);
                    Watching::On
                }
                None => Watching::Done,
            };
            authority.on_withdrawal(end).await;
        });
        peers
    }

    fn built(
        factory: Arc<dyn SessionPeerFactory>,
        driver: Option<tokio::runtime::Handle>,
        authority: DeviceAuthority,
    ) -> Arc<Self> {
        Arc::new_cyclic(|me| SessionPeers {
            factory,
            peers: Mutex::default(),
            driver,
            authority,
            me: me.clone(),
        })
    }

    /// Finish one peer-connection call where a frame handler can wait for it.
    /// Handlers run on the runtime's blocking pool (`carrier::dispatch`), so
    /// the peer's async work is finished here rather than outliving the reply
    /// the client is waiting for — the one place that happens. Driven on the
    /// liveness runtime when there is one: everything the future spawns (the
    /// peer's driver, its channels' pumps) lands there.
    fn awaited<T>(&self, work: impl std::future::Future<Output = T>) -> T {
        match &self.driver {
            Some(driver) => crate::timing::driving_runtime(|| driver.block_on(work)),
            None => {
                crate::timing::driving_runtime(|| tokio::runtime::Handle::current().block_on(work))
            }
        }
    }

    /// Run `work` on the peers' runtime without waiting for it.
    fn spawn_off<F>(&self, work: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        match &self.driver {
            Some(driver) => {
                driver.spawn(work);
            }
            None => {
                tokio::spawn(work);
            }
        }
    }

    /// Answer this session's offer, opening its peer if this is the first one.
    ///
    /// The session is the sender's: an offer from an opening that has ended is
    /// refused, not answered by opening a peer nobody will ever close. A first
    /// offer the peer cannot answer leaves the session with no peer, so the
    /// browser's retry builds a fresh one rather than reaching the half-open
    /// peer that just failed; a failed ICE restart keeps the peer that is
    /// already carrying.
    pub fn offer(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
    ) -> Result<String, RtcError> {
        self.offer_with_client(offer_sdp, ice_servers, signaling, None, None)
            .map(|answer| answer.sdp)
    }

    /// [`offer`](Self::offer) with what the client said about itself and its
    /// payloads. An opening that has negotiated clear payloads never negotiates
    /// sealed ones again, and begins each negotiation once: an offer that was
    /// stripped or replayed is refused here, before it reaches a peer.
    pub fn offer_with_client(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
        client_hint: Option<uuid::Uuid>,
        binding: Option<OfferBinding>,
    ) -> Result<Answer, RtcError> {
        let binding = claimed(binding, &signaling)?;
        // A peer closed as superseded while this offer rode it has already
        // left the map, so answering again builds a fresh registered peer.
        match self.answer_once(
            offer_sdp,
            ice_servers,
            signaling.clone(),
            client_hint,
            binding.clone(),
        ) {
            Err(RtcError::Retired(_)) => {
                self.answer_once(offer_sdp, ice_servers, signaling, client_hint, binding)
            }
            answered => answered,
        }
    }

    fn answer_once(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
        client_hint: Option<uuid::Uuid>,
        binding: Option<OfferBinding>,
    ) -> Result<Answer, RtcError> {
        let session_id = signaling.session_id().to_string();
        let opening = signaling.opening();
        if !opening.is_open() {
            return Err(RtcError::Ended(session_id));
        }
        let client_hint = opening.bind_client_hint(client_hint);
        self.replace_abandoned(&session_id, &opening, binding.as_ref());
        let (peer, opened_by_this_offer) =
            self.riding_or_opened(&session_id, &opening, client_hint)?;
        peer.bind_client_hint(client_hint);
        // A first offer is a newer session, and a later one may bind the hint.
        // The peer this offer answers through is not this offer's to close.
        self.close_superseded(Some(&session_id));
        match self.awaited(peer.answer_bound(offer_sdp, ice_servers, signaling, binding)) {
            Ok(answer) => Ok(answer),
            // That peer is gone already, and one the session has by now is a
            // later offer's.
            Err(gone @ (RtcError::Retired(_) | RtcError::Closed(_))) => Err(gone),
            Err(refused) => {
                if opened_by_this_offer {
                    if let Some(unusable) = self.take(&session_id, &opening) {
                        self.awaited(unusable.close());
                    }
                }
                Err(refused)
            }
        }
    }

    /// A clear offer that names no peer is a client starting over with a new
    /// one: its certificate and nonce are new, so the peer it left behind could
    /// only refuse it.
    fn replace_abandoned(
        &self,
        session_id: &str,
        opening: &Opening,
        binding: Option<&OfferBinding>,
    ) {
        let starts_over = binding.is_some_and(|offer| {
            offer.peer_token.is_none() && opening.is_latest_negotiation(offer.negotiation)
        });
        if !starts_over {
            return;
        }
        if let Some(abandoned) = self.take(session_id, opening) {
            diagnostic(session_id, "abandoned_peer_closed");
            self.awaited(abandoned.close());
        }
    }

    /// Trickle one of the browser's candidates to the peer this session is
    /// negotiating over. A candidate for a session that never offered, or
    /// from an opening whose peer this is not, is refused rather than
    /// answered by opening a peer nobody negotiated.
    pub fn candidate(&self, signaling: &SessionSender, candidate: Value) -> Result<(), RtcError> {
        self.tagged_candidate(signaling, candidate, None)
    }

    /// [`candidate`](Self::candidate), for the negotiation `tag` names.
    pub fn tagged_candidate(
        &self,
        signaling: &SessionSender,
        candidate: Value,
        tag: Option<&ControlTag>,
    ) -> Result<(), RtcError> {
        let peer = self.peer_of(signaling)?;
        if !peer.takes_candidate(tag) {
            return Err(stale_control());
        }
        self.awaited(peer.add_remote_candidate(candidate))
    }

    /// The browser gave up on the peer carrier: tear this session's peer down
    /// and leave the session working over the relay. Only the peer of the
    /// sender's own opening: a close that ran late, after the id was opened
    /// again, must not take the new opening's peer with it.
    pub fn close(&self, signaling: &SessionSender) -> Result<(), RtcError> {
        self.tagged_close(signaling, None)
    }

    /// [`close`](Self::close) the peer `tag` names: a close that ran late never
    /// takes the peer a later negotiation opened.
    pub fn tagged_close(
        &self,
        signaling: &SessionSender,
        tag: Option<&ControlTag>,
    ) -> Result<(), RtcError> {
        let session_id = signaling.session_id();
        diagnostic(session_id, "close_requested");
        let opening = signaling.opening();
        if !opening.is_open() {
            return Err(RtcError::Ended(session_id.to_string()));
        }
        let peer = self
            .take_if(session_id, &opening, |peer| peer.takes_close(tag))?
            .ok_or_else(|| RtcError::NoPeer(session_id.to_string()))?;
        self.awaited(peer.close());
        Ok(())
    }

    /// The session ended, so its peer does: an ICE negotiation belongs to the
    /// session that offered it. Only a peer whose opening has ended goes —
    /// the id may be open again already, with a peer of that opening's own.
    /// The teardown is spawned, because this runs where the app releases
    /// everything else the session held and nothing there waits on a socket.
    pub fn end_session(&self, session_id: &str) {
        let ended = {
            let peers = &mut self.peers.lock().unwrap().live;
            match peers.get(session_id) {
                Some((opening, ..)) if !opening.is_open() => {
                    peers.remove(session_id).map(|(_, peer, _)| peer)
                }
                _ => None,
            }
        };
        if let Some(peer) = ended {
            diagnostic(session_id, "session_ended_closing_peer");
            self.spawn_off(async move { peer.close().await });
        }
    }

    /// Invalidate the matching sign-ins before asynchronous teardown. A
    /// queued restart cannot bring a refused opening back into the map.
    fn close_matching(&self, refused: Option<uuid::Uuid>) {
        let removed: Vec<_> = {
            let mut registry = self.peers.lock().unwrap();
            if let Some(id) = refused {
                // Include openings that are still inside the peer factory.
                registry.refused.insert(id);
            }
            registry
                .live
                .extract_if(|_, (opening, peer, _)| {
                    let withdraw = match refused {
                        Some(id) => opening.rtc_session() == Some(id),
                        None => self.authority.withdrawn_for(opening.renewable_turn()),
                    };
                    if !withdraw {
                        return false;
                    }
                    peer.retire_features();
                    if opening.renewable_turn() {
                        opening.invalidate();
                    }
                    true
                })
                .collect()
        };
        for (session_id, (_, peer, _)) in removed {
            diagnostic(&session_id, "device_unauthorized_closing_peer");
            self.spawn_off(async move { peer.close().await });
        }
    }

    /// Start at registration, including peers still negotiating. Removing
    /// a peer drops its JoinSet, cancelling any poll still in flight.
    fn watch_sign_in(&self, opening: &Opening) -> HeldPeer {
        let mut held = self.authority.holding_peer();
        let (Some(id), Some(check), Some(driver)) = (
            opening.rtc_session(),
            self.authority.sessions.clone(),
            &self.driver,
        ) else {
            return held;
        };
        let registry = self.me.clone();
        held.checks.spawn_on(
            async move {
                loop {
                    if check.refused(id).await {
                        if let Some(peers) = registry.upgrade() {
                            peers.close_matching(Some(id));
                        }
                        return;
                    }
                    tokio::time::sleep(crate::presence::HEARTBEAT_INTERVAL).await;
                }
            },
            driver,
        );
        held
    }

    /// This session's peer and whether this call is the one that opened it.
    ///
    /// Building a peer is foreign work — a real one allocates an ICE agent and
    /// a DTLS transport — so it runs with no lock held, and what to do with
    /// the built peer is decided under the map's lock afterwards, in one
    /// place, with the offer's own opening checked FIRST: an offer whose
    /// opening ended while its peer was being built touches nothing in the
    /// map. The same id may be open again by then, with a peer of that
    /// opening's own negotiating, and this offer's only right is to close
    /// what it built and be refused (the round-2 review of task #128 caught
    /// a stale offer closing the new opening's live peer as "stale" before it
    /// noticed it had ended itself).
    ///
    /// From there: two offers racing on one open opening still leave one peer,
    /// the one that reached the map first, the loser closed rather than left
    /// negotiating. A peer an earlier opening of this id left behind — its
    /// opening ended — is closed and replaced: it is nobody's. A peer of an
    /// opening that is still open is never replaced by another opening's
    /// offer, whatever order the two arrived in.
    fn riding_or_opened(
        &self,
        session_id: &str,
        opening: &Opening,
        client_hint: Option<uuid::Uuid>,
    ) -> Result<(Arc<dyn SessionPeer>, bool), RtcError> {
        {
            let registry = self.peers.lock().unwrap();
            if registry.refused(opening) || self.authority.withdrawn_for(opening.renewable_turn()) {
                return Err(RtcError::Unauthorized);
            }
            if let Some((riding, peer, _)) = registry.live.get(session_id) {
                if riding.is(opening) {
                    return Ok((peer.clone(), false));
                }
            }
        }
        let opened = self.factory.open_for_client(session_id, client_hint)?;
        let registered = {
            let mut registry = self.peers.lock().unwrap();
            if !opening.is_open() {
                Registered::Ended
            } else if registry.refused(opening)
                || self.authority.withdrawn_for(opening.renewable_turn())
            {
                Registered::Unauthorized
            } else {
                match registry.live.get(session_id) {
                    Some((riding, peer, _)) if riding.is(opening) => {
                        Registered::Riding(peer.clone())
                    }
                    Some((riding, ..)) if riding.is_open() => Registered::Ended,
                    _ => {
                        let held = self.watch_sign_in(opening);
                        let displaced = registry.live.insert(
                            session_id.to_string(),
                            (opening.clone(), opened.clone(), held),
                        );
                        Registered::Opened(displaced.map(|(_, stale, _)| stale))
                    }
                }
            }
        };
        match registered {
            Registered::Riding(peer) => {
                self.awaited(opened.close());
                Ok((peer, false))
            }
            Registered::Ended => {
                self.awaited(opened.close());
                Err(RtcError::Ended(session_id.to_string()))
            }
            Registered::Unauthorized => {
                self.awaited(opened.close());
                Err(RtcError::Unauthorized)
            }
            Registered::Opened(displaced) => {
                if let Some(stale) = displaced {
                    diagnostic(session_id, "stale_opening_peer_closed");
                    self.awaited(stale.close());
                }
                // The opening may have ended between the check and here — its
                // end is flipped under the registry's lock, not this map's —
                // and what this offer registered for it is then this offer's
                // own to take back.
                if !opening.is_open() {
                    if let Some(unusable) = self.take(session_id, opening) {
                        self.awaited(unusable.close());
                    }
                    return Err(RtcError::Ended(session_id.to_string()));
                }
                let peers = self.me.clone();
                opened.on_ice_failed(Arc::new(move || {
                    if let Some(peers) = peers.upgrade() {
                        peers.close_superseded(None);
                    }
                }));
                Ok((opened, true))
            }
        }
    }

    /// Close every peer whose ICE has failed while a newer open session
    /// presenting the same hint holds one (#373): a reloaded client's earlier
    /// session would otherwise wait out the write stall. The hint is a bearer
    /// value that correlates sessions, not an authenticated client identity:
    /// any session presenting it counts. So it only ever picks among peers
    /// that have already stopped carrying, and each peer decides again under
    /// its own negotiation lock, where an ICE restart would have recovered
    /// it. Their sessions stay open: a later offer negotiates a fresh peer.
    fn close_superseded(&self, answering: Option<&str>) {
        let superseded: Vec<(String, Arc<dyn SessionPeer>)> = {
            let peers = &self.peers.lock().unwrap().live;
            peers
                .iter()
                .filter(|(id, (opening, peer, _))| {
                    answering != Some(id.as_str())
                        && peer.ice_failed()
                        && has_newer_session(opening, peers.values())
                })
                .map(|(id, (_, peer, _))| (id.clone(), peer.clone()))
                .collect()
        };
        for (session_id, peer) in superseded {
            let unregister = self.unregistering(&session_id, &peer);
            self.spawn_off(async move {
                if peer.close_if_ice_failed(unregister).await {
                    diagnostic(&session_id, "superseded_failed_peer_closed");
                }
            });
        }
    }

    /// Take `peer` out of the map if it is still this session's.
    fn unregistering(
        &self,
        session_id: &str,
        peer: &Arc<dyn SessionPeer>,
    ) -> Box<dyn FnOnce() + Send> {
        let (peers, session_id, peer) = (self.me.clone(), session_id.to_string(), peer.clone());
        Box::new(move || {
            let Some(peers) = peers.upgrade() else {
                return;
            };
            let registered = &mut peers.peers.lock().unwrap().live;
            if registered
                .get(&session_id)
                .is_some_and(|(_, current, _)| Arc::ptr_eq(current, &peer))
            {
                peer.retire_features();
                registered.remove(&session_id);
            }
        })
    }

    /// Offer optional channels when the greeted session is a verified
    /// device's and rides the matching app carrier. This reply is
    /// the only place a WebRTC client learns of it.
    pub(crate) fn advertise_peer_features(&self, sender: &SessionSender, greeting: &mut Value) {
        if let Some(peer) = self.voice_peer(sender) {
            peer.advertise_voice(sender, greeting);
            peer.advertise_assets(sender, greeting);
        }
    }

    /// A list query needs the owner verified at rendezvous and the registry
    /// offer on this exact app channel. Peer authority covers reads and writes.
    pub(crate) fn list_voice(
        &self,
        sender: &SessionSender,
        params: &Value,
    ) -> Result<Value, ApiError> {
        let denied = || ApiError::unavailable("voice services are unavailable on this connection");
        let peer = self.voice_peer(sender).ok_or_else(denied)?;
        let registry = peer.voice_registry(sender).ok_or_else(denied)?;
        let ListParams { check } = crate::api::v1::parse_params(params)?;
        let result = self.awaited(registry.list(sender.bridge_epoch(), check));
        let current = self.voice_peer(sender).ok_or_else(denied)?;
        if !Arc::ptr_eq(&current, &peer) || current.voice_registry(sender).is_none() {
            return Err(denied());
        }
        serde_json::to_value(result)
            .map_err(|_| ApiError::unavailable("voice services could not be listed"))
    }

    fn voice_peer(&self, sender: &SessionSender) -> Option<Arc<dyn SessionPeer>> {
        if sender.verified_device().is_none()
            || !sender.read_is_live()
            || self
                .authority
                .withdrawn_for(sender.opening().renewable_turn())
        {
            return None;
        }
        self.peer_of(sender).ok()
    }

    /// The peer of the sender's own opening, if that opening is open and has
    /// one.
    fn peer_of(&self, signaling: &SessionSender) -> Result<Arc<dyn SessionPeer>, RtcError> {
        let session_id = signaling.session_id();
        let opening = signaling.opening();
        if !opening.is_open() {
            return Err(RtcError::Ended(session_id.to_string()));
        }
        self.peers
            .lock()
            .unwrap()
            .live
            .get(session_id)
            .filter(|(riding, ..)| riding.is(&opening))
            .map(|(_, peer, _)| peer.clone())
            .ok_or_else(|| RtcError::NoPeer(session_id.to_string()))
    }

    /// Take this session's peer out, if it is `opening`'s — the one place a
    /// peer stops being the session's, so an answer still in flight cannot
    /// put a closed one back.
    fn take(&self, session_id: &str, opening: &Opening) -> Option<Arc<dyn SessionPeer>> {
        self.take_if(session_id, opening, |_| true).ok().flatten()
    }

    /// [`take`](Self::take) it only if `may` says so, decided under the lock
    /// that registers a successor.
    fn take_if(
        &self,
        session_id: &str,
        opening: &Opening,
        may: impl FnOnce(&dyn SessionPeer) -> bool,
    ) -> Result<Option<Arc<dyn SessionPeer>>, RtcError> {
        let peers = &mut self.peers.lock().unwrap().live;
        match peers.get(session_id) {
            Some((riding, peer, _)) if riding.is(opening) => {
                if !may(peer.as_ref()) {
                    return Err(stale_control());
                }
                peer.retire_features();
                Ok(peers.remove(session_id).map(|(_, peer, _)| peer))
            }
            _ => Ok(None),
        }
    }

    /// Test-only: how many sessions hold a peer.
    #[cfg(test)]
    pub fn count(&self) -> usize {
        self.peers.lock().unwrap().live.len()
    }
}

fn stale_control() -> RtcError {
    RtcError::Refused("that was for an earlier connection".into())
}

/// Spend this offer's negotiation. A session no rendezvous vouched for has
/// nothing to bind a channel to, so its offer is answered sealed.
fn claimed(
    offer: Option<OfferBinding>,
    signaling: &SessionSender,
) -> Result<Option<OfferBinding>, RtcError> {
    let opening = signaling.opening();
    let Some(offer) = offer.filter(|_| signaling.verified_device().is_some()) else {
        return match opening.has_negotiated() {
            true => Err(RtcError::Refused("the payload protocol changed".into())),
            false => Ok(None),
        };
    };
    if !opening.begin_negotiation(offer.negotiation) {
        return Err(RtcError::Refused("that offer was already answered".into()));
    }
    Ok(Some(offer))
}

/// Whether an open session presenting `opening`'s hint began after it. Hint
/// equality is bearer correlation, not proof both are one client.
fn has_newer_session<'a>(
    opening: &Opening,
    mut registered: impl Iterator<Item = &'a RegisteredPeer>,
) -> bool {
    let Some(hint) = opening.client_hint() else {
        return false;
    };
    registered.any(|(other, ..)| {
        other.is_open() && other.client_hint() == Some(hint) && other.opened_after(opening)
    })
}

/// A bridge with no peer transport built in. Every offer is refused, and a
/// refused offer is the end of the road: the client has no data path to this
/// device (rule 3) and blocks it, rather than falling back to a relay that
/// carries no application traffic.
pub struct NoPeerFactory;

impl SessionPeerFactory for NoPeerFactory {
    fn open(&self, _session_id: &str) -> Result<Arc<dyn SessionPeer>, RtcError> {
        Err(RtcError::Unavailable)
    }
}

/// Send one of the bridge's own candidates to the browser — the one place the
/// shape of that push is written. False once the carrier it was given is gone.
pub fn trickle_candidate(signaling: &SessionSender, candidate: Value) -> bool {
    signaling.push(candidate_push(candidate, None))
}

/// A clear peer's candidates say which negotiation they belong to, because its
/// client refuses one that does not.
fn candidate_push(candidate: Value, tag: Option<ControlTag>) -> Value {
    let mut push = json!({ "type": "rtc.ice", "candidate": candidate });
    if let Some(tag) = tag {
        push["peer_token"] = json!(tag.peer_token);
        push["negotiation"] = json!(tag.negotiation);
    }
    push
}

/// How many reactor threads carry every peer's driver between them. Two: a
/// device carries a few sessions, each a trickle of consent checks and
/// whatever the channels move, and the second thread is so one session's
/// burst is not the other's stall.
const REACTOR_THREADS: usize = 2;

/// How many bytes a channel may hold undelivered before it stops taking more
/// (spec §Backpressure). The peer connection owns the waiting: a send past this
/// blocks until the peer acknowledges enough of what it already holds, and
/// fails the moment the channel is closing. The shared carrier queue has
/// no global cap. Each terminal independently limits the output it can
/// enqueue, including the envelope this writer is still sending.
const DC_BUFFERED_HIGH: usize = 1024 * 1024;

/// How long the app channel may hold undrained bytes with SCTP releasing none of
/// them before the path under it is dead (task #30).
///
/// The fault this measures: a session whose client had gone carried an admission
/// receipt and an `ok` into an SCTP association with no far end. ICE called the
/// path connected — its consent checks were being answered — and SCTP spent 105
/// seconds retransmitting before it gave up and closed the channel. For those
/// 105 seconds the bridge had bytes to send and was sending none, which is the
/// one thing it can measure about the path without asking the client anything.
///
/// Twenty seconds is chosen against what it must not catch. It must not catch a
/// slow link: a phone on a relayed path pulling a 789 KB screenshot is the exact
/// shape of a full send buffer that is perfectly healthy. So the reading is not
/// "the buffer is full" and not even "the buffer has not shrunk" — a writer
/// refilling behind a draining buffer keeps the level flat — it is "SCTP has
/// released no bytes at all", which no moving link does for twenty seconds.
const DC_STALL_TIMEOUT: Duration = Duration::from_secs(20);

/// How often the stall watch reads the send counters. Cheap: two atomics and one
/// channel accessor, ten times inside the timeout it is measuring.
const DC_STALL_POLL: Duration = Duration::from_secs(2);

/// The two channels every peer carries, created identically on both sides with
/// explicit ids so no in-band open handshake is needed (spec §DataChannels).
/// They mirror today's two relay sockets: SCTP streams are independent, so a
/// terminal flood does not head-of-line block an RPC reply.
pub(crate) const NEGOTIATED_CHANNELS: [(&str, u16); 2] = [("app", 0), ("term", 1)];

/// What each of [`NEGOTIATED_CHANNELS`] must prove on a clear peer.
const CHANNEL_ROLES: [ChannelRole; 2] = [ChannelRole::App, ChannelRole::Term];

/// How one of [`NEGOTIATED_CHANNELS`] is created, on whichever side is
/// creating it: ordered, and negotiated on the id both sides already agreed.
/// Both ends of a channel must ask for the same thing, so both ends ask here.
pub(crate) fn negotiated_channel(id: u16) -> RTCDataChannelInit {
    RTCDataChannelInit {
        ordered: true,
        negotiated: Some(id),
        ..Default::default()
    }
}

impl From<webrtc::error::Error> for RtcError {
    fn from(err: webrtc::error::Error) -> Self {
        RtcError::Refused(err.to_string())
    }
}

/// The peer transport itself: one `RTCPeerConnection` per E2EE session, built
/// on the offer that needs it.
///
/// **Hides** webrtc-rs, DTLS, ICE, the negotiated channels, chunking and
/// backpressure. Everything above it holds three async methods and an SDP
/// string.
pub struct WebrtcPeerFactory {
    intake: Arc<FrameIntake>,
    policy: Arc<IcePolicy>,
    lan_addresses: Arc<mdns::LanAddressCache>,
    check_pending_direct_pairs: bool,
    host_candidate_sweep: bool,
    voice: Option<Arc<VoiceService>>,
}

impl WebrtcPeerFactory {
    /// The one construction point of a real peer, holding the intake every
    /// channel it opens delivers through and the [`IcePolicy`] every one of
    /// them gathers under — resolved once at startup, so every session of a
    /// run reaches its browser the same way.
    pub fn new(intake: Arc<FrameIntake>, policy: IcePolicy) -> Arc<Self> {
        Self::with_voice(intake, policy, None)
    }

    /// A factory whose peers also carry a voice channel for the registry.
    pub fn with_voice(
        intake: Arc<FrameIntake>,
        policy: IcePolicy,
        voice: Option<Arc<VoiceService>>,
    ) -> Arc<Self> {
        Self::configured(intake, policy, true, true, voice)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn with_pending_direct_pair_checks(
        intake: Arc<FrameIntake>,
        policy: IcePolicy,
        enabled: bool,
    ) -> Arc<Self> {
        Self::configured(intake, policy, enabled, true, None)
    }

    #[cfg(any(test, feature = "testing"))]
    pub fn with_connection_checks(
        intake: Arc<FrameIntake>,
        policy: IcePolicy,
        pending_direct_pairs: bool,
        host_sweep: bool,
    ) -> Arc<Self> {
        Self::configured(intake, policy, pending_direct_pairs, host_sweep, None)
    }

    fn configured(
        intake: Arc<FrameIntake>,
        policy: IcePolicy,
        pending_direct_pairs: bool,
        host_sweep: bool,
        voice: Option<Arc<VoiceService>>,
    ) -> Arc<Self> {
        install_gatherer_log();
        Arc::new(WebrtcPeerFactory {
            intake,
            policy: Arc::new(policy),
            lan_addresses: Arc::new(mdns::LanAddressCache::new()),
            check_pending_direct_pairs: pending_direct_pairs,
            host_candidate_sweep: host_sweep,
            voice,
        })
    }
}

impl SessionPeerFactory for WebrtcPeerFactory {
    fn open(&self, session_id: &str) -> Result<Arc<dyn SessionPeer>, RtcError> {
        self.open_for_client(session_id, None)
    }

    fn open_for_client(
        &self,
        session_id: &str,
        client_hint: Option<uuid::Uuid>,
    ) -> Result<Arc<dyn SessionPeer>, RtcError> {
        let signaling = Arc::new(Trickling::default());
        let output = signaling.clone();
        let remote_session = session_id.to_string();
        let remote = remote::RemoteCandidates::new(
            session_id.to_string(),
            self.policy.interfaces.clone(),
            Arc::new(move |payload| {
                diagnostic_debug(&remote_session, &format!("remote_candidates {payload}"));
                output.diagnostics(payload);
            }),
            self.lan_addresses.clone(),
            client_hint,
        );
        Ok(Arc::new(WebrtcPeer {
            closed: AtomicBool::default(),
            session_id: session_id.to_string(),
            intake: self.intake.clone(),
            policy: self.policy.clone(),
            signaling,
            remote,
            check_pending_direct_pairs: self.check_pending_direct_pairs,
            host_candidate_sweep: self.host_candidate_sweep,
            voice: self.voice.clone(),
            peer_voice: Mutex::default(),
            peer_assets: Mutex::default(),
            negotiation: Arc::new(tokio::sync::Mutex::new(None)),
            payloads: OnceLock::new(),
            ice: Arc::default(),
        }))
    }
}

struct WebrtcPeer {
    /// Closed for good. Set under the negotiation lock every offer takes.
    closed: AtomicBool,
    session_id: String,
    intake: Arc<FrameIntake>,
    policy: Arc<IcePolicy>,
    signaling: Arc<Trickling>,
    remote: Arc<remote::RemoteCandidates>,
    check_pending_direct_pairs: bool,
    host_candidate_sweep: bool,
    voice: Option<Arc<VoiceService>>,
    peer_voice: Mutex<Option<Arc<PeerVoice>>>,
    peer_assets: Mutex<Option<Arc<assets::PeerAssets>>>,
    negotiation: Arc<tokio::sync::Mutex<Option<Negotiation>>>,
    /// What the first offer agreed about payloads, for this peer's whole life:
    /// clear under that agreement, or `None` for sealed.
    payloads: OnceLock<Option<Arc<ClearPeer>>>,
    ice: Arc<IceHealth>,
}

/// What a peer's ICE agent last reported, and who to tell when it fails. The
/// reports only prompt a look: whether the peer has failed is decided under the
/// negotiation lock from the native core's own record
/// ([`Negotiation::failed_in_current_generation`]).
#[derive(Default)]
struct IceHealth {
    last: Mutex<Option<RTCIceConnectionState>>,
    /// Closed as superseded: no later offer may answer through this peer.
    retired: AtomicBool,
    on_failed: OnceLock<IceFailedHook>,
}

impl IceHealth {
    fn observe(&self, state: RTCIceConnectionState) {
        *self.last.lock().unwrap() = Some(state);
        self.prompt();
    }

    fn reported_failed(&self) -> bool {
        *self.last.lock().unwrap() == Some(RTCIceConnectionState::Failed)
    }

    /// Ask for a look if the agent last reported failure.
    fn prompt(&self) {
        if let Some(hook) = self.on_failed.get().filter(|_| self.reported_failed()) {
            hook();
        }
    }
}

/// The ICE state the native core has drained, as its statistics record it.
fn native_ice_state(stats: &RTCStatsReport) -> Option<RTCIceTransportState> {
    stats.transport().map(|transport| transport.ice_state)
}

/// One live peer connection, the channels carrying for it, and the one line it
/// logs about the path that won. Dropping it drops the carriers, which is each
/// channel released.
struct Negotiation {
    connection: Arc<dyn PeerConnection>,
    carriers: Vec<DataChannelCarrier>,
    /// Not a carrier: the session neither rides it nor ends with it.
    voice: Option<VoiceChannel>,
    assets: Option<tokio::task::JoinHandle<()>>,
    path_report: tokio::task::JoinHandle<()>,
    sweep_report: tokio::task::JoinHandle<()>,
    /// Have-remote-offer events the core has queued, counted under the
    /// negotiation lock, and those its driver has delivered.
    offers_queued: u64,
    offers_delivered: Arc<AtomicU64>,
}

impl Negotiation {
    /// Whether the core records an ICE failure of its current generation.
    ///
    /// Every native ICE restart happens inside `set_remote_description`, after
    /// that call has queued a have-remote-offer event. Once every such event
    /// queued so far has been delivered, the core has drained since its latest
    /// restart. The ICE state it records as it drains can then not be a failure
    /// from before that restart: the agent leaves `failed` only through a
    /// restart, which queues `checking` behind the failure. The count is read
    /// before the snapshot, so the snapshot reflects that drain, and the
    /// caller's negotiation lock keeps a restart from landing in between.
    async fn failed_in_current_generation(&self) -> bool {
        if self.offers_delivered.load(Ordering::SeqCst) < self.offers_queued {
            return false;
        }
        let stats = self
            .connection
            .get_stats(std::time::Instant::now(), StatsSelector::None)
            .await;
        native_ice_state(&stats) == Some(RTCIceTransportState::Failed)
    }
}

impl Drop for Negotiation {
    fn drop(&mut self) {
        self.voice.take();
        if let Some(assets) = self.assets.take() {
            assets.abort();
        }
        self.carriers.clear();
        self.path_report.abort();
        self.sweep_report.abort();
    }
}

#[async_trait]
impl SessionPeer for WebrtcPeer {
    fn bind_client_hint(&self, hint: Option<uuid::Uuid>) {
        if let Some(hint) = hint {
            self.remote.bind_client_hint(hint);
        }
    }

    fn advertise_voice(&self, sender: &SessionSender, greeting: &mut Value) {
        if let Some(voice) = self.peer_voice() {
            voice.advertise(sender, greeting);
        }
    }

    fn voice_registry(&self, sender: &SessionSender) -> Option<Arc<VoiceService>> {
        self.peer_voice()?.registry(sender)
    }

    fn advertise_assets(&self, sender: &SessionSender, greeting: &mut Value) {
        if let Some(assets) = self.peer_assets.lock().unwrap().clone() {
            assets.advertise(sender, greeting);
        }
    }

    fn retire_features(&self) {
        self.signaling.retire_channels();
        if let Some(voice) = self.peer_voice.lock().unwrap().take() {
            voice.retire();
        }
        if let Some(assets) = self.peer_assets.lock().unwrap().take() {
            assets.retire();
        }
    }

    fn ice_failed(&self) -> bool {
        self.ice.reported_failed()
    }

    fn on_ice_failed(&self, hook: IceFailedHook) {
        let _ = self.ice.on_failed.set(hook);
    }

    async fn close_if_ice_failed(&self, unregister: Box<dyn FnOnce() + Send>) -> bool {
        let mut negotiation = self.negotiation.lock().await;
        let failed = match negotiation.as_ref() {
            Some(open) => open.failed_in_current_generation().await,
            None => false,
        };
        if !failed || self.ice.retired.swap(true, Ordering::SeqCst) {
            return false;
        }
        unregister();
        self.close_negotiation(&mut negotiation).await;
        true
    }

    async fn answer(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
    ) -> Result<String, RtcError> {
        self.negotiate(offer_sdp, ice_servers, signaling, None)
            .await
            .map(|answer| answer.sdp)
    }

    async fn answer_bound(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
        offer: Option<OfferBinding>,
    ) -> Result<Answer, RtcError> {
        self.negotiate(offer_sdp, ice_servers, signaling, offer)
            .await
    }

    fn takes_candidate(&self, tag: Option<&ControlTag>) -> bool {
        self.clear_peer().is_none_or(|peer| peer.is_current(tag))
    }

    fn takes_close(&self, tag: Option<&ControlTag>) -> bool {
        self.clear_peer().is_none_or(|peer| peer.may_close(tag))
    }

    async fn add_remote_candidate(&self, candidate: Value) -> Result<(), RtcError> {
        if !self.policy.allows_remote_candidate(&candidate) {
            eprintln!(
                "rtc: session {} dropped a relay candidate ({ICE_POLICY_ENV}=direct-only)",
                self.session_id
            );
            return Ok(());
        }
        let trickled: RTCIceCandidateInit = serde_json::from_value(candidate)
            .map_err(|e| RtcError::Refused(format!("not an ICE candidate: {e}")))?;
        let negotiation = self.negotiation.lock().await;
        let open = negotiation
            .as_ref()
            .ok_or_else(|| RtcError::NoPeer(self.session_id.clone()))?;
        self.remote
            .add(
                Arc::new(remote::PeerTarget(open.connection.clone())),
                trickled,
            )
            .await
    }

    async fn close(&self) {
        let mut negotiation = self.negotiation.lock().await;
        self.closed.store(true, Ordering::SeqCst);
        self.close_negotiation(&mut negotiation).await;
    }
}

impl WebrtcPeer {
    fn clear_peer(&self) -> Option<&Arc<ClearPeer>> {
        self.payloads.get()?.as_ref()
    }

    /// What this offer's payloads travel as. The first offer decides, and a
    /// later one only ever continues: anything else is refused before the
    /// connection hears of it. `applied` is the offer as the connection will
    /// take it, which must name the certificate the client signed for.
    fn agree(
        &self,
        binding: Option<OfferBinding>,
        offer_sdp: &str,
        applied: &str,
        signaling: &SessionSender,
    ) -> Result<Option<(Arc<ClearPeer>, OfferBinding)>, RtcError> {
        let changed = || RtcError::Refused("the payload protocol changed".into());
        let Some(offer) = binding else {
            return match self.payloads.get_or_init(|| None) {
                None => Ok(None),
                Some(_) => Err(changed()),
            };
        };
        let offered = binding::fingerprint(offer_sdp).map_err(clear::refused)?;
        if binding::fingerprint(applied).map_err(clear::refused)? != offered {
            return Err(RtcError::Refused("the offer's certificate changed".into()));
        }
        let peer = match self.payloads.get() {
            None if offer.peer_token.is_none() => {
                let first = ClearPeer::first(&offer, signaling).ok_or_else(changed)?;
                let first = Arc::new(first);
                let _ = self.payloads.set(Some(first.clone()));
                first
            }
            Some(Some(peer)) if peer.continued_by(&offer, offer_sdp) => {
                peer.begin(offer.negotiation);
                peer.clone()
            }
            _ => return Err(changed()),
        };
        Ok(Some((peer, offer)))
    }

    /// The connection this session negotiates, opened by its first offer and
    /// given the latest configuration by every later one.
    async fn connection_for(
        &self,
        negotiation: &mut Option<Negotiation>,
        configuration: &RTCConfiguration,
        renewable_turn: bool,
    ) -> Result<Arc<dyn PeerConnection>, RtcError> {
        if let Some(open) = negotiation {
            open.connection
                .set_configuration(configuration.clone())
                .await?;
            return Ok(open.connection.clone());
        }
        let opened = self.connect(configuration.clone(), renewable_turn).await?;
        let connection = opened.connection.clone();
        *negotiation = Some(opened);
        Ok(connection)
    }

    /// Answer one offer, first or restart, under the lock that orders them.
    async fn negotiate(
        &self,
        offer_sdp: &str,
        ice_servers: &[Value],
        signaling: SessionSender,
        binding: Option<OfferBinding>,
    ) -> Result<Answer, RtcError> {
        let allowed: Vec<RTCIceServer> = self
            .policy
            .allowed_ice_servers(ice_servers)
            .iter()
            .map(offered_server)
            .collect();
        diagnostic(
            &self.session_id,
            &configured_servers(ice_servers.len(), &allowed),
        );
        let configuration = RTCConfigurationBuilder::new()
            .with_ice_servers(allowed)
            .build();
        let mut negotiation = self.negotiation.lock().await;
        if self.closed.load(Ordering::SeqCst) {
            return Err(RtcError::Closed(self.session_id.clone()));
        }
        if self.ice.retired.load(Ordering::SeqCst) {
            return Err(RtcError::Retired(self.session_id.clone()));
        }
        let allowed_offer = self.policy.allowed_offer(offer_sdp);
        let (offer, deferred) = remote::without_mdns(&allowed_offer);
        let clear = self.agree(binding, offer_sdp, &offer, &signaling)?;
        let renewable_turn = signaling.opening().renewable_turn();
        self.signaling
            .hold(signaling, clear.as_ref().map(|(peer, _)| peer.tag()));
        let connection = self
            .connection_for(&mut negotiation, &configuration, renewable_turn)
            .await?;
        let offer = RTCSessionDescription::offer(offer)?;
        let previous_stats = connection
            .get_stats(std::time::Instant::now(), StatsSelector::None)
            .await;
        let restarting = self
            .remote
            .begin_with_stats(&allowed_offer, Some(&previous_stats))
            .await;
        let generation = self.remote.generation().await;
        self.signaling
            .generation
            .store(generation, Ordering::SeqCst);
        diagnostic(
            &self.session_id,
            &format!(
                "opening={} generation={generation}",
                self.signaling.opening_id.get().unwrap()
            ),
        );
        apply_offer(&mut negotiation, &connection, offer, configuration).await?;
        self.remote.accept_offer(&allowed_offer).await;
        if restarting {
            self.intake
                .ledger()
                .record(&self.session_id, TransportEvent::IceRestart);
        }
        self.remote.observe_offer(&allowed_offer).await;
        let answer = connection.create_answer(None).await?;
        let sdp = answer.sdp.clone();
        // Before the answer is applied, because channels can open from then on.
        let binding = clear
            .map(|(peer, offer)| peer.answered(&offer, offer_sdp, &sdp))
            .transpose()?;
        connection.set_local_description(answer).await?;
        // Before the answer goes back, because the browser may trickle — and
        // this peer may gather — the moment it lands.
        self.signaling.answered(&sdp);
        let target = Arc::new(remote::PeerTarget(connection));
        for candidate in deferred {
            self.remote.add(target.clone(), candidate).await?;
        }
        Ok(Answer { sdp, binding })
    }

    fn peer_voice(&self) -> Option<Arc<PeerVoice>> {
        self.peer_voice.lock().unwrap().clone()
    }

    /// Tear the negotiation down, with the lock every offer takes held.
    async fn close_negotiation(&self, negotiation: &mut Option<Negotiation>) {
        self.retire_features();
        let stats = match negotiation.as_ref() {
            Some(open) => Some(
                open.connection
                    .get_stats(std::time::Instant::now(), StatsSelector::None)
                    .await,
            ),
            None => None,
        };
        // Retirement can abort the queued reporter. Preserve terminal evidence
        // here, before dropping its task, using this already-held offer lock.
        if let (Some(open), Some(report)) = (negotiation.as_ref(), stats.as_ref()) {
            if open.offers_delivered.load(Ordering::SeqCst) >= open.offers_queued {
                report_pair_snapshot(&self.session_id, &self.signaling, report);
            }
        }
        self.remote.close_with_stats(stats.as_ref()).await;
        self.signaling.close();
        let Some(open) = negotiation.take() else {
            return;
        };
        if let Err(e) = open.connection.close().await {
            eprintln!("rtc: session {} peer close: {e}", self.session_id);
        }
    }

    /// Build this session's peer connection: the two negotiated channels, the
    /// candidates it trickles back, and the one line it logs about the path
    /// that won.
    async fn connect(
        &self,
        configuration: RTCConfiguration,
        renewable_turn: bool,
    ) -> Result<Negotiation, RtcError> {
        let (opening_id, opening_key) = self.signaling.turn_diagnostic_context(&self.session_id);
        let (connected, first_connect) = mpsc::unbounded_channel();
        let (sweeps, sweep_events) = mpsc::channel(256);
        let offers_delivered = Arc::new(AtomicU64::new(0));
        let events: Arc<dyn PeerConnectionEventHandler> = Arc::new(PeerEvents {
            session_id: self.session_id.clone(),
            signaling: self.signaling.clone(),
            connected,
            gathered: Mutex::new(GatheredTypes::default()),
            sweeps,
            ice: self.ice.clone(),
            offers: offers_delivered.clone(),
        });
        let udp_addrs = self.policy.gather_from()?;
        let mut engine = self.policy.setting_engine(MulticastDnsMode::Disabled);
        engine.set_check_pending_direct_pairs(self.check_pending_direct_pairs);
        engine.set_host_candidate_sweep(self.host_candidate_sweep);
        engine.set_turn_renewal(renewable_turn);
        engine.set_turn_diagnostic_context_with_key(
            opening_id,
            self.signaling.generation.clone(),
            opening_key,
        );
        // Browser mDNS names are resolved by our interface-explicit resolver;
        // the crate's one OS-selected multicast socket is disabled.
        let connection: Arc<dyn PeerConnection> = Arc::new(
            PeerConnectionBuilder::new()
                .with_configuration(configuration)
                .with_setting_engine(engine)
                .with_data_channel_send_buffer_limit(DC_BUFFERED_HIGH)
                .with_handler(events)
                .with_udp_addrs(udp_addrs)
                .with_dedicated_reactor_thread(true)
                .with_reactor_pool_size(REACTOR_THREADS)
                .build()
                .await?,
        );
        let sweep_report = tokio::spawn(sweep::report(self.remote.clone(), sweep_events));
        let path_report = tokio::spawn(report_negotiated_path(
            self.session_id.clone(),
            Arc::downgrade(&self.negotiation),
            first_connect,
            self.intake.ledger(),
            self.signaling.clone(),
        ));
        let mut carriers = Vec::new();
        let mut app = None;
        for (role, (label, id)) in CHANNEL_ROLES.into_iter().zip(NEGOTIATED_CHANNELS) {
            let channel = connection
                .create_data_channel(label, Some(negotiated_channel(id)))
                .await?;
            let carried = DataChannelCarrier::ride(
                channel.clone(),
                self.intake.clone(),
                self.session_id.clone(),
                label,
                self.clear_peer().map(|peer| (peer.clone(), role)),
            );
            let carrier = carried.handle.clone();
            if label == "app" {
                app = Some((carrier.clone(), channel, carried.send.clone()));
            }
            carriers.push(carried);
            self.signaling
                .diagnostic_channel(self.intake.clone(), carrier);
        }
        let voice = self
            .voice_channel(
                connection.as_ref(),
                app.as_ref().map(|(app, ..)| app.clone()),
            )
            .await;
        let assets = self.asset_channel(connection.as_ref(), app).await;
        Ok(Negotiation {
            connection,
            carriers,
            voice,
            assets,
            path_report,
            sweep_report,
            offers_queued: 0,
            offers_delivered,
        })
    }
}

impl WebrtcPeer {
    async fn asset_channel(
        &self,
        connection: &dyn PeerConnection,
        app: Option<(CarrierHandle, Arc<dyn DataChannel>, Arc<ChannelSend>)>,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let (app, app_channel, send) = app?;
        let (label, id) = assets::CHANNEL;
        let channel = connection
            .create_data_channel(label, Some(negotiated_channel(id)))
            .await
            .ok()?;
        let assets = assets::PeerAssets::new(self.intake.clone(), app);
        *self.peer_assets.lock().unwrap() = Some(assets.clone());
        Some(assets.serve(channel, app_channel, send))
    }

    /// This peer's voice channel, idle until its client proves itself. A peer
    /// without one is a working peer with no voice, so nothing here can fail
    /// the connection.
    async fn voice_channel(
        &self,
        connection: &dyn PeerConnection,
        app: Option<CarrierHandle>,
    ) -> Option<VoiceChannel> {
        let voice = self.voice.clone()?;
        let app = app?;
        let (label, id) = voice::VOICE_CHANNEL;
        let channel = match connection
            .create_data_channel(label, Some(negotiated_channel(id)))
            .await
        {
            Ok(channel) => channel,
            Err(error) => {
                diagnostic(
                    &self.session_id,
                    &format!("channel={label} unavailable error={error}"),
                );
                return None;
            }
        };
        let peer_voice = PeerVoice::new(self.intake.clone(), app, voice);
        *self.peer_voice.lock().unwrap() = Some(peer_voice.clone());
        let signaling = self.signaling.clone();
        Some(VoiceChannel::serve(
            channel,
            peer_voice,
            Arc::new(move || signaling.sender()),
        ))
    }
}

/// What one of this peer's own candidates needs to reach the browser: the
/// carrier the latest offer arrived on, and the mid of the section it belongs
/// to. A peer that captured a carrier at construction would trickle into a
/// relay socket generation that has since been replaced, so only the newest of
/// each is kept.
#[derive(Default)]
struct Trickling {
    signaling: Mutex<Option<SessionSender>>,
    bundle_mid: Mutex<Option<String>>,
    /// The clear negotiation the candidates belong to, if it is one.
    tag: Mutex<Option<ControlTag>>,
    diagnostic_channels: Mutex<Vec<(Arc<FrameIntake>, CarrierHandle)>>,
    channels_retired: AtomicBool,
    opening_id: OnceLock<String>,
    opening_key: OnceLock<std::collections::hash_map::RandomState>,
    opening_fallback_warning: OnceLock<()>,
    generation: Arc<AtomicU64>,
}

impl Trickling {
    fn turn_diagnostic_context(
        &self,
        session_id: &str,
    ) -> (String, std::collections::hash_map::RandomState) {
        let bound = self.opening_id.get().is_some() && self.opening_key.get().is_some();
        debug_assert!(
            bound,
            "hold() must bind opening id and key before peer construction"
        );
        if !bound {
            self.opening_fallback_warning.get_or_init(|| {
                diagnostic(
                    session_id,
                    "warning=opening-context-missing fallback=unknown-opening",
                );
            });
        }
        // Release builds keep negotiation available after an ordering bug.
        // Cache its fallback too, so recreated peers never invent a new key.
        (
            self.opening_id.get_or_init(|| "unknown".into()).clone(),
            self.opening_key
                .get_or_init(std::collections::hash_map::RandomState::new)
                .clone(),
        )
    }

    fn close(&self) {
        self.diagnostic_channels.lock().unwrap().clear();
        *self.signaling.lock().unwrap() = None;
        *self.bundle_mid.lock().unwrap() = None;
    }

    /// The opening this peer negotiates for, until the peer closes.
    fn sender(&self) -> Option<SessionSender> {
        self.signaling.lock().unwrap().clone()
    }

    fn hold(&self, signaling: SessionSender, tag: Option<ControlTag>) {
        *self.tag.lock().unwrap() = tag;
        self.opening_id
            .get_or_init(|| signaling.opening().diagnostic_id().to_string());
        self.opening_key
            .get_or_init(|| signaling.opening().diagnostic_key());
        *self.signaling.lock().unwrap() = Some(signaling);
    }

    /// The answer this peer just sent, which is the document its candidates
    /// belong to and the only statement of what that section is called.
    fn answered(&self, answer_sdp: &str) {
        *self.bundle_mid.lock().unwrap() = bundle_mid_of(answer_sdp);
    }

    fn diagnostics(&self, payload: Value) {
        if let Some(signaling) = self.signaling.lock().unwrap().clone() {
            for (intake, channel) in self.diagnostic_channels.lock().unwrap().iter() {
                if let Some(sender) = intake.diagnostic_sender(&signaling, channel) {
                    sender.push(payload);
                    return;
                }
            }
            signaling.push(payload);
        }
    }

    fn diagnostic_channel(&self, intake: Arc<FrameIntake>, channel: CarrierHandle) {
        let mut channels = self.diagnostic_channels.lock().unwrap();
        if self.channels_retired.load(Ordering::Acquire) {
            channel.retire();
        } else {
            channels.push((intake, channel));
        }
    }

    // The negotiation lock may be held by a restart. Both the app and
    // terminal carrier register here, even if their openings differ.
    fn retire_channels(&self) {
        let channels = self.diagnostic_channels.lock().unwrap();
        self.channels_retired.store(true, Ordering::Release);
        for (_, channel) in channels.iter() {
            channel.retire();
        }
    }

    fn trickle(&self, candidate: Value) {
        let signaling = self.signaling.lock().unwrap().clone();
        let mid = self.bundle_mid.lock().unwrap().clone();
        if let Some(signaling) = signaling {
            let tag = self.tag.lock().unwrap().clone();
            let candidate = placed_in_bundle(candidate, mid.as_deref());
            signaling.push(candidate_push(candidate, tag));
        }
    }
}

/// One of this peer's own candidates, named so a browser will take it.
///
/// The crate stamps every candidate it gathers `sdpMid: ""` (`rtc`'s
/// `RTCIceCandidate::to_json`, a hard-coded default). An empty mid is a mid no
/// m-section has, and `addIceCandidate` rejects a non-null `sdpMid` that
/// matches no section rather than falling back to the `sdpMLineIndex` beside
/// it — so a spec-conformant browser drops every candidate this bridge
/// gathers, and pairs, if at all, only on the peer-reflexive candidate this
/// agent's own connectivity checks create at the far end. Where those checks do
/// not arrive first (asymmetric NAT, TURN-only) there is no pair at all.
///
/// A data-only session has one m-section and BUNDLE puts every candidate on it,
/// so naming it is the whole fix. A mid this peer does not know yet is written
/// `null`, never `""`: a null mid is what tells the browser to place the
/// candidate by the index instead.
fn placed_in_bundle(candidate: Value, bundle_mid: Option<&str>) -> Value {
    let Value::Object(mut candidate) = candidate else {
        return candidate;
    };
    candidate.insert(
        "sdpMid".to_string(),
        bundle_mid.map_or(Value::Null, Value::from),
    );
    candidate.insert("sdpMLineIndex".to_string(), Value::from(0));
    Value::Object(candidate)
}

/// The mid of the one BUNDLE m-section an SDP describes, as `a=mid:` states it.
fn bundle_mid_of(sdp: &str) -> Option<String> {
    sdp.lines()
        .filter_map(|line| line.trim().strip_prefix("a=mid:"))
        .map(str::to_string)
        .next()
}

/// What the peer connection tells this session about itself: its own gathered
/// candidates, which go back over the signaling carrier, and the moment it is
/// carrying.
struct PeerEvents {
    session_id: String,
    signaling: Arc<Trickling>,
    connected: mpsc::UnboundedSender<PairObservation>,
    /// The kinds of candidate this gathering has produced so far, said and
    /// cleared when it completes.
    gathered: Mutex<GatheredTypes>,
    sweeps: mpsc::Sender<HostCandidateSweepEvent>,
    ice: Arc<IceHealth>,
    /// Have-remote-offer events delivered, each after the drain that took it.
    offers: Arc<AtomicU64>,
}

struct PairObservation {
    event: &'static str,
}

impl PeerEvents {
    fn observe_pair(&self, event: &'static str) {
        let _ = self.connected.send(PairObservation { event });
    }
}

#[async_trait]
impl PeerConnectionEventHandler for PeerEvents {
    async fn on_host_candidate_sweep(&self, event: HostCandidateSweepEvent) {
        // The driver never waits on discovery locks; the worker preserves order.
        let _ = self.sweeps.try_send(event);
    }
    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        self.gathered
            .lock()
            .unwrap()
            .count(&event.candidate.typ.to_string());
        match event.candidate.to_json() {
            Ok(mut candidate) => {
                candidate.username_fragment = event.username_fragment;
                self.signaling.trickle(json!(candidate));
            }
            Err(e) => eprintln!(
                "rtc: session {} dropped its own candidate: {e}",
                self.session_id
            ),
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        diagnostic(&self.session_id, &format!("connection_state={state}"));
        if state == RTCPeerConnectionState::Connected {
            self.observe_pair("carrying");
        }
    }

    async fn on_signaling_state_change(&self, state: RTCSignalingState) {
        if state == RTCSignalingState::HaveRemoteOffer {
            self.offers.fetch_add(1, Ordering::SeqCst);
            // The core has drained past this offer, so a failure it records
            // may now count.
            self.ice.prompt();
        }
    }

    async fn on_ice_connection_state_change(&self, state: RTCIceConnectionState) {
        diagnostic(&self.session_id, &format!("ice_state={state}"));
        match state {
            RTCIceConnectionState::Connected | RTCIceConnectionState::Completed => {
                self.observe_pair("selected")
            }
            RTCIceConnectionState::Failed => self.observe_pair("failed"),
            _ => {}
        }
        self.ice.observe(state);
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let gathered = std::mem::take(&mut *self.gathered.lock().unwrap());
            diagnostic(&self.session_id, &gathered.to_string());
        }
    }
}

/// The line that says which ICE servers this peer's own agent was built with:
/// what survived [`IcePolicy::allowed_ice_servers`] out of what the browser
/// offered, and whether each carries a credential — a `turn:` url without one
/// allocates nothing. Omit wire-supplied URLs and credentials.
fn configured_servers(offered: usize, configured: &[RTCIceServer]) -> String {
    let servers: Vec<String> = configured
        .iter()
        .map(|server| {
            let credential = !server.username.is_empty() && !server.credential.is_empty();
            format!(
                "{{url_count={} credential={}}}",
                server.urls.len(),
                if credential { "yes" } else { "no" }
            )
        })
        .collect();
    format!(
        "ice_servers offered={offered} configured=[{}]",
        servers.join(", ")
    )
}

/// How many candidates of each kind one gathering produced. `host`, `srflx`
/// and `relay` are always named, so a gathering that produced no relay
/// candidate says `relay=0` rather than leaving it to be noticed missing.
struct GatheredTypes(std::collections::BTreeMap<String, usize>);

impl Default for GatheredTypes {
    fn default() -> Self {
        GatheredTypes(
            ["host", "srflx", RELAY_CANDIDATE]
                .into_iter()
                .map(|typ| (typ.to_string(), 0))
                .collect(),
        )
    }
}

impl GatheredTypes {
    fn count(&mut self, typ: &str) {
        *self.0.entry(typ.to_string()).or_default() += 1;
    }
}

impl std::fmt::Display for GatheredTypes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "gathered")?;
        for (typ, count) in &self.0 {
            write!(f, " {typ}={count}")?;
        }
        Ok(())
    }
}

/// The webrtc crate says why a TURN allocation or a STUN query failed —
/// unresolvable, unsupported scheme, timed out, refused — only through the
/// `log` facade, and a daemon with no logger installed drops every word of
/// it. This forwards those, and nothing else the crate logs, to the same
/// stderr stream as the `rtc:` lines around them.
struct GathererLog;

#[cfg(test)]
pub(crate) static QUEUE_FULL: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
pub(crate) static QUEUE_DISCONNECTED: AtomicU64 = AtomicU64::new(0);

#[cfg(test)]
fn queue_counter(target: &str) -> Option<&'static AtomicU64> {
    match target {
        "rtc_channel_queue_full" => Some(&QUEUE_FULL),
        "rtc_channel_queue_disconnected" => Some(&QUEUE_DISCONNECTED),
        _ => None,
    }
}

/// The modules that gather: webrtc's STUN and TURN gatherers, and the TURN
/// client they allocate through.
const GATHERER_LOG_TARGETS: [&str; 2] = ["webrtc::peer_connection::transports", "rtc_turn"];

/// How often one kind of gatherer complaint is written.
const GATHERER_LOG_WINDOW: std::time::Duration = std::time::Duration::from_secs(30);

static GATHERER_LINES: crate::logline::Throttle =
    crate::logline::Throttle::new(GATHERER_LOG_WINDOW);

impl log::Log for GathererLog {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        #[cfg(test)]
        if queue_counter(metadata.target()).is_some() {
            return true;
        }
        (metadata.target() == "turn_diagnostics" && metadata.level() <= log::Level::Info)
            || (metadata.level() <= log::Level::Warn
                && GATHERER_LOG_TARGETS
                    .iter()
                    .any(|target| metadata.target().starts_with(target)))
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        #[cfg(test)]
        if let Some(counter) = queue_counter(record.target()) {
            let count = counter.fetch_add(1, Ordering::Relaxed) + 1;
            crate::logline::say(format_args!(
                "rtc: {}={count} {}",
                record.target(),
                record.args()
            ));
            return;
        }
        // TURN diagnostics already enforce their own allocation budget and
        // preserve per-peer folds. A global text throttle would erase identity.
        if record.target() == "turn_diagnostics" {
            crate::logline::say(format!("rtc: {}", record.args()));
            return;
        }
        // One line per kind per window: Cloudflare answered 8,000 `ChannelBind
        // 400`s in one evening, each its own transaction id, and the session
        // lines between them were unreadable.
        let message = record.args().to_string();
        let Some(suppressed) = GATHERER_LINES.admit(&crate::logline::key_of(&message)) else {
            return;
        };
        crate::logline::say(format!(
            "rtc: {} {}: {message}{}",
            record.level(),
            record.target(),
            crate::logline::suppressed_suffix(suppressed, GATHERER_LOG_WINDOW)
        ));
    }

    fn flush(&self) {}
}

/// Install [`GathererLog`] as the process logger, once. A process that has
/// one already keeps it.
fn install_gatherer_log() {
    static GATHERER_LOG: GathererLog = GathererLog;
    if log::set_logger(&GATHERER_LOG).is_ok() {
        // This is process-wide: rtc/webrtc INFO records now reach enabled(),
        // which admits only turn_diagnostics; gatherer records stay WARN-only.
        log::set_max_level(log::LevelFilter::Info);
    }
}

/// Say, each time a session's peer starts carrying, which kind of path won at
/// each end: `host` and `srflx` are direct and free, `relay` at either end is
/// TURN egress somebody pays for, and the line says so. Each time, because an
/// ICE restart — a phone leaving Wi-Fi — re-negotiates the pair under the same
/// session, and the path it lands on is as billable as the first. That is
/// what makes "how often is TURN actually used" answerable (spec §Open
/// questions, closed; telemetry spec §Events).
///
/// The event goes to the transport ledger, whose stderr sink is the daemon's
/// one log stream, so a measurement is not split off from the errors around it.
async fn report_negotiated_path(
    session_id: String,
    negotiation: std::sync::Weak<tokio::sync::Mutex<Option<Negotiation>>>,
    mut connected: mpsc::UnboundedReceiver<PairObservation>,
    ledger: Arc<dyn TransportLedger>,
    signaling: Arc<Trickling>,
) {
    while let Some(observation) = connected.recv().await {
        let Some(negotiation) = negotiation.upgrade() else {
            break;
        };
        let (connection, offers_queued, generation, offers_ready) = {
            let guard = negotiation.lock().await;
            let Some(open) = guard.as_ref() else { continue };
            (
                open.connection.clone(),
                open.offers_queued,
                signaling.generation.load(Ordering::SeqCst),
                open.offers_delivered.load(Ordering::SeqCst) >= open.offers_queued,
            )
        };
        // Diagnostics must not hold up an offer, restart or close while the
        // native driver's statistics request is pending.
        let report = connection
            .get_stats(std::time::Instant::now(), StatsSelector::None)
            .await;
        if observation.event == "carrying" {
            let path = negotiated_path(&report);
            ledger.record(
                &session_id,
                TransportEvent::Carrying {
                    path: if path.billed() {
                        TransportPath::Turn
                    } else {
                        TransportPath::Direct
                    },
                    detail: path.to_string(),
                },
            );
        }
        // The offer must have drained before the snapshot. A drain that
        // finishes afterwards cannot validate an earlier failed snapshot.
        if !offers_ready {
            continue;
        }
        let guard = negotiation.lock().await;
        let Some(open) = guard.as_ref() else { continue };
        // Only diagnostic rows need this fence: never label an old peer or
        // generation's snapshot with a newly accepted offer's identity.
        if Arc::ptr_eq(&connection, &open.connection)
            && open.offers_queued == offers_queued
            && open.offers_delivered.load(Ordering::SeqCst) >= offers_queued
            && signaling.generation.load(Ordering::SeqCst) == generation
        {
            report_pair_snapshot(&session_id, &signaling, &report);
        }
    }
}

/// Classify the native snapshot, never the callback that prompted it: a
/// delayed failure callback may belong to a generation already restarted.
fn pair_snapshot_lines(signaling: &Trickling, report: &RTCStatsReport) -> Vec<String> {
    let event = match native_ice_state(report) {
        Some(RTCIceTransportState::Connected | RTCIceTransportState::Completed) => "selected",
        Some(RTCIceTransportState::Failed) => "failed",
        _ => return Vec::new(),
    };
    pair_diagnostics::lines(report)
        .into_iter()
        .map(|line| {
            format!(
                "opening={} generation={} event={event} {line}",
                signaling
                    .opening_id
                    .get()
                    .map(String::as_str)
                    .unwrap_or("unknown"),
                signaling.generation.load(Ordering::SeqCst),
            )
        })
        .collect()
}

fn report_pair_snapshot(session_id: &str, signaling: &Trickling, report: &RTCStatsReport) {
    for line in pair_snapshot_lines(signaling, report) {
        diagnostic(session_id, &line);
    }
}

/// The path a nominated pair won on, both ends named: the device's own
/// candidate type and the browser's.
///
/// Both, because TURN bills whichever end allocated the relay and the common
/// billed shape is the browser's — a device on a home box pairs its host
/// candidate with a browser's relay one. So the line carries the billing fact
/// itself (`billed`), and nothing above it has to know which side to look at.
pub(crate) struct NegotiatedPath {
    local: String,
    remote: String,
}

/// The candidate type ICE reports for a relayed (TURN) candidate.
const RELAY_CANDIDATE: &str = "relay";

/// What a report with no nominated pair reads as: not a type, and never billed.
const UNKNOWN_CANDIDATE: &str = "unknown";

/// The type of a candidate the ICE agent made for itself off a connectivity
/// check — the one kind of candidate that exists without ever being added, so
/// the one kind the stats report has no entry for.
const PEER_REFLEXIVE_CANDIDATE: &str = "prflx";

impl NegotiatedPath {
    pub(crate) fn new(local: &str, remote: &str) -> Self {
        NegotiatedPath {
            local: local.to_string(),
            remote: remote.to_string(),
        }
    }

    /// The two ends as the stats report resolved them for the nominated pair.
    ///
    /// An end the report has no entry for is a peer-reflexive candidate: the
    /// agent registers every candidate it is given, so the only candidate it
    /// can pair on without an entry is one it discovered itself from a
    /// connectivity check — which, with a browser, is the usual order of
    /// events, its check landing before its trickled candidate does. Both
    /// ends missing is no resolvable pair, and reads `unknown`.
    pub(crate) fn from_report_ends(local: Option<&str>, remote: Option<&str>) -> Self {
        match (local, remote) {
            (None, None) => NegotiatedPath::new(UNKNOWN_CANDIDATE, UNKNOWN_CANDIDATE),
            (local, remote) => NegotiatedPath::new(
                local.unwrap_or(PEER_REFLEXIVE_CANDIDATE),
                remote.unwrap_or(PEER_REFLEXIVE_CANDIDATE),
            ),
        }
    }

    /// The device's own candidate type: `host`, `srflx`, `prflx`, `relay`, or
    /// `unknown`. Read only by [`testing`]; the daemon's log line formats the
    /// field itself.
    #[cfg(any(test, feature = "testing"))]
    pub(crate) fn local(&self) -> &str {
        &self.local
    }

    /// Whether this pair moves bytes through a TURN server somebody pays for.
    pub(crate) fn billed(&self) -> bool {
        self.local == RELAY_CANDIDATE || self.remote == RELAY_CANDIDATE
    }
}

impl std::fmt::Display for NegotiatedPath {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{} candidates", self.local, self.remote)?;
        if self.billed() {
            write!(f, " (TURN, billed)")?;
        }
        Ok(())
    }
}

/// Which kinds of candidate the nominated pair won on, at both ends. The pair
/// names each candidate by the id ICE gave it and the report keys the
/// candidate under a prefixed form of that same id, so the entry is found by
/// the id it ends with rather than by a key built from a convention this
/// module does not own.
pub(crate) fn negotiated_path(report: &RTCStatsReport) -> NegotiatedPath {
    let Some(pair) = report.candidate_pairs().find(|pair| pair.nominated) else {
        return NegotiatedPath::new(UNKNOWN_CANDIDATE, UNKNOWN_CANDIDATE);
    };
    let (mut local, mut remote) = (None, None);
    for entry in report.iter() {
        match entry {
            RTCStatsReportEntry::LocalCandidate(candidate)
                if candidate.stats.id.ends_with(&pair.local_candidate_id) =>
            {
                local = Some(candidate.candidate_type.to_string());
            }
            RTCStatsReportEntry::RemoteCandidate(candidate)
                if candidate.stats.id.ends_with(&pair.remote_candidate_id) =>
            {
                remote = Some(candidate.candidate_type.to_string());
            }
            _ => {}
        }
    }
    NegotiatedPath::from_report_ends(local.as_deref(), remote.as_deref())
}

/// One ICE server as the browser fetched it from the api, as this crate takes
/// one. Tolerant on purpose: Cloudflare answers a credentialed entry and a
/// device with no TURN key configured answers a bare STUN url, and both are
/// the same array to everything above the peer.
pub(crate) fn offered_server(offered: &Value) -> RTCIceServer {
    RTCIceServer {
        urls: policy::offered_urls(offered),
        username: field_or_empty(offered, "username"),
        credential: field_or_empty(offered, "credential"),
    }
}

fn field_or_empty(offered: &Value, field: &str) -> String {
    offered
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// One negotiated channel doing a carrier's whole job: a writer draining the
/// session envelopes bound for it, chunked and paced against the channel's
/// buffer, and a reader reassembling what arrives into the intake.
///
/// **Hides** chunking and backpressure. It registers no senders itself — a
/// browser that migrates re-sends `session.hello` and re-attaches its
/// terminals over the channel, and the frames it does that with are what bind
/// the session to this carrier.
struct DataChannelCarrier {
    handle: CarrierHandle,
    send: Arc<ChannelSend>,
    writer: tokio::task::JoinHandle<()>,
    reader: tokio::task::JoinHandle<()>,
    /// The stall watch, on the channel that gets one (task #30). The term
    /// channel carries a stream whose buffer is meant to be full, and both
    /// channels share one SCTP association, so a path that stops moving stops
    /// moving under the app channel too — one watch answers for the peer.
    stall: Option<tokio::task::JoinHandle<()>>,
}

impl DataChannelCarrier {
    fn ride(
        channel: Arc<dyn DataChannel>,
        intake: Arc<FrameIntake>,
        session_id: String,
        label: &'static str,
        clear: Option<(Arc<ClearPeer>, ChannelRole)>,
    ) -> Self {
        let text = ChannelText::of(clear.is_some());
        let (carrier, envelopes) = match (label, clear.is_some()) {
            ("app", clear) => CarrierHandle::open_app_channel(clear),
            (_, true) => CarrierHandle::open_clear_channel(),
            (_, false) => CarrierHandle::open_channel(),
        };
        let riding = RidingChannel {
            intake,
            carrier: carrier.clone(),
        };
        let reader: Box<dyn ChannelReader> = match clear {
            Some((peer, role)) => Box::new(ClearChannel::new(riding, peer, role)),
            None => Box::new(riding),
        };
        let send = Arc::new(ChannelSend::default());
        DataChannelCarrier {
            handle: carrier.clone(),
            send: send.clone(),
            writer: tokio::spawn(write_envelopes(
                channel.clone(),
                envelopes,
                carrier.clone(),
                session_id.clone(),
                label,
                send.clone(),
                text,
            )),
            stall: watches_for_stalls(label).then(|| {
                tokio::spawn(watch_for_stall(
                    channel.clone(),
                    session_id.clone(),
                    label,
                    send.clone(),
                ))
            }),
            reader: tokio::spawn(pump_channel_events(
                channel, reader, carrier, session_id, label, send,
            )),
        }
    }
}

/// Dropping the carrier is the channel no longer carrying: every task stops, and
/// the reader stopping is what releases the wire the intake's sessions ride.
impl Drop for DataChannelCarrier {
    fn drop(&mut self) {
        self.writer.abort();
        self.reader.abort();
        if let Some(stall) = self.stall.take() {
            stall.abort();
        }
    }
}

/// Which of [`NEGOTIATED_CHANNELS`] carries the stall watch.
///
/// The app channel, and only it. The term channel carries a stream whose send
/// buffer is MEANT to be full — that is what backpressure on a terminal flood
/// looks like — and both channels ride one SCTP association, so a path that has
/// stopped moving has stopped moving under the app channel too. One watch
/// answers for the peer, on the channel whose silence is never normal.
fn watches_for_stalls(label: &str) -> bool {
    label == "app"
}

/// What one channel's three tasks know about its send side, shared between them.
///
/// `handed` is every byte the writer has given the channel; `opened_at` is when
/// the wire actually came up, which the reader learns and the other two report.
/// Both are here rather than passed separately because they are one subject: how
/// this channel's outbound half has been doing, which is the whole of what the
/// stall watch and the `write_failed` line have to say.
#[derive(Default)]
struct ChannelSend {
    handed: AtomicU64,
    opened_at: OnceLock<Instant>,
    writing: AtomicBool,
}

impl ChannelSend {
    /// Bytes this channel has taken from the writer since it was created.
    fn handed(&self) -> u64 {
        self.handed.load(Ordering::Relaxed)
    }

    fn took(&self, bytes: usize) {
        self.handed.fetch_add(bytes as u64, Ordering::Relaxed);
    }

    /// How long this channel had been open, for a line about something that went
    /// wrong on it. `None` before the open event: a channel that failed during
    /// negotiation has no age to report, and reporting zero would read as one.
    fn age_ms(&self) -> Option<u128> {
        self.opened_at.get().map(|at| at.elapsed().as_millis())
    }
}

/// One reading of a channel's send side: what the writer has handed over, and
/// what SCTP has not released yet.
///
/// `outstanding` is the crate's `outstanding_bytes` rather than the browser's
/// `bufferedAmount`: it counts bytes still in the send pipeline as well as the
/// packetized ones, which is the number that actually drives this channel's
/// backpressure, so it is the number a stall is about.
#[derive(Clone, Copy)]
struct SendReading {
    handed: u64,
    outstanding: usize,
}

/// Whether the path under a channel is still moving bytes.
///
/// Kept as a value with one method so the rule can be tested without a peer
/// connection, a network, or twenty seconds of anybody's time.
#[derive(Default)]
struct StallWatch {
    /// Bytes SCTP had released as of the last reading.
    released: u64,
    /// How long it has released none.
    stalled_for: Duration,
}

impl StallWatch {
    /// One reading, `since_last` after the one before it. `Some(stalled_for)`
    /// when the path has moved nothing for the whole of [`DC_STALL_TIMEOUT`].
    ///
    /// Progress is measured as bytes RELEASED, cumulatively — not as the level
    /// in the buffer. The level is no use: a writer refilling behind a draining
    /// buffer holds it flat at the backpressure limit, and a phone pulling a
    /// 789 KB screenshot over a relayed path would look identical to a dead one.
    /// Released bytes only ever go up, and on a path that carries anything at
    /// all they go up inside two seconds.
    fn sample(&mut self, reading: SendReading, since_last: Duration) -> Option<Duration> {
        let released = reading.handed.saturating_sub(reading.outstanding as u64);
        let moved = released > self.released;
        self.released = released;
        // Nothing queued is not a stall, it is an idle channel — and an idle app
        // channel says nothing about the path either way. The browser's own probe
        // is what covers that case (spa/src/core/pathProbe.js).
        if reading.outstanding == 0 || moved {
            self.stalled_for = Duration::ZERO;
            return None;
        }
        self.stalled_for += since_last;
        (self.stalled_for >= DC_STALL_TIMEOUT).then_some(self.stalled_for)
    }
}

/// Watch this channel's send side, and close it when the path under it has
/// stopped carrying (task #30).
///
/// Closing is the sever: the app channel IS the connection as far as the browser
/// is concerned, so its close ends the session there and the client's recovery
/// mints a new one — the same edge a path that ICE noticed produces, five
/// seconds after the fault instead of a hundred and five.
async fn watch_for_stall(
    channel: Arc<dyn DataChannel>,
    session_id: String,
    label: &'static str,
    send: Arc<ChannelSend>,
) {
    let mut watch = StallWatch::default();
    loop {
        tokio::time::sleep(DC_STALL_POLL).await;
        // A channel that cannot be asked is a channel that has gone; its own
        // close is the report, and this watch has nothing left to watch.
        let Ok(outstanding) = channel.outstanding_bytes().await else {
            return;
        };
        let reading = SendReading {
            handed: send.handed(),
            outstanding,
        };
        let Some(stalled_for) = watch.sample(reading, DC_STALL_POLL) else {
            continue;
        };
        diagnostic(
            &session_id,
            &format!(
                "channel={label} write_stalled buffered_bytes={outstanding} stalled_ms={} channel_age_ms={}",
                stalled_for.as_millis(),
                send.age_ms().unwrap_or_default(),
            ),
        );
        let _ = channel.close().await;
        return;
    }
}

/// The channel's outbound half: every envelope for every session riding this
/// carrier, split into messages the channel can carry and handed over no
/// faster than it drains — the channel itself holds the writer at
/// [`DC_BUFFERED_HIGH`] and fails the send once it is closing.
async fn write_envelopes(
    channel: Arc<dyn DataChannel>,
    mut envelopes: mpsc::UnboundedReceiver<OutboundEnvelope>,
    carrier: CarrierHandle,
    session_id: String,
    label: &'static str,
    send: Arc<ChannelSend>,
    mut text: ChannelText,
) {
    // The asset lane shares this flag. A failed send, refusal or task abort
    // must release its app reservation even halfway through a frame.
    struct WriterGuard<'a>(&'a AtomicBool);
    impl Drop for WriterGuard<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::Release);
        }
    }
    let _writer = WriterGuard(&send.writing);
    while let Some(outbound) = tokio::select! {
        biased;
        _ = carrier.retired() => None,
        frame = envelopes.recv() => frame,
    } {
        // Held to the end of this pass: the frame is unsent until its last
        // message is, and turning it into text consumes it.
        let _unsent = outbound.unsent();
        let Some(json) = text.write(outbound) else {
            continue;
        };
        send.writing.store(true, Ordering::Release);
        for message in chunk::split(&json) {
            let result = tokio::select! {
                biased;
                _ = carrier.retired() => return,
                result = channel.send_text(&message) => result,
            };
            if result.is_err() {
                // What the frame was and how long the channel had carried, not
                // just that a write failed: the line that closed task #30's
                // session said neither, so the log could not say whether a
                // 789 KB attachment had been half-written into a dead path or a
                // 200-byte receipt had failed on a channel that never opened.
                diagnostic(
                    &session_id,
                    &format!(
                        "channel={label} write_failed frame_bytes={} part_bytes={} channel_age_ms={}",
                        json.len(),
                        message.len(),
                        send.age_ms().unwrap_or_default(),
                    ),
                );
                if carrier.is_app() {
                    carrier.retire();
                }
                return;
            }
            // Handed over, not delivered: what the stall watch measures is how
            // much of this SCTP releases, and it can only know the denominator
            // from here.
            send.took(message.len());
        }
        send.writing.store(!envelopes.is_empty(), Ordering::Release);
    }
}

/// What one negotiated channel's messages mean. An error is the word for why
/// the channel cannot go on, and is always fatal to it.
#[async_trait]
trait ChannelReader: Send + Sync {
    /// The wire came up.
    fn opened(&mut self) -> Result<(), &'static str>;

    async fn accept(
        &mut self,
        reassembler: &mut chunk::Reassembler,
        message: &[u8],
    ) -> Result<(), &'static str>;

    /// When the channel has waited too long for its client to prove itself.
    fn deadline(&self) -> Option<tokio::time::Instant>;
}

/// Take a remote offer, counting the event the core queues for it.
async fn apply_offer(
    negotiation: &mut Option<Negotiation>,
    connection: &Arc<dyn PeerConnection>,
    offer: RTCSessionDescription,
    configuration: RTCConfiguration,
) -> Result<(), RtcError> {
    let stable = connection.pending_remote_description().await.is_none();
    let applied = connection.set_remote_description(offer).await;
    if stable && connection.pending_remote_description().await.is_some() {
        // The core left stable, so it queued a have-remote-offer event,
        // whether or not the rest of the offer applied.
        if let Some(open) = negotiation.as_mut() {
            open.offers_queued += 1;
        }
        if applied.is_err() {
            // A refused description does not wake the driver, and a failed
            // core has no timer that would, so the close waiting on this
            // event would wait for unrelated activity or the driver's
            // day-long fallback. Any driver event makes it drain; the
            // configuration is the one just applied.
            let _ = connection.set_configuration(configuration).await;
        }
    }
    applied?;
    Ok(())
}

/// The channel's inbound half: what the wire says happened, in the wire's own
/// vocabulary. A message goes to the carrier that rides this channel; one that
/// carrier cannot go on from closes the channel.
async fn pump_channel_events(
    channel: Arc<dyn DataChannel>,
    mut reader: Box<dyn ChannelReader>,
    carrier: CarrierHandle,
    session_id: String,
    label: &'static str,
    send: Arc<ChannelSend>,
) {
    let mut reassembler = chunk::Reassembler::default();
    loop {
        let handled = match next_event(channel.as_ref(), &carrier, reader.deadline()).await {
            Err(expired) => Err(expired),
            Ok(None) => break,
            Ok(Some(DataChannelEvent::OnOpen)) => {
                // The one place that knows when the wire actually came up, which
                // is what "how long had it been open" is measured from.
                let _ = send.opened_at.set(Instant::now());
                diagnostic(&session_id, &format!("channel={label} opened"));
                reader.opened()
            }
            Ok(Some(DataChannelEvent::OnMessage(message))) => {
                accept_while_open(
                    channel.as_ref(),
                    &carrier,
                    reader.as_mut(),
                    &mut reassembler,
                    &message.data,
                )
                .await
            }
            Ok(Some(DataChannelEvent::OnClose)) => {
                diagnostic(&session_id, &format!("channel={label} closed"));
                break;
            }
            Ok(Some(_)) => Ok(()),
        };
        if let Err(reason) = handled {
            diagnostic(&session_id, &format!("channel={label} {reason}"));
            let _ = channel.close().await;
            break;
        }
    }
    diagnostic(&session_id, &format!("channel={label} reader_ended"));
}

/// The channel's next event, unless its client had until `deadline` to say
/// something and did not. A retired carrier has no further events, whatever the
/// channel still holds.
async fn next_event(
    channel: &dyn DataChannel,
    carrier: &CarrierHandle,
    deadline: Option<tokio::time::Instant>,
) -> Result<Option<DataChannelEvent>, &'static str> {
    let expired = async {
        match deadline {
            Some(deadline) => tokio::time::sleep_until(deadline).await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        biased;
        _ = carrier.retired() => {
            if carrier.output_overflowed() {
                Err("output_queue_overflow")
            } else if carrier.is_app() {
                Err("app_carrier_retired")
            } else {
                Ok(None)
            }
        }
        _ = expired => Err("bind_timed_out"),
        event = channel.poll() => Ok(event),
    }
}

async fn accept_while_open(
    channel: &dyn DataChannel,
    carrier: &CarrierHandle,
    reader: &mut dyn ChannelReader,
    reassembler: &mut chunk::Reassembler,
    message: &[u8],
) -> Result<(), &'static str> {
    // Poll the independent native state only while intake is parked. Polling
    // the event stream here would read past the backpressured ordered frame.
    tokio::select! {
        biased;
        _ = carrier.retired() => Err(if carrier.output_overflowed() {
            "output_queue_overflow"
        } else {
            "retired_while_parked"
        }),
        accepted = reader.accept(reassembler, message) => accepted,
        _ = channel_closed(channel) => Err("closed_while_parked"),
    }
}

async fn channel_closed(channel: &dyn DataChannel) {
    loop {
        if matches!(
            channel.ready_state().await,
            Ok(RTCDataChannelState::Closing | RTCDataChannelState::Closed) | Err(_)
        ) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// This channel as one of the wires the intake's sessions ride. Dropping it —
/// the channel closing, the peer being torn down, the task being aborted — is
/// one carrier released, and the teardown rule decides from there whether a
/// session ended with it.
struct RidingChannel {
    intake: Arc<FrameIntake>,
    carrier: CarrierHandle,
}

#[async_trait]
impl ChannelReader for RidingChannel {
    fn opened(&mut self) -> Result<(), &'static str> {
        Ok(())
    }

    fn deadline(&self) -> Option<tokio::time::Instant> {
        None
    }

    /// One message off this channel, as far as it goes: the text of a part or
    /// of a whole envelope, then the reassembly it completes, then the intake,
    /// which owns what a frame means. A message that is not an envelope this
    /// carrier can honour is dropped by the frame module's rule; only a
    /// reassembly that cannot be finished comes back as an error, and that one
    /// is fatal to the channel.
    async fn accept(
        &mut self,
        reassembler: &mut chunk::Reassembler,
        message: &[u8],
    ) -> Result<(), &'static str> {
        let Ok(text) = std::str::from_utf8(message) else {
            return Ok(());
        };
        let Some(envelope_json) = reassembler.accept(text).map_err(|_| "reassembly_failed")? else {
            return Ok(());
        };
        let Ok(envelope) = serde_json::from_str(&envelope_json) else {
            return Ok(());
        };
        if let Err(refused) = self.intake.accept(envelope, &self.carrier).await {
            carrier::drop_frame_error(&refused);
        }
        Ok(())
    }
}

impl Drop for RidingChannel {
    fn drop(&mut self) {
        self.intake.close_carrier(&self.carrier);
    }
}

#[cfg(test)]
pub mod recording {
    //! The peer the signaling stage ships against: it negotiates nothing and
    //! records everything it was given, so a test can say what reached the peer
    //! and what the peer was allowed to push back.

    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;
    use tokio::sync::{Notify, Semaphore};

    /// Everything one recording peer was handed.
    #[derive(Default)]
    struct PeerRecord {
        offers: Vec<(String, Vec<Value>)>,
        remote_candidates: Vec<Value>,
        closed: bool,
        /// The sender of the latest offer — the peer keeps only that one.
        signaling: Option<SessionSender>,
    }

    /// Holds every answer until a test lets it go, so "a close arrived while the
    /// offer was still being answered" is an order of events rather than a bet
    /// on wall-clock time.
    pub struct AnswerGate {
        /// One permit per answer that has reached the gate, so a test that asks
        /// after the fact still hears about it.
        answering: Semaphore,
        release: Notify,
        open: AtomicBool,
    }

    impl AnswerGate {
        pub fn new() -> Arc<Self> {
            Arc::new(AnswerGate {
                answering: Semaphore::new(0),
                release: Notify::new(),
                open: AtomicBool::new(false),
            })
        }

        pub async fn wait_until_answering(&self) {
            self.answering
                .acquire()
                .await
                .expect("a peer is answering")
                .forget();
        }

        pub fn release(&self) {
            self.release.notify_waiters();
        }

        /// Release every held answer and hold none from here on.
        pub fn open(&self) {
            self.open.store(true, Ordering::SeqCst);
            self.release();
        }

        pub async fn hold(&self) {
            let waiting = self.release.notified();
            self.answering.add_permits(1);
            if !self.open.load(Ordering::SeqCst) {
                waiting.await;
            }
        }
    }

    pub struct RecordingPeer {
        record: Mutex<PeerRecord>,
        gate: Option<Arc<AnswerGate>>,
        refuses_offers: bool,
        closing: Notify,
        ice_failed: AtomicBool,
        on_ice_failed: Mutex<Option<IceFailedHook>>,
        retired: AtomicBool,
        close_attempts: AtomicUsize,
    }

    impl RecordingPeer {
        pub fn offers(&self) -> Vec<(String, Vec<Value>)> {
            self.record.lock().unwrap().offers.clone()
        }

        pub fn remote_candidates(&self) -> Vec<Value> {
            self.record.lock().unwrap().remote_candidates.clone()
        }

        pub fn is_closed(&self) -> bool {
            self.record.lock().unwrap().closed
        }

        /// What the peer's ICE agent reports when every pair has failed.
        pub fn fail_ice(&self) {
            self.ice_failed.store(true, Ordering::SeqCst);
            let hook = self.on_ice_failed.lock().unwrap().clone();
            if let Some(hook) = hook {
                hook();
            }
        }

        /// An ICE restart that found a working pair again.
        pub fn recover_ice(&self) {
            self.ice_failed.store(false, Ordering::SeqCst);
        }

        /// How many times something asked to close this peer as superseded.
        pub fn close_attempts(&self) -> usize {
            self.close_attempts.load(Ordering::SeqCst)
        }

        /// Wait for this peer to be torn down, however far away the teardown
        /// was spawned — an order of events rather than a wall-clock bet.
        pub async fn closed(&self) {
            while !self.is_closed() {
                self.closing.notified().await;
            }
        }

        /// Trickle one of the bridge's candidates back over the carrier the
        /// latest offer arrived on.
        pub fn trickle(&self, candidate: Value) -> bool {
            let signaling = self.record.lock().unwrap().signaling.clone();
            match signaling {
                Some(signaling) => trickle_candidate(&signaling, candidate),
                None => false,
            }
        }
    }

    #[async_trait]
    impl SessionPeer for RecordingPeer {
        fn ice_failed(&self) -> bool {
            self.ice_failed.load(Ordering::SeqCst)
        }

        fn on_ice_failed(&self, hook: IceFailedHook) {
            *self.on_ice_failed.lock().unwrap() = Some(hook);
        }

        async fn close_if_ice_failed(&self, unregister: Box<dyn FnOnce() + Send>) -> bool {
            self.close_attempts.fetch_add(1, Ordering::SeqCst);
            if !self.ice_failed() || self.retired.swap(true, Ordering::SeqCst) {
                return false;
            }
            unregister();
            self.close().await;
            true
        }

        async fn answer(
            &self,
            offer_sdp: &str,
            ice_servers: &[Value],
            signaling: SessionSender,
        ) -> Result<String, RtcError> {
            {
                let mut record = self.record.lock().unwrap();
                record
                    .offers
                    .push((offer_sdp.to_string(), ice_servers.to_vec()));
                record.signaling = Some(signaling);
            }
            if let Some(gate) = &self.gate {
                gate.hold().await;
            }
            if self.retired.load(Ordering::SeqCst) {
                return Err(RtcError::Retired(offer_sdp.to_string()));
            }
            if self.is_closed() {
                return Err(RtcError::Closed(offer_sdp.to_string()));
            }
            if self.refuses_offers {
                return Err(RtcError::Refused(offer_sdp.to_string()));
            }
            Ok(format!("answer-to:{offer_sdp}"))
        }

        async fn add_remote_candidate(&self, candidate: Value) -> Result<(), RtcError> {
            self.record
                .lock()
                .unwrap()
                .remote_candidates
                .push(candidate);
            Ok(())
        }

        async fn close(&self) {
            self.record.lock().unwrap().closed = true;
            self.closing.notify_one();
        }
    }

    #[derive(Default)]
    pub struct RecordingPeerFactory {
        opened: Mutex<HashMap<String, Arc<RecordingPeer>>>,
        offered_hints: Mutex<Vec<Option<uuid::Uuid>>>,
        opens: AtomicUsize,
        gate: Mutex<Option<Arc<AnswerGate>>>,
        refuse_offers: AtomicBool,
        /// Run as each peer is built, before it exists: where a test puts
        /// the thing that happens while an offer's peer is being made.
        /// Cloned out of its lock before it runs, so the thing may itself be
        /// an offer through this factory.
        on_open: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    }

    impl RecordingPeerFactory {
        pub fn new() -> Arc<Self> {
            Arc::new(RecordingPeerFactory::default())
        }

        /// Make every answer from here on wait for the returned gate.
        pub fn hold_answers(&self) -> Arc<AnswerGate> {
            let gate = AnswerGate::new();
            *self.gate.lock().unwrap() = Some(gate.clone());
            gate
        }

        /// Make every peer opened from here on refuse the offers it is given —
        /// the malformed or unusable SDP a real peer connection reports.
        pub fn fail_answers(&self) {
            self.refuse_offers.store(true, Ordering::SeqCst);
        }

        /// Run `hook` while each peer is being built.
        pub fn on_open(&self, hook: impl Fn() + Send + Sync + 'static) {
            *self.on_open.lock().unwrap() = Some(Arc::new(hook));
        }

        pub fn peer_of(&self, session_id: &str) -> Option<Arc<RecordingPeer>> {
            self.opened.lock().unwrap().get(session_id).cloned()
        }

        /// How many peers were built, not how many sessions hold one: a second
        /// peer for one session is the regression these tests watch for.
        pub fn opened_count(&self) -> usize {
            self.opens.load(Ordering::SeqCst)
        }

        pub fn offered_hints(&self) -> Vec<Option<uuid::Uuid>> {
            self.offered_hints.lock().unwrap().clone()
        }
    }

    impl SessionPeerFactory for RecordingPeerFactory {
        fn open_for_client(
            &self,
            session_id: &str,
            client_hint: Option<uuid::Uuid>,
        ) -> Result<Arc<dyn SessionPeer>, RtcError> {
            self.offered_hints.lock().unwrap().push(client_hint);
            self.open(session_id)
        }

        fn open(&self, session_id: &str) -> Result<Arc<dyn SessionPeer>, RtcError> {
            let hook = self.on_open.lock().unwrap().clone();
            if let Some(hook) = hook {
                hook();
            }
            let peer = Arc::new(RecordingPeer {
                record: Mutex::new(PeerRecord::default()),
                gate: self.gate.lock().unwrap().clone(),
                refuses_offers: self.refuse_offers.load(Ordering::SeqCst),
                closing: Notify::new(),
                ice_failed: AtomicBool::new(false),
                on_ice_failed: Mutex::new(None),
                retired: AtomicBool::new(false),
                close_attempts: AtomicUsize::new(0),
            });
            self.opens.fetch_add(1, Ordering::SeqCst);
            self.opened
                .lock()
                .unwrap()
                .insert(session_id.to_string(), peer.clone());
            Ok(peer)
        }
    }
}

/// The fence around a session's peer: what an offer, a candidate, a close and
/// a session's end may do once the opening they came from has ended.
#[cfg(test)]
mod opening_fence_tests {
    use super::recording::RecordingPeerFactory;
    use super::*;
    use crate::carrier::SessionSender;

    fn peers() -> (Arc<SessionPeers>, Arc<RecordingPeerFactory>) {
        let factory = RecordingPeerFactory::new();
        (SessionPeers::with_factory(factory.clone()), factory)
    }

    /// The verbs finish their peer's async work on the calling thread, the
    /// way a handler on the blocking pool does, so they run there.
    async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
        tokio::task::spawn_blocking(work).await.unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_a_peer_does_not_let_its_session_rotate_or_forget_the_hint() {
        let (peers, factory) = peers();
        let sender = SessionSender::detached("hint-session");
        let first = uuid::Uuid::new_v4();
        let next = uuid::Uuid::new_v4();
        for hint in [None, Some(first), Some(next), None] {
            let peers = peers.clone();
            let sender = sender.clone();
            blocking(move || {
                peers
                    .offer_with_client("v=0", &[], sender.clone(), hint, None)
                    .unwrap();
                peers.close(&sender).unwrap();
            })
            .await;
        }
        sender.opening_ended();
        let replacement = SessionSender::detached("hint-session");
        blocking(move || peers.offer_with_client("v=0", &[], replacement, Some(next), None))
            .await
            .unwrap();
        assert_eq!(
            factory.offered_hints().as_slice(),
            &[None, Some(first), Some(first), Some(first), Some(next)]
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_offer_from_an_ended_opening_is_refused_and_opens_no_peer() {
        let (peers, factory) = peers();
        let sender = SessionSender::detached("s-1");
        sender.opening_ended();
        let offered = {
            let peers = Arc::clone(&peers);
            blocking(move || peers.offer("v=0", &[], sender)).await
        };
        assert!(matches!(offered, Err(RtcError::Ended(_))), "{offered:?}");
        assert_eq!(factory.opened_count(), 0, "no peer was so much as built");
        assert_eq!(peers.count(), 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_opening_that_ends_while_its_peer_is_built_is_left_no_peer() {
        let (peers, factory) = peers();
        let sender = SessionSender::detached("s-1");
        let ending = sender.clone();
        factory.on_open(move || ending.opening_ended());
        let offered = {
            let peers = Arc::clone(&peers);
            blocking(move || peers.offer("v=0", &[], sender)).await
        };
        assert!(matches!(offered, Err(RtcError::Ended(_))), "{offered:?}");
        assert_eq!(
            peers.count(),
            0,
            "nothing stays registered for a session that is gone"
        );
        assert!(
            factory.peer_of("s-1").unwrap().is_closed(),
            "the peer built for nobody was closed"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_earlier_opening_s_close_and_candidates_leave_the_next_opening_s_peer_alone() {
        let (peers, factory) = peers();
        let first = SessionSender::detached("s-1");
        {
            let (peers, first) = (Arc::clone(&peers), first.clone());
            blocking(move || peers.offer("v=0 first", &[], first))
                .await
                .unwrap();
        }
        let stale = factory.peer_of("s-1").unwrap();
        first.opening_ended();
        // The same id, opened again: a new opening with a peer of its own,
        // which displaces the one the ended opening left behind.
        let second = SessionSender::detached("s-1");
        {
            let (peers, second) = (Arc::clone(&peers), second.clone());
            blocking(move || peers.offer("v=0 second", &[], second))
                .await
                .unwrap();
        }
        assert_eq!(factory.opened_count(), 2);
        assert!(
            stale.is_closed(),
            "the ended opening's peer was closed, not left"
        );
        let current = factory.peer_of("s-1").unwrap();

        let closed = {
            let (peers, first) = (Arc::clone(&peers), first.clone());
            blocking(move || peers.close(&first)).await
        };
        assert!(matches!(closed, Err(RtcError::Ended(_))), "{closed:?}");
        let trickled = {
            let (peers, first) = (Arc::clone(&peers), first.clone());
            blocking(move || peers.candidate(&first, json!({ "candidate": "late" }))).await
        };
        assert!(matches!(trickled, Err(RtcError::Ended(_))), "{trickled:?}");
        assert!(!current.is_closed(), "the next opening's peer is untouched");
        assert!(current.remote_candidates().is_empty());

        // The ended opening's close frame, run late: it ends nothing of the
        // new opening's.
        peers.end_session("s-1");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(peers.count(), 1);
        assert!(!current.is_closed());

        // And once the new opening ends, its close frame takes its peer.
        second.opening_ended();
        peers.end_session("s-1");
        current.closed().await;
        assert_eq!(peers.count(), 0);
    }

    /// The interleaving the round-2 review reproduced: an offer's opening
    /// ends while its peer is being built, the same id is opened again and
    /// negotiates a peer of its own, and only then does the old offer get to
    /// the map. It finds a peer that is not its opening's — and that peer is
    /// the live opening's, not a stale one to close. The old offer closes
    /// what it built, is refused, and the new opening's peer is untouched.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_old_offer_that_arrives_after_the_next_opening_leaves_its_peer_alone() {
        let (peers, factory) = peers();
        let first = SessionSender::detached("s-1");
        let second = SessionSender::detached("s-1");
        let new_opening_s_peer: Arc<Mutex<Option<Arc<super::recording::RecordingPeer>>>> =
            Arc::new(Mutex::new(None));
        {
            // While the first offer's peer is being built: its opening ends,
            // and the second opening offers and is answered. Once only — the
            // second offer builds a peer through this same factory.
            let (peers, factory, first, second) = (
                Arc::clone(&peers),
                Arc::clone(&factory),
                first.clone(),
                second.clone(),
            );
            let stash = Arc::clone(&new_opening_s_peer);
            let once = std::sync::atomic::AtomicBool::new(false);
            factory.clone().on_open(move || {
                if once.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    return;
                }
                first.opening_ended();
                peers
                    .offer("v=0 second", &[], second.clone())
                    .expect("the new opening's offer is answered");
                *stash.lock().unwrap() = factory.peer_of("s-1");
            });
        }
        let old_offer = {
            let (peers, first) = (Arc::clone(&peers), first.clone());
            blocking(move || peers.offer("v=0 first", &[], first)).await
        };
        assert!(
            matches!(old_offer, Err(RtcError::Ended(_))),
            "{old_offer:?}"
        );
        assert_eq!(factory.opened_count(), 2);

        let current = new_opening_s_peer
            .lock()
            .unwrap()
            .clone()
            .expect("the new opening negotiated a peer while the old offer was stalled");
        assert!(
            !current.is_closed(),
            "the old offer must not close the new opening's live peer"
        );
        assert_eq!(
            peers.count(),
            1,
            "the new opening's peer is still registered"
        );
        let trickled = {
            let (peers, second) = (Arc::clone(&peers), second.clone());
            blocking(move || peers.candidate(&second, json!({ "candidate": "live" }))).await
        };
        assert!(trickled.is_ok(), "{trickled:?}");
        assert_eq!(
            current.remote_candidates().len(),
            1,
            "the live opening's candidates reach its own peer"
        );
    }
}

#[cfg(test)]
mod channel_writer_tests {
    use super::*;
    use crate::transport::Envelope;

    fn envelope(session_id: &str) -> Envelope {
        Envelope {
            version: 1,
            session_id: session_id.into(),
            route_to: format!("session:{session_id}"),
            nonce: "bm9uY2U=".into(),
            ciphertext: "Y2lwaGVy".into(),
        }
    }

    /// A channel is the wire that adds nothing: the envelope is the message.
    #[test]
    fn a_frame_goes_onto_the_channel_as_the_envelope_itself() {
        let outbound = OutboundEnvelope::new(envelope("s-1"));

        let text = ChannelText::of(false)
            .write(outbound.clone())
            .expect("the channel carries it");

        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            serde_json::to_value(envelope("s-1")).unwrap()
        );
    }

    /// Rule 7's other half: an accept is representable on a channel, and it is
    /// the same object the relay sends — a direct-mode rendezvous reading this
    /// wire needs no second shape.
    #[test]
    fn an_accept_goes_onto_the_channel_as_the_same_session_accept_the_relay_sends() {
        let outbound = OutboundEnvelope::SessionAccept {
            session_id: "s-1".into(),
            envelope: envelope("s-1"),
            unsent: Default::default(),
        };

        let text = ChannelText::of(false)
            .write(outbound.clone())
            .expect("the channel carries it");

        let wire: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(wire["type"], "session_accept");
        assert_eq!(wire["session_id"], "s-1");
        assert_eq!(
            wire["envelope"],
            serde_json::to_value(envelope("s-1")).unwrap()
        );
    }
}

#[cfg(test)]
mod trickle_tests {
    use super::*;

    /// What the crate hands this module is `sdpMid: ""` — its own hard-coded
    /// default (`rtc`'s `RTCIceCandidate::to_json`) — and an empty mid is a mid
    /// no m-section has. `addIceCandidate` rejects a non-null `sdpMid` that
    /// matches no section, so a spec-conformant browser drops the candidate
    /// whole rather than falling back to the index beside it. The one BUNDLE
    /// section this session negotiated is what places it, read off the answer
    /// this peer sent.
    #[test]
    fn a_trickled_candidate_names_the_bundle_section_the_answer_gave_it() {
        let gathered = json!({
            "candidate": "candidate:1 1 udp 2130706431 192.168.1.9 48861 typ host",
            "sdpMid": "",
            "sdpMLineIndex": 0,
            "usernameFragment": Value::Null,
        });

        let placed = placed_in_bundle(gathered.clone(), Some("0"));

        assert_eq!(placed["sdpMid"], "0");
        assert_eq!(placed["sdpMLineIndex"], 0);
        assert_eq!(placed["candidate"], gathered["candidate"]);
        assert_eq!(
            placed_in_bundle(gathered.clone(), Some("data"))["sdpMid"],
            "data",
            "whatever the browser's offer named the section"
        );
        assert_eq!(
            placed_in_bundle(gathered, None)["sdpMid"],
            Value::Null,
            "a mid this peer does not know yet is null, never the empty string: \
             a null mid is what says `place it by the index`"
        );
    }

    /// Gathering starts with the local description, so a candidate can be sent
    /// before the peer has read the mid off its answer. That one is placed by
    /// the index. Once `answer` returns, every candidate names the section.
    #[tokio::test]
    async fn a_candidate_names_its_section_once_the_peer_has_answered() {
        use rtc::peer_connection::RTCPeerConnectionBuilder;

        let peer = superseded_tests::webrtc_peer("s-named");
        let (signaling, mut pushes, key) = SessionSender::observable("s-named");
        let mut trickled = |name: &str| {
            peer.signaling
                .trickle(json!({ "candidate": name, "sdpMid": "", "sdpMLineIndex": 0 }));
            // The peer's own gathering pushes here too.
            std::iter::from_fn(|| pushes.try_recv().ok())
                .map(|push| SessionSender::decrypt_push(&key, &push)["candidate"].clone())
                .find(|candidate| candidate["candidate"] == name)
                .expect("the candidate was pushed")
        };
        peer.signaling.hold(signaling.clone(), None);

        let early = trickled("before the answer");
        assert_eq!(early["sdpMid"], Value::Null, "{early}");
        assert_eq!(early["sdpMLineIndex"], 0, "{early}");

        let mut browser = RTCPeerConnectionBuilder::new().build().unwrap();
        browser.create_data_channel("app", None).unwrap();
        let offer = browser.create_offer(None).unwrap().sdp;
        peer.answer(&offer, &[], signaling).await.unwrap();

        let named = trickled("after the answer");
        assert_eq!(named["sdpMid"], "0", "{named}");
        assert_eq!(named["sdpMLineIndex"], 0, "{named}");
        peer.close().await;
    }

    /// The mid comes off the answer this peer sent, because that is the
    /// document the candidate belongs to. One m-section is all a data-only
    /// session has, and BUNDLE puts every candidate on it.
    #[test]
    fn the_bundle_mid_is_the_one_the_local_description_states() {
        let answer = "v=0\r\n\
                      o=- 1 1 IN IP4 0.0.0.0\r\n\
                      s=-\r\n\
                      t=0 0\r\n\
                      a=group:BUNDLE 0\r\n\
                      m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n\
                      a=mid:0\r\n\
                      a=sctp-port:5000\r\n";

        assert_eq!(bundle_mid_of(answer).as_deref(), Some("0"));
        assert_eq!(
            bundle_mid_of(&answer.replace("a=mid:0", "a=mid:data")).as_deref(),
            Some("data")
        );
        assert_eq!(
            bundle_mid_of("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"),
            None,
            "an SDP with no mid at all places nothing"
        );
    }

    #[tokio::test]
    async fn closing_a_peer_releases_its_diagnostic_channel_handles() {
        let (handler, _) = crate::carrier::testing::reporting_handler();
        let intake = FrameIntake::new(handler, crate::transport::generate_transport_keypair());
        let signaling = Arc::new(Trickling::default());
        let (channel, outgoing) = CarrierHandle::open_channel();
        signaling.diagnostic_channel(intake.clone(), channel);
        let peer = WebrtcPeer {
            closed: AtomicBool::default(),
            session_id: "closed-peer".into(),
            intake,
            policy: Arc::new(IcePolicy::default()),
            signaling: signaling.clone(),
            remote: remote::RemoteCandidates::new(
                "closed-peer".into(),
                None,
                Arc::new(|_| {}),
                Arc::new(mdns::LanAddressCache::new()),
                None,
            ),
            check_pending_direct_pairs: true,
            host_candidate_sweep: true,
            negotiation: Arc::new(tokio::sync::Mutex::new(None)),
            ice: Arc::default(),
            voice: None,
            peer_voice: Mutex::default(),
            peer_assets: Mutex::default(),
            payloads: OnceLock::new(),
        };
        assert!(!outgoing.is_closed());
        peer.close().await;
        assert!(
            outgoing.is_closed(),
            "closing the peer drops retained outbound senders"
        );
        assert!(signaling.diagnostic_channels.lock().unwrap().is_empty());
    }

    #[test]
    fn a_bridge_candidate_reaches_the_client_as_an_rtc_ice_push() {
        let (signaling, mut pushes, key) = SessionSender::observable("s-trickle");

        assert!(trickle_candidate(
            &signaling,
            json!({ "candidate": "candidate:1 1 udp", "sdpMid": "0" })
        ));

        let pushed = SessionSender::decrypt_push(
            &key,
            &pushes.try_recv().expect("the candidate was pushed"),
        );
        assert_eq!(pushed["type"], "rtc.ice");
        assert_eq!(pushed["candidate"]["candidate"], "candidate:1 1 udp");
    }

    #[test]
    fn a_bridge_with_no_peer_transport_opens_nothing() {
        assert!(matches!(
            NoPeerFactory.open("s-1"),
            Err(RtcError::Unavailable)
        ));
    }
}

#[cfg(test)]
mod peer_transport_tests {
    use super::*;

    /// The api answers Cloudflare's array verbatim when a TURN key is
    /// configured and a bare STUN entry when none is; both reach the peer as
    /// the same list, so neither shape may be the one that parses.
    #[test]
    fn a_credentialed_server_and_a_bare_stun_one_are_both_taken() {
        let credentialed = offered_server(&json!({
            "urls": ["turn:turn.cloudflare.com:3478?transport=udp"],
            "username": "user-1",
            "credential": "secret-1",
        }));
        assert_eq!(
            credentialed.urls,
            vec!["turn:turn.cloudflare.com:3478?transport=udp".to_string()]
        );
        assert_eq!(credentialed.username, "user-1");

        let stun_only = offered_server(&json!({ "urls": ["stun:stun.cloudflare.com:3478"] }));
        assert_eq!(
            stun_only.urls,
            vec!["stun:stun.cloudflare.com:3478".to_string()]
        );
        assert!(stun_only.username.is_empty());
    }

    #[test]
    fn a_single_url_is_the_same_server_as_a_list_of_one() {
        let one = offered_server(&json!({ "urls": "stun:stun.cloudflare.com:3478" }));

        assert_eq!(one.urls, vec!["stun:stun.cloudflare.com:3478".to_string()]);
    }
}

#[cfg(test)]
mod negotiated_path_tests {
    use super::NegotiatedPath;

    /// TURN egress bills whichever end allocated the relay, and the common
    /// shape is the browser's: a device on a home box pairs its own host
    /// candidate with the browser's relay one. A log that named only the
    /// device's end would count exactly that session as free.
    #[test]
    fn a_pair_with_a_relay_on_either_end_is_billed() {
        assert!(NegotiatedPath::new("host", "relay").billed());
        assert!(NegotiatedPath::new("relay", "host").billed());
        assert!(NegotiatedPath::new("relay", "relay").billed());
        assert!(!NegotiatedPath::new("host", "srflx").billed());
        assert!(!NegotiatedPath::new("unknown", "unknown").billed());
    }

    /// A remote the report has no entry for is one the ICE agent made for
    /// itself off a connectivity check that arrived before the browser's
    /// trickled candidate did — a peer-reflexive candidate, the only kind an
    /// agent creates on its own. The line says so instead of `unknown`, which
    /// is reserved for a report with no nominated pair at all.
    #[test]
    fn a_remote_the_report_never_registered_is_peer_reflexive() {
        let path = NegotiatedPath::from_report_ends(Some("host"), None);
        assert_eq!(path.to_string(), "host/prflx candidates");
        assert!(!path.billed());
        assert_eq!(
            NegotiatedPath::from_report_ends(None, None).to_string(),
            "unknown/unknown candidates",
            "no nominated pair is still unknown at both ends"
        );
    }

    /// The line states the billing fact itself, so the ops count greps for a
    /// phrase the bridge asserts rather than a rule the reader applies to one
    /// side of the pair.
    #[test]
    fn the_log_line_names_both_ends_and_states_the_bill() {
        assert_eq!(
            NegotiatedPath::new("host", "relay").to_string(),
            "host/relay candidates (TURN, billed)"
        );
        assert_eq!(
            NegotiatedPath::new("host", "srflx").to_string(),
            "host/srflx candidates"
        );
        assert_eq!(
            NegotiatedPath::new("unknown", "unknown").to_string(),
            "unknown/unknown candidates"
        );
    }
}

#[cfg(test)]
mod stall_tests {
    use super::*;

    /// One reading, in the two numbers the watch is given.
    fn reading(handed: u64, outstanding: usize) -> SendReading {
        SendReading {
            handed,
            outstanding,
        }
    }

    /// Feed the watch a series of readings one poll apart, and answer with the
    /// first verdict it reaches.
    fn watched(readings: &[SendReading]) -> Option<Duration> {
        let mut watch = StallWatch::default();
        for one in readings {
            if let Some(stalled) = watch.sample(*one, DC_STALL_POLL) {
                return Some(stalled);
            }
        }
        None
    }

    /// The fault: bytes handed over, none released, for the whole timeout. This
    /// is what task #30's session looked like for 105 seconds while ICE called
    /// the path connected.
    #[test]
    fn a_buffer_that_releases_nothing_is_a_dead_path() {
        let polls = (DC_STALL_TIMEOUT.as_secs() / DC_STALL_POLL.as_secs()) as usize;
        let stuck: Vec<_> = (0..polls).map(|_| reading(4096, 4096)).collect();

        assert_eq!(watched(&stuck), Some(DC_STALL_TIMEOUT));
    }

    /// And not one poll sooner: the timeout is the whole point of the number.
    #[test]
    fn nineteen_seconds_of_silence_is_not_yet_a_verdict() {
        let polls = (DC_STALL_TIMEOUT.as_secs() / DC_STALL_POLL.as_secs()) as usize - 1;
        let stuck: Vec<_> = (0..polls).map(|_| reading(4096, 4096)).collect();

        assert_eq!(watched(&stuck), None);
    }

    #[test]
    fn turn_renewal_ack_just_before_stall_deadline_resets_watch() {
        let mut watch = StallWatch::default();
        let just_before = DC_STALL_TIMEOUT - Duration::from_millis(2);
        assert_eq!(watch.sample(reading(4096, 4096), just_before), None);
        // The retransmission is acknowledged while more bytes are still queued.
        assert_eq!(
            watch.sample(reading(8192, 4096), Duration::from_millis(1)),
            None
        );
        assert_eq!(watch.sample(reading(8192, 4096), just_before), None);
        assert_eq!(watch.sample(reading(8192, 0), DC_STALL_POLL), None);
    }

    /// The false positive this must never produce: a phone on a relayed path
    /// pulling a 789 KB screenshot. The buffer sits pinned at the backpressure
    /// limit for the whole download — the level never falls, because the writer
    /// refills it the instant SCTP releases anything — and the path is perfectly
    /// healthy. Only the RELEASED count can tell this from a dead wire.
    #[test]
    fn a_full_buffer_that_is_draining_is_a_slow_link_and_not_a_dead_one() {
        let limit = DC_BUFFERED_HIGH;
        let mut handed = limit as u64;
        let mut readings = Vec::new();
        // Two minutes of a link moving 32 KB per poll with the buffer never
        // dropping below the limit.
        for _ in 0..60 {
            handed += 32 * 1024;
            readings.push(reading(handed, limit));
        }

        assert_eq!(watched(&readings), None);
    }

    /// An app channel with nothing queued says nothing about the path either
    /// way, so it is never a stall. The browser's own probe covers that case.
    #[test]
    fn an_idle_channel_is_never_a_stall() {
        let idle: Vec<_> = (0..120).map(|_| reading(900, 0)).collect();

        assert_eq!(watched(&idle), None);
    }

    /// A stall that clears is forgotten: the clock is about the path now, not
    /// about the worst minute it ever had.
    #[test]
    fn a_path_that_starts_moving_again_starts_the_clock_over() {
        let polls = (DC_STALL_TIMEOUT.as_secs() / DC_STALL_POLL.as_secs()) as usize;
        let mut readings: Vec<_> = (0..polls - 1).map(|_| reading(4096, 4096)).collect();
        readings.push(reading(4096, 0)); // it drained
        readings.extend((0..polls - 1).map(|_| reading(8192, 4096)));

        assert_eq!(watched(&readings), None);
    }

    /// The watch rides the app channel alone: the term channel's full buffer is
    /// backpressure working, and one SCTP association means one verdict.
    #[test]
    fn only_the_app_channel_is_watched() {
        let watched: Vec<_> = NEGOTIATED_CHANNELS
            .iter()
            .filter(|(label, _)| watches_for_stalls(label))
            .map(|(label, _)| *label)
            .collect();

        assert_eq!(watched, vec!["app"]);
    }

    /// A channel that failed before it ever opened has no age to report, and
    /// reporting zero would read as one.
    #[test]
    fn a_channel_that_never_opened_reports_no_age() {
        let send = ChannelSend::default();
        assert_eq!(send.age_ms(), None);

        let _ = send.opened_at.set(Instant::now());
        assert!(send.age_ms().is_some());
    }

    /// Every part the writer hands over counts, because the stall watch's
    /// denominator is what the channel was given.
    #[test]
    fn handing_bytes_over_counts_them() {
        let send = ChannelSend::default();
        assert_eq!(send.handed(), 0);

        send.took(1200);
        send.took(800);

        assert_eq!(send.handed(), 2000);
    }
}

#[cfg(test)]
mod ice_diagnostic_tests {
    use super::*;
    use log::Log;

    pub(super) fn with_ice_credentials(offer: &str, fragment: &str, password: &str) -> String {
        offer
            .split_inclusive('\n')
            .map(|line| {
                if line.starts_with("a=ice-ufrag:") {
                    format!("a=ice-ufrag:{fragment}\r\n")
                } else if line.starts_with("a=ice-pwd:") {
                    format!("a=ice-pwd:{password}\r\n")
                } else {
                    line.to_string()
                }
            })
            .collect()
    }

    #[tokio::test]
    async fn rejected_credentials_later_accepted_count_exactly_one_restart() {
        use crate::transport_ledger::SummaryLedger;
        use rtc::peer_connection::RTCPeerConnectionBuilder;

        let said: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let sink = said.clone();
        let ledger = SummaryLedger::saying_to(
            crate::transport_ledger::PING_GAP,
            Arc::new(move |line| sink.lock().unwrap().push(line.to_string())),
        );
        let (handler, _) = crate::carrier::testing::reporting_handler();
        let intake = FrameIntake::with_ledger(
            handler,
            crate::transport::generate_transport_keypair(),
            ledger.clone(),
        );
        let peer = WebrtcPeer {
            closed: AtomicBool::default(),
            session_id: "accepted-retry".into(),
            intake,
            policy: Arc::new(IcePolicy::default()),
            signaling: Arc::default(),
            remote: remote::RemoteCandidates::new(
                "accepted-retry".into(),
                None,
                Arc::new(|_| {}),
                Arc::new(mdns::LanAddressCache::new()),
                None,
            ),
            check_pending_direct_pairs: true,
            negotiation: Arc::new(tokio::sync::Mutex::new(None)),
            host_candidate_sweep: true,
            ice: Arc::default(),
            voice: None,
            peer_voice: Mutex::default(),
            peer_assets: Mutex::default(),
            payloads: OnceLock::new(),
        };
        let signaling = SessionSender::detached("accepted-retry");
        let mut browser = RTCPeerConnectionBuilder::new().build().unwrap();
        browser.create_data_channel("app", None).unwrap();
        let initial = browser.create_offer(None).unwrap().sdp;
        peer.answer(&initial, &[], signaling.clone()).await.unwrap();
        let upgraded = with_ice_credentials(&initial, "upgrade", "upgrade-password-0123456789");
        let refused = format!("{upgraded}a=candidate:not-a-candidate\r\n");
        assert!(peer.answer(&refused, &[], signaling.clone()).await.is_err());
        let connection = peer
            .negotiation
            .lock()
            .await
            .as_ref()
            .unwrap()
            .connection
            .clone();
        connection
            .set_remote_description(RTCSessionDescription::rollback(None).unwrap())
            .await
            .unwrap();
        peer.answer(&upgraded, &[], signaling.clone())
            .await
            .unwrap();
        peer.answer(&upgraded, &[], signaling).await.unwrap();
        peer.close().await;
        ledger.record("accepted-retry", TransportEvent::Ended);
        let said = said.lock().unwrap();
        assert!(
            said[0].contains("carried nothing, 1 ICE restart"),
            "{}",
            said[0]
        );
    }

    #[tokio::test]
    async fn accepted_upgrade_and_recovery_credentials_count_without_a_connected_pair() {
        use crate::transport_ledger::SummaryLedger;
        use rtc::peer_connection::RTCPeerConnectionBuilder;

        let said: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
        let sink = said.clone();
        let ledger = SummaryLedger::saying_to(
            crate::transport_ledger::PING_GAP,
            Arc::new(move |line| sink.lock().unwrap().push(line.to_string())),
        );
        let (handler, _) = crate::carrier::testing::reporting_handler();
        let intake = FrameIntake::with_ledger(
            handler,
            crate::transport::generate_transport_keypair(),
            ledger.clone(),
        );
        let factory = WebrtcPeerFactory::new(intake, IcePolicy::default());
        let peer = factory.open("restart-count").unwrap();
        let signaling = SessionSender::detached("restart-count");
        let mut browser = RTCPeerConnectionBuilder::new().build().unwrap();
        browser.create_data_channel("app", None).unwrap();
        let initial = browser.create_offer(None).unwrap().sdp;
        peer.answer(&initial, &[], signaling.clone()).await.unwrap();
        peer.answer(&initial, &[], signaling.clone()).await.unwrap();
        let upgraded = with_ice_credentials(&initial, "upgrade", "upgrade-password-0123456789");
        peer.answer(&upgraded, &[], signaling.clone())
            .await
            .unwrap();
        let recovery = with_ice_credentials(&initial, "recovery", "recovery-password-0123456789");
        peer.answer(&recovery, &[], signaling.clone())
            .await
            .unwrap();
        let refused = upgraded
            .lines()
            .filter(|line| !line.starts_with("a=ice-pwd:"))
            .map(|line| format!("{line}\r\n"))
            .collect::<String>();
        assert!(peer.answer(&refused, &[], signaling.clone()).await.is_err());
        peer.close().await;
        let peer = factory.open("restart-count").unwrap();
        peer.answer(&initial, &[], signaling).await.unwrap();
        peer.close().await;
        ledger.record("restart-count", TransportEvent::Ended);
        let said = said.lock().unwrap();
        assert!(
            said[0].contains("carried nothing, 2 ICE restarts"),
            "{}",
            said[0]
        );
    }

    #[test]
    fn turn_renewal_diagnostics_omit_url_material() {
        let server = offered_server(&json!({"urls":["turn:private.example:3478?token=secret"]}));
        let line = configured_servers(1, &[server]);
        assert!(!line.contains("private") && !line.contains("secret"));
    }

    /// The setup line names what the agent was built with, after policy, and
    /// says whether each server can authenticate an allocation — without ever
    /// printing the credential.
    #[test]
    fn the_setup_line_names_every_configured_server_and_never_its_credential() {
        let configured = [
            offered_server(&json!({
                "urls": ["turn:172.18.0.1:3478?transport=udp"],
                "username": "build",
                "credential": "relay-wins",
            })),
            offered_server(&json!({ "urls": "stun:stun.example:3478" })),
        ];
        let line = configured_servers(2, &configured);
        assert_eq!(
            line,
            "ice_servers offered=2 configured=[\
             {url_count=1 credential=yes}, \
             {url_count=1 credential=no}]"
        );
        assert!(!line.contains("relay-wins"));
    }

    /// Direct-only strips every TURN server, and the line shows the gap
    /// between what was offered and what the agent got.
    #[test]
    fn a_policy_that_dropped_everything_configures_nothing() {
        assert_eq!(
            configured_servers(1, &[]),
            "ice_servers offered=1 configured=[]"
        );
    }

    /// The gather-end line names the three kinds a gathering can produce even
    /// when it produced none of one, so a missing relay candidate reads as
    /// `relay=0`.
    #[test]
    fn the_gather_line_says_zero_for_a_kind_it_never_saw() {
        let mut gathered = GatheredTypes::default();
        gathered.count("host");
        gathered.count("host");
        assert_eq!(gathered.to_string(), "gathered host=2 relay=0 srflx=0");
        gathered.count("relay");
        assert_eq!(gathered.to_string(), "gathered host=2 relay=1 srflx=0");
    }

    #[tokio::test]
    async fn selected_and_failed_states_prompt_pair_snapshots() {
        let (connected, mut observed) = mpsc::unbounded_channel();
        let (sweeps, _) = mpsc::channel(1);
        let signaling = Arc::new(Trickling::default());
        signaling.generation.store(7, Ordering::SeqCst);
        let events = PeerEvents {
            session_id: "pair-events".into(),
            signaling,
            connected,
            gathered: Mutex::new(GatheredTypes::default()),
            sweeps,
            ice: Arc::default(),
            offers: Arc::default(),
        };
        events
            .on_ice_connection_state_change(RTCIceConnectionState::Connected)
            .await;
        events
            .on_ice_connection_state_change(RTCIceConnectionState::Failed)
            .await;
        let selected = observed.try_recv().unwrap();
        assert_eq!(selected.event, "selected");
        let failed = observed.try_recv().unwrap();
        assert_eq!(failed.event, "failed");
    }

    #[test]
    fn recreated_peers_keep_the_openings_endpoint_key() {
        use std::hash::BuildHasher;
        let sender = SessionSender::detached("same-session");
        let first = Trickling::default();
        first.hold(sender.clone(), None);
        let recreated = Trickling::default();
        recreated.hold(sender, None);
        let endpoint = "192.0.2.1:5000";
        assert_eq!(
            first.opening_key.get().unwrap().hash_one(endpoint),
            recreated.opening_key.get().unwrap().hash_one(endpoint)
        );
        let replacement = Trickling::default();
        replacement.hold(SessionSender::detached("same-session"), None);
        assert_ne!(first.opening_id.get(), replacement.opening_id.get());
        assert_ne!(
            first.opening_key.get().unwrap().hash_one(endpoint),
            replacement.opening_key.get().unwrap().hash_one(endpoint)
        );
    }

    #[test]
    fn allocation_diagnostics_are_not_folded_by_the_global_throttle() {
        let output = crate::core_dump::command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "rtc::ice_diagnostic_tests::emit_allocation_diagnostics",
                "--nocapture",
            ])
            .output()
            .unwrap();
        assert!(output.status.success());
        let lines = String::from_utf8(output.stderr).unwrap();
        assert_eq!(
            lines
                .lines()
                .filter(|line| line.contains("allocation=test-allocation"))
                .count(),
            50
        );
    }

    #[test]
    fn emit_allocation_diagnostics() {
        for tid in 0..50 {
            GathererLog.log(
                &log::Record::builder()
                    .target("turn_diagnostics")
                    .level(log::Level::Info)
                    .args(format_args!(
                        "allocation=test-allocation method=ChannelBind tid={tid}"
                    ))
                    .build(),
            );
        }
    }

    #[test]
    fn allocation_diagnostics_bypass_the_global_warning_filter() {
        assert!(GathererLog.enabled(
            &log::Metadata::builder()
                .target("turn_diagnostics")
                .level(log::Level::Info)
                .build()
        ));
        assert!(!GathererLog.enabled(
            &log::Metadata::builder()
                .target("turn_diagnostics_untrusted")
                .level(log::Level::Info)
                .build()
        ));
    }

    /// Only the gatherers' warnings and errors reach stderr: the rest of what
    /// webrtc logs is not this line's business.
    #[test]
    fn turn_renewal_records_channel_queue_failures_in_the_soak() {
        for (target, counter) in [
            ("rtc_channel_queue_full", &QUEUE_FULL),
            ("rtc_channel_queue_disconnected", &QUEUE_DISCONNECTED),
        ] {
            assert!(std::ptr::eq(queue_counter(target).unwrap(), counter));
            assert!(GathererLog.enabled(
                &log::Metadata::builder()
                    .target(target)
                    .level(log::Level::Error)
                    .build()
            ));
        }
    }

    #[test]
    fn only_gatherer_warnings_are_forwarded() {
        let at = |target: &str, level| {
            GathererLog.enabled(&log::Metadata::builder().target(target).level(level).build())
        };
        let relayer = "webrtc::peer_connection::transports::turn_relayer";
        assert!(at(relayer, log::Level::Error));
        assert!(at(relayer, log::Level::Warn));
        assert!(!at(relayer, log::Level::Debug));
        assert!(at("rtc_turn::client", log::Level::Warn));
        assert!(!at("webrtc::peer_connection::driver", log::Level::Error));
        assert!(!at("rtc_sctp::association", log::Level::Warn));
    }
}
