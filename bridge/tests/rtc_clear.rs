//! App and terminal channels without the second encryption layer, end to end: a
//! webrtc peer in this process negotiates `dtls-json-v1` over the mock relay,
//! proves each channel, and then tries every way around the proof.

use std::sync::Mutex;
use std::time::Duration;

use build_bridge::carrier::testing::within_patience;
use build_bridge::device_authority::DeviceAuthority;
use build_bridge::rtc::binding::{
    fresh_token, BindProof, ChannelRole, ClearCodec, Transcript, CLEAR_PROTOCOL,
};
use build_bridge::rtc::testing::{
    browser_peer_with, past_one_message, BrowserChannel, BrowserIce, BrowserPeer, RelaySignaling,
};
use build_bridge::transport::Envelope;
use relay_session::{authorized_peer_bridge, browser_session, peer_bridge, upgraded, RelaySession};
use serde_json::{json, Value};

mod common;
#[path = "support/relay_session.rs"]
mod relay_session;

/// Signaling as the current page does it: every offer asks for clear payloads,
/// and every later control names the peer and negotiation it belongs to.
struct Clear<'a> {
    session: &'a RelaySession,
    nonce: String,
    sent: Mutex<Option<(String, Value)>>,
}

impl<'a> Clear<'a> {
    fn over(session: &'a RelaySession) -> Self {
        Self {
            session,
            nonce: fresh_token(),
            sent: Mutex::new(None),
        }
    }

    fn offer_params(&self, sdp: &str, negotiation: u64, token: Option<&str>) -> Value {
        let mut params = json!({
            "sdp": sdp,
            "ice_servers": [],
            "payload_protocols": [CLEAR_PROTOCOL, "secretbox-v1"],
            "peer_nonce": self.nonce,
            "negotiation": negotiation,
        });
        if let Some(token) = token {
            params["peer_token"] = json!(token);
        }
        if let Some(id) = self.session.sign_in {
            params["rtc_session_id"] = json!(id.to_string());
        }
        params
    }

    fn agreed(&self) -> (String, Value) {
        self.sent
            .lock()
            .unwrap()
            .clone()
            .expect("an offer was answered")
    }

    fn tag(&self) -> Value {
        let (_, reply) = self.agreed();
        json!({ "peer_token": reply["peer_token"], "negotiation": reply["negotiation"] })
    }

    /// What both ends saw negotiated, worked out from this end's own copy.
    fn transcript(&self) -> Transcript {
        let (offer, reply) = self.agreed();
        Transcript::new(
            &offer,
            reply["sdp"].as_str().unwrap(),
            &self.nonce,
            reply["peer_token"]
                .as_str()
                .expect("clear payloads were agreed"),
        )
        .unwrap()
    }
}

#[async_trait::async_trait]
impl RelaySignaling for Clear<'_> {
    async fn offer(&self, sdp: String, _ice_servers: &[Value]) -> String {
        let reply = self
            .session
            .call("rtc.offer", self.offer_params(&sdp, 1, None))
            .await;
        assert_eq!(reply["ok"], true, "{reply}");
        let reply = reply["result"].clone();
        let answer = reply["sdp"].as_str().unwrap().to_string();
        *self.sent.lock().unwrap() = Some((sdp, reply));
        answer
    }

    async fn trickle(&self, candidate: Value) {
        let mut params = self.tag();
        params["candidate"] = candidate;
        self.session.ask("rtc.ice", params).await;
    }

    async fn device_candidate(&self) -> Value {
        self.session.device_candidate().await
    }
}

/// One session's hold on one clear channel, as the page keeps it.
struct Proven {
    codec: ClearCodec,
}

/// The session a channel is proven for.
struct Identity<'a> {
    session_id: &'a str,
    key: &'a str,
}

fn page(session: &RelaySession) -> Identity<'_> {
    Identity {
        session_id: &session.session_id,
        key: &session.session_key,
    }
}

async fn control(channel: &mut BrowserChannel, kind: &str) -> Value {
    let text = within_patience(channel.next_text()).await;
    let message: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(message["type"], kind, "{message}");
    message
}

fn bind_message(session_id: &str, envelope: &Envelope) -> String {
    json!({ "type": "channel_bind_v1", "session_id": session_id, "envelope": envelope }).to_string()
}

fn begin_message(session_id: &str, signaling: &Clear<'_>) -> String {
    json!({
        "type": "channel_bind_begin_v1",
        "session_id": session_id,
        "peer_token": signaling.tag()["peer_token"],
    })
    .to_string()
}

