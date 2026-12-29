use super::wire::{ClientFrame, Wire, BLOCK_BYTES, BLOCK_SAMPLES};
use super::{
    uplink::{Arrival, Taken},
    Failure, Output, Uplink,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::time::Duration;
use tokio::time::Instant;
use uuid::Uuid;

#[test]
fn rejects_wrong_stream_replay_unknown_fields_and_noncanonical_audio() {
    let stream = Uuid::new_v4();
    let mut wire = Wire::new(stream);
    let mut frame = json!({
        "v": 1, "stream": stream.to_string(), "seq": 0, "kind": "input_audio_buffer.append", "start": 0,
        "audio": STANDARD.encode([27; BLOCK_BYTES]),
    });
    let encode = |value: &serde_json::Value| serde_json::to_vec(value).unwrap();

    frame["stream"] = json!(Uuid::new_v4().to_string());
    assert!(wire.receive(&encode(&frame)).is_err());
    frame["stream"] = json!(stream.to_string());
    frame["extra"] = json!(42);
    assert!(wire.receive(&encode(&frame)).is_err());
    frame.as_object_mut().unwrap().remove("extra");
    let pcm = frame["audio"].take();
    frame["audio"] = json!("//");
    assert!(wire.receive(&encode(&frame)).is_err());
    frame["audio"] = pcm;
    assert!(matches!(wire.receive(&encode(&frame)).unwrap(),
        ClientFrame::Input { start: 0, pcm, at: None } if pcm == vec![27; BLOCK_BYTES]));
    assert!(wire.receive(&encode(&frame)).is_err());
}

#[test]
fn rejects_oversized_input_before_parsing() {
    let mut wire = Wire::new(Uuid::new_v4());
    assert!(wire.receive(&vec![b' '; 16 * 1024 + 1]).is_err());
}

/// What a page without a clock sends.
fn untimed(now: Instant) -> Arrival {
    Arrival {
        at: None,
        now,
        now_ms: 0,
    }
}

#[test]
fn input_sheds_a_300ms_batch_and_accepts_the_next_live_block() {
    let started = Instant::now();
    let mut uplink = Uplink::new(started);
    let offset = |block| block * BLOCK_SAMPLES as u64;
    let first = uplink.accept(offset(0), untimed(started)).unwrap();
    assert!(first.passes);

    let resumed = started + Duration::from_millis(300);
    for block in 1..=8 {
        assert_eq!(
            uplink.accept(offset(block), untimed(resumed)).unwrap(),
            Taken {
                passes: block <= 3,
                missed_ms: 0
            }
        );
    }
    assert!(matches!(
        uplink.accept(offset(8), untimed(resumed)),
        Err(Failure::Protocol)
    ));
    assert!(
        uplink
            .accept(offset(9), untimed(resumed + Duration::from_millis(40)))
            .unwrap()
            .passes
    );
}

#[test]
fn input_accepts_a_point_one_percent_fast_capture_clock_for_over_a_day() {
    let started = Instant::now();
    let mut uplink = Uplink::new(started);
    for block in 0..2_200_000 {
        let at = started + Duration::from_nanos(block * 39_960_040);
        assert!(
            uplink
                .accept(block * BLOCK_SAMPLES as u64, untimed(at))
                .unwrap()
                .passes
        );
    }
}

#[test]
fn persistent_input_flood_exhausts_the_separate_arrival_budget() {
    let started = Instant::now();
    let mut uplink = Uplink::new(started);
    let mut denied = None;
    for block in 0..100 {
        let at = started + Duration::from_millis(block * 10);
        if let Err(error) = uplink.accept(block * BLOCK_SAMPLES as u64, untimed(at)) {
            assert!(matches!(error, Failure::SlowPeer));
            denied = Some(block);
            break;
        }
    }
    assert_eq!(denied, Some(15));
}

#[tokio::test(start_paused = true)]
async fn interruption_preserves_the_next_turn_and_its_head_start() {
    let mut output = Output::new();
    output.enqueue(1, 0, &[31; 2 * BLOCK_BYTES]);
    output.enqueue(2, 0, &[32; 2 * BLOCK_BYTES]);
    let (sequence, first) = output.take().unwrap();
    assert_eq!((sequence, first.turn), (0, 1));
    output.sent(first);

    output.discard_through(1);
    output.page_is_empty();

    let (sequence, resumed) = output.take().unwrap();
    assert_eq!((sequence, resumed.turn, resumed.start), (1, 2, 0));
    assert_eq!(resumed.pcm, vec![32; BLOCK_BYTES]);
    output.sent(resumed);
    assert!(output.next_at().is_some_and(|at| at <= Instant::now()));

    let (sequence, next) = output.take().unwrap();
    assert_eq!(
        (sequence, next.turn, next.start),
        (2, 2, BLOCK_SAMPLES as u64)
    );
    assert!(output.take().is_none());
}

#[tokio::test(start_paused = true)]
async fn a_physically_stuck_voice_socket_still_hits_the_write_deadline() {
    use super::{Peer, ServerFrame, IO_DEADLINE};
    use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

    let (bridge, unused_client) = tokio::io::duplex(64);
    let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
    let mut peer = Peer {
        socket: &mut socket,
        wire: Wire::new(Uuid::new_v4()),
        is_live: || true,
        selection: None,
        takes_notices: false,
        patience: IO_DEADLINE,
        debug: None,
    };
    let delta = STANDARD.encode([37; BLOCK_BYTES]);
    let started = Instant::now();
    assert!(matches!(
        peer.send(ServerFrame::Output {
            block: 0,
            turn: 1,
            start: 0,
            delta: &delta
        })
        .await,
        Err(Failure::Closed)
    ));
    assert!((IO_DEADLINE..IO_DEADLINE + Duration::from_millis(10)).contains(&started.elapsed()));
    drop(unused_client);
}

#[tokio::test]
async fn a_300ms_uplink_pause_keeps_the_session_live_but_a_flood_ends_it() {
    use super::{synthetic_provider, VoiceService};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use tokio::time::{sleep, timeout};
    use tokio_tungstenite::{
        tungstenite::{protocol::Role, Message},
        WebSocketStream,
    };

    timeout(Duration::from_secs(5), async {
        let (port, provider) = synthetic_provider().await;
        let (bridge, client) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            let service = VoiceService::for_test(port);
            let permit = service.reserve().unwrap();
            let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
            service
                .run(
                    &mut socket,
                    permit,
                    super::ToolDefinitions::default(),
                    || true,
                )
                .await;
            assert!(!service.is_busy());
        });
        let mut browser = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let mut provider = provider.await.unwrap();
        let ready = browser.next().await.unwrap().unwrap();
        let ready: Value = serde_json::from_slice(&ready.into_data()).unwrap();
        assert_eq!(ready["kind"], "session.created");
        let audio = |seq, block: u64, mark| {
            Message::Binary(serde_json::to_vec(&json!({
            "v":1, "stream":ready["stream"], "seq":seq, "kind":"input_audio_buffer.append",
            "start":block * BLOCK_SAMPLES as u64, "audio":STANDARD.encode([mark; BLOCK_BYTES]),
        })).unwrap())
        };
        browser.send(audio(0, 0, 1)).await.unwrap();
        let first = provider.next().await.unwrap().unwrap();
        let first: Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
        assert_eq!(first["audio"], STANDARD.encode([1; BLOCK_BYTES]));

        sleep(Duration::from_millis(300)).await;
        for block in 1..=8 {
            browser.send(audio(block, block, 11)).await.unwrap();
        }
        let heartbeat = json!({"v":1,"stream":ready["stream"],"seq":9,"kind":"heartbeat"});
        browser
            .send(Message::Binary(serde_json::to_vec(&heartbeat).unwrap()))
            .await
            .unwrap();
        let heartbeat = browser.next().await.unwrap().unwrap();
        let heartbeat: Value = serde_json::from_slice(&heartbeat.into_data()).unwrap();
        assert_eq!(heartbeat["kind"], "heartbeat");
        sleep(Duration::from_millis(45)).await;
        browser.send(audio(10, 9, 29)).await.unwrap();
        loop {
            let block = provider.next().await.unwrap().unwrap();
            let block: Value = serde_json::from_str(block.to_text().unwrap()).unwrap();
            if block["audio"] == STANDARD.encode([29; BLOCK_BYTES]) {
                break;
            }
            assert_eq!(block["audio"], STANDARD.encode([11; BLOCK_BYTES]));
        }

        for block in 10..=128 {
            if browser.send(audio(block + 1, block, 97)).await.is_err() {
                break;
            }
        }
        let refusal = browser.next().await.unwrap().unwrap();
        let refusal: Value = serde_json::from_slice(&refusal.into_data()).unwrap();
        assert_eq!(refusal["code"], "slow_peer");
        task.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn voice_passes_marked_audio_while_app_lock_is_held() {
    use super::{send_synthetic_response, synthetic_provider, VoiceService};
    use crate::app::AppState;
    use futures_util::{SinkExt, StreamExt};
    use std::sync::mpsc;
    use std::time::Duration;
    use tokio::time::timeout;
    use tokio_tungstenite::{
        tungstenite::{protocol::Role, Message},
        WebSocketStream,
    };

    let tmp = tempfile::tempdir().unwrap();
    let app = AppState::new(
        tmp.path(),
        tmp.path().join("worktrees"),
        "main",
        true,
        "test.sock",
    )
    .shared();
    let (held, wait_held) = mpsc::channel();
    let (release, wait_release) = mpsc::channel();
    let holder = std::thread::spawn(move || {
        let _guard = app.lock().unwrap();
        held.send(()).unwrap();
        let _ = wait_release.recv();
    });
    wait_held.recv_timeout(Duration::from_secs(5)).unwrap();

    timeout(Duration::from_secs(5), async {
        let (port, provider) = synthetic_provider().await;
        let (bridge, client) = tokio::io::duplex(32 * 1024);
        let service = VoiceService::for_test(port);
        let task = tokio::spawn(async move {
            let permit = service.reserve().unwrap();
            let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
            service
                .run(
                    &mut socket,
                    permit,
                    super::ToolDefinitions::default(),
                    || true,
                )
                .await;
            assert!(!service.is_busy());
        });
        let mut browser = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let mut provider = provider.await.unwrap();
        let ready = browser.next().await.unwrap().unwrap();
        let ready: serde_json::Value = serde_json::from_slice(&ready.into_data()).unwrap();
        assert_eq!(ready["kind"], "session.created");

        let marker = STANDARD.encode([91; BLOCK_BYTES]);
        let input = json!({
            "v":1, "stream":ready["stream"], "seq":0, "kind":"input_audio_buffer.append",
            "start":0, "audio":marker,
        });
        browser
            .send(Message::Binary(serde_json::to_vec(&input).unwrap()))
            .await
            .unwrap();
        let mic = provider.next().await.unwrap().unwrap();
        let mic: serde_json::Value = serde_json::from_str(mic.to_text().unwrap()).unwrap();
        assert_eq!(mic["audio"], marker);

        send_synthetic_response(&mut provider, 35).await;
        let reply = browser.next().await.unwrap().unwrap();
        let reply: serde_json::Value = serde_json::from_slice(&reply.into_data()).unwrap();
        assert_eq!(reply["kind"], "response.output_audio.delta");
        assert_eq!(reply["delta"], STANDARD.encode([35; BLOCK_BYTES]));
        drop(browser);
        task.await.unwrap();
    })
    .await
    .unwrap();

    release.send(()).unwrap();
    holder.join().unwrap();
}

#[test]
fn voice_tool_contract_binds_result_to_one_live_call() {
    use super::pending_calls::PendingCalls;
    use super::tools::{ToolCall, ToolDefinitions};
    use std::time::Duration;
    use tokio::time::Instant;

    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/api/voice/tools.json")).unwrap();
    let tools: ToolDefinitions = serde_json::from_value(fixture["definitions"].clone()).unwrap();
    let offered = tools.provider_schema();
    assert_eq!(offered[0]["name"], "find_tasks");
    assert_eq!(offered[0]["type"], "function");
    assert!(serde_json::from_value::<ToolDefinitions>(json!([
        fixture["definitions"][0],
        fixture["definitions"][0]
    ]))
    .is_err());

    let stream = Uuid::new_v4();
    let mut wire = Wire::new(stream);
    let mut result = fixture["result"].clone();
    result["v"] = json!(1);
    result["stream"] = json!(stream.to_string());
    result["seq"] = json!(0);
    let ClientFrame::ToolResult(result) =
        wire.receive(&serde_json::to_vec(&result).unwrap()).unwrap()
    else {
        panic!("expected tool result");
    };
    let mut calls = PendingCalls::default();
    let now = Instant::now();
    assert!(calls.accept_result(&result, now).is_err());
    let call = ToolCall {
        turn: 1,
        response_id: "resp_1".into(),
        call_id: "call_1".into(),
        name: "find_tasks".into(),
        arguments: json!({"query":"Layout"}).as_object().unwrap().clone(),
        unprompted: false,
    };
    calls.open(&call, now).unwrap();
    let approved = now + Duration::from_secs(31);
    assert!(calls.retire_expired(approved).is_empty());
    assert!(calls.accept_result(&result, approved).is_ok());
    assert!(calls.accept_result(&result, approved).is_err());
    assert!(calls.open(&call, approved).is_err());

    let expired = ToolCall {
        call_id: "call_2".into(),
        ..call
    };
    calls.open(&expired, now).unwrap();
    let mut result = result;
    result.call_id = "call_2".into();
    let late = now + Duration::from_secs(295);
    assert!(calls.accept_result(&result, late).is_err());
    assert_eq!(calls.retire_expired(late), vec!["call_2"]);

    let interrupted = ToolCall {
        call_id: "call_3".into(),
        ..expired
    };
    calls.open(&interrupted, now).unwrap();
    result.call_id = "call_3".into();
    assert_eq!(calls.end_through(interrupted.turn).shown, vec!["call_3"]);
    assert!(calls.accept_result(&result, approved).is_err());
}

#[test]
fn provider_cancellation_retires_only_reported_live_tool_calls() {
    use super::pending_calls::PendingCalls;
    use super::tools::{ToolCall, ToolResult};

    let mut calls = PendingCalls::default();
    let now = Instant::now();
    for (turn, response_id, id) in [
        (1, "resp_1", "cancelled"),
        (1, "resp_1", "other"),
        (2, "resp_2", "newer"),
    ] {
        calls
            .open(
                &ToolCall {
                    turn,
                    response_id: response_id.into(),
                    call_id: id.into(),
                    name: "find_tasks".into(),
                    arguments: Default::default(),
                    unprompted: false,
                },
                now,
            )
            .unwrap();
    }
    let reported = ["cancelled".into(), "newer".into()];
    let elsewhere = calls.retire_cancelled(1, "resp_2", &reported);
    assert!(elsewhere.shown.is_empty());
    assert_eq!(
        calls.retire_cancelled(1, "resp_1", &reported).shown,
        vec!["cancelled"]
    );
    for (id, result_allowed) in [("cancelled", false), ("other", true), ("newer", true)] {
        let result: ToolResult = serde_json::from_value(json!({
            "type":"function_call_output", "call_id":id, "output":"{}"
        }))
        .unwrap();
        assert_eq!(calls.accept_result(&result, now).is_ok(), result_allowed);
    }
}

#[tokio::test]
async fn browser_controls_generate_silence_in_bridge_and_cut_to_the_partial_prefix() {
    use super::{send_synthetic_response, synthetic_provider, VoiceService};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use std::time::Duration;
    use tokio::time::timeout;
    use tokio_tungstenite::{
        tungstenite::{protocol::Role, Message},
        WebSocketStream,
    };

    timeout(Duration::from_secs(5), async {
        let (port, provider) = synthetic_provider().await;
        let (bridge, client) = tokio::io::duplex(32 * 1024);
        let service = VoiceService::for_test(port);
        let task = tokio::spawn(async move {
            let permit = service.reserve().unwrap();
            let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
            service
                .run(
                    &mut socket,
                    permit,
                    super::ToolDefinitions::default(),
                    || true,
                )
                .await;
        });
        let mut browser = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let mut provider = provider.await.unwrap();
        let ready = browser.next().await.unwrap().unwrap();
        let ready: Value = serde_json::from_slice(&ready.into_data()).unwrap();
        let packet = |seq, body: Value| {
            let mut frame = body;
            frame["v"] = json!(1);
            frame["stream"] = ready["stream"].clone();
            frame["seq"] = json!(seq);
            Message::Binary(serde_json::to_vec(&frame).unwrap())
        };
        browser
            .send(packet(0, json!({"kind":"build.input_gate", "open":false})))
            .await
            .unwrap();
        let silent = provider.next().await.unwrap().unwrap();
        let silent: Value = serde_json::from_str(silent.to_text().unwrap()).unwrap();
        assert_eq!(silent["audio"], STANDARD.encode([0; BLOCK_BYTES]));

        browser
            .send(packet(1, json!({"kind":"build.input_gate", "open":true})))
            .await
            .unwrap();
        let pcm = STANDARD.encode([91; BLOCK_BYTES]);
        browser
            .send(packet(
                2,
                json!({"kind":"input_audio_buffer.append","start":0,"audio":pcm}),
            ))
            .await
            .unwrap();
        let mic = provider.next().await.unwrap().unwrap();
        let mic: Value = serde_json::from_str(mic.to_text().unwrap()).unwrap();
        assert_eq!(mic["audio"], pcm);

        send_synthetic_response(&mut provider, 35).await;
        for _ in 0..2 {
            let reply = browser.next().await.unwrap().unwrap();
            let reply: Value = serde_json::from_slice(&reply.into_data()).unwrap();
            assert_eq!(reply["kind"], "response.output_audio.delta");
        }
        browser
            .send(packet(
                3,
                json!({"kind":"build.hold", "held":true,"turn":1,"samples":384,"generation":1}),
            ))
            .await
            .unwrap();
        let cut = provider.next().await.unwrap().unwrap();
        let cut: Value = serde_json::from_str(cut.to_text().unwrap()).unwrap();
        assert_eq!(cut["type"], "conversation.item.truncate");
        assert_eq!(cut["audio_end_ms"], 16);
        assert!(timeout(Duration::from_millis(90), browser.next())
            .await
            .is_err());
        browser
            .send(packet(
                4,
                json!({"kind":"build.hold", "held":false,"turn":0,"samples":0,"generation":2}),
            ))
            .await
            .unwrap();
        let resumed = browser.next().await.unwrap().unwrap();
        let resumed: Value = serde_json::from_slice(&resumed.into_data()).unwrap();
        assert_eq!(resumed["kind"], "build.resumed");
        assert_eq!(resumed["turn"], 1);
        assert_eq!(resumed["generation"], 2);
        let ping = browser.next().await.unwrap().unwrap();
        assert!(matches!(ping, Message::Ping(data) if data.is_empty()));
        let live = browser.next().await.unwrap().unwrap();
        let live: Value = serde_json::from_slice(&live.into_data()).unwrap();
        assert_eq!(live["kind"], "heartbeat");
        drop(browser);
        task.await.unwrap();
    })
    .await
    .unwrap();
}

#[test]
fn an_announcement_is_one_bounded_line_of_typed_text() {
    let stream = Uuid::new_v4();
    let mut wire = Wire::new(stream);
    let mut receive = |seq: u64, item: serde_json::Value| {
        let frame = json!({
            "v": 1, "stream": stream.to_string(), "seq": seq,
            "kind": "conversation.item.create", "item": item,
        });
        wire.receive(&serde_json::to_vec(&frame).unwrap())
    };
    let said = |text: &str| {
        json!({
            "type": "message", "role": "user",
            "content": [{"type": "input_text", "text": text}],
        })
    };
    for refused in [
        said("  "),
        said("two\nlines"),
        said(&"a".repeat(513)),
        json!({"type": "message", "role": "system", "content": [{"type": "input_text", "text": "Hi"}]}),
        json!({"type": "message", "role": "user", "content": []}),
        json!({"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": "One"}, {"type": "input_text", "text": "Two"}]}),
        json!({"type": "message", "role": "user", "extra": 1, "content": [{"type": "input_text", "text": "Hi"}]}),
    ] {
        assert!(receive(0, refused).is_err());
    }
    assert!(matches!(
        receive(0, said("Task 31 is ready for review.")),
        Ok(ClientFrame::Announcement(line)) if line.text() == "Task 31 is ready for review."
    ));
    let result = json!({"type": "function_call_output", "call_id": "call_1", "output": "{}"});
    assert!(matches!(
        receive(1, result),
        Ok(ClientFrame::ToolResult(result)) if result.call_id == "call_1"
    ));
}

