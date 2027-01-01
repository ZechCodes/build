//! Voice over a real peer connection: the bridge's end against the browser's,
//! with a synthetic voice model behind it. Nothing leaves the machine.

use std::future::Future;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::AtomicU64;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Mutex};
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;

use super::forwarding_turn::ForwardingTurn;
use super::*;
use crate::app::AppState;
use crate::carrier::testing::{client_request, session_init, within_patience, DEVICE_ID, PATIENCE};
use crate::carrier::{CarrierHandle, FrameIntake};
use crate::harness::HarnessContext;
use crate::rtc::binding::{fresh_token, ClearCodec};
use crate::rtc::testing::{
    browser_peer_with, BrowserChannel, BrowserIce, BrowserPeer, RelaySignaling,
};
use crate::rtc::{IcePolicy, WebrtcPeerFactory};
use crate::test_support::private_tempdir;
use crate::transport;
use crate::voice::{synthetic_provider_sequence, synthetic_provider_sequence_with};

type Provider = WebSocketStream<TcpStream>;

/// Sooner than the 6 s lease that ends a session whose browser fell silent.
const WELL_WITHIN_THE_LEASE: Duration = Duration::from_secs(2);

struct Bridge {
    intake: Arc<FrameIntake>,
    voice: Arc<VoiceService>,
    providers: mpsc::Receiver<Provider>,
    state: tempfile::TempDir,
}

impl Bridge {
    async fn start() -> Self {
        Self::offering(true, json!([])).await
    }

    async fn offering(voice_offered: bool, tools: Value) -> Self {
        let state = tempfile::tempdir().unwrap();
        let tools = serde_json::from_value(tools).unwrap();
        let (port, providers) = synthetic_provider_sequence(tools).await;
        let voice = Arc::new(VoiceService::for_test(port));
        Self::with_voice(state, voice, providers, voice_offered)
    }

    fn registry() -> Self {
        let state = private_tempdir();
        let voice_d = state.path().join("voice.d");
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(voice_d)
            .unwrap();
        let voice = Arc::new(VoiceService::load(state.path()));
        Self::with_voice(state, voice, mpsc::channel(1).1, true)
    }

    fn register(&self, id: &str, port: u16) {
        write_registration(
            &self.state.path().join("voice.d").join(format!("{id}.json")),
            json!({"version":1,"adapter":"edgeinstant","name":"Test voice","port":port}),
        );
    }

    fn register_legacy(&self, model: &str, port: u16) {
        write_registration(
            &self.state.path().join("voice.json"),
            json!({"enabled":true,"adapter":"edgeinstant","model":model,"port":port}),
        );
    }

    fn unregister(&self, id: &str) {
        std::fs::remove_file(self.state.path().join("voice.d").join(format!("{id}.json"))).unwrap();
    }

    fn with_voice(
        state: tempfile::TempDir,
        voice: Arc<VoiceService>,
        providers: mpsc::Receiver<Provider>,
        voice_offered: bool,
    ) -> Self {
        let context =
            HarnessContext::resolved(state.path().join("mcp.sock"), state.path().to_path_buf())
                .unwrap();
        let app = AppState::new_unrooted_configured(
            state.path().join("worktrees"),
            "main",
            false,
            context,
        )
        .shared();
        let intake = FrameIntake::new(
            AppState::handler(app.clone()),
            transport::generate_transport_keypair(),
        );
        app.lock()
            .unwrap()
            .set_peer_factory(WebrtcPeerFactory::with_voice(
                intake.clone(),
                IcePolicy::on_one_network(),
                voice_offered.then(|| voice.clone()),
            ));
        Self {
            intake,
            voice,
            providers,
            state,
        }
    }

    async fn session(&self, session_id: &str) -> Relay {
        self.open_session(session_id, true).await
    }

    async fn open_session(&self, session_id: &str, verified: bool) -> Relay {
        let key = transport::generate_session_key();
        let (carrier, mut outbound) = CarrierHandle::open();
        let init = session_init(session_id, self.intake.transport_public_key(), &key);
        if verified {
            self.intake
                .open_verified_relay(session_id, &init, &carrier, DEVICE_ID)
                .unwrap();
        } else {
            self.intake.open(session_id, &init, &carrier).unwrap();
        }
        let accept = within_patience(outbound.recv()).await;
        transport::verify_session_accept(&key, accept.envelope(), session_id).unwrap();
        let (replied, replies) = mpsc::unbounded_channel();
        let (pushed, candidates) = mpsc::unbounded_channel();
        let opened_with = key.clone();
        tokio::spawn(async move {
            while let Some(message) = outbound.recv().await {
                let frame = transport::decrypt_envelope(&opened_with, message.envelope()).unwrap();
                if frame.payload.get("id").is_some() {
                    let _ = replied.send(frame.payload);
                } else if frame.payload["type"] == "rtc.ice" {
                    let _ = pushed.send(frame.payload["candidate"].clone());
                }
            }
        });
        Relay {
            session_id: session_id.to_owned(),
            key,
            intake: self.intake.clone(),
            carrier,
            replies: Mutex::new(replies),
            candidates: Mutex::new(candidates),
            next_id: AtomicU64::new(1),
        }
    }

    /// A greeted browser with its voice channel open.
    async fn talker(&self, session_id: &str) -> Talker {
        self.talker_over(session_id, BrowserIce::default()).await
    }

    async fn talker_over(&self, session_id: &str, ice: BrowserIce) -> Talker {
        Talker::connected(self.session(session_id).await, ice).await
    }

    /// What a browser that connected over a peer is greeted with.
    async fn greeting(&self) -> Value {
        let relay = self.session("greeted").await;
        let ice = BrowserIce::default();
        let mut peer = browser_peer_with("greeted", &relay.key, &relay, ice).await;
        let greeting = peer.app.call("session.hello", json!({})).await;
        assert_eq!(greeting["ok"], true, "{greeting}");
        greeting["result"].clone()
    }