/// The proof `who` would send for `role`, over the challenge now waiting.
async fn proof(
    channel: &mut BrowserChannel,
    who: &Identity<'_>,
    transcript: &Transcript,
    role: ChannelRole,
) -> (BindProof, Envelope) {
    let challenge = control(channel, "channel_challenge_v1").await;
    assert_eq!(challenge["session_id"], who.session_id);
    let proof = BindProof::new(
        who.session_id,
        transcript,
        role,
        challenge["challenge"].as_str().unwrap(),
    )
    .unwrap();
    let sealed = proof.seal(who.key, false, None).unwrap();
    (proof, sealed)
}

/// Answer the waiting challenge honestly and check the device's own answer.
async fn prove(
    channel: &mut BrowserChannel,
    who: &Identity<'_>,
    transcript: &Transcript,
    role: ChannelRole,
) -> Proven {
    let (proof, sealed) = proof(channel, who, transcript, role).await;
    channel
        .send_text(&bind_message(who.session_id, &sealed))
        .await;
    let bound = control(channel, "channel_bound_v1").await;
    let envelope: Envelope = serde_json::from_value(bound["envelope"].clone()).unwrap();
    let binding_id = proof.verify(who.key, &envelope, true).unwrap().unwrap();
    Proven {
        codec: ClearCodec::new(&binding_id).unwrap(),
    }
}

impl Proven {
    async fn call(&mut self, channel: &mut BrowserChannel, method: &str, params: Value) -> Value {
        let request = json!({ "id": 7, "method": method, "params": params });
        let text = self.codec.encode_text("data", request).unwrap();
        channel.send_whole(&text).await;
        loop {
            let text = within_patience(channel.next_text()).await;
            let frame = self
                .codec
                .decode(serde_json::from_str(&text).unwrap())
                .unwrap();
            if frame.payload["id"] == 7 && frame.payload.get("accepted").is_none() {
                return frame.payload;
            }
        }
    }
}

async fn clear_peer(signaling: &Clear<'_>) -> BrowserPeer {
    let session = signaling.session;
    browser_peer_with(
        &session.session_id,
        &session.session_key,
        signaling,
        BrowserIce::default(),
    )
    .await
}

/// A page with its peer up and nothing proven yet.
macro_rules! clear_page {
    ($session:ident, $signaling:ident, $peer:ident) => {
        let state_dir = tempfile::tempdir().unwrap();
        let (intake, _reports) = peer_bridge(state_dir.path());
        let ($session, _demux) = browser_session("sess-clear", intake).await;
        let $signaling = Clear::over(&$session);
        #[allow(unused_mut)]
        let mut $peer = clear_peer(&$signaling).await;
    };
}

/// `sdp` naming a certificate nobody holds.
fn with_another_certificate(sdp: &str) -> String {
    const NAMED: &str = "a=fingerprint:sha-256 ";
    let at = sdp.find(NAMED).expect("the offer names its certificate") + NAMED.len();
    let real = &sdp[at..at + 95];
    let other = if real.starts_with("00") { "01" } else { "00" };
    sdp.replace(real, &format!("{other}{}", &real[2..]))
}

