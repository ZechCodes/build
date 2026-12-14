//! The client against an in-process fake hosted service on 127.0.0.1.

use std::time::Duration;

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use super::*;
use crate::store::webhook_inbox::*;
use crate::store::webhook_outcome_rejections::OutcomeRejectionReason;
use crate::webhook_inbox::TargetCheck;

const ORIGIN: &str = "https://hosted.test";
const WAIT: Duration = Duration::from_secs(10);
const QUIET: Duration = Duration::from_millis(400);
const FAST: BackoffPolicy = BackoffPolicy {
    initial: Duration::from_millis(20),
    max: Duration::from_millis(80),
};

fn identity() -> StoredIdentity {
    let mut identity = crate::identity::generate("webhook socket test");
    identity.approved = true;
    identity.approved_by = Some(ORIGIN.into());
    identity
}

/// The fake hosted service: a WebSocket listener on a loopback port.
struct Hosted {
    listener: TcpListener,
    url: String,
}

impl Hosted {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/socket", listener.local_addr().unwrap()); // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket
        Self { listener, url }
    }

    async fn accept(&self) -> Conn {
        let (stream, _) = tokio::time::timeout(WAIT, self.listener.accept())
            .await
            .expect("the bridge dials")
            .unwrap();
        let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        Conn { ws }
    }
}

struct Conn {
    ws: WebSocketStream<TcpStream>,
}

impl Conn {
    async fn send(&mut self, frame: Value) {
        self.ws
            .send(Message::Text(frame.to_string()))
            .await
            .unwrap();
    }

    /// The next text frame, or `None` once the bridge closed or left.
    async fn recv(&mut self, wait: Duration) -> Option<Value> {
        loop {
            let next = tokio::time::timeout(wait, self.ws.next()).await.ok()??;
            match next {
                Ok(Message::Text(text)) => return Some(serde_json::from_str(&text).unwrap()),
                Ok(Message::Close(_)) | Err(_) => return None,
                Ok(_) => {}
            }
        }
    }

    async fn expect(&mut self) -> Value {
        self.recv(WAIT).await.expect("a frame from the bridge")
    }

    /// Nothing but pings, closes or silence for `QUIET`.
    async fn expect_quiet(&mut self) {
        if let Some(frame) = self.recv(QUIET).await {
            panic!("unexpected frame {frame}");
        }
    }

    async fn challenge(&mut self, issuer: &str) -> String {
        let nonce = URL_SAFE_NO_PAD.encode(uuid::Uuid::new_v4().as_bytes().repeat(2));
        self.send(json!({"type": "challenge", "nonce": nonce, "issuer": issuer}))
            .await;
        nonce
    }

    /// Challenge, take the proof, and return it with its nonce.
    async fn authenticate(&mut self) -> (String, String) {
        let nonce = self.challenge(ORIGIN).await;
        let auth = self.expect().await;
        assert_eq!(auth["type"], "auth", "{auth}");
        (nonce, auth["proof"].as_str().unwrap().to_owned())
    }

    async fn welcome(&mut self, epoch: u64) {
        self.send(json!({"type": "welcome", "device_epoch": epoch, "hooks": [hook()]}))
            .await;
    }

    async fn open(&mut self) {
        self.authenticate().await;
        self.welcome(1).await;
    }
}

fn hook() -> Value {
    json!({"hook_id": "hook-1", "project_id": "project-1",
           "target_agent_id": "agent-1", "handler_revision": "rev-1"})
}

fn call_frame(delivery_id: &str, epoch: u64, sealed: &[u8]) -> Value {
    json!({
        "type": "call", "delivery_id": delivery_id, "hook_id": "hook-1",
        "project_id": "project-1", "target_agent_id": "agent-1",
        "handler_revision": "rev-1", "device_epoch": epoch, "key_version": 1,
        "received_at_ms": 1_765_000_000_000u64, "envelope": URL_SAFE_NO_PAD.encode(sealed),
    })
}

/// A running client and the means to stop it.
struct Bridge {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Bridge {
    fn start(
        store: &Store,
        identity: &StoredIdentity,
        hosted: &Hosted,
        gate: &RevocationGate,
    ) -> Self {
        let client = WebhookSocket::new(store.clone(), identity, ORIGIN, gate.clone())
            .unwrap()
            .dialing(&hosted.url, FAST);
        let (stop, stopped) = oneshot::channel::<()>();
        let task = tokio::spawn(client.run(async {
            let _ = stopped.await;
        }));
        Self { stop, task }
    }