    async fn idle(&self) {
        timeout(Duration::from_secs(5), self.voice.when_idle())
            .await
            .expect("the voice slot is free again");
    }
}

fn write_registration(path: &Path, registration: Value) {
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .unwrap();
    serde_json::to_writer(file, &registration).unwrap();
}

/// The relay session a browser signals over.
struct Relay {
    session_id: String,
    key: String,
    intake: Arc<FrameIntake>,
    carrier: CarrierHandle,
    replies: Mutex<mpsc::UnboundedReceiver<Value>>,
    candidates: Mutex<mpsc::UnboundedReceiver<Value>>,
    next_id: AtomicU64,
}

impl Relay {
    async fn send(&self, payload: Value) {
        let envelope = client_request(&self.key, &self.session_id, "data", payload);
        self.intake.accept(envelope, &self.carrier).await.unwrap();
    }

    async fn ask(&self, method: &str, params: Value) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.send(json!({"id": id, "method": method, "params": params}))
            .await;
        id
    }

    async fn call(&self, method: &str, params: Value) -> Value {
        let id = self.ask(method, params).await;
        let mut replies = self.replies.lock().await;
        loop {
            let reply = within_patience(replies.recv()).await;
            if reply["id"] == json!(id) && reply.get("accepted").is_none() {
                return reply;
            }
        }
    }
}

#[async_trait::async_trait]
impl RelaySignaling for Relay {
    async fn offer(&self, sdp: String, ice_servers: &[Value]) -> String {
        let answered = self
            .call("rtc.offer", json!({"sdp": sdp, "ice_servers": ice_servers}))
            .await;
        answered["result"]["sdp"]
            .as_str()
            .unwrap_or_else(|| panic!("{answered}"))
            .to_owned()
    }

    async fn trickle(&self, candidate: Value) {
        self.ask("rtc.ice", json!({"candidate": candidate})).await;
    }

    async fn device_candidate(&self) -> Value {
        within_patience(self.candidates.lock().await.recv()).await
    }
}

struct Talker {
    session_id: String,
    relay: Relay,
    peer: BrowserPeer,
    voice: BrowserChannel,
    /// Asks for plain frames in each proof, as a current app does.
    asks_for_plain: bool,
    /// Each half under DTLS alone, from the proof or its answer to an end.
    speaks: std::sync::Mutex<Option<ClearCodec>>,
    hears: Option<ClearCodec>,
}

impl Talker {
    async fn connected(relay: Relay, ice: BrowserIce) -> Self {
        let mut peer = browser_peer_with(&relay.session_id, &relay.key, &relay, ice).await;
        let greeting = peer.app.call("session.hello", json!({})).await;
        assert_eq!(greeting["ok"], true, "{greeting}");
        let voice = peer.open_voice().await;
        Self {
            session_id: relay.session_id.clone(),
            relay,
            peer,
            voice,
            asks_for_plain: false,
            speaks: Default::default(),
            hears: None,
        }
    }

    fn plainly(mut self) -> Self {
        self.asks_for_plain = true;
        self
    }

    /// `payload` in the form this half of the channel is in.
    async fn send(&self, payload: Value) {
        let ends = payload["domain"] == "voice_end_v1";
        let plain = {
            let mut speaks = self.speaks.lock().unwrap();
            let text = speaks
                .as_mut()
                .map(|codec| codec.encode_text("data", payload.clone()).unwrap());
            if ends || payload["payload_protocol"] == CLEAR_PROTOCOL {
                *speaks = (!ends).then(|| codec_of(&payload["challenge"]));
            }
            text
        };
        match plain {
            Some(text) => self.voice.send_whole(&text).await,
            None => self.voice.send_payload(payload).await,
        }
    }

    /// Tell the bridge this peer is done with, over the relay.
    async fn hang_up(&self) {
        let closed = self.relay.call("rtc.close", json!({})).await;
        assert_eq!(closed["ok"], true, "{closed}");
    }

    /// The same session over a new peer, as a browser whose path broke does it.
    /// It closes its own end: the bridge closing the other says nothing here.
    async fn replaced(self) -> Self {
        self.peer.close().await;
        Self::connected(self.relay, BrowserIce::default()).await
    }

    async fn heard(&mut self) -> Value {
        loop {
            let message = match self.hears.as_mut() {
                Some(codec) => {
                    let text = within_patience(self.voice.next_text()).await;
                    let frame = serde_json::from_str(&text).expect("a plain frame");
                    codec.admit(frame).expect("the next one").payload
                }
                None => within_patience(self.voice.next_payload()).await,
            };
            match message["domain"].as_str() {
                Some("voice_accepted_v1") => {
                    let speaks = self.speaks.lock().unwrap();
                    let challenge = speaks.as_ref().expect("it asked").binding_id();
                    self.hears = Some(codec_of(&json!(challenge)));
                    continue;
                }
                Some("voice_end_v1") => self.take_end(&message).await,
                _ => {}
            }
            return message;
        }
    }

    /// A client still in plain frames answers the bridge's end with its own.
    async fn take_end(&mut self, message: &Value) {
        self.hears = None;
        let owes_end = self.speaks.lock().unwrap().is_some();
        if owes_end {
            self.stop(message["attempt"].as_str().unwrap()).await;
        }
    }

    async fn challenged(&mut self, attempt: &str) -> Value {
        self.send(json!({"domain": "voice_begin_v1", "attempt": attempt}))
            .await;
        let challenge = self.heard().await;
        assert_eq!(challenge["domain"], "voice_challenge_v1", "{challenge}");
        assert_eq!(challenge["attempt"], attempt);
        challenge
    }

