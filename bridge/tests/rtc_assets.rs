//! The files channel over a real peer: bound by a sealed record that names this
//! peer, and only then carried under DTLS alone for a client that asks.

use build_bridge::rtc::testing::{BrowserAssets, BrowserPeer};
use relay_session::{browser_session, peer_bridge, upgraded, RelaySession};
use serde_json::{json, Value};

mod common;
#[path = "support/relay_session.rs"]
mod relay_session;

const CLEAR: &str = "dtls-binary-v1";
const HEADER: usize = 34;

/// A greeted page's files channel, with the binding its bridge handed out.
struct Files {
    channel: BrowserAssets,
    binding: [u8; 16],
}

impl Files {
    async fn of(peer: &mut BrowserPeer) -> Self {
        let greeting = peer.app.call("session.hello", json!({})).await;
        let offer = &greeting["result"]["asset_datachannel"];
        assert_eq!(offer["version"], 1, "{greeting}");
        assert_eq!(offer["payload_protocols"], json!([CLEAR]));
        let token = offer["binding"].as_str().unwrap();
        let binding = u128::from_str_radix(token, 16).unwrap().to_be_bytes();
        Self {
            channel: peer.open_assets().await,
            binding,
        }
    }

    fn record(&self, sequence: u64, id: u32, control: Value) -> Vec<u8> {
        let mut record = b"BAS1".to_vec();
        record.extend_from_slice(&self.binding);
        record.extend_from_slice(&[1, 0]);
        record.extend_from_slice(&sequence.to_be_bytes());
        record.extend_from_slice(&id.to_be_bytes());
        record.extend_from_slice(control.to_string().as_bytes());
        record
    }

    async fn send_sealed(&self, record: &[u8]) {
        self.channel.send(&self.channel.sealed(record)).await;
    }

    async fn hears_sealed(&self) -> Value {
        let packet = self.channel.next().await.expect("an answer");
        control_of(&self.channel.opened(&packet).expect("it is sealed"))
    }

    async fn is_closed(&self) -> bool {
        self.channel.next().await.is_none()
    }
}

fn control_of(record: &[u8]) -> Value {
    serde_json::from_slice(&record[HEADER..]).unwrap()
}

fn bind(payload_protocol: Option<&str>) -> Value {
    let mut bind = json!({"type": "bind"});
    if let Some(name) = payload_protocol {
        bind["payload_protocol"] = json!(name);
    }
    bind
}

/// A read of a file that is not there: the bridge answers it, with a refusal.
fn read_nothing() -> Value {
    json!({"type": "open", "credit": 8,
        "locator": {"kind": "file", "path": "/nowhere/at-all.png"}})
}

async fn page(session_id: &str, state: &std::path::Path) -> (RelaySession, BrowserPeer) {
    let (intake, _reports) = peer_bridge(state);
    let (session, _demux) = browser_session(session_id, intake).await;
    let peer = upgraded(&session).await;
    (session, peer)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_client_that_asks_is_answered_sealed_and_carried_clear_afterwards() {
    let state = tempfile::tempdir().unwrap();
    let (_session, mut peer) = page("files-clear", state.path()).await;
    let files = Files::of(&mut peer).await;
    files
        .send_sealed(&files.record(1, 0, bind(Some(CLEAR))))
        .await;
    assert_eq!(
        files.hears_sealed().await,
        json!({"type": "bound", "payload_protocol": CLEAR})
    );

    files
        .channel
        .send(&files.record(2, 1, read_nothing()))
        .await;
    let answer = files.channel.next().await.expect("an answer");
    assert_eq!(answer[4..20], files.binding);
    assert_eq!(control_of(&answer)["type"], "error");

    files.send_sealed(&files.record(3, 2, read_nothing())).await;
    assert!(files.is_closed().await, "nothing is read both ways");
    assert_eq!(peer.app.call("session.hello", json!({})).await["ok"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_client_that_does_not_ask_stays_sealed() {
    let state = tempfile::tempdir().unwrap();
    let (_session, mut peer) = page("files-sealed", state.path()).await;
    let files = Files::of(&mut peer).await;
    files.send_sealed(&files.record(1, 0, bind(None))).await;
    assert_eq!(files.hears_sealed().await, json!({"type": "bound"}));
    files.send_sealed(&files.record(2, 1, read_nothing())).await;
    assert_eq!(files.hears_sealed().await["type"], "error");
    files
        .channel
        .send(&files.record(3, 2, read_nothing()))
        .await;
    assert!(files.is_closed().await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_channel_that_does_not_open_with_its_own_sealed_bind_closes() {
    let state = tempfile::tempdir().unwrap();
    let (intake, _reports) = peer_bridge(state.path());
    let (elsewhere, _demux) = browser_session("files-other", intake.clone()).await;
    let mut other_peer = upgraded(&elsewhere).await;
    let other = Files::of(&mut other_peer).await;

    type Opening = fn(&Files, &Files) -> Vec<u8>;
    let refused: [(&str, Opening); 5] = [
        ("an unsealed bind", |own, _| {
            own.record(1, 0, bind(Some(CLEAR)))
        }),
        ("an unknown protocol", |own, _| {
            own.channel
                .sealed(&own.record(1, 0, bind(Some("dtls-binary-v9"))))
        }),
        ("a read before the bind", |own, _| {
            own.channel.sealed(&own.record(1, 1, read_nothing()))
        }),
        ("another session's bind", |_, other| {
            other.channel.sealed(&other.record(1, 0, bind(Some(CLEAR))))
        }),
        ("a bind naming another peer", |own, other| {
            own.channel.sealed(&other.record(1, 0, bind(Some(CLEAR))))
        }),
    ];
    for (index, (what, opening)) in refused.into_iter().enumerate() {
        let (session, _demux) = browser_session(&format!("files-{index}"), intake.clone()).await;
        let mut peer = upgraded(&session).await;
        let files = Files::of(&mut peer).await;
        files.channel.send(&opening(&files, &other)).await;
        assert!(files.is_closed().await, "{what}");
    }
}