    async fn stop(self) {
        let _ = self.stop.send(());
        tokio::time::timeout(WAIT, self.task)
            .await
            .unwrap()
            .unwrap();
    }
}

fn pending(store: &Store, identity: &StoredIdentity) -> u64 {
    store
        .webhook_pending_summary(&identity.device_id, "hook-1")
        .unwrap()
        .count
}

async fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !done() {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn store_in(dir: &tempfile::TempDir) -> Store {
    Store::new(dir.path()).unwrap()
}

/// Settle a call as refused, as the runner would, so its outcome waits.
fn settle(store: &Store, identity: &StoredIdentity, delivery_id: &str) -> WebhookCallId {
    let call = SealedWebhookCall {
        id: WebhookCallId {
            device_id: identity.device_id.clone(),
            device_epoch: 1,
            delivery_id: delivery_id.into(),
        },
        binding: WebhookBinding {
            hook_id: "hook-1".into(),
            handler_revision: "rev-1".into(),
            key_version: 1,
            target: WebhookTarget {
                entity_id: "project-1".into(),
                agent_id: "agent-1".into(),
            },
        },
        received_at_ms: 1,
        sealed: b"sealed".to_vec(),
    };
    store.webhook_accept(&call).unwrap();
    let claimed = store
        .webhook_claim_next(super::session::now_ms(), 60_000)
        .unwrap()
        .unwrap();
    store
        .webhook_settle(
            &claimed.id,
            claimed.attempt,
            WebhookSettlement::Refused(WebhookFailureCode::HookRevoked),
            super::session::now_ms(),
        )
        .unwrap();
    call.id
}

fn outcome_frame(delivery_id: &str) -> Value {
    json!({"type": "outcome", "delivery_id": delivery_id,
           "status": "refused", "code": "hook_revoked"})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_lost_receipt_is_stored_once_when_the_same_call_comes_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let identity = identity();
    let first = {
        let store = store_in(&dir);
        let hosted = Hosted::start().await;
        let gate = RevocationGate::new();
        let bridge = Bridge::start(&store, &identity, &hosted, &gate);
        let mut conn = hosted.accept().await;
        conn.open().await;
        conn.send(call_frame("d1", 1, b"sealed")).await;
        eventually("the call is stored", || pending(&store, &identity) == 1).await;
        drop(conn); // the receipt is never read
        bridge.stop().await;
        hosted
    };
    drop(first);

    let store = store_in(&dir);
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);
    let mut conn = hosted.accept().await;
    conn.open().await;
    conn.send(call_frame("d1", 1, b"sealed")).await;
    assert_eq!(
        conn.expect().await,
        json!({"type": "stored", "delivery_id": "d1"})
    );
    assert_eq!(pending(&store, &identity), 1);
    bridge.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_conflicting_replay_or_a_storage_failure_is_nacked_and_never_stored() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);
    let mut conn = hosted.accept().await;
    conn.open().await;

    conn.send(call_frame("d1", 1, b"first")).await;
    assert_eq!(
        conn.expect().await,
        json!({"type": "stored", "delivery_id": "d1"})
    );
    conn.send(call_frame("d1", 1, b"changed")).await;
    assert_eq!(
        conn.expect().await,
        json!({"type": "nack", "delivery_id": "d1", "reason": "conflict"})
    );
    conn.expect_quiet().await;