fn refused(reply: &Value) {
    assert_eq!(reply["ok"], false, "{reply}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn proven_app_and_terminal_channels_carry_plain_frames_both_ways() {
    clear_page!(session, signaling, peer);
    let (offer, reply) = signaling.agreed();
    let transcript = signaling.transcript();
    assert_eq!(reply["payload_protocol"], CLEAR_PROTOCOL);
    assert_eq!(reply["negotiation"], 1);
    assert_eq!(reply["peer_nonce"], json!(signaling.nonce));
    assert_eq!(reply["offer_hash"], json!(transcript.offer_hash), "{offer}");
    assert_eq!(reply["answer_hash"], json!(transcript.answer_hash));
    assert_eq!(
        reply["offer_fingerprint"],
        json!(transcript.offer_fingerprint)
    );
    assert_eq!(
        reply["answer_fingerprint"],
        json!(transcript.answer_fingerprint)
    );

    let mut app = prove(
        &mut peer.app,
        &page(&session),
        &transcript,
        ChannelRole::App,
    )
    .await;
    let listed = app.call(&mut peer.app, "project.list", json!({})).await;
    assert_eq!(listed["ok"], true, "{listed}");
    // Both directions in parts: the refusal names the method it refused.
    let long = past_one_message('m');
    let unknown = app.call(&mut peer.app, &long, json!({})).await;
    assert!(unknown["error"].as_str().unwrap().contains(&long));

    let key = session.mint_beside("sess-term").await;
    let terminal = Identity {
        session_id: "sess-term",
        key: &key,
    };
    peer.term
        .send_text(&begin_message("sess-term", &signaling))
        .await;
    let mut term = prove(&mut peer.term, &terminal, &transcript, ChannelRole::Term).await;
    let over_term = term.call(&mut peer.term, "project.list", json!({})).await;
    assert_eq!(over_term["result"], listed["result"]);
}

/// Released clients: no advertisement, or one this bridge cannot use.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_that_never_asked_stays_sealed() {
    let state_dir = tempfile::tempdir().unwrap();
    let (intake, _reports) = peer_bridge(state_dir.path());
    let (session, _demux) = browser_session("sess-old", intake).await;
    let mut peer = upgraded(&session).await;
    assert_eq!(peer.app.call("project.list", json!({})).await["ok"], true);

    let bare =
        json!({ "type": "channel_bind_begin_v1", "session_id": "sess-old", "peer_token": "x" });
    peer.app.send_text(&bare.to_string()).await;
    assert_eq!(
        peer.app.call("project.list", json!({})).await["ok"],
        true,
        "a clear control means nothing on a sealed channel"
    );
    let clear = ClearCodec::new(&fresh_token())
        .unwrap()
        .encode_text("data", json!({ "id": 99, "method": "project.list" }))
        .unwrap();
    peer.app.send_text(&clear).await;
    let next = peer.app.call("session.hello", json!({})).await;
    assert_eq!(
        next["ok"], true,
        "the unsealed request was never answered: {next}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn traffic_before_the_proof_closes_either_channel() {
    clear_page!(session, signaling, peer);
    let frame = |binding: &str| {
        ClearCodec::new(binding)
            .unwrap()
            .encode_text("data", json!({ "id": 1, "method": "project.list" }))
            .unwrap()
    };
    peer.app.send_text(&frame(&fresh_token())).await;
    peer.term.send_text(&frame(&fresh_token())).await;
    assert!(peer.app.closed_after_draining().await);
    assert!(peer.term.closed_after_draining().await);
}

/// The old layer is not a way around the proof: no channel carries both.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sealed_envelope_closes_a_clear_channel() {
    clear_page!(session, signaling, peer);
    peer.app
        .send_payload(json!({ "id": 1, "method": "project.list" }))
        .await;
    assert!(peer.app.closed_after_draining().await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_proof_by_another_session_is_refused() {
    clear_page!(session, signaling, peer);
    let key = session.mint_beside("sess-other").await;
    let (proof, _) = proof(
        &mut peer.app,
        &page(&session),
        &signaling.transcript(),
        ChannelRole::App,
    )
    .await;
    let forged = proof.seal(&key, false, None).unwrap();
    peer.app
        .send_text(&bind_message(&session.session_id, &forged))
        .await;
    assert!(peer.app.closed_after_draining().await);

    // The signed-in app session is not a terminal session.
    peer.term
        .send_text(&begin_message(&session.session_id, &signaling))
        .await;
    assert!(peer.term.closed_after_draining().await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_start_for_a_session_nobody_opened_is_refused() {
    clear_page!(session, signaling, peer);
    peer.term
        .send_text(&begin_message("sess-nobody", &signaling))
        .await;
    assert!(peer.term.closed_after_draining().await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_replayed_app_proof_is_refused() {
    clear_page!(session, signaling, peer);
    let who = page(&session);
    let (_, sealed) = proof(
        &mut peer.app,
        &who,
        &signaling.transcript(),
        ChannelRole::App,
    )
    .await;
    let bind = bind_message(who.session_id, &sealed);
    peer.app.send_text(&bind).await;
    control(&mut peer.app, "channel_bound_v1").await;
    peer.app.send_text(&bind).await;
    assert!(peer.app.closed_after_draining().await);
}

/// A fresh challenge is what makes an old proof worthless.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_proof_replayed_at_the_next_challenge_is_refused() {
    clear_page!(session, signaling, peer);
    let key = session.mint_beside("sess-term").await;
    let who = Identity {
        session_id: "sess-term",
        key: &key,
    };
    let begin = begin_message(who.session_id, &signaling);
    peer.term.send_text(&begin).await;
    let transcript = signaling.transcript();
    let (_, sealed) = proof(&mut peer.term, &who, &transcript, ChannelRole::Term).await;
    let bind = bind_message(who.session_id, &sealed);
    peer.term.send_text(&bind).await;
    control(&mut peer.term, "channel_bound_v1").await;

    peer.term.send_text(&begin).await;
    control(&mut peer.term, "channel_challenge_v1").await;
    peer.term.send_text(&bind).await;
    assert!(peer.term.closed_after_draining().await);
}

/// Each field that ties a proof to where it was made, changed on its own.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_proof_for_another_channel_or_peer_is_refused() {
    type Alter = fn(&mut BindProof);
    let altered: [(&str, Alter); 7] = [
        ("channel", |p| {
            p.channel_id = ChannelRole::Term.id();
            p.channel_label = ChannelRole::Term.label().into();
        }),
        ("peer token", |p| p.peer_token = fresh_token()),
        ("peer nonce", |p| p.peer_nonce = fresh_token()),
        ("offer", |p| p.offer_hash = p.answer_hash.clone()),
        ("answer", |p| p.answer_hash = p.offer_hash.clone()),
        ("client certificate", |p| {
            p.offer_fingerprint = p.answer_fingerprint.clone()
        }),
        ("device certificate", |p| {
            p.answer_fingerprint = p.offer_fingerprint.clone()
        }),
    ];
    for (what, alter) in altered {
        clear_page!(session, signaling, peer);
        let who = page(&session);
        let (mut proof, _) = proof(
            &mut peer.app,
            &who,
            &signaling.transcript(),
            ChannelRole::App,
        )
        .await;
        alter(&mut proof);
        let sealed = proof.seal(who.key, false, None).unwrap();
        peer.app
            .send_text(&bind_message(who.session_id, &sealed))
            .await;
        assert!(peer.app.closed_after_draining().await, "{what}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_repeated_or_skipped_frame_closes_the_channel() {
    clear_page!(session, signaling, peer);
    let transcript = signaling.transcript();
    let mut app = prove(
        &mut peer.app,
        &page(&session),
        &transcript,
        ChannelRole::App,
    )
    .await;
    let text = app
        .codec
        .encode_text("data", json!({ "id": 1, "method": "project.list" }))
        .unwrap();
    peer.app.send_text(&text).await;
    peer.app.send_text(&text).await;
    assert!(peer.app.closed_after_draining().await);
}

/// Nothing after the first offer moves this session to another mode, and
/// nothing replays an offer it already answered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_offer_altered_to_switch_modes_is_refused_and_the_peer_survives() {
    clear_page!(session, signaling, peer);
    let (offer, reply) = signaling.agreed();
    let token = reply["peer_token"].as_str().unwrap();
    let other_certificate = with_another_certificate(&offer);

    let mut wrong_nonce = signaling.offer_params(&offer, 4, Some(token));
    wrong_nonce["peer_nonce"] = json!(fresh_token());
    let mut malformed = signaling.offer_params(&offer, 6, Some(token));
    malformed["payload_protocols"] = json!("dtls-json-v1");
    let attempts = [
        (
            "advertisement removed",
            json!({ "sdp": offer, "ice_servers": [] }),
        ),
        ("offer replayed", signaling.offer_params(&offer, 1, None)),
        (
            "another peer's token",
            signaling.offer_params(&offer, 3, Some(&fresh_token())),
        ),
        ("another nonce", wrong_nonce),
        (
            "another certificate",
            signaling.offer_params(&other_certificate, 5, Some(token)),
        ),
        ("malformed advertisement", malformed),
    ];
    for (what, params) in attempts {
        let reply = session.call("rtc.offer", params).await;
        assert_eq!(reply["ok"], false, "{what}: {reply}");
    }

    let transcript = signaling.transcript();
    let mut app = prove(
        &mut peer.app,
        &page(&session),
        &transcript,
        ChannelRole::App,
    )
    .await;
    let listed = app.call(&mut peer.app, "project.list", json!({})).await;
    assert_eq!(listed["ok"], true, "{listed}");
}

/// A sealed session has no clear agreement to restart into.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_that_claims_a_clear_peer_nobody_negotiated_is_refused() {
    let state_dir = tempfile::tempdir().unwrap();
    let (intake, _reports) = peer_bridge(state_dir.path());
    let (session, _demux) = browser_session("sess-claims", intake).await;
    let signaling = Clear::over(&session);
    let peer = clear_peer(&signaling).await;
    let (offer, _) = signaling.agreed();
    peer.close().await;
    session.call("rtc.close", signaling.tag()).await;
    let reply = session
        .call(
            "rtc.offer",
            signaling.offer_params(&offer, 2, Some(&fresh_token())),
        )
        .await;
    refused(&reply);
}

/// Signaling that ran late never touches the connection that replaced its own.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn controls_for_another_negotiation_are_refused() {
    clear_page!(session, signaling, peer);
    let transcript = signaling.transcript();
    let mut app = prove(
        &mut peer.app,
        &page(&session),
        &transcript,
        ChannelRole::App,
    )
    .await;

    let mut stale = signaling.tag();
    stale["negotiation"] = json!(2);
    let mut foreign = signaling.tag();
    foreign["peer_token"] = json!(fresh_token());
    for tag in [json!({}), stale, foreign] {
        refused(&session.call("rtc.close", tag.clone()).await);
        let mut candidate = tag;
        candidate["candidate"] = json!({ "candidate": "", "sdpMid": "0", "sdpMLineIndex": 0 });
        refused(&session.call("rtc.ice", candidate).await);
    }
    let alive = app.call(&mut peer.app, "project.list", json!({})).await;
    assert_eq!(alive["ok"], true);

    let closed = session.call("rtc.close", signaling.tag()).await;
    assert_eq!(closed["ok"], true, "{closed}");
    let again = session.call("rtc.close", signaling.tag()).await;
    assert_eq!(
        again["error"],
        json!(format!(
            "no peer connection for session {}",
            session.session_id
        )),
        "the close that named this negotiation took its peer"
    );
}

/// The fingerprint in the sealed offer is the certificate the connection must
/// present: with another one there, nothing ever opens.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_certificate_the_offer_did_not_name_never_connects() {
    struct Swapped<'a>(Clear<'a>);

    #[async_trait::async_trait]
    impl RelaySignaling for Swapped<'_> {
        async fn offer(&self, sdp: String, ice_servers: &[Value]) -> String {
            let swapped = with_another_certificate(&sdp);
            self.0.offer(swapped, ice_servers).await
        }

        async fn trickle(&self, candidate: Value) {
            self.0.trickle(candidate).await
        }

        async fn device_candidate(&self) -> Value {
            self.0.device_candidate().await
        }
    }

    let state_dir = tempfile::tempdir().unwrap();
    let (intake, _reports) = peer_bridge(state_dir.path());
    let (session, _demux) = browser_session("sess-mitm", intake).await;
    let signaling = Swapped(Clear::over(&session));
    let connecting = browser_peer_with(
        &session.session_id,
        &session.session_key,
        &signaling,
        BrowserIce::default(),
    );
    let connected = tokio::time::timeout(Duration::from_secs(5), connecting).await;
    assert!(
        connected.is_err(),
        "a peer with another certificate connected"
    );
}

