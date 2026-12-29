use super::http::SUBPROTOCOL;
use super::*;
use hyper::header;
use std::os::unix::fs::PermissionsExt;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::oneshot;
use tokio_tungstenite::{accept_hdr_async, tungstenite::handshake::server, WebSocketStream};

async fn connect(
    endpoint: &Endpoint,
    is_live: impl Fn() -> bool,
) -> Result<Session, ProviderError> {
    super::connect(
        endpoint,
        is_live,
        Instant::now() + SETUP_TIMEOUT,
        Features::default(),
        ToolDefinitions::default(),
        None,
    )
    .await
}

pub(super) struct FixtureUpgrade<'a> {
    authority: &'a str,
    headers: Vec<(header::HeaderName, &'static str)>,
}

impl<'a> FixtureUpgrade<'a> {
    pub(super) fn accepting(authority: &'a str) -> Self {
        Self {
            authority,
            headers: vec![(header::SEC_WEBSOCKET_PROTOCOL, SUBPROTOCOL)],
        }
    }
}

impl server::Callback for FixtureUpgrade<'_> {
    fn on_request(
        self,
        request: &server::Request,
        mut response: server::Response,
    ) -> Result<server::Response, server::ErrorResponse> {
        let headers = request.headers();
        assert_eq!(headers["host"], self.authority);
        assert_eq!(headers[header::SEC_WEBSOCKET_PROTOCOL], SUBPROTOCOL);
        assert_eq!(request.uri().path_and_query().unwrap(), "/v1/realtime");
        for name in ["origin", "cookie", "authorization"] {
            assert!(!headers.contains_key(name));
        }
        for (name, value) in self.headers {
            response.headers_mut().append(name, value.parse().unwrap());
        }
        Ok(response)
    }
}

fn fixtures() -> Value {
    serde_json::from_str(include_str!("../../../../voice-service/vectors.json")).unwrap()
}