    // The database turns read-only under the socket.
    store
        .writer_for_test()
        .execute_batch("PRAGMA query_only = ON")
        .unwrap();
    conn.send(call_frame("d2", 1, b"second")).await;
    assert_eq!(
        conn.expect().await,
        json!({"type": "nack", "delivery_id": "d2", "reason": "storage"})
    );
    conn.expect_quiet().await;
    store
        .writer_for_test()
        .execute_batch("PRAGMA query_only = OFF")
        .unwrap();
    assert_eq!(pending(&store, &identity), 1);
    bridge.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn malformed_oversized_or_foreign_epoch_calls_are_nacked_invalid() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);
    let mut conn = hosted.accept().await;
    conn.open().await;

    let invalid = |id: &str| json!({"type": "nack", "delivery_id": id, "reason": "invalid"});
    conn.send(call_frame("e2", 2, b"sealed")).await;
    assert_eq!(conn.expect().await, invalid("e2"));
    conn.send(call_frame("big", 1, &vec![1u8; MAX_SEALED_BYTES + 1]))
        .await;
    assert_eq!(conn.expect().await, invalid("big"));
    let mut padded = call_frame("pad", 1, b"sealed!");
    padded["envelope"] = json!(STANDARD.encode(b"sealed!"));
    conn.send(padded).await;
    assert_eq!(conn.expect().await, invalid("pad"));
    conn.send(json!({"type": "call", "delivery_id": "bare"}))
        .await;
    assert_eq!(conn.expect().await, invalid("bare"));
    conn.expect_quiet().await;
    assert_eq!(pending(&store, &identity), 0);
    bridge.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_bridge_proves_itself_only_to_its_paired_origin() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);

    let mut impostor = hosted.accept().await;
    impostor.challenge("https://elsewhere.test").await;
    assert_eq!(
        impostor.recv(WAIT).await,
        None,
        "no proof for another issuer"
    );

    let mut conn = hosted.accept().await;
    let (nonce, proof) = conn.authenticate().await;
    let header = jsonwebtoken::decode_header(&proof).unwrap();
    assert_eq!(header.typ.as_deref(), Some("build-http-webhook-socket+jwt"));
    assert_eq!(header.alg, jsonwebtoken::Algorithm::EdDSA);
    let key = jsonwebtoken::DecodingKey::from_ed_der(
        &STANDARD_NO_PAD
            .decode(identity.identity_public_key_b64.trim_end_matches('='))
            .unwrap(),
    );
    let audience = format!(
        "https://hosted.test/api/devices/{}/webhook-socket",
        identity.device_id
    );
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::EdDSA);
    validation.set_audience(&[&audience]);
    let claims = jsonwebtoken::decode::<Value>(&proof, &key, &validation)
        .unwrap()
        .claims;
    assert_eq!(claims["nonce"], nonce);
    assert_eq!(claims["iss"], identity.device_id);
    assert_eq!(claims["sub"], identity.device_id);
    bridge.stop().await;
}