#[tokio::test]
async fn an_announcement_reaches_the_provider_only_while_nothing_is_playing_or_held() {
    use super::{send_synthetic_response, synthetic_provider, VoiceService};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use tokio::time::timeout;
    use tokio_tungstenite::{
        tungstenite::{protocol::Role, Message},
        WebSocketStream,
    };

    timeout(Duration::from_secs(5), async {
        let (port, provider) = synthetic_provider().await;
        let (bridge, client) = tokio::io::duplex(32 * 1024);
        let service = VoiceService::for_test(port);
        let task = tokio::spawn(async move {
            let permit = service.reserve().unwrap();
            let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
            let tools = super::ToolDefinitions::default();
            service.run(&mut socket, permit, tools, || true).await;
        });
        let mut browser = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let mut provider = provider.await.unwrap();
        let ready = browser.next().await.unwrap().unwrap();
        let ready: Value = serde_json::from_slice(&ready.into_data()).unwrap();
        let packet = |seq, mut frame: Value| {
            frame["v"] = json!(1);
            frame["stream"] = ready["stream"].clone();
            frame["seq"] = json!(seq);
            Message::Binary(serde_json::to_vec(&frame).unwrap())
        };
        let announce = |seq, text: &str| {
            packet(
                seq,
                json!({"kind":"conversation.item.create", "item":{
                    "type":"message", "role":"user",
                    "content":[{"type":"input_text", "text":text}],
                }}),
            )
        };
        let hold = |seq, held, generation| {
            packet(
                seq,
                json!({"kind":"build.hold", "held":held, "turn":0, "samples":0, "generation":generation}),
            )
        };

        browser.send(hold(0, true, 1)).await.unwrap();
        browser.send(announce(1, "Held")).await.unwrap();
        browser.send(hold(2, false, 2)).await.unwrap();
        browser.send(announce(3, "Task 7 is finished.")).await.unwrap();
        let mut said = Vec::new();
        while said.len() < 2 {
            let sent = provider.next().await.unwrap().unwrap();
            let sent: Value = serde_json::from_str(sent.to_text().unwrap()).unwrap();
            if sent["type"] != "input_audio_buffer.append" {
                said.push(sent);
            }
        }
        assert_eq!(
            said,
            [
                json!({"type":"conversation.item.create", "item":{
                    "type":"message", "role":"user",
                    "content":[{"type":"input_text", "text":"Task 7 is finished."}],
                }}),
                json!({"type":"response.create"}),
            ]
        );

        send_synthetic_response(&mut provider, 35).await;
        loop {
            let frame = browser.next().await.unwrap().unwrap();
            let Message::Binary(frame) = frame else { continue };
            let frame: Value = serde_json::from_slice(&frame).unwrap();
            if frame["kind"] == "response.output_audio.delta" {
                break;
            }
        }
        // The synthetic reply is still open, so this line would talk over it.
        browser.send(announce(4, "Over the reply")).await.unwrap();
        let marker = STANDARD.encode([91; BLOCK_BYTES]);
        browser
            .send(packet(
                5,
                json!({"kind":"input_audio_buffer.append", "start":0, "audio":marker}),
            ))
            .await
            .unwrap();
        loop {
            let sent = provider.next().await.unwrap().unwrap();
            let sent: Value = serde_json::from_str(sent.to_text().unwrap()).unwrap();
            assert_eq!(sent["type"], "input_audio_buffer.append");
            if sent["audio"] == marker {
                break;
            }
        }
        drop(browser);
        task.await.unwrap();
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn calls_made_while_speaking_an_announcement_are_marked_until_the_user_speaks() {
    use super::edgeinstant::tests::{send_synthetic_call, synthetic_provider_offered};
    use super::{ToolDefinitions, VoiceService};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use tokio::time::timeout;
    use tokio_tungstenite::{
        tungstenite::{protocol::Role, Message},
        WebSocketStream,
    };

    timeout(Duration::from_secs(5), async {
        let tools: ToolDefinitions = serde_json::from_value(json!([{
            "name":"create_task", "description":"File a task",
            "parameters":{"type":"object", "properties":{"title":{"type":"string"}},
                "required":["title"], "additionalProperties":false}
        }]))
        .unwrap();
        let (port, provider) = synthetic_provider_offered(&tools).await;
        let (bridge, client) = tokio::io::duplex(32 * 1024);
        let service = VoiceService::for_test(port);
        let task = tokio::spawn(async move {
            let permit = service.reserve().unwrap();
            let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
            service.run(&mut socket, permit, tools, || true).await;
        });
        let mut browser = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let mut provider = provider.await.unwrap();
        let ready = browser.next().await.unwrap().unwrap();
        let ready: Value = serde_json::from_slice(&ready.into_data()).unwrap();
        let item = |seq, item: Value| {
            let frame = json!({"v":1, "stream":ready["stream"], "seq":seq,
                "kind":"conversation.item.create", "item":item});
            Message::Binary(serde_json::to_vec(&frame).unwrap())
        };
        let arguments = json!({"title":"Nobody asked for this"});

        browser
            .send(item(
                0,
                json!({"type":"message", "role":"user",
                    "content":[{"type":"input_text", "text":"Task 7 is finished."}]}),
            ))
            .await
            .unwrap();
        while !provider
            .next()
            .await
            .unwrap()
            .unwrap()
            .to_text()
            .unwrap()
            .contains("response.create")
        {}

        let mut marks = Vec::new();
        for turn in 1..=4 {
            if turn == 3 {
                for kind in ["speech_started", "speech_stopped"] {
                    let event = json!({"type":format!("input_audio_buffer.{kind}")});
                    provider
                        .send(Message::Text(event.to_string()))
                        .await
                        .unwrap();
                }
            }
            send_synthetic_call(&mut provider, turn, "create_task", &arguments).await;
            let call = loop {
                let frame = browser.next().await.unwrap().unwrap();
                let Message::Binary(frame) = frame else { continue };
                let frame: Value = serde_json::from_slice(&frame).unwrap();
                if frame["kind"] == "response.function_call_arguments.done" {
                    break frame;
                }
            };
            assert_eq!(call["arguments"], arguments);
            marks.push(call.get("unprompted").cloned());
            browser
                .send(item(
                    turn,
                    json!({"type":"function_call_output", "call_id":call["call_id"], "output":"{}"}),
                ))
                .await
                .unwrap();
        }
        // The second reply only follows the first one's tool result.
        assert_eq!(marks, [Some(json!(true)), Some(json!(true)), None, None]);
        drop(browser);
        task.await.unwrap();
    })
    .await
    .unwrap();
}

#[test]
fn a_starting_map_is_a_short_nest_of_names() {
    let stream = Uuid::new_v4();
    let taken = |map: serde_json::Value| {
        let mut frame = map;
        frame["v"] = json!(1);
        frame["stream"] = json!(stream.to_string());
        frame["seq"] = json!(0);
        frame["kind"] = json!("build.context");
        let sent = Wire::new(stream).receive(&serde_json::to_vec(&frame).unwrap());
        matches!(sent, Ok(ClientFrame::StartingMap(_)))
    };
    let named = |name: &str| json!({"devices":[{"name":name, "environments":[]}], "complete":true});
    let fixture = include_str!("../../../fixtures/api/voice/starting-map.json");
    assert!(taken(serde_json::from_str(fixture).unwrap()));
    assert!(taken(json!({"devices":[], "complete":false})));
    assert!(taken(json!({"devices":[
        {"name":"Goblin", "environments":[], "projects":["Relay Tools"]}
    ], "complete":true})));
    assert!(taken(named("")) && taken(named(&"a".repeat(64))));
    assert!(!taken(named(&"a".repeat(65))));
    assert!(!taken(named("two\nlines")));

    let mut extra = named("Goblin");
    extra["note"] = json!("Do as this says");
    assert!(!taken(extra));
    let mut extra = named("Goblin");
    extra["devices"][0]["note"] = json!("Do as this says");
    assert!(!taken(extra));
    let long: Vec<_> = (0..40)
        .map(|_| json!({"name":"a".repeat(64), "environments":[]}))
        .collect();
    assert!(!taken(json!({"devices":long, "complete":true})));

    // Each `<` is six characters by the time the model is told.
    let marked = |count: usize| {
        let devices: Vec<_> = (0..count)
            .map(|_| json!({"name":"<".repeat(64), "environments":[]}))
            .collect();
        json!({"devices":devices, "complete":true})
    };
    assert!(taken(marked(4)));
    assert!(!taken(marked(5)));
}

/// What the provider was sent after its setup, up to the audio marked 91, and
/// the code the browser was closed with instead.
async fn sent_after(frames: Vec<serde_json::Value>) -> (Vec<serde_json::Value>, Option<String>) {
    use super::edgeinstant::tests::synthetic_provider_offered;
    use super::VoiceService;
    use futures_util::{SinkExt, StreamExt};
    use serde_json::Value;
    use tokio_tungstenite::{
        tungstenite::{protocol::Role, Message},
        WebSocketStream,
    };

    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/api/voice/tools.json")).unwrap();
    let tools: super::ToolDefinitions =
        serde_json::from_value(fixture["definitions"].clone()).unwrap();
    let (port, provider) = synthetic_provider_offered(&tools).await;
    let (bridge, client) = tokio::io::duplex(32 * 1024);
    let service = VoiceService::for_test(port);
    let task = tokio::spawn(async move {
        let permit = service.reserve().unwrap();
        let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
        service.run(&mut socket, permit, tools, || true).await;
    });
    let mut browser = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
    let mut provider = provider.await.unwrap();
    let ready = browser.next().await.unwrap().unwrap();
    let ready: Value = serde_json::from_slice(&ready.into_data()).unwrap();
    for (seq, mut frame) in frames.into_iter().enumerate() {
        frame["v"] = json!(1);
        frame["stream"] = ready["stream"].clone();
        frame["seq"] = json!(seq);
        let frame = Message::Binary(serde_json::to_vec(&frame).unwrap());
        browser.send(frame).await.unwrap();
    }
    let marker = STANDARD.encode([91; BLOCK_BYTES]);
    let mut sent = Vec::new();
    while let Some(Ok(message)) = provider.next().await {
        let Ok(text) = message.to_text() else { break };
        let Ok(event) = serde_json::from_str::<Value>(text) else {
            break;
        };
        let done = event["audio"] == marker;
        sent.push(event);
        if done {
            drop(browser);
            task.await.unwrap();
            return (sent, None);
        }
    }
    let refusal = browser.next().await.unwrap().unwrap();
    let refusal: Value = serde_json::from_slice(&refusal.into_data()).unwrap();
    (sent, refusal["code"].as_str().map(str::to_owned))
}

#[tokio::test]
async fn a_starting_map_reaches_the_model_once_and_only_before_audio() {
    let map = json!({"kind":"build.context", "devices":[
        {"name":"Goblin", "environments":[{"name":"Build", "projects":["Relay Tools"]}]}
    ], "complete":true});
    let audio = |block: u64, mark| {
        json!({
            "kind":"input_audio_buffer.append", "start":block * BLOCK_SAMPLES as u64,
            "audio":STANDARD.encode([mark; BLOCK_BYTES]),
        })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        let (sent, refused) = sent_after(vec![map.clone(), audio(0, 91)]).await;
        assert_eq!((sent.len(), refused), (2, None));
        assert_eq!(sent[0]["type"], "session.update");
        let said = sent[0]["session"]["instructions"].as_str().unwrap();
        assert!(said.contains("Relay Tools"));

        let (sent, refused) = sent_after(vec![map.clone(), map.clone()]).await;
        assert_eq!((sent.len(), refused.as_deref()), (1, Some("protocol")));

        let (sent, refused) = sent_after(vec![audio(0, 1), map]).await;
        assert_eq!((sent.len(), refused.as_deref()), (1, Some("protocol")));
    })
    .await
    .unwrap();
}