    fn proof(&self, challenge: &Value) -> Value {
        let mut proof = json!({
            "domain": "voice_proof_v1",
            "role": "voice",
            "device_id": DEVICE_ID,
            "session_id": self.session_id,
            "bridge_epoch": challenge["bridge_epoch"],
            "attempt": challenge["attempt"],
            "challenge": challenge["challenge"],
            "peer": challenge["peer"],
        });
        if self.asks_for_plain {
            proof["payload_protocol"] = json!(CLEAR_PROTOCOL);
        }
        proof
    }

    /// Prove one attempt and read to the voice protocol's own opening frame.
    async fn conversing(&mut self) -> Conversation {
        self.conversing_with(None).await
    }

    async fn conversing_with(&mut self, tools: Option<Value>) -> Conversation {
        self.conversing_with_selection(tools, None).await
    }

    async fn conversing_with_selection(
        &mut self,
        tools: Option<Value>,
        row: Option<&Value>,
    ) -> Conversation {
        let attempt = fresh_token();
        let challenge = self.challenged(&attempt).await;
        let mut proof = self.proof(&challenge);
        if let Some(tools) = tools {
            proof["tools"] = tools;
        }
        if let Some(row) = row {
            choose(&mut proof, row);
        }
        self.send(proof).await;
        let created = self.frame(&attempt).await;
        assert_eq!(created["kind"], "session.created", "{created}");
        Conversation {
            attempt,
            stream: created["stream"].clone(),
        }
    }

    /// The next `build.voice.v1` message, answering pings on the way.
    async fn frame(&mut self, attempt: &str) -> Value {
        loop {
            let message = self.heard().await;
            assert_eq!(message["attempt"], attempt, "{message}");
            match message["domain"].as_str() {
                Some("voice_ping_v1") => self.pong(attempt).await,
                Some("voice_frame_v1") => {
                    return serde_json::from_str(message["frame"].as_str().unwrap()).unwrap()
                }
                _ => panic!("{message}"),
            }
        }
    }

    async fn pong(&self, attempt: &str) {
        self.send(json!({"domain": "voice_pong_v1", "attempt": attempt}))
            .await;
    }

    async fn say(&self, conversation: &Conversation, seq: u64, marker: u8) {
        self.say_block(conversation, seq, seq, marker).await;
    }

    async fn say_block(&self, conversation: &Conversation, seq: u64, block: u64, marker: u8) {
        let frame = json!({
            "v": 1, "stream": conversation.stream, "seq": seq,
            "kind": "input_audio_buffer.append", "start": block * 960,
            "audio": STANDARD.encode([marker; 1920]),
        });
        self.send_frame(conversation, frame).await;
    }

    async fn add_item(&self, conversation: &Conversation, seq: u64, item: Value) {
        let frame = json!({
            "v": 1, "stream": conversation.stream, "seq": seq,
            "kind": "conversation.item.create", "item": item,
        });
        self.send_frame(conversation, frame).await;
    }

    async fn send_frame(&self, conversation: &Conversation, frame: Value) {
        self.send(json!({
            "domain": "voice_frame_v1",
            "attempt": conversation.attempt,
            "frame": frame.to_string(),
        }))
        .await;
    }

    async fn stop(&self, attempt: &str) {
        self.send(json!({"domain": "voice_end_v1", "attempt": attempt}))
            .await;
    }

    async fn end(&mut self, attempt: &str) -> Value {
        self.stop(attempt).await;
        self.ended().await
    }

    /// The bridge's word that a session is over, past whatever it said first.
    async fn ended(&mut self) -> Value {
        loop {
            let message = self.heard().await;
            if message["domain"] == "voice_end_v1" {
                return message;
            }
        }
    }

    async fn app_and_terminal_still_answer(&mut self) {
        for channel in [&mut self.peer.app, &mut self.peer.term] {
            let answered = channel.call("session.hello", json!({})).await;
            assert_eq!(answered["ok"], true, "{answered}");
        }
    }
}

fn codec_of(challenge: &Value) -> ClearCodec {
    ClearCodec::new(challenge.as_str().unwrap()).unwrap()
}

fn choose(proof: &mut Value, row: &Value) {
    proof["service_id"] = row["id"].clone();
    proof["binding"] = row["binding"].clone();
}

struct Conversation {
    attempt: String,
    stream: Value,
}

async fn next_audio(provider: &mut Provider) -> Value {
    next_audio_within(Duration::from_secs(5), provider).await
}