/// The proof does not outlive the sign-in: once the issuer refuses the one the
/// offer named, both proven channels close, the terminal's own session or not.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn signing_out_closes_channels_already_proven() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    // The issuer's answer is held until both channels are proven.
    let issuer = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = format!("http://{}", issuer.local_addr().unwrap());
    let authority = DeviceAuthority::with_session_checks(&api, &common::device_identity());
    let state_dir = tempfile::tempdir().unwrap();
    let intake = authorized_peer_bridge(state_dir.path(), &authority);
    let (mut session, _demux) = browser_session("sess-clear", intake).await;
    session.sign_in = Some(uuid::Uuid::new_v4());
    let signaling = Clear::over(&session);
    let mut peer = clear_peer(&signaling).await;
    let transcript = signaling.transcript();
    let mut app = prove(
        &mut peer.app,
        &page(&session),
        &transcript,
        ChannelRole::App,
    )
    .await;
    let key = session.mint_beside("sess-term").await;
    let terminal = Identity {
        session_id: "sess-term",
        key: &key,
    };
    peer.term
        .send_text(&begin_message("sess-term", &signaling))
        .await;
    let mut term = prove(&mut peer.term, &terminal, &transcript, ChannelRole::Term).await;
    let listed = app.call(&mut peer.app, "project.list", json!({})).await;
    assert_eq!(listed["ok"], true, "{listed}");
    let listed = term.call(&mut peer.term, "project.list", json!({})).await;
    assert_eq!(listed["ok"], true, "{listed}");

    let (mut socket, _) = within_patience(async { Some(issuer.accept().await.unwrap()) }).await;
    let mut request = Vec::new();
    while !request.ends_with(b"}") {
        assert!(socket.read_buf(&mut request).await.unwrap() > 0);
    }
    let decision = r#"{"active":false}"#;
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{decision}",
        decision.len()
    );
    socket.write_all(response.as_bytes()).await.unwrap();
    // The connection can go before the page hears its channels close, so what
    // counts is that neither answers a request any more.
    let _ = tokio::time::timeout(Duration::from_secs(2), peer.app.closed_after_draining()).await;
    let late = json!({ "id": 8, "method": "project.list", "params": {} });
    for (proven, channel) in [(&mut app, &mut peer.app), (&mut term, &mut peer.term)] {
        let late = proven.codec.encode_text("data", late.clone()).unwrap();
        assert!(!channel.is_answered(&late).await);
    }
    assert!(!authority.holds_a_peer());
}
