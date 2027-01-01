//! One page's signed-in session over the mock relay, and the bridges it signals
//! to. Every peer test starts here; each test binary uses the part it needs.
#![allow(dead_code)]

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use build_bridge::app::AppState;
use build_bridge::carrier::testing::{reporting, within_patience};
use build_bridge::carrier::FrameIntake;
use build_bridge::device_authority::DeviceAuthority;
use build_bridge::harness::HarnessContext;
use build_bridge::reachability::Reachability;
use build_bridge::rtc::testing::{browser_peer, BrowserPeer, RelaySignaling};
use build_bridge::rtc::{IcePolicy, WebrtcPeerFactory};
use build_bridge::transport::{self, Envelope};
use build_bridge::transport_ledger::RecordingLedger;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;

use crate::common::{
    connected_device, device_identity, recv, request_message, session_init_message,
};

/// The browser's end of one E2EE session over the relay: what it sends, and
/// the two things that come back — replies to its own requests, and the
/// device's pushes, which is where the bridge's trickled candidates arrive.
///
/// Every read is behind its own lock because the upgrade waits on a reply and
/// on a push at the same time, as a browser signaling over one socket does.
pub struct RelaySession {
    /// The sign-in the offer names, as a page that can renew TURN does.
    pub sign_in: Option<uuid::Uuid>,
    pub session_id: String,
    pub session_key: String,
    transport_public_key: String,
    pub to_device: mpsc::Sender<Value>,
    pub replies: Mutex<mpsc::UnboundedReceiver<Value>>,
    pub pushes: Mutex<mpsc::UnboundedReceiver<Value>>,
    pub next_id: AtomicU64,
    /// Sessions the device accepted after this one, over the same socket.
    accepted: Mutex<mpsc::UnboundedReceiver<String>>,
}

impl RelaySession {
    /// Send one request and wait for its own reply, skipping any reply that
    /// belongs to a request trickling alongside it — and the receipt the
    /// intake sends on admission, which names this request and settles
    /// nothing.
    pub async fn call(&self, method: &str, params: Value) -> Value {
        let id = self.ask(method, params).await;
        let mut replies = self.replies.lock().await;
        loop {
            let reply = within_patience(replies.recv()).await;
            if reply["id"] == json!(id) && reply.get("accepted").is_none() {
                return reply;
            }
        }
    }

    /// Send one app verb over the relay and read the refusal rule 1 owes it:
    /// the rendezvous carries the negotiation and nothing else.
    pub async fn refused_app_call(&self, method: &str) -> Value {
        let refused = self.call(method, json!({})).await;
        assert_eq!(refused["ok"], false, "{refused}");
        assert_eq!(refused["error_code"], "unavailable", "{refused}");
        assert_eq!(refused["retryable"], false, "{refused}");
        assert_eq!(
            refused["details"]["reason"], "relay_is_not_a_data_plane",
            "{refused}"
        );
        refused
    }

    /// Mint another session beside this one, as the page does for a terminal:
    /// its own id and key, over the same signed-in socket.
    pub async fn mint_beside(&self, session_id: &str) -> String {
        let session_key = transport::generate_session_key();
        self.to_device
            .send(session_init_message(
                session_id,
                &self.transport_public_key,
                &session_key,
            ))
            .await
            .expect("the relay carries the session_init");
        assert_eq!(
            within_patience(self.accepted.lock().await.recv()).await,
            session_id
        );
        session_key
    }

    /// Send one request and leave its reply to whoever reads next — what a
    /// trickled candidate is: it has no answer worth waiting for.
    pub async fn ask(&self, method: &str, params: Value) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.to_device
            .send(request_message(
                &self.session_key,
                &self.session_id,
                json!({ "id": id, "method": method, "params": params }),
            ))
            .await
            .expect("the relay carries the request");
        id
    }
}

/// Signaling is pinned to the relay carrier (spec §Signaling): the browser's
/// offer and both sides' candidates ride this session, never the channels they
/// negotiate.
#[async_trait::async_trait]
impl RelaySignaling for RelaySession {
    async fn offer(&self, sdp: String, ice_servers: &[Value]) -> String {
        let mut params = json!({ "sdp": sdp, "ice_servers": ice_servers });
        if let Some(id) = self.sign_in {
            params["rtc_session_id"] = json!(id.to_string());
        }
        let answered = self.call("rtc.offer", params).await;
        assert_eq!(answered["ok"], true, "{answered}");
        answered["result"]["sdp"]
            .as_str()
            .expect("the device answers with an SDP")
            .to_string()
    }

    async fn trickle(&self, candidate: Value) {
        self.ask("rtc.ice", json!({ "candidate": candidate })).await;
    }

    async fn device_candidate(&self) -> Value {
        loop {
            let pushed = within_patience(self.pushes.lock().await.recv()).await;
            if pushed["type"] == "rtc.diagnostics" {
                continue;
            }
            assert_eq!(pushed["type"], "rtc.ice", "{pushed}");
            return pushed["candidate"].clone();
        }
    }
}

/// Mint a session over the relay and split what comes back: replies from
/// pushes, decrypted, as a browser's session module does.
pub async fn browser_session(
    session_id: &str,
    intake: Arc<FrameIntake>,
) -> (RelaySession, JoinHandle<()>) {
    let (session, demux, _rendezvous) = browser_session_at(session_id, intake).await;
    (session, demux)
}

/// The relay side of one device: what it takes to cut the bridge's signaling
/// socket, and the flag the daemon's heartbeat reads about it.
pub struct Rendezvous {
    relay_socket: JoinHandle<()>,
    bridge: JoinHandle<Result<(), build_bridge::relay::RelayError>>,
    pub reachable: Reachability,
}

