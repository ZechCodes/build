//! What an in-process channel shows that a real one cannot cheaply: the clock,
//! and sessions that came from somewhere other than this peer's rendezvous.

use super::backpressure_tests::TestChannel;
use super::binding::{fresh_token, BindProof, ClearCodec, Transcript, MAX_SEQUENCE};
use super::*;
use crate::carrier::testing::{client_request, session_init};
use crate::carrier::{CarrierError, FrameHandler};
use crate::execution::terminal_queue::TerminalQueue;
use crate::relay::testing::RelayWire;
use crate::timing::FrameClock;
use crate::transport;

mod admission;

const APP: &str = "app-session";

fn sdp(byte: &str) -> String {
    let certificate = vec![byte; 32].join(":");
    format!("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 {certificate}\r\n")
}

fn first_offer() -> OfferBinding {
    OfferBinding {
        negotiation: 1,
        peer_nonce: fresh_token(),
        peer_token: None,
    }
}

struct Page<'a> {
    intake: Arc<FrameIntake>,
    relay: RelayWire<'a>,
    peer: Arc<ClearPeer>,
    transcript: Transcript,
}

fn intake() -> Arc<FrameIntake> {
    let handler = FrameHandler::new(
        FrameClock::new(),
        |_, frame, _| json!({ "id": frame.payload["id"], "ok": true }),
    );
    FrameIntake::new(handler, transport::generate_transport_keypair())
}

fn open_on(relay: &mut RelayWire<'_>, intake: &FrameIntake, session_id: &str) -> String {
    let key = transport::generate_session_key();
    assert!(relay.open(
        session_id,
        &session_init(session_id, intake.transport_public_key(), &key),
    ));
    key
}

/// An app session on a verified rendezvous, and the clear peer it negotiated.
fn page() -> (Page<'static>, String) {
    page_with(Box::leak(Box::new(intake())))
}

fn page_with(intake: &Arc<FrameIntake>) -> (Page<'_>, String) {
    let mut relay = RelayWire::new(intake);
    relay.authenticate();
    let key = open_on(&mut relay, intake, APP);
    let offer = first_offer();
    let peer = ClearPeer::first(&offer, &intake.sender_of(APP)).expect("the relay vouched for it");
    let (offered, answered) = (sdp("AA"), sdp("BB"));
    peer.answered(&offer, &offered, &answered).unwrap();
    let token = peer.tag().peer_token;
    let transcript = Transcript::new(&offered, &answered, &offer.peer_nonce, &token).unwrap();
    let page = Page {
        intake: intake.clone(),
        relay,
        peer: Arc::new(peer),
        transcript,
    };
    (page, key)
}

impl Page<'_> {
    fn ride(&self, role: ChannelRole) -> Riding {
        let (carrier, outbound) = if role == ChannelRole::App {
            CarrierHandle::open_app_channel(true)
        } else {
            CarrierHandle::open_clear_channel()
        };
        let riding = RidingChannel {
            intake: self.intake.clone(),
            carrier: carrier.clone(),
        };
        Riding {
            carrier,
            reader: ClearChannel::new(riding, self.peer.clone(), role),
            outbound,
            text: ChannelText::of(true),
        }
    }

    fn begin(&self, session_id: &str) -> Value {
        json!({
            "type": "channel_bind_begin_v1",
            "session_id": session_id,
            "peer_token": self.transcript.peer_token,
        })
    }
}

struct Riding {
    carrier: CarrierHandle,
    reader: ClearChannel,
    outbound: mpsc::UnboundedReceiver<OutboundEnvelope>,
    text: ChannelText,
}

impl Riding {
    async fn say(&mut self, message: &Value) -> Result<(), &'static str> {
        self.reader
            .accept(
                &mut chunk::Reassembler::default(),
                message.to_string().as_bytes(),
            )
            .await
    }

    fn heard(&mut self) -> Value {
        let outbound = self.outbound.try_recv().expect("the device said something");
        serde_json::from_str(&self.text.write(outbound).unwrap()).unwrap()
    }

    async fn bind(
        &mut self,
        session_id: &str,
        key: &str,
        transcript: &Transcript,
        role: ChannelRole,
    ) -> ClearCodec {
        let challenge = self.heard()["challenge"].as_str().unwrap().to_string();
        let proof = BindProof::new(session_id, transcript, role, &challenge).unwrap();
        let envelope = proof.seal(key, false, None).unwrap();
        self.say(&json!({
            "type": "channel_bind_v1",
            "session_id": session_id,
            "envelope": envelope,
        }))
        .await
        .unwrap();
        let acknowledgment = loop {
            let said = self.heard();
            if said["type"] == "channel_bound_v1" {
                break said;
            }
        };
        let acknowledged = serde_json::from_value(acknowledgment["envelope"].clone()).unwrap();
        let binding_id = proof.verify(key, &acknowledged, true).unwrap().unwrap();
        ClearCodec::new(&binding_id).unwrap()
    }
}