#[test]
fn production_dials_wss_on_the_paired_origin_only() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let client =
        WebhookSocket::new(store.clone(), &identity, ORIGIN, RevocationGate::new()).unwrap();
    assert_eq!(
        client.url(),
        format!(
            "wss://hosted.test/api/devices/{}/webhook-socket",
            identity.device_id
        )
    );
    for other in ["https://elsewhere.test", "http://hosted.test"] {
        assert!(
            WebhookSocket::new(store.clone(), &identity, other, RevocationGate::new()).is_err()
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_4409_ends_the_session_and_the_next_connection_authenticates_again() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);
    let mut conn = hosted.accept().await;
    conn.open().await;
    conn.send(call_frame("d1", 1, b"sealed")).await;
    assert_eq!(conn.expect().await["type"], "stored");

    settle(&store, &identity, "d1");
    conn.ws
        .close(Some(CloseFrame {
            code: CloseCode::Library(4409),
            reason: "pairing changed".into(),
        }))
        .await
        .unwrap();
    // The settled outcome is never offered on the closed socket.
    assert_eq!(conn.recv(WAIT).await, None);

    let mut next = hosted.accept().await;
    let (_, proof) = next.authenticate().await;
    assert!(!proof.is_empty());
    next.welcome(1).await;
    assert_eq!(next.expect().await, outcome_frame("d1"));
    bridge.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_before_the_welcome_is_dropped_untouched_and_taken_after_it() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);
    let mut conn = hosted.accept().await;
    conn.authenticate().await;
    conn.send(call_frame("early", 1, b"sealed")).await;
    conn.expect_quiet().await;
    assert_eq!(pending(&store, &identity), 0);

    conn.welcome(1).await;
    conn.send(call_frame("early", 1, b"sealed")).await;
    assert_eq!(
        conn.expect().await,
        json!({"type": "stored", "delivery_id": "early"})
    );
    let claimed = store.webhook_claim_next(0, 60_000).unwrap().unwrap();
    assert_eq!(claimed.id.delivery_id, "early");
    assert_eq!(claimed.attempt, 1, "no attempt was charged before");
    bridge.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_gate_forgets_the_hook_list_from_a_disconnect_to_the_next_welcome() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let call = SealedWebhookCall {
        id: WebhookCallId {
            device_id: identity.device_id.clone(),
            device_epoch: 1,
            delivery_id: "d".into(),
        },
        binding: WebhookBinding {
            hook_id: "hook-1".into(),
            handler_revision: "rev-1".into(),
            key_version: 1,
            target: WebhookTarget {
                entity_id: "project-1".into(),
                agent_id: "agent-1".into(),
            },
        },
        received_at_ms: 1,
        sealed: b"s".to_vec(),
    };
    let check = || gate.check(&call.id, &call.binding);
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);
    assert!(check().is_err());

    let mut conn = hosted.accept().await;
    conn.open().await;
    eventually("the welcome opens the gate", || {
        check() == Ok(TargetCheck::Deliver)
    })
    .await;
    conn.send(json!({"type": "hooks", "device_epoch": 1, "hooks": []}))
        .await;
    eventually("a hooks frame revokes", || {
        check() == Ok(TargetCheck::Refuse(WebhookFailureCode::HookRevoked))
    })
    .await;

    drop(conn);
    eventually("a disconnect closes the gate", || check().is_err()).await;
    let mut next = hosted.accept().await;
    next.authenticate().await;
    assert!(check().is_err(), "still closed until the welcome");
    next.welcome(1).await;
    eventually("the next welcome opens it", || {
        check() == Ok(TargetCheck::Deliver)
    })
    .await;
    bridge.stop().await;
    assert!(check().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_outcome_whose_ack_was_lost_is_sent_again_until_already_applied() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let id = settle(&store, &identity, "d1");
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);

    let mut conn = hosted.accept().await;
    conn.open().await;
    assert_eq!(conn.expect().await, outcome_frame("d1"));
    drop(conn); // before any outcome_ack

    let mut conn = hosted.accept().await;
    conn.open().await;
    assert_eq!(conn.expect().await, outcome_frame("d1"));
    conn.send(json!({"type": "outcome_ack", "delivery_id": "d1", "result": "already_applied"}))
        .await;
    eventually("the outcome is reported", || {
        store.webhook_unreported_outcomes(10).unwrap().is_empty()
    })
    .await;
    assert!(store.webhook_outcome_rejections(10).unwrap().is_empty());
    drop(conn);

    let mut conn = hosted.accept().await;
    conn.open().await;
    conn.expect_quiet().await;
    assert!(store.webhook_mark_outcome_reported(&id).is_ok());
    bridge.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_outcome_is_recorded_unreported_and_not_resent_while_others_flow() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let refused = settle(&store, &identity, "d1");
    settle(&store, &identity, "d2");
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);

    let mut conn = hosted.accept().await;
    conn.open().await;
    assert_eq!(conn.expect().await, outcome_frame("d1"));
    assert_eq!(conn.expect().await, outcome_frame("d2"));
    conn.send(json!({"type": "outcome_ack", "delivery_id": "d1", "result": "refused"}))
        .await;
    conn.send(json!({"type": "outcome_ack", "delivery_id": "d2", "result": "applied"}))
        .await;
    eventually("d2 is reported and d1 is not", || {
        let unreported = store.webhook_unreported_outcomes(10).unwrap();
        unreported.len() == 1 && unreported[0].id == refused
    })
    .await;
    let rejections = store.webhook_outcome_rejections(10).unwrap();
    assert_eq!(rejections.len(), 1);
    assert_eq!(rejections[0].id, refused);
    assert_eq!(rejections[0].reason, OutcomeRejectionReason::Refused);
    assert_eq!(rejections[0].attempts, 1);
    drop(conn);

    settle(&store, &identity, "d3");
    let mut conn = hosted.accept().await;
    conn.open().await;
    assert_eq!(conn.expect().await, outcome_frame("d3"));
    conn.expect_quiet().await;
    bridge.stop().await;
}

/// The runner as #1520 composes it: the gate in front of a registry where
/// every agent exists, a handler that only counts its runs, and an agent
/// message sink that records every post.
#[derive(Default)]
struct Runner {
    handler_runs: usize,
    agent_messages: Vec<String>,
}

struct EveryAgent;

impl crate::webhook_inbox::WebhookTargets for EveryAgent {
    fn check(&self, _: &WebhookCallId, _: &WebhookBinding) -> Result<TargetCheck, String> {
        Ok(TargetCheck::Deliver)
    }
}

impl crate::webhook_inbox::WebhookMessageSink for Runner {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String> {
        Ok(self
            .agent_messages
            .iter()
            .any(|posted| posted == operation_id))
    }

    fn enqueue(
        &mut self,
        message: &PendingWebhookMessage,
    ) -> Result<(), crate::webhook_inbox::EnqueueError> {
        self.agent_messages.push(message.operation_id.clone());
        Ok(())
    }
}

impl Runner {
    /// One pass: claim and run whatever the gate lets through, then post.
    fn pass(&mut self, store: &Store, gate: &RevocationGate) {
        let inbox = crate::webhook_inbox::WebhookInbox::new(store);
        let targets = gate.then(EveryAgent);
        let now = super::session::now_ms();
        if let Ok(Some(claimed)) = inbox.claim(now, 60_000, &targets) {
            self.handler_runs += 1;
            inbox.complete(&claimed, Ok("handled".into()), now).unwrap();
        }
        inbox.drain_messages(&targets, self, now, 32).unwrap();
    }