impl Rendezvous {
    /// The relay lets the bridge's socket go, as its recheck does.
    pub async fn cut(self) {
        self.relay_socket.abort();
        let _ = self.bridge.await;
        assert!(!self.reachable.is_reachable(), "the bridge saw the cut");
    }
}

/// [`browser_session`], with the rendezvous it was minted over handed back.
pub async fn browser_session_at(
    session_id: &str,
    intake: Arc<FrameIntake>,
) -> (RelaySession, JoinHandle<()>, Rendezvous) {
    let identity = device_identity();
    let device = connected_device(intake, &identity).await;
    let rendezvous = Rendezvous {
        relay_socket: device.relay_socket,
        bridge: device.bridge,
        reachable: device.reachable,
    };
    let mut from_device = device.from_device;
    let session_key = transport::generate_session_key();
    device
        .to_device
        .send(session_init_message(
            session_id,
            &device.transport_public_key,
            &session_key,
        ))
        .await
        .expect("the relay carries the session_init");
    let accept = recv(&mut from_device).await;
    assert_eq!(accept["type"], "session_accept");

    let (replied, replies) = mpsc::unbounded_channel();
    let (pushed, pushes) = mpsc::unbounded_channel();
    let (accepts, accepted) = mpsc::unbounded_channel();
    let key = session_key.clone();
    let own = session_id.to_string();
    let demux = tokio::spawn(async move {
        while let Some(message) = from_device.recv().await {
            if message["type"] == "session_accept" {
                let _ = accepts.send(message["session_id"].as_str().unwrap().to_string());
                continue;
            }
            if message["session_id"] != json!(own) {
                continue;
            }
            let Ok(envelope) = serde_json::from_value::<Envelope>(message["envelope"].clone())
            else {
                continue;
            };
            let frame = transport::decrypt_envelope(&key, &envelope).expect("the browser's key");
            let bound = match frame.payload.get("id") {
                Some(_) => &replied,
                None => &pushed,
            };
            if bound.send(frame.payload).is_err() {
                break;
            }
        }
    });

    (
        RelaySession {
            sign_in: None,
            session_id: session_id.to_string(),
            session_key,
            transport_public_key: device.transport_public_key,
            accepted: Mutex::new(accepted),
            to_device: device.to_device,
            replies: Mutex::new(replies),
            pushes: Mutex::new(pushes),
            next_id: AtomicU64::new(1),
        },
        demux,
        rendezvous,
    )
}

/// A bridge with the real peer transport: one intake, the app behind it, and
/// the factory that builds a peer connection per session. Every frame the app
/// is given is reported as `<frame_type>:<session_id>`, the synthetic `close`
/// of a session that ended among them.
pub fn peer_bridge(
    state_dir: &std::path::Path,
) -> (Arc<FrameIntake>, mpsc::UnboundedReceiver<String>) {
    let (intake, reports, _ledger) = ledgered_peer_bridge(state_dir);
    (intake, reports)
}

/// [`peer_bridge`], with the transport ledger the bridge writes handed back,
/// so a test can read the session's trail as the admin page would.
pub fn ledgered_peer_bridge(
    state_dir: &std::path::Path,
) -> (
    Arc<FrameIntake>,
    mpsc::UnboundedReceiver<String>,
    Arc<RecordingLedger>,
) {
    policy_peer_bridge(state_dir, IcePolicy::default())
}

/// [`peer_bridge`], whose peers live by `authority`, as the daemon's do.
pub fn authorized_peer_bridge(
    state_dir: &std::path::Path,
    authority: &DeviceAuthority,
) -> Arc<FrameIntake> {
    built_peer_bridge(state_dir, IcePolicy::default(), authority).0
}

/// [`ledgered_peer_bridge`], with the ICE policy every peer it builds gathers
/// under — what an operator sets `BRIDGE_ICE_*` to (spec rule 8).
pub fn policy_peer_bridge(
    state_dir: &std::path::Path,
    policy: IcePolicy,
) -> (
    Arc<FrameIntake>,
    mpsc::UnboundedReceiver<String>,
    Arc<RecordingLedger>,
) {
    built_peer_bridge(state_dir, policy, &DeviceAuthority::default())
}

pub fn built_peer_bridge(
    state_dir: &std::path::Path,
    policy: IcePolicy,
    authority: &DeviceAuthority,
) -> (
    Arc<FrameIntake>,
    mpsc::UnboundedReceiver<String>,
    Arc<RecordingLedger>,
) {
    let context = HarnessContext::resolved(state_dir.join("mcp.sock"), state_dir.to_path_buf())
        .expect("resolve the peer fixture state");
    let app =
        AppState::new_unrooted_configured(state_dir.join("worktrees"), "main", false, context)
            .shared();
    let (handler, reports) = reporting(AppState::handler(app.clone()));
    let ledger = RecordingLedger::new();
    let intake = FrameIntake::with_ledger(
        handler,
        transport::generate_transport_keypair(),
        ledger.clone(),
    );
    app.lock().unwrap().set_authorized_peer_factory(
        WebrtcPeerFactory::new(intake.clone(), policy),
        tokio::runtime::Handle::current(),
        authority.clone(),
    );
    (intake, reports, ledger)
}

/// The upgrade the spec's policy performs, over the session that just went
/// live: the browser offers over the relay, both sides trickle over it too, and
/// the two negotiated channels open.
pub async fn upgraded(session: &RelaySession) -> BrowserPeer {
    browser_peer(&session.session_id, &session.session_key, session).await
}