pub(crate) async fn v2_resource_reply(intake: Arc<FrameIntake>, request: Value) -> String {
    let (page, key) = page_with(&intake);
    let mut app = page.ride(ChannelRole::App);
    app.reader.opened().unwrap();
    let mut codec = app
        .bind(APP, &key, &page.transcript, ChannelRole::App)
        .await;
    let greeting =
        json!({"id":"hello","method":"session.hello","params":{"resource_protocol":"v2.request"}});
    say_app(&mut app, &mut codec, greeting).await.unwrap();
    let greeting = read_application_reply(&mut app, &mut codec, "hello").await;
    assert!(greeting["result"]["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|name| name == "v2.request"));
    say_app(
        &mut app,
        &mut codec,
        json!({"id":"parity","type":"v2.request","request":request.to_string()}),
    )
    .await
    .unwrap();
    let response = read_application_reply(&mut app, &mut codec, "parity").await;
    page.intake.close_carrier(&app.carrier);
    response["resource"].as_str().unwrap().into()
}

async fn say_app(
    app: &mut Riding,
    codec: &mut ClearCodec,
    payload: Value,
) -> Result<(), &'static str> {
    let message = codec.encode_text("data", payload).unwrap();
    app.reader
        .accept(&mut chunk::Reassembler::default(), message.as_bytes())
        .await
}

async fn read_application_reply(app: &mut Riding, codec: &mut ClearCodec, id: &str) -> Value {
    loop {
        let outbound = tokio::time::timeout(Duration::from_secs(5), app.outbound.recv())
            .await
            .unwrap()
            .expect("application reply");
        let frame = serde_json::from_str(&app.text.write(outbound).unwrap()).unwrap();
        let frame = codec.admit(frame).unwrap();
        if frame.payload["id"] == id && frame.payload["accepted"] != true {
            return frame.payload;
        }
    }
}

#[tokio::test]
async fn v2_app_frame_requires_hello_negotiation() {
    let (page, key) = page();
    let mut app = page.ride(ChannelRole::App);
    app.reader.opened().unwrap();
    let mut codec = app
        .bind(APP, &key, &page.transcript, ChannelRole::App)
        .await;
    assert_eq!(
        say_app(
            &mut app,
            &mut codec,
            json!({"id":"r1","type":"v2.request","request":"{}"})
        )
        .await,
        Err("resource_protocol_not_negotiated"),
    );
}

#[tokio::test(start_paused = true)]
async fn a_client_that_never_answers_the_challenge_loses_the_channel() {
    let (page, _key) = page();
    let channel = TestChannel::new();
    channel.report(DataChannelEvent::OnOpen);
    let started = tokio::time::Instant::now();
    let riding = page.ride(ChannelRole::App);
    pump_channel_events(
        channel.clone(),
        Box::new(riding.reader),
        riding.carrier,
        APP.into(),
        "app",
        Arc::default(),
    )
    .await;
    assert!(channel.is_closed());
    assert_eq!(started.elapsed(), Duration::from_secs(10));
}

#[test]
fn a_session_no_rendezvous_vouched_for_is_answered_sealed() {
    let unverified = SessionSender::detached("unverified");
    assert!(ClearPeer::first(&first_offer(), &unverified).is_none());
    assert!(claimed(Some(first_offer()), &unverified).unwrap().is_none());
}

/// The account behind the peer is the one its rendezvous verified: a session
/// from anywhere else holds a good key and still may not ride here.
#[tokio::test]
async fn a_terminal_session_from_an_unverified_wire_is_refused() {
    let (page, _key) = page();
    let (elsewhere, _outbound) = CarrierHandle::open_channel();
    let key = transport::generate_session_key();
    page.intake
        .open(
            "stranger",
            &session_init("stranger", page.intake.transport_public_key(), &key),
            &elsewhere,
        )
        .unwrap();
    let mut term = page.ride(ChannelRole::Term);
    assert_eq!(
        term.say(&page.begin("stranger")).await,
        Err("bind_begin_refused")
    );
}

/// An opening that once agreed to clear payloads takes no offer without them,
/// whether or not it still holds the peer that agreed.
#[tokio::test]
async fn a_sealed_offer_is_refused_once_clear_payloads_were_agreed() {
    let (page, _key) = page();
    let signaling = page.intake.sender_of(APP);
    assert!(claimed(None, &signaling).unwrap().is_none());
    assert!(claimed(Some(first_offer()), &signaling).unwrap().is_some());
    assert!(matches!(
        claimed(None, &signaling),
        Err(RtcError::Refused(_))
    ));
}

/// The same id opened again is another session, with another key: the peer its
/// predecessor negotiated is not its to ride.
#[tokio::test]
async fn an_app_session_opened_again_cannot_ride_the_peer_before_it() {
    let (mut page, _key) = page();
    page.relay.close(APP);
    open_on(&mut page.relay, &page.intake.clone(), APP);
    let mut app = page.ride(ChannelRole::App);
    assert_eq!(app.reader.opened(), Err("challenge_refused"));
    assert!(app.outbound.try_recv().is_err());
}

#[tokio::test]
async fn a_terminal_start_naming_another_peer_is_refused() {
    let (mut page, _key) = page();
    open_on(&mut page.relay, &page.intake.clone(), "term-session");
    let mut term = page.ride(ChannelRole::Term);
    let mut begin = page.begin("term-session");
    begin["peer_token"] = json!(fresh_token());
    assert_eq!(term.say(&begin).await, Err("bind_begin_refused"));
}

/// The intake refuses sealed traffic for a clear wire on its own account, not
/// only because that wire's reader never hands it any.
#[tokio::test]
async fn no_sealed_envelope_is_admitted_from_a_clear_wire() {
    let (page, key) = page();
    let riding = page.ride(ChannelRole::App);
    let sealed = client_request(&key, APP, "data", json!({ "id": 1, "method": "ping" }));
    assert!(matches!(
        page.intake.accept(sealed, &riding.carrier).await,
        Err(CarrierError::SealedOnClearChannel)
    ));
    let init = session_init(APP, page.intake.transport_public_key(), &key);
    assert!(matches!(
        page.intake.open(APP, &init, &riding.carrier),
        Err(CarrierError::SealedOnClearChannel)
    ));
}

/// A terminal that reattaches: the old binding carries until the new one is
/// acknowledged, and nothing written for it can follow the acknowledgment.
#[tokio::test]
async fn a_replacement_binding_takes_over_at_its_acknowledgment() {
    let (mut page, _key) = page();
    let key = open_on(&mut page.relay, &page.intake.clone(), "term-session");
    let transcript = page.transcript.clone();
    let mut term = page.ride(ChannelRole::Term);
    let begin = page.begin("term-session");
    term.say(&begin).await.unwrap();
    let mut first = term
        .bind("term-session", &key, &transcript, ChannelRole::Term)
        .await;

    term.say(&begin).await.unwrap();
    let request = json!({ "id": 1, "method": "ping" });
    let between = first.encode("data", request.clone()).unwrap();
    term.say(&between).await.unwrap();
    let mut second = term
        .bind("term-session", &key, &transcript, ChannelRole::Term)
        .await;
    let late = first.encode("data", request.clone()).unwrap();
    let fresh = second.encode("data", request).unwrap();
    term.say(&fresh).await.unwrap();
    assert_eq!(term.say(&late).await, Err("payload_out_of_order"));

    let stale = OutboundEnvelope::Clear {
        session_id: "term-session".into(),
        binding_id: first.binding_id().into(),
        payload: json!({}),
        unsent: Default::default(),
    };
    assert!(term.text.write(stale).is_none());
}

#[tokio::test]
async fn a_restart_continues_only_the_same_client_and_only_forwards() {
    let (page, _key) = page();
    let restart = |change: fn(&mut OfferBinding)| {
        let mut offer = OfferBinding {
            negotiation: 2,
            peer_nonce: page.transcript.peer_nonce.clone(),
            peer_token: Some(page.transcript.peer_token.clone()),
        };
        change(&mut offer);
        offer
    };
    let continued = |offer: &OfferBinding, sdp: &str| page.peer.continued_by(offer, sdp);
    assert!(continued(&restart(|_| {}), &sdp("AA")));
    assert!(!continued(&restart(|_| {}), &sdp("CC")));
    assert!(!continued(&restart(|o| o.negotiation = 1), &sdp("AA")));
    assert!(!continued(&restart(|o| o.peer_token = None), &sdp("AA")));
    assert!(!continued(
        &restart(|o| o.peer_token = Some(fresh_token())),
        &sdp("AA")
    ));
    assert!(!continued(
        &restart(|o| o.peer_nonce = fresh_token()),
        &sdp("AA")
    ));

    let changed = page.peer.answered(&restart(|_| {}), &sdp("AA"), &sdp("DD"));
    assert!(matches!(changed, Err(RtcError::Refused(_))));
}

#[test]
fn a_terminal_budget_counts_the_whole_clear_frame() {
    let budget = Arc::new(TerminalQueue::new(chunk::MAX_REASSEMBLED_BYTES));
    let (sender, mut pushes, _) = SessionSender::observable_clear("term");
    // Quotes, control characters and text past ASCII all grow when written.
    let output = json!({ "type": "term.reset", "data": "\"\u{1b}[31m\u{1f642}\"".repeat(99) });
    sender.push_terminal_output(output, &budget).unwrap();
    let frame = pushes.try_recv().unwrap();
    let counted = chunk::MAX_REASSEMBLED_BYTES - budget.available();
    // The sequence is only known to the writer, so its widest is allowed for.
    let widest = MAX_SEQUENCE.to_string().len() - 1;
    assert_eq!(counted, frame.wire_bytes() + widest);
    let written = frame.clone();
    drop(frame);
    assert!(budget.available() < chunk::MAX_REASSEMBLED_BYTES);
    drop(written);
    assert_eq!(budget.available(), chunk::MAX_REASSEMBLED_BYTES);
}

#[cfg(test)]
pub(crate) async fn application_event_rtc_watch(intake: Arc<FrameIntake>, project: &str) {
    let bus = intake.execution().event_bus().unwrap();
    let (page, key) = page_with(&intake);
    let mut app = page.ride(ChannelRole::App);
    app.reader.opened().unwrap();
    let mut codec = app
        .bind(APP, &key, &page.transcript, ChannelRole::App)
        .await;
    say_app(
        &mut app,
        &mut codec,
        json!({"id":"hello", "method":"session.hello", "params":{
            "resource_protocol":"v2.request", "application_events":"v2.events", "changed_data":true,
        }}),
    )
    .await
    .unwrap();
    let hello = read_application_push(&mut app, &mut codec, "hello").await;
    let response = read_application_reply(&mut app, &mut codec, "hello").await;
    assert_eq!(
        response["result"]["application_events"]["binding"],
        hello["binding"]
    );
    let binding = hello["binding"].as_str().unwrap();
    for (id, path, body, status) in [
        ("register", "/v2/session/client", json!({}), 200),
        (
            "watch",
            "/v2/subscriptions/board",
            json!({"topic":"project_tasks","project_id":project}),
            201,
        ),
    ] {
        let body = body.to_string();
        let meta = json!({"method":"PUT","path":path,"headers":{"x-build-subscription":binding},"length":body.len()});
        say_app(
            &mut app,
            &mut codec,
            json!({"id":id,"type":"v2.request","request":format!("{meta}\n{body}")}),
        )
        .await
        .unwrap();
        let reply = read_application_reply(&mut app, &mut codec, id).await;
        let line = reply["resource"]
            .as_str()
            .unwrap()
            .split_once('\n')
            .unwrap()
            .0;
        assert_eq!(
            serde_json::from_str::<Value>(line).unwrap()["status"],
            status
        );
    }
    bus.note_tasks(project, &["t1".into()]);
    bus.flush();
    let changed = read_application_push(&mut app, &mut codec, "changed").await;
    assert_eq!(changed["subscription"], "board");
    assert_eq!(changed["resource"], format!("/v2/projects/{project}/tasks"));
}

async fn read_application_push(app: &mut Riding, codec: &mut ClearCodec, kind: &str) -> Value {
    loop {
        let outbound = tokio::time::timeout(Duration::from_secs(5), app.outbound.recv())
            .await
            .unwrap()
            .expect("application push");
        let frame = serde_json::from_str(&app.text.write(outbound).unwrap()).unwrap();
        let frame = codec.admit(frame).unwrap();
        if frame.payload["type"] == kind {
            return frame.payload;
        }
    }
}
