//! A peer that stops reading cannot hold a connection, or the gate, open:
//! every write ends at an absolute deadline. Paused time over an in-memory
//! duplex whose buffer is far smaller than one frame.

use tokio::io::{AsyncReadExt, DuplexStream};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::protocol::Role;

use super::*;
use crate::webhook_socket::protocol::websocket_config;
use crate::webhook_socket::session::{SessionEnd, HANDSHAKE_WAIT, SILENCE_LIMIT};

/// Bytes the duplex holds each way: less than any frame the bridge sends.
const TINY_BUFFER: usize = 16;
/// Room past a deadline for the clock and the store.
const SLACK: Duration = Duration::from_secs(5);

/// How the fake hosted side treats the bridge's bytes.
#[derive(Clone, Copy)]
enum Peer {
    /// Sends the challenge, then never reads.
    StopsBeforeTheProof,
    /// Completes the handshake, then never reads.
    StopsAfterTheWelcome,
    /// Completes the handshake, then reads a few bytes a second.
    TricklesAfterTheWelcome,
}

async fn hosted_side(io: DuplexStream, peer: Peer) -> WebSocketStream<DuplexStream> {
    let mut ws = WebSocketStream::from_raw_socket(io, Role::Server, None).await;
    let nonce = URL_SAFE_NO_PAD.encode(uuid::Uuid::new_v4().as_bytes().repeat(2));
    let challenge = json!({"type": "challenge", "nonce": nonce, "issuer": ORIGIN});
    ws.send(Message::Text(challenge.to_string())).await.unwrap();
    if let Peer::StopsBeforeTheProof = peer {
        return ws;
    }
    while !matches!(ws.next().await, Some(Ok(Message::Text(_)))) {}
    let welcome = json!({"type": "welcome", "device_epoch": 1, "hooks": [hook()]});
    ws.send(Message::Text(welcome.to_string())).await.unwrap();
    if let Peer::TricklesAfterTheWelcome = peer {
        let mut sip = [0u8; TINY_BUFFER];
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if ws.get_mut().read(&mut sip).await.unwrap_or(0) == 0 {
                return ws;
            }
        }
    }
    ws
}

/// The client serving one duplex connection whose hosted side acts as `peer`.
struct Stalled {
    serving: JoinHandle<(SessionEnd, bool)>,
    _hosted: JoinHandle<WebSocketStream<DuplexStream>>,
}

async fn serve_against(store: &Store, gate: &RevocationGate, peer: Peer) -> Stalled {
    let (bridge_io, hosted_io) = tokio::io::duplex(TINY_BUFFER);
    let hosted = tokio::spawn(hosted_side(hosted_io, peer));
    let ws =
        WebSocketStream::from_raw_socket(bridge_io, Role::Client, Some(websocket_config())).await;
    let client =
        WebhookSocket::new(store.clone(), &identity_for(store), ORIGIN, gate.clone()).unwrap();
    Stalled {
        serving: tokio::spawn(async move { client.serve(ws).await }),
        _hosted: hosted,
    }
}

/// The identity the store's outcomes were settled under.
fn identity_for(_: &Store) -> StoredIdentity {
    IDENTITY.with(Clone::clone)
}

thread_local! {
    static IDENTITY: StoredIdentity = identity();
}

/// A store holding `count` settled outcomes waiting to be reported.
fn store_with_outcomes(dir: &tempfile::TempDir, count: usize) -> Store {
    let store = store_in(dir);
    let identity = IDENTITY.with(Clone::clone);
    for n in 0..count {
        settle(&store, &identity, &format!("outcome-{n}"));
    }
    store
}

async fn ends_within(stalled: Stalled, limit: Duration) -> SessionEnd {
    let started = Instant::now();
    let (end, _) = tokio::time::timeout(limit + SLACK, stalled.serving)
        .await
        .expect("the stalled connection ends")
        .unwrap();
    assert!(
        started.elapsed() <= limit,
        "ended after {:?}",
        started.elapsed()
    );
    end
}

#[tokio::test(start_paused = true)]
async fn a_peer_that_stops_reading_after_the_welcome_ends_the_connection_and_closes_the_gate() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_with_outcomes(&dir, 3);
    let gate = RevocationGate::new();
    let stalled = serve_against(&store, &gate, Peer::StopsAfterTheWelcome).await;
    eventually("the welcome opens the gate", || gate.is_current()).await;

    assert_eq!(
        ends_within(stalled, SILENCE_LIMIT).await,
        SessionEnd::Silent
    );
    assert!(!gate.is_current(), "the gate outlived its connection");
}

#[tokio::test(start_paused = true)]
async fn a_peer_that_drains_slowly_cannot_stretch_the_silence_limit() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_with_outcomes(&dir, 30);
    let gate = RevocationGate::new();
    let stalled = serve_against(&store, &gate, Peer::TricklesAfterTheWelcome).await;
    eventually("the welcome opens the gate", || gate.is_current()).await;

    assert_eq!(
        ends_within(stalled, SILENCE_LIMIT).await,
        SessionEnd::Silent
    );
    assert!(!gate.is_current(), "the gate outlived its connection");
}

#[tokio::test(start_paused = true)]
async fn a_peer_that_stops_reading_before_the_proof_ends_the_handshake() {
    let dir = tempfile::tempdir().unwrap();
    let store = store_in(&dir);
    let gate = RevocationGate::new();
    let stalled = serve_against(&store, &gate, Peer::StopsBeforeTheProof).await;

    assert_eq!(
        ends_within(stalled, HANDSHAKE_WAIT).await,
        SessionEnd::Silent
    );
    assert!(!gate.is_current());
}