fn fixture(fixtures: &Value, name: &str) -> Value {
    fixtures["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|vector| vector["name"] == name)
        .unwrap()
        .clone()
}

fn event(fixtures: &Value, step: &Value) -> Value {
    let mut event = step["event"].clone();
    if let Some(pcm) = step["pcm"].as_str() {
        let block = &fixtures["pcm"][pcm];
        let pcm = (block["value"].as_i64().unwrap() as i16)
            .to_le_bytes()
            .repeat(block["samples"].as_u64().unwrap() as usize);
        let field = if step["from"] == "bridge" {
            "audio"
        } else {
            "delta"
        };
        event[field] = json!(STANDARD.encode(pcm));
    }
    event
}

fn private_listener() -> (tempfile::TempDir, UnixListener, Endpoint) {
    let root = tempfile::tempdir().unwrap();
    std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let path = root.path().join("service.sock");
    let listener = UnixListener::bind(&path).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    (root, listener, Endpoint::Socket(path))
}

async fn accept(listener: UnixListener) -> WebSocketStream<UnixStream> {
    let (stream, _) = listener.accept().await.unwrap();
    accept_hdr_async(stream, FixtureUpgrade::accepting("127.0.0.1"))
        .await
        .unwrap()
}

async fn send(socket: &mut WebSocketStream<UnixStream>, value: &Value) {
    socket.send(Message::Text(value.to_string())).await.unwrap();
}

async fn read(socket: &mut WebSocketStream<UnixStream>) -> Value {
    let message = socket.next().await.unwrap().unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}

#[tokio::test]
async fn debug_id_requires_consent_and_support_on_both_service_exchanges() {
    for (consent, readiness, created, bad_echo) in [
        (false, true, true, false),
        (true, false, false, false),
        (true, true, false, false),
        (true, false, true, false),
        (true, true, true, false),
        (true, true, true, true),
    ] {
        let (_root, listener, endpoint) = private_listener();
        let features = |debug| {
            if debug {
                json!(["local_debug"])
            } else {
                json!([])
            }
        };
        let id = uuid::Uuid::new_v4();
        let selected = consent && readiness && created;
        let provider = async {
            let mut socket = accept(listener).await;
            send(
                &mut socket,
                &json!({"type":"session.created", "version":1,
                "format":"pcm_s16le_24000_mono", "features":features(created)}),
            )
            .await;
            let mut update = read(&mut socket).await;
            assert_eq!(update["features"], features(selected));
            assert_eq!(
                update.get("debug_id"),
                selected.then(|| json!(id.to_string())).as_ref()
            );
            update["type"] = json!("session.updated");
            if bad_echo {
                update["debug_id"] = json!("a-different-id");
            }
            send(&mut socket, &update).await;
            if bad_echo {
                assert!(socket.next().await.unwrap().unwrap().is_close());
            }
        };
        let (_, result) = tokio::join!(
            provider,
            super::connect(
                &endpoint,
                || true,
                Instant::now() + SETUP_TIMEOUT,
                Features::offered(&features(readiness)),
                ToolDefinitions::default(),
                consent.then_some(id),
            )
        );
        if bad_echo {
            assert_eq!(result.err(), Some(ProviderError::Protocol));
        } else {
            assert_eq!(result.unwrap().features().local_debug, selected);
        }
    }
}

#[tokio::test]
async fn exact_echo_is_a_barrier_to_input() {
    let (_root, listener, endpoint) = private_listener();
    let fixtures = fixtures();
    let setup = fixture(&fixtures, "setup_before_media");
    let (send_echo, echo_allowed) = oneshot::channel();
    let (send_test, barrier_checked) = oneshot::channel();
    let fixture_setup = setup.clone();
    let fixture_data = fixtures.clone();
    let server = async move {
        let steps = fixture_setup["steps"].as_array().unwrap();
        let mut socket = accept(listener).await;
        send(&mut socket, &event(&fixture_data, &steps[0])).await;
        assert_eq!(read(&mut socket).await, event(&fixture_data, &steps[1]));
        assert!(timeout(Duration::from_millis(35), socket.next())
            .await
            .is_err());
        send_test.send(()).unwrap();
        echo_allowed.await.unwrap();
        send(&mut socket, &fixture_data["setups"]["minimal"][2]["event"]).await;
        assert_eq!(read(&mut socket).await, event(&fixture_data, &steps[2]));
        assert_eq!(
            read(&mut socket).await,
            event(
                &fixture_data,
                &fixture(&fixture_data, "minimal")["steps"][2]
            )
        );
    };
    let application = async {
        let connection = connect(&endpoint, || true);
        tokio::pin!(connection);
        tokio::select! {
            result = &mut connection => panic!("setup returned before the echo: {:?}", result.err()),
            result = barrier_checked => result.unwrap(),
        }
        send_echo.send(()).unwrap();
        let mut session = connection.await.unwrap();
        session.gate(true).await.unwrap();
        let sample = fixtures["pcm"]["input"]["value"].as_i64().unwrap() as i16;
        session
            .send_input(&sample.to_le_bytes().repeat(960))
            .await
            .unwrap();
    };
    tokio::join!(server, application);
}

#[tokio::test]
async fn bad_echo_closes_without_releasing_input() {
    let (_root, listener, endpoint) = private_listener();
    let fixtures = fixtures();
    let setup = fixture(&fixtures, "bad_echo");
    let server = async {
        let steps = setup["steps"].as_array().unwrap();
        let mut socket = accept(listener).await;
        send(&mut socket, &event(&fixtures, &steps[0])).await;
        assert_eq!(read(&mut socket).await, event(&fixtures, &steps[1]));
        send(&mut socket, &event(&fixtures, &steps[2])).await;
        match socket.next().await.unwrap().unwrap() {
            Message::Close(Some(frame)) => assert_eq!(frame.code, CloseCode::Protocol),
            _ => panic!("expected protocol close"),
        }
    };
    let ((), result) = tokio::join!(server, connect(&endpoint, || true));
    assert_eq!(result.err(), Some(ProviderError::Protocol));
}

#[tokio::test]
async fn refusal_body_can_arrive_after_its_headers() {
    let transport: Value =
        serde_json::from_str(include_str!("../../../../voice-service/transport.json")).unwrap();
    for (name, expected) in [
        ("busy", ProviderError::Busy),
        ("starting", ProviderError::NotReady),
    ] {
        let (_root, listener, endpoint) = private_listener();
        let body = transport["readiness"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == name)
            .unwrap()["body"]
            .to_string();
        let server = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(stream.read_u8().await.unwrap());
            }
            stream.write_all(b"HTTP/1.1 503 Unavailable\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            tokio::time::sleep(Duration::from_millis(15)).await;
            let chunk = format!("{:x}\r\n{body}\r\n0\r\n\r\n", body.len());
            stream.write_all(chunk.as_bytes()).await.unwrap();
        };
        let ((), result) = tokio::join!(server, connect(&endpoint, || true));
        assert_eq!(result.err(), Some(expected), "{name}");
    }
}