    fn assert_idle(&self, when: &str) {
        assert_eq!(self.handler_runs, 0, "the handler ran {when}");
        assert!(
            self.agent_messages.is_empty(),
            "an agent was messaged {when}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_queued_across_a_reconnect_waits_for_the_new_welcome_and_is_refused_by_it() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let mut runner = Runner::default();
    let bridge = Bridge::start(&store, &identity, &hosted, &gate);

    // The first welcome lists hook-1; its call is stored but not yet run.
    let mut conn = hosted.accept().await;
    conn.open().await;
    conn.send(call_frame("queued", 1, b"sealed")).await;
    assert_eq!(conn.expect().await["type"], "stored");
    drop(conn);

    // Disconnected, then reconnected but not yet welcomed: nothing runs,
    // nothing settles and nothing is reported.
    let mut conn = hosted.accept().await;
    runner.pass(&store, &gate);
    runner.assert_idle("while disconnected");
    conn.authenticate().await;
    runner.pass(&store, &gate);
    runner.assert_idle("before the new welcome");
    assert!(store.webhook_unreported_outcomes(10).unwrap().is_empty());
    assert_eq!(pending(&store, &identity), 1);
    conn.expect_quiet().await;

    // The new welcome no longer lists hook-1: the call is refused unrun and
    // only its redacted outcome goes out.
    let other = json!({"hook_id": "hook-2", "project_id": "project-1",
                       "target_agent_id": "agent-1", "handler_revision": "rev-1"});
    let welcome = json!({"type": "welcome", "device_epoch": 1, "hooks": [other]});
    conn.send(welcome.clone()).await;
    eventually("the new welcome is in force", || gate.is_current()).await;
    runner.pass(&store, &gate);
    runner.assert_idle("for a revoked hook");
    assert_eq!(pending(&store, &identity), 0);
    assert_eq!(conn.expect().await, outcome_frame("queued"));

    // The ack is lost: the next connection sends the identical refusal.
    drop(conn);
    let mut conn = hosted.accept().await;
    conn.authenticate().await;
    conn.send(welcome).await;
    assert_eq!(conn.expect().await, outcome_frame("queued"));
    runner.pass(&store, &gate);
    runner.assert_idle("after the resend");
    assert_eq!(store.webhook_unreported_outcomes(10).unwrap().len(), 1);

    // Only `applied` confirms it; then nothing more is sent.
    conn.send(json!({"type": "outcome_ack", "delivery_id": "queued", "result": "applied"}))
        .await;
    eventually("the refusal is confirmed", || {
        store.webhook_unreported_outcomes(10).unwrap().is_empty()
    })
    .await;
    assert_eq!(conn.recv(Duration::from_secs(6)).await, None);
    runner.pass(&store, &gate);
    runner.assert_idle("after the ack");
    bridge.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restarting_the_socket_leaves_a_running_lease_with_its_runner() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let identity = identity();
    let hosted = Hosted::start().await;
    let gate = RevocationGate::new();
    let id = settle(&store, &identity, "settled");
    let mut running = SealedWebhookCall {
        id: id.clone(),
        binding: store_binding(),
        received_at_ms: 2,
        sealed: b"sealed".to_vec(),
    };
    running.id.delivery_id = "running".into();
    store.webhook_accept(&running).unwrap();
    let claimed = store
        .webhook_claim_next(session::now_ms(), 600_000)
        .unwrap()
        .unwrap();
    assert_eq!(claimed.id.delivery_id, "running");

    for _ in 0..2 {
        let bridge = Bridge::start(&store, &identity, &hosted, &gate);
        let mut conn = hosted.accept().await;
        conn.open().await;
        eventually("the welcome opens the gate", || gate.is_current()).await;
        bridge.stop().await;
    }

    assert!(
        store
            .webhook_claim_next(session::now_ms(), 600_000)
            .unwrap()
            .is_none(),
        "the socket returned the running call to pending"
    );
    store
        .webhook_settle(
            &claimed.id,
            claimed.attempt,
            WebhookSettlement::Refused(WebhookFailureCode::HookRevoked),
            session::now_ms(),
        )
        .expect("the runner's lease still holds");
}

fn store_binding() -> WebhookBinding {
    WebhookBinding {
        hook_id: "hook-1".into(),
        handler_revision: "rev-1".into(),
        key_version: 1,
        target: WebhookTarget {
            entity_id: "project-1".into(),
            agent_id: "agent-1".into(),
        },
    }
}

mod deadlines;