async fn next_audio_within(patience: Duration, provider: &mut Provider) -> Value {
    let message = timeout(patience, provider.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str::<Value>(message.to_text().unwrap()).unwrap()["audio"].clone()
}

/// The next speech the bridge passes on, which must be the marker's.
async fn hears(talker: &mut Talker, conversation: &Conversation, marker: u8) {
    loop {
        let frame = talker.frame(&conversation.attempt).await;
        if let Some(delta) = frame["delta"].as_str() {
            assert_eq!(delta, STANDARD.encode([marker; 1920]));
            return;
        }
    }
}

fn across(turn: &ForwardingTurn) -> BrowserIce {
    BrowserIce {
        servers: vec![
            json!({"urls": [turn.url], "username": "synthetic", "credential": "synthetic"}),
        ],
        relay_only: true,
        servers_are_local: true,
    }
}

/// One session from Start to Stop, with the marker's speech each way.
async fn holds_a_conversation(bridge: &mut Bridge, talker: &mut Talker, marker: u8) {
    let conversation = talker.conversing().await;
    let mut provider = within_patience(bridge.providers.recv()).await;
    assert!(bridge.voice.is_busy());

    talker.say(&conversation, 0, marker).await;
    assert_eq!(
        next_audio(&mut provider).await,
        json!(STANDARD.encode([marker; 1920]))
    );

    crate::voice::send_synthetic_response(&mut provider, marker).await;
    hears(talker, &conversation, marker).await;

    let ended = talker.end(&conversation.attempt).await;
    assert_eq!(ended["attempt"], json!(conversation.attempt));
    bridge.idle().await;
}

/// The network goes away while the model speaks. The app stops the session
/// `before` it comes back, and the talker starts again on the same peer.
async fn talks_again_after(stopped: Duration, before: Duration) {
    let turn = ForwardingTurn::start().await;
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker_over("s-stalled", across(&turn)).await;
    let cut_off = talker.conversing().await;
    let provider = within_patience(bridge.providers.recv()).await;
    let speech = tokio::spawn(crate::voice::send_synthetic_speech(provider, 51));
    hears(&mut talker, &cut_off, 51).await;

    turn.stall_for(stopped + before);
    sleep(stopped).await;
    talker.stop(&cut_off.attempt).await;
    assert_eq!(talker.ended().await["attempt"], json!(cut_off.attempt));
    bridge.idle().await;
    within_patience(async { speech.await.ok() }).await;

    holds_a_conversation(&mut bridge, &mut talker, 52).await;
    talker.app_and_terminal_still_answer().await;
}

async fn next_event(provider: &mut Provider, kind: &str) -> Value {
    loop {
        let message = within_patience(provider.next()).await.unwrap();
        let event: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        if event["type"] == kind {
            return event;
        }
    }
}

/// The model calls `create_task` in one reply, and the app answers it. Returns
/// what the bridge marked the call with.
async fn mark_of_call(
    talker: &mut Talker,
    conversation: &Conversation,
    provider: &mut Provider,
    turn: u64,
) -> Option<Value> {
    let arguments = json!({"title": "Nobody asked for this"});
    crate::voice::send_synthetic_call(provider, turn, "create_task", &arguments).await;
    let call = loop {
        let frame = talker.frame(&conversation.attempt).await;
        if frame["kind"] == "response.function_call_arguments.done" {
            break frame;
        }
    };
    assert_eq!(call["arguments"], arguments);
    let output =
        json!({"type": "function_call_output", "call_id": call["call_id"], "output": "{}"});
    talker.add_item(conversation, turn, output).await;
    call.get("unprompted").cloned()
}

/// What a greeting says about voice.
fn voice_part(greeting: &Value) -> Value {
    let capabilities: Vec<&Value> = greeting["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|capability| capability.as_str().unwrap().starts_with("voice."))
        .collect();
    json!({
        "capabilities": capabilities,
        "voice": greeting["voice"],
        "voice_datachannel": greeting["voice_datachannel"],
    })
}

fn registry_contract() -> Value {
    serde_json::from_str(include_str!("../../../../fixtures/api/voice/services.json")).unwrap()
}

/// The app's tests read the same file, so what they accept is what this
/// bridge really answers.
#[tokio::test(flavor = "multi_thread")]
async fn a_browser_on_a_peer_is_offered_the_voice_channel() {
    let expected: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/api/voice/peer-greeting.json"
    ))
    .unwrap();

    let greeting = Bridge::start().await.greeting().await;

    let mut advertised = voice_part(&greeting);
    assert_eq!(
        advertised,
        registry_contract()["greetings"]["peer_with_legacy"]
    );
    advertised["capabilities"]
        .as_array_mut()
        .unwrap()
        .retain(|cap| !cap.as_str().unwrap().starts_with("voice.services."));
    assert_eq!(advertised, expected);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bridge_without_a_voice_model_offers_none() {
    let greeting = Bridge::offering(false, json!([])).await.greeting().await;

    assert_eq!(
        voice_part(&greeting),
        json!({"capabilities": [], "voice": null, "voice_datachannel": null})
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn only_the_greeted_app_channel_can_list_a_peer_registry_as_it_changes() {
    let bridge = Bridge::registry();
    let relay = bridge.session("s-registry").await;
    let mut peer =
        browser_peer_with(&relay.session_id, &relay.key, &relay, BrowserIce::default()).await;
    let method = "voice.services.list";
    assert_eq!(peer.app.call(method, json!({})).await["ok"], false);
    let term = peer.term.call("session.hello", json!({})).await;
    assert_eq!(term["result"]["voice_datachannel"], Value::Null);
    assert_eq!(peer.app.call(method, json!({})).await["ok"], false);
    let greeting = peer.app.call("session.hello", json!({})).await;
    let mut expected = registry_contract()["greetings"]["peer_only"].clone();
    expected["voice"] = Value::Null;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    expected["capabilities"]
        .as_array_mut()
        .unwrap()
        .insert(2, json!("voice.debug.v1"));
    assert_eq!(voice_part(&greeting["result"]), expected);
    assert_eq!(peer.term.call(method, json!({})).await["ok"], false);
    assert_eq!(relay.call(method, json!({})).await["ok"], false);
    assert_eq!(
        peer.app.call(method, json!({"check": null})).await["error_code"],
        "invalid_params"
    );
    let empty = peer.app.call(method, json!({})).await["result"].clone();
    assert_eq!(empty["services"], json!([]));
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    assert_eq!(
        empty["debug_log_path"],
        json!(bridge.state.path().join("voice-logs"))
    );
    bridge.register("test", 18741);
    let filled = peer.app.call(method, json!({"check": false})).await["result"].clone();
    assert_eq!(filled["services"][0]["id"], "test");
    assert_eq!(filled["services"][0]["state"], "unchecked");
    assert!(empty["revision"].as_u64().unwrap() < filled["revision"].as_u64().unwrap());
    bridge.unregister("test");
    let gone = peer.app.call(method, json!({})).await["result"].clone();
    assert_eq!(gone["services"], json!([]));
    assert!(filled["revision"].as_u64().unwrap() < gone["revision"].as_u64().unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_peer_without_verified_device_authority_cannot_discover_voice() {
    let bridge = Bridge::registry();
    let relay = bridge.open_session("s-unverified", false).await;
    let mut peer =
        browser_peer_with(&relay.session_id, &relay.key, &relay, BrowserIce::default()).await;
    let greeting = peer.app.call("session.hello", json!({})).await;
    assert_eq!(greeting["ok"], true, "{greeting}");
    assert_eq!(
        voice_part(&greeting["result"]),
        json!({
            "capabilities": [], "voice": null, "voice_datachannel": null
        })
    );
    assert_eq!(
        peer.app.call("voice.services.list", json!({})).await["ok"],
        false
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn two_peer_models_keep_independent_flags_and_share_one_slot() {
    let bridge = Bridge::registry();
    let flags = json!({"owns_calls": true, "input_gate": true});
    let (desk_port, mut desk_sockets) =
        synthetic_provider_sequence_with(Default::default(), flags).await;
    let (lab_port, mut lab_sockets) = synthetic_provider_sequence(Default::default()).await;
    bridge.register("desk", desk_port);
    bridge.register("lab", lab_port);
    let mut first = bridge.talker("s-first-selection").await;
    let mut second = bridge.talker("s-second-selection").await;
    let list = first.peer.app.call("voice.services.list", json!({})).await;
    let rows = list["result"]["services"].as_array().unwrap();
    let [desk, lab] = rows.as_slice() else {
        panic!("{rows:?}")
    };

    assert_eq!(refuse_peer_start(&mut second, None).await, "service_gone");
    let held = first.conversing_with_selection(None, Some(desk)).await;
    let desk_socket = within_patience(desk_sockets.recv()).await;
    let mut stale_lab = lab.clone();
    stale_lab["binding"] = json!("3c3c94b7-0169-4adf-bf97-2bfb9e42b8f8");
    assert_eq!(
        refuse_peer_start(&mut second, Some(&stale_lab)).await,
        "destination_changed"
    );
    assert_eq!(refuse_peer_start(&mut second, Some(lab)).await, "busy");
    first.end(&held.attempt).await;
    bridge.idle().await;
    drop(desk_socket);

    let lab_session = first.conversing_with_selection(None, Some(lab)).await;
    let lab_socket = within_patience(lab_sockets.recv()).await;
    first.end(&lab_session.attempt).await;
    bridge.idle().await;
    drop(lab_socket);

    let back = first.conversing_with_selection(None, Some(desk)).await;
    let _desk_socket = within_patience(desk_sockets.recv()).await;
    bridge.unregister("desk");
    assert_eq!(
        refuse_peer_start(&mut second, Some(desk)).await,
        "service_gone"
    );
    let ended = first.ended().await;
    assert_eq!(ended["attempt"], back.attempt);
    assert_eq!(ended["code"], "service_gone");
    bridge.idle().await;
    first.app_and_terminal_still_answer().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_peer_proof_cannot_follow_an_adapter_swap_at_the_same_endpoint() {
    let bridge = Bridge::registry();
    let (port, mut providers) = synthetic_provider_sequence(Default::default()).await;
    bridge.register("desk", port);
    let mut talker = bridge.talker("s-adapter-change").await;
    let inventory = talker.peer.app.call("voice.services.list", json!({})).await;
    let earlier = &inventory["result"]["services"][0];
    let attempt = fresh_token();
    let challenge = talker.challenged(&attempt).await;
    let mut proof = talker.proof(&challenge);
    choose(&mut proof, earlier);

    write_registration(
        &bridge.state.path().join("voice.d/desk.json"),
        json!({"version":1,"name":"Test voice","adapter":"build","port":port}),
    );
    talker.send(proof).await;
    assert_eq!(
        talker.heard().await,
        json!({
            "domain":"voice_end_v1","attempt":attempt,"code":"destination_changed"
        })
    );
    assert!(providers.try_recv().is_err());
    let inventory = talker.peer.app.call("voice.services.list", json!({})).await;
    let replacement = &inventory["result"]["services"][0];
    assert_eq!(replacement["adapter"], "build");
    assert_ne!(replacement["binding"], earlier["binding"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_peer_greeting_cannot_retarget_a_pending_legacy_proof() {
    let bridge = Bridge::registry();
    let (port, mut providers) = synthetic_provider_sequence(Default::default()).await;
    bridge.register_legacy("Earlier", port);
    let mut talker = bridge.talker("s-legacy-proof").await;
    let list = talker.peer.app.call("voice.services.list", json!({})).await;
    assert_eq!(list["result"]["services"][0]["name"], "Earlier");
    let greeting = talker.peer.app.call("session.hello", json!({})).await;
    assert_eq!(greeting["result"]["voice"]["model"], "Earlier");
    let attempt = fresh_token();
    let challenge = talker.challenged(&attempt).await;

    bridge.register_legacy("New", port);
    let list = talker.peer.app.call("voice.services.list", json!({})).await;
    assert_eq!(list["result"]["services"][0]["name"], "New");
    let greeting = talker.peer.app.call("session.hello", json!({})).await;
    assert_eq!(greeting["result"]["voice"]["model"], "New");
    talker.send(talker.proof(&challenge)).await;
    assert_eq!(
        talker.heard().await,
        json!({
            "domain": "voice_end_v1", "attempt": attempt, "code": "destination_changed"
        })
    );
    let active = talker.conversing().await;
    let _provider = within_patience(providers.recv()).await;
    talker.end(&active.attempt).await;
    bridge.idle().await;
}

async fn refuse_peer_start(talker: &mut Talker, row: Option<&Value>) -> Value {
    let attempt = fresh_token();
    let challenge = talker.challenged(&attempt).await;
    let mut proof = talker.proof(&challenge);
    if let Some(row) = row {
        choose(&mut proof, row);
    }
    talker.send(proof).await;
    let refused = talker.heard().await;
    assert_eq!(refused["domain"], "voice_end_v1", "{refused}");
    assert_eq!(refused["attempt"], attempt);
    refused["code"].clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_proven_session_carries_speech_both_ways_and_the_channel_serves_another() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-voice").await;
    for marker in [21, 22] {
        holds_a_conversation(&mut bridge, &mut talker, marker).await;
    }
    talker.app_and_terminal_still_answer().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_update_is_spoken_and_calls_after_it_are_marked_until_the_user_speaks() {
    let tools = json!([{
        "name": "create_task", "description": "File a task",
        "parameters": {"type": "object", "properties": {"title": {"type": "string"}},
            "required": ["title"], "additionalProperties": false}
    }]);
    let mut bridge = Bridge::offering(true, tools.clone()).await;
    let mut talker = bridge.talker("s-update").await;
    let conversation = talker.conversing_with(Some(tools)).await;
    let mut provider = within_patience(bridge.providers.recv()).await;

    let update = json!({"type": "message", "role": "user",
        "content": [{"type": "input_text", "text": "Task 7 is finished."}]});
    talker.add_item(&conversation, 0, update.clone()).await;
    let asked = next_event(&mut provider, "conversation.item.create").await;
    assert_eq!(asked["item"]["content"], update["content"], "{asked}");
    next_event(&mut provider, "response.create").await;

    let mut marks = Vec::new();
    for turn in 1..=4 {
        if turn == 3 {
            for kind in ["speech_started", "speech_stopped"] {
                let event = json!({"type": format!("input_audio_buffer.{kind}")});
                provider.send(event.to_string().into()).await.unwrap();
            }
        }
        marks.push(mark_of_call(&mut talker, &conversation, &mut provider, turn).await);
    }
    assert_eq!(marks, [Some(json!(true)), Some(json!(true)), None, None]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_that_asks_for_it_is_spoken_under_dtls_alone() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-plain").await.plainly();
    for marker in [41, 42] {
        holds_a_conversation(&mut bridge, &mut talker, marker).await;
    }
    talker.app_and_terminal_still_answer().await;
    talker.asks_for_plain = false;
    holds_a_conversation(&mut bridge, &mut talker, 43).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_busy_plain_talker_is_refused_and_can_ask_again() {
    let mut bridge = Bridge::start().await;
    let mut first = bridge.talker("s-plain-holder").await.plainly();
    let mut second = bridge.talker("s-plain-waiter").await.plainly();
    let held = first.conversing().await;
    let _provider = within_patience(bridge.providers.recv()).await;
    assert_eq!(refuse_peer_start(&mut second, None).await, "busy");
    first.end(&held.attempt).await;
    bridge.idle().await;
    holds_a_conversation(&mut bridge, &mut second, 44).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replayed_proof_starts_no_plain_session() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-plain-replay").await.plainly();
    let attempt = fresh_token();
    let challenge = talker.challenged(&attempt).await;
    let proof = talker.proof(&challenge);
    talker.send(proof.clone()).await;
    talker.frame(&attempt).await;
    let _provider = within_patience(bridge.providers.recv()).await;
    talker.end(&attempt).await;
    bridge.idle().await;

    talker.send(proof).await;
    assert_eq!(
        talker.heard().await,
        json!({"domain": "voice_end_v1", "attempt": attempt})
    );
    assert!(!bridge.voice.is_busy());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_proof_from_another_peer_starts_no_plain_session() {
    let bridge = Bridge::start().await;
    let mut first = bridge.talker("s-plain-first").await.plainly();
    let mut second = bridge.talker("s-plain-second").await.plainly();
    let attempt = fresh_token();
    let elsewhere = first.challenged(&attempt).await;
    second.challenged(&attempt).await;
    second.send(second.proof(&elsewhere)).await;
    assert_eq!(second.heard().await["domain"], "voice_end_v1");
    assert!(!bridge.voice.is_busy());
}

/// The challenge came sealed, so a frame that names it still proves nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_plain_message_before_the_proof_closes_voice_alone() {
    let bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-plain-early").await.plainly();
    let challenge = talker.challenged(&fresh_token()).await;
    let proof = talker.proof(&challenge);
    let unsealed = codec_of(&challenge["challenge"])
        .encode_text("data", proof)
        .unwrap();
    talker.voice.send_whole(&unsealed).await;
    assert!(talker.voice.closed_after_draining().await);
    assert!(!bridge.voice.is_busy());
    talker.app_and_terminal_still_answer().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sealed_message_in_a_plain_session_closes_voice_alone() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-plain-mixed").await.plainly();
    let conversation = talker.conversing().await;
    let _provider = within_patience(bridge.providers.recv()).await;
    let pong = json!({"domain": "voice_pong_v1", "attempt": conversation.attempt});
    talker.voice.send_payload(pong).await;
    assert!(talker.voice.closed_after_draining().await);
    bridge.idle().await;
    talker.app_and_terminal_still_answer().await;
}

/// `voice_tickets/tests.rs` has the same test over HTTPS.
#[tokio::test(flavor = "multi_thread")]
async fn a_page_is_told_of_ignored_speech_once_it_takes_notices() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-ignored").await;
    let conversation = talker.conversing().await;
    let mut provider = within_patience(bridge.providers.recv()).await;

    crate::voice::send_ignored_speech(&mut provider).await;
    crate::voice::send_synthetic_response(&mut provider, 97).await;
    for _ in 0..2 {
        let reply = talker.frame(&conversation.attempt).await;
        assert_eq!(reply["kind"], "response.output_audio.delta");
    }

    for (seq, kind) in ["build.notices", "heartbeat"].into_iter().enumerate() {
        let frame = json!({"v": 1, "stream": conversation.stream, "seq": seq, "kind": kind});
        talker.send_frame(&conversation, frame).await;
    }
    let beat = talker.frame(&conversation.attempt).await;
    assert_eq!(beat["kind"], "heartbeat");
    crate::voice::send_ignored_speech(&mut provider).await;
    let notice = talker.frame(&conversation.attempt).await;
    assert_eq!(
        (&notice["kind"], &notice["spoken"]),
        (&json!("build.speech_ignored"), &json!(true))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replayed_proof_is_refused_and_starts_nothing() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-replay").await;
    let attempt = fresh_token();
    let challenge = talker.challenged(&attempt).await;
    let proof = talker.proof(&challenge);
    talker.send(proof.clone()).await;
    talker.frame(&attempt).await;
    let _provider = within_patience(bridge.providers.recv()).await;
    talker.end(&attempt).await;
    bridge.idle().await;

    talker.send(proof).await;
    let refused = talker.heard().await;
    assert_eq!(
        refused,
        json!({"domain": "voice_end_v1", "attempt": attempt})
    );
    assert!(!bridge.voice.is_busy());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_proof_from_another_peer_does_not_fit_this_one() {
    let bridge = Bridge::start().await;
    let mut first = bridge.talker("s-first").await;
    let mut second = bridge.talker("s-second").await;
    let attempt = fresh_token();
    let elsewhere = first.challenged(&attempt).await;
    second.challenged(&attempt).await;
    let borrowed = second.proof(&elsewhere);
    second.send(borrowed).await;
    assert_eq!(second.heard().await["domain"], "voice_end_v1");
    assert!(!bridge.voice.is_busy());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_one_voice_slot_is_shared_and_a_second_talker_hears_busy() {
    let mut bridge = Bridge::start().await;
    let mut first = bridge.talker("s-holder").await;
    let mut second = bridge.talker("s-waiter").await;
    let held = first.conversing().await;
    let mut provider = within_patience(bridge.providers.recv()).await;

    let attempt = fresh_token();
    let challenge = second.challenged(&attempt).await;
    second.send(second.proof(&challenge)).await;
    assert_eq!(
        second.heard().await,
        json!({"domain": "voice_end_v1", "attempt": attempt, "code": "busy"})
    );

    first.say(&held, 0, 31).await;
    assert_eq!(
        next_audio(&mut provider).await,
        json!(STANDARD.encode([31; 1920])),
        "the talker who holds it is undisturbed"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broken_voice_channel_stops_voice_alone() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-broken").await;
    talker.conversing().await;
    let _provider = within_patience(bridge.providers.recv()).await;

    talker
        .voice
        .send_payload(json!({"id": 1, "method": "session.hello"}))
        .await;
    assert!(talker.voice.closed_after_draining().await);
    bridge.idle().await;
    talker.app_and_terminal_still_answer().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replaced_peer_stops_talking_and_its_replacement_proves_itself_afresh() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-replaced").await;
    talker.conversing().await;
    let _provider = within_patience(bridge.providers.recv()).await;

    talker.hang_up().await;
    timeout(WELL_WITHIN_THE_LEASE, bridge.voice.when_idle())
        .await
        .expect("the closed peer took its voice session with it");
    let mut talker = talker.replaced().await;
    talker.conversing().await;
    let _provider = within_patience(bridge.providers.recv()).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_challenge_from_the_replaced_peer_does_not_fit_its_replacement() {
    let bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-stale").await;
    let attempt = fresh_token();
    let stale = talker.challenged(&attempt).await;

    talker.hang_up().await;
    let mut talker = talker.replaced().await;
    talker.challenged(&attempt).await;
    talker.send(talker.proof(&stale)).await;
    assert_eq!(talker.heard().await["domain"], "voice_end_v1");
    assert!(!bridge.voice.is_busy());
}

/// A browser that is simply gone says nothing, so the voice lease ends it, as
/// it does over HTTPS.
#[tokio::test(flavor = "multi_thread")]
async fn a_browser_that_vanishes_frees_the_slot_within_its_lease() {
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker("s-vanished").await;
    talker.conversing().await;
    let _provider = within_patience(bridge.providers.recv()).await;
    talker.peer.close().await;
    timeout(PATIENCE, bridge.voice.when_idle())
        .await
        .expect("the lease ended the session");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_relay_carries_no_voice() {
    let bridge = Bridge::start().await;
    let relay = bridge.session("s-relay").await;
    relay
        .send(json!({"id": 1, "domain": "voice_begin_v1", "attempt": fresh_token()}))
        .await;
    let refused = within_patience(relay.replies.lock().await.recv()).await;
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(!bridge.voice.is_busy());
}

#[tokio::test(flavor = "multi_thread")]
async fn voice_works_when_every_byte_crosses_a_turn_server() {
    let turn = ForwardingTurn::start().await;
    let mut bridge = Bridge::start().await;
    let mut talker = bridge.talker_over("s-turn", across(&turn)).await;
    assert_eq!(talker.peer.negotiated_local_candidate_type().await, "relay");
    let conversation = talker.conversing().await;
    let mut provider = within_patience(bridge.providers.recv()).await;
    talker.say(&conversation, 0, 41).await;
    assert_eq!(
        next_audio(&mut provider).await,
        json!(STANDARD.encode([41; 1920]))
    );
}

const BLOCK: Duration = Duration::from_millis(40);

/// A page that says when it recorded its sound. It keeps talking at the same
/// pace, whatever the network does.
struct Page<'a> {
    talker: &'a mut Talker,
    conversation: Conversation,
    began: Instant,
    seq: u64,
    /// When each block of the model's speech came.
    heard: Vec<Instant>,
}

impl Page<'_> {
    async fn starts_talking(talker: &mut Talker) -> Page<'_> {
        let mut page = Page {
            conversation: talker.conversing().await,
            talker,
            began: Instant::now(),
            seq: 0,
            heard: Vec::new(),
        };
        page.sends(json!({"kind": "build.clock", "id": 0})).await;
        page.sends(json!({"kind": "build.input_gate", "open": true}))
            .await;
        page
    }

    async fn sends(&mut self, mut frame: Value) {
        // Any point will do as long as it never moves.
        let at = u64::try_from(self.began.elapsed().as_millis()).unwrap();
        frame["v"] = json!(1);
        frame["stream"] = self.conversation.stream.clone();
        frame["seq"] = json!(self.seq);
        frame["at"] = json!(at);
        self.seq += 1;
        self.talker.send_frame(&self.conversation, frame).await;
    }

    async fn says(&mut self, block: u8) {
        let until = self.began + BLOCK * u32::from(block);
        // Only the wait is cut short. An answer that is cut off uses up a number
        // that the bridge then misses, and it ends voice.
        while let Ok(frame) =
            tokio::time::timeout_at(until, self.talker.frame(&self.conversation.attempt)).await
        {
            self.answers(frame).await;
        }
        self.sends(json!({
            "kind": "input_audio_buffer.append", "start": u64::from(block) * 960,
            "audio": STANDARD.encode([block; 1920]),
        }))
        .await;
    }

    async fn answers(&mut self, frame: Value) {
        assert_ne!(frame["kind"], "error", "{frame}");
        if frame["delta"].is_string() {
            let next = self.heard.len() * 960;
            assert_eq!(frame["start"], next, "the app ends voice at a gap");
            self.heard.push(Instant::now());
        }
        if frame["kind"] == "build.clock" {
            self.sends(json!({"kind": "build.clock", "id": frame["id"]}))
                .await;
        }
    }
}

/// A bridge and an app whose network can stall.
struct Line {
    talker: Talker,
    bridge: Bridge,
    turn: ForwardingTurn,
}

impl Line {
    async fn across(turn: ForwardingTurn) -> Self {
        let bridge = Bridge::start().await;
        let talker = bridge.talker_over("s-line", across(&turn)).await;
        Self {
            talker,
            bridge,
            turn,
        }
    }
}

/// Try each stall that has to be survived. This end tries again after 1, 3 and 7
/// seconds. A stall of 3 seconds ends just as it does, so a busy computer decides
/// whether that try gets through. Chromium's recorded sound after 3 seconds is to
/// cover that one: `far_stalls.json` on the branch `build/voice-stall-far`.
async fn for_each_stall<F: Future<Output = ()>>(test: impl Fn(Duration, Line) -> F) {
    // Every conversation takes work, and a busy computer has little to spare. So
    // no more than two run at once, and they connect one after the other.
    for [one, other] in [[500, 2500], [1000, 2000]] {
        let first = Line::across(ForwardingTurn::start().await).await;
        let second = Line::across(ForwardingTurn::start().await).await;
        tokio::join!(
            test(Duration::from_millis(one), first),
            test(Duration::from_millis(other), second),
        );
    }
}

/// The network drops everything for `stall` while the user speaks. What arrives
/// late is not passed on, and speech is as prompt afterwards as it was before.
async fn is_heard_through(stall: Duration, mut line: Line) {
    let mut page = Page::starts_talking(&mut line.talker).await;
    let provider = within_patience(line.bridge.providers.recv()).await;
    let last = 250;
    let model = tokio::spawn(hears_promptly(provider, page.began, last));

    for block in 0..=last {
        if block == 10 {
            line.turn.stall_for(stall);
        }
        page.says(block).await;
    }
    let heard = model.await.unwrap();
    assert!(heard < last, "{stall:?}: the network held nothing up");
}

/// How many blocks the model hears up to the `last`, each soon after it was said.
async fn hears_promptly(mut provider: Provider, began: Instant, last: u8) -> u8 {
    let mut heard = 0;
    loop {
        // 8 s is how long voice itself waits. After 1 s without a network, a slow
        // upload can stay quiet for just over 5 s.
        let audio = next_audio_within(crate::voice::LONGEST_STALL, &mut provider).await;
        heard += 1;
        let block = STANDARD.decode(audio.as_str().unwrap()).unwrap()[0];
        let late = began.elapsed().saturating_sub(BLOCK * u32::from(block));
        assert!(late < Duration::from_millis(600), "block {block}: {late:?}");
        if block == last {
            return heard;
        }
    }
}

/// The network drops everything for `stall` while the model speaks.
async fn hears_a_reply_through(stall: Duration, mut line: Line) {
    let mut page = Page::starts_talking(&mut line.talker).await;
    let provider = within_patience(line.bridge.providers.recv()).await;
    let speech = tokio::spawn(crate::voice::send_synthetic_speech(provider, 51));

    for block in 0..=250 {
        if block == 25 {
            line.turn.stall_for(stall);
        }
        page.says(block).await;
    }
    let gaps = page.heard.windows(2).map(|pair| pair[1] - pair[0]);
    let quiet = gaps.max().unwrap();
    let held_up = quiet + Duration::from_millis(200) > stall;
    assert!(held_up, "{stall:?}: quiet for only {quiet:?}");
    let last = page.heard.last().unwrap().elapsed();
    assert!(last < Duration::from_millis(500), "{stall:?}: {last:?} ago");
    speech.abort();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_goes_on_after_a_network_stall() {
    for_each_stall(hears_a_reply_through).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn speech_goes_on_after_a_network_stall() {
    for_each_stall(is_heard_through).await;
}

/// After the stall the held up sound takes seconds to get through, and what is
/// said meanwhile waits behind it.
#[tokio::test(flavor = "multi_thread")]
async fn speech_goes_on_after_a_stall_on_a_slow_upload() {
    let turn = ForwardingTurn::with_upload(2_000_000).await;
    is_heard_through(Duration::from_secs(1), Line::across(turn).await).await;
}

/// The user stopped while the bridge still waited for room.
#[tokio::test(flavor = "multi_thread")]
async fn stopping_during_a_network_stall_leaves_voice_ready() {
    talks_again_after(Duration::from_secs(1), Duration::from_millis(500)).await;
}

/// Both ends gave up before the network came back.
#[tokio::test(flavor = "multi_thread")]
async fn a_long_network_stall_ends_the_session_and_not_voice() {
    talks_again_after(crate::voice::LONGEST_STALL, Duration::from_secs(1)).await;
}

mod renewal_soak;