#[test]
fn strict_json_rejects_duplicate_metadata_at_any_depth() {
    let fixtures = fixtures();
    let duplicate = fixture(&fixtures, "duplicate_key");
    assert_eq!(
        decode(duplicate["steps"][0]["raw"].as_str().unwrap()),
        Err(ProviderError::Protocol)
    );
    assert_eq!(
        decode(r#"{"type":"session.updated","extra":[{"test":1,"t\u0065st":2}]}"#),
        Err(ProviderError::Protocol)
    );
    assert!(decode(r#"{"type":"session.updated","extra":[{"test":1},{"test":2}]}"#).is_ok());
}

fn replay_input(input: &mut Input, event: &Value) {
    match event["type"].as_str().unwrap() {
        "input.gate" => input.gate(event["open"].as_bool().unwrap()).unwrap(),
        "input.gap" => assert_eq!(input.gap().unwrap(), event["at"]),
        "input_audio_buffer.append" => assert_eq!(input.append().unwrap(), event["start"]),
        "input_audio_buffer.speech_started" => {
            assert_eq!(
                input.speech_started(counter(event, "start").unwrap()),
                Ok(None)
            );
        }
        "input_audio_buffer.speech_stopped" => {
            assert_eq!(
                input.speech_stopped(counter(event, "end").unwrap()),
                Ok(None)
            );
        }
        _ => {}
    }
}

#[test]
fn gate_and_gap_fences_use_the_shared_sample_offsets() {
    let fixtures = fixtures();
    for name in ["minimal", "finish_pre_mute", "discard_gap"] {
        let mut input = Input::default();
        let mut gate_open = false;
        for step in fixture(&fixtures, name)["steps"].as_array().unwrap() {
            let event = event(&fixtures, step);
            if let Some(open) = event["open"].as_bool() {
                gate_open = open;
            }
            replay_input(&mut input, &event);
            if !gate_open {
                assert_eq!(input.append(), Err(ProviderError::Protocol), "{name}");
                assert_eq!(input.gap(), Err(ProviderError::Protocol), "{name}");
            }
        }
    }

    let mut input = Input::default();
    input.gate(true).unwrap();
    input.append().unwrap();
    assert_eq!(input.speech_started(960), Err(Fault::Protocol));
    input.gate(false).unwrap();
    assert_eq!(input.speech_started(0), Ok(None));
    assert_eq!(input.speech_stopped(960), Ok(None));
    assert_eq!(input.speech_started(5), Err(Fault::Protocol));
    input.gate(true).unwrap();
    assert_eq!(input.speech_started(5), Ok(None));
    assert_eq!(input.speech_stopped(960), Ok(None));
}

fn replay_turn(turns: &mut Turns, event: &Value) -> Result<Option<Event>, Fault> {
    let turn = || field_turn(event).unwrap();
    match event["type"].as_str().unwrap() {
        "input_audio_buffer.append" => {
            turns.delivered_input();
            Ok(None)
        }
        "response.created" => turns.created(turn()),
        "response.output_audio.delta" => turns.delta(event),
        "response.done" => turns.done(event),
        "playback.stop" => turns.stop(turn()),
        "conversation.item.truncate" => turns
            .truncate(turn(), counter(event, "played_samples")?)
            .map(|()| None)
            .map_err(Fault::Provider),
        "response.cancel" => turns.cancel(turn()).map(|()| None).map_err(Fault::Provider),
        "session.hold" => turns
            .hold(event["held"].as_bool().unwrap())
            .map(|()| None)
            .map_err(Fault::Provider),
        _ => Ok(None),
    }
}

#[test]
fn cut_crossings_never_reopen_a_retired_turn() {
    let fixtures = fixtures();
    let vector = fixture(&fixtures, "cut_race");
    let steps = vector["steps"].as_array().unwrap();
    let cut = steps.iter().position(|step| step["race"] == "cut").unwrap();
    let permuted = steps.iter().filter(|step| step["race"].is_string()).count();
    // Moving the opposite-direction control across each prefix of the audio
    // represents all orderings consistent with the service's ordered socket.
    for at in cut..cut + permuted {
        let mut turns = Turns::default();
        let mut schedule = steps.clone();
        let control = schedule.remove(cut);
        schedule.insert(at, control);
        let mut heard = Vec::new();
        for step in &schedule {
            if let Some(Event::Audio { start, .. }) =
                replay_turn(&mut turns, &event(&fixtures, step)).unwrap()
            {
                heard.push(start);
            }
        }
        assert_eq!(
            heard,
            (0..=(at - cut))
                .map(|block| block as u64 * 960)
                .collect::<Vec<_>>()
        );
        assert_eq!(turns.created(2), Ok(Some(Event::Created { turn: 2 })));
        let fresh = event(
            &fixtures,
            &fixture(&fixtures, "cut_during_and_after")["steps"][10],
        );
        assert!(matches!(
            turns.delta(&fresh),
            Ok(Some(Event::Audio {
                turn: 2,
                start: 0,
                ..
            }))
        ));
    }
}

#[test]
fn turn_validation_distinguishes_skipped_ids_and_completed_playback() {
    let fixtures = fixtures();
    for name in [
        "turn_reuse",
        "delta_gap",
        "noncanonical_pcm",
        "new_turn_held",
        "cut_overclaim",
    ] {
        let vector = fixture(&fixtures, name);
        let reject = vector["reject"]["step"].as_u64().unwrap() as usize;
        let mut turns = Turns::default();
        for (index, step) in vector["steps"].as_array().unwrap().iter().enumerate() {
            assert_eq!(
                replay_turn(&mut turns, &event(&fixtures, step)).is_err(),
                index == reject,
                "{name} step {index}"
            );
        }
    }

    let mut turns = Turns::default();
    for step in fixture(&fixtures, "cut_during_and_after")["steps"]
        .as_array()
        .unwrap()
    {
        replay_turn(&mut turns, &event(&fixtures, step)).unwrap();
    }
    assert_eq!(turns.created(9), Ok(Some(Event::Created { turn: 9 })));
    assert_eq!(turns.stop(2), Ok(Some(Event::Interrupt { turn: 2 })));
    assert_eq!(turns.stop(5), Err(Fault::Protocol));
    assert_eq!(turns.stop(10), Err(Fault::Protocol));
}

#[test]
fn hold_and_cancel_preserve_input_and_retire_crossed_audio() {
    let fixtures = fixtures();
    let vector = fixture(&fixtures, "hold_and_cancel");
    let mut turns = Turns::default();
    let mut input = Input::default();
    let mut heard = Vec::new();
    for step in vector["steps"].as_array().unwrap() {
        let event = event(&fixtures, step);
        replay_input(&mut input, &event);
        if let Some(Event::Audio { turn, .. }) = replay_turn(&mut turns, &event).unwrap() {
            heard.push(turn);
        }
    }
    assert_eq!(heard, [1, 3]);
    assert_eq!(input.append(), Ok(3840));
}

#[tokio::test]
async fn unselected_optional_messages_and_invalid_frames_fail_closed() {
    use tokio_tungstenite::tungstenite::protocol::frame::{
        coding::{Data, OpCode},
        Frame,
    };

    let fixtures = fixtures();
    let call = fixture(&fixtures, "unnegotiated_call")["steps"][2]["event"].to_string();
    let first_fragment = Frame::message(vec![b' '; 32 * 1024], OpCode::Data(Data::Text), false);
    let last_fragment = Frame::message(vec![b' '], OpCode::Data(Data::Continue), true);
    for (messages, code) in [
        (vec![Message::Text(call)], CloseCode::Protocol),
        (vec![Message::Binary(vec![1])], CloseCode::Unsupported),
        (
            vec![Message::Frame(Frame::message(
                vec![255],
                OpCode::Data(Data::Text),
                true,
            ))],
            CloseCode::Invalid,
        ),
        (
            vec![
                Message::Frame(first_fragment),
                Message::Frame(last_fragment),
            ],
            CloseCode::Size,
        ),
    ] {
        let (_root, listener, endpoint) = private_listener();
        let server = async {
            let mut socket = accept(listener).await;
            let setup = &fixtures["setups"]["no_consent"];
            send(&mut socket, &setup[0]["event"]).await;
            assert_eq!(read(&mut socket).await, setup[1]["event"]);
            send(&mut socket, &setup[2]["event"]).await;
            for message in messages {
                socket.send(message).await.unwrap();
            }
            match socket.next().await.unwrap().unwrap() {
                Message::Close(Some(frame)) => assert_eq!(frame.code, code),
                _ => panic!("expected the corresponding protocol close"),
            }
        };
        let application = async {
            let mut socket = connect(&endpoint, || true).await.unwrap();
            assert_eq!(socket.recv().await, Err(ProviderError::Protocol));
            socket.close().await;
        };
        tokio::join!(server, application);
    }
}

#[test]
fn crossed_creation_while_held_does_not_deliver_media() {
    let fixtures = fixtures();
    let cut = fixture(&fixtures, "cut_during_and_after");
    let mut turns = Turns::default();
    turns.delivered_input();
    turns.hold(true).unwrap();
    assert_eq!(turns.created(1), Ok(Some(Event::Created { turn: 1 })));
    assert_eq!(turns.delta(&event(&fixtures, &cut["steps"][3])), Ok(None));
    turns.hold(false).unwrap();
    assert_eq!(turns.delta(&event(&fixtures, &cut["steps"][4])), Ok(None));
    assert_eq!(
        turns.done(&event(&fixtures, &cut["steps"][7])),
        Ok(Some(Event::Finished {
            turn: 1,
            cancelled: true
        })),
    );
    turns.delivered_input();
    assert_eq!(turns.created(2), Ok(Some(Event::Created { turn: 2 })));
    assert!(matches!(
        turns.delta(&event(&fixtures, &cut["steps"][10])),
        Ok(Some(Event::Audio {
            turn: 2,
            start: 0,
            ..
        }))
    ));
}

#[tokio::test]
async fn upgrade_requires_one_exact_protocol_and_no_extensions() {
    for headers in [
        vec![],
        vec![(header::SEC_WEBSOCKET_PROTOCOL, "build.voice.service.v2")],
        vec![
            (header::SEC_WEBSOCKET_PROTOCOL, SUBPROTOCOL),
            (header::SEC_WEBSOCKET_PROTOCOL, SUBPROTOCOL),
        ],
        vec![
            (header::SEC_WEBSOCKET_PROTOCOL, SUBPROTOCOL),
            (header::SEC_WEBSOCKET_EXTENSIONS, "permessage-deflate"),
        ],
    ] {
        let (_root, listener, endpoint) = private_listener();
        let server = async {
            let (stream, _) = listener.accept().await.unwrap();
            let upgrade = FixtureUpgrade {
                authority: "127.0.0.1",
                headers,
            };
            let mut socket = accept_hdr_async(stream, upgrade).await.unwrap();
            // A rejected upgrade gets no v1 traffic at all.
            assert!(socket.next().await.is_none_or(|message| message.is_err()));
        };
        let ((), result) = tokio::join!(server, connect(&endpoint, || true));
        assert_eq!(result.err(), Some(ProviderError::Protocol));
    }
}

#[tokio::test]
async fn service_data_spends_a_fixed_burst_budget() {
    let (_root, listener, endpoint) = private_listener();
    let fixtures = fixtures();
    let (send_burst, bucket_ready) = oneshot::channel();
    let server = async {
        let mut socket = accept(listener).await;
        let setup = &fixtures["setups"]["minimal"];
        send(&mut socket, &setup[0]["event"]).await;
        assert_eq!(read(&mut socket).await, setup[1]["event"]);
        send(&mut socket, &setup[2]["event"]).await;
        bucket_ready.await.unwrap();
        for turn in 1..=512 {
            send(
                &mut socket,
                &json!({"type": "response.created", "turn": turn}),
            )
            .await;
            send(
                &mut socket,
                &json!({"type": "response.done", "turn": turn, "status": "completed"}),
            )
            .await;
        }
        send(
            &mut socket,
            &json!({"type": "response.created", "turn": 513}),
        )
        .await;
        assert!(
            matches!(socket.next().await, Some(Ok(Message::Close(Some(frame)))) if frame.code == CloseCode::Protocol)
        );
    };
    let application = async {
        let mut socket = connect(&endpoint, || true).await.unwrap();
        // Let the real socket finish setup before pausing. Refill the
        // bucket consumed by the setup frames before testing its full burst.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(8)).await;
        send_burst.send(()).unwrap();
        for turn in 1..=512 {
            assert_eq!(socket.recv().await.unwrap(), Event::Created { turn });
            assert_eq!(
                socket.recv().await.unwrap(),
                Event::Finished {
                    turn,
                    cancelled: false
                }
            );
        }
        assert_eq!(socket.recv().await, Err(ProviderError::Protocol));
        socket.close().await;
    };
    tokio::join!(server, application);
}

#[tokio::test]
async fn a_blocked_service_writer_ends_at_one_second() {
    assert_eq!(WRITE_DEADLINE, Duration::from_secs(1));
    let (_root, listener, endpoint) = private_listener();
    let fixtures = fixtures();
    let (finished, keep_open) = oneshot::channel();
    let server = async {
        let mut socket = accept(listener).await;
        let setup = &fixtures["setups"]["minimal"];
        send(&mut socket, &setup[0]["event"]).await;
        assert_eq!(read(&mut socket).await, setup[1]["event"]);
        send(&mut socket, &setup[2]["event"]).await;
        keep_open.await.unwrap();
        drop(socket);
    };
    let application = async {
        let mut session = connect(&endpoint, || true).await.unwrap();
        session.gate(true).await.unwrap();
        tokio::time::pause();
        let start = Instant::now();
        let mut stalled = false;
        for _ in 0..1024 {
            if let Err(error) = session.send_input(&[1; BLOCK_BYTES]).await {
                assert_eq!(error, ProviderError::Stalled);
                stalled = true;
                break;
            }
        }
        assert!(stalled);
        let elapsed = start.elapsed();
        // The paused clock retains the real-time setup's fraction of a timer tick.
        let latest = WRITE_DEADLINE + Duration::from_millis(1);
        assert!((WRITE_DEADLINE..=latest).contains(&elapsed), "{elapsed:?}");
        finished.send(()).unwrap();
    };
    tokio::join!(server, application);
}
