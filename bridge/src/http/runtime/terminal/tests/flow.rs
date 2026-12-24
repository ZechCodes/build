use super::*;
use crate::screen::ScreenHandle;

#[tokio::test]
async fn mounted_tls_delayed_ack_pauses_only_its_pane() {
    let hidden = ScreenHandle::new("hidden", 80, 24);
    let sibling = ScreenHandle::new("sibling", 80, 24);
    let server = Server::start(screen_handler(vec![
        ("hidden", hidden.clone()),
        ("sibling", sibling),
    ]))
    .await;
    let opening = server.opening().await;
    let (application, app_pushes) = application_binding(&server, &opening);
    let mut socket = server.socket(&server.ticket(&opening).await).await;
    attach(&mut socket, "attach-hidden", "hidden", 80, 24).await;
    attach(&mut socket, "attach-sibling", "sibling", 80, 24).await;
    let (rtc, rtc_pushes) = rtc_client();
    hidden.attach(&rtc, None);

    hidden.feed(b"first");
    hidden.flush();
    let first = object(&mut socket).await;
    assert_eq!(first["type"], "term.output");
    assert_eq!(first["cursor"], 5);
    let flood = vec![b'q'; 1024 * 1024 + 1];
    hidden.feed(&flood);
    // Between feed and flush, the old RTC policy credits the live model
    // cursor even though the last delivered cursor is only five.
    hidden.ack(rtc.session_id(), u64::MAX);
    let refused = call(
        &mut socket,
        "over-ack",
        "term.ack",
        json!({"term_id":"hidden","cursor":5 + flood.len()}),
    )
    .await;
    assert_eq!(refused["error_code"], "invalid_params");
    hidden.flush();
    {
        let rtc_events = rtc_pushes.lock().unwrap();
        assert_eq!(rtc_events[0]["cursor"], 5);
        assert_eq!(rtc_events[1]["type"], "term.reset");
        assert_eq!(rtc_events[1]["cursor"], 5 + flood.len());
    }

    // A paused producer has no write pending. Advancing only the Tokio clock
    // here crosses the real physical-stall timeout without delaying the suite.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(11)).await;
    tokio::time::resume();

    application
        .events()
        .push(json!({"type":"app.changed"}))
        .unwrap();
    assert_eq!(app_pushes.load(Ordering::Relaxed), 1);
    assert_echo(&mut socket, "sibling", b"x").await;
    send(
        &mut socket,
        "applied",
        "term.ack",
        json!({"term_id":"hidden","cursor":5}),
    )
    .await;
    let reset = take_reset(&mut socket, "hidden", Some("applied")).await;
    assert_eq!(reset["cursor"], 5 + flood.len());
    assert_echo(&mut socket, "hidden", b"y").await;
    assert_echo(&mut socket, "sibling", b"z").await;
    hidden.feed(&flood);
    hidden.flush();
    hidden.close("closed");
    let closed = object(&mut socket).await;
    assert_eq!(closed["type"], "term.closed");
    assert_eq!(closed["term_id"], "hidden");
    assert_echo(&mut socket, "sibling", b"w").await;
    server.stop().await;
}

#[tokio::test]
async fn mounted_tls_wss_credit_applies_before_the_first_ack() {
    let screen = ScreenHandle::new("credit", 80, 24);
    let (rtc, rtc_pushes) = rtc_client();
    screen.attach(&rtc, None);
    let server = Server::start(screen_handler(vec![("credit", screen.clone())])).await;
    let opening = server.opening().await;
    let mut socket = server.socket(&server.ticket(&opening).await).await;
    attach(&mut socket, "credit", "credit", 80, 24).await;

    let chunk = vec![b'C'; 64 * 1024];
    for index in 1..=16 {
        screen.feed(&chunk);
        screen.flush();
        let output = object(&mut socket).await;
        assert_eq!(output["type"], "term.output");
        assert_eq!(output["cursor"], index * chunk.len());
    }

    screen.feed(&chunk);
    screen.flush();
    assert_eq!(
        rtc_pushes.lock().unwrap().len(),
        17,
        "legacy RTC never ACKed"
    );
    send(&mut socket, "ping", "ping", json!({})).await;
    assert_eq!(object(&mut socket).await["id"], "ping");

    send(
        &mut socket,
        "resume",
        "term.ack",
        json!({"term_id":"credit","cursor":16 * chunk.len()}),
    )
    .await;
    let reset = take_reset(&mut socket, "credit", Some("resume")).await;
    assert_eq!(reset["cursor"], 17 * chunk.len());
    server.stop().await;
}

#[tokio::test]
async fn mounted_tls_maximal_snapshot_recovers_on_the_same_socket() {
    let recipe = &fixture()["recovery"];
    let cols = recipe["cols"].as_u64().unwrap() as u16;
    let rows = recipe["rows"].as_u64().unwrap() as u16;
    let screen = ScreenHandle::new("painted", cols, rows);
    let mut paint = Paint::new(recipe, cols, rows);
    screen.feed(&paint.bytes);
    screen.flush();

    let server = Server::start(screen_handler(vec![("painted", screen.clone())])).await;
    let opening = server.opening().await;
    let mut socket = server.socket(&server.ticket(&opening).await).await;
    let attached = attach(&mut socket, "attach", "painted", cols, rows).await;
    let mut emulator = paint.verify(
        &attached,
        &attached["result"]["snapshot"],
        &attached["result"],
    );
    assert_eq!(paint.cursor, paint.bytes.len() as u64);
    assert_eq!(
        call(
            &mut socket,
            "baseline",
            "term.ack",
            json!({"term_id":"painted","cursor":paint.cursor})
        )
        .await["ok"],
        true
    );

    // Overwrite the grid with a second flood, including a changed witness
    // cell. Applying the reset must reconstruct this newer screen and cursor.
    paint.bytes.extend_from_slice(b"\x1b[2;5H?\x1b[6;8H");
    screen.feed(&paint.bytes);
    screen.flush();
    paint.expected.process(&paint.bytes);
    paint.cursor += paint.bytes.len() as u64;
    let reset = take_reset(&mut socket, "painted", None).await;
    emulator.process(&STANDARD.decode(case_text(&reset["data"])).unwrap());
    paint.verify_grid(emulator.screen());
    paint.verify_size(&reset);
    assert_eq!(reset["cursor"], paint.cursor);

    let next = case_text(&recipe["next_output"]).as_bytes();
    screen.feed(next);
    screen.flush();
    let output = object(&mut socket).await;
    assert_eq!(output["type"], "term.output");
    assert_eq!(output["cursor"], paint.cursor + next.len() as u64);
    assert_eq!(STANDARD.decode(case_text(&output["data"])).unwrap(), next);
    emulator.process(next);
    let (row, col) = paint.expected.screen().cursor_position();
    assert_eq!(
        emulator.screen().cell(row, col).unwrap().contents(),
        case_text(&recipe["next_output"])
    );
    let input = STANDARD
        .decode(case_text(&recipe["next_input_base64"]))
        .unwrap();
    assert_echo(&mut socket, "painted", &input).await;
    assert_eq!(server.ticket_requests.load(Ordering::Relaxed), 1);
    assert_eq!(server.upgrades.load(Ordering::Relaxed), 1);
    server.stop().await;
}

#[tokio::test]
async fn mounted_tls_rtc_resized_grid_refuses_only_the_wss_pane() {
    let screen = ScreenHandle::new("painted", 80, 24);
    let shell = ScreenHandle::new("sibling", 80, 24);
    let server = Server::start(screen_handler(vec![
        ("painted", screen.clone()),
        ("sibling", shell),
    ]))
    .await;
    let opening = server.opening().await;
    let mut socket = server.socket(&server.ticket(&opening).await).await;
    attach(&mut socket, "sibling", "sibling", 80, 24).await;
    attach(&mut socket, "live", "painted", 80, 24).await;
    let ack = call(
        &mut socket,
        "baseline",
        "term.ack",
        json!({"term_id":"painted","cursor":0}),
    )
    .await;
    assert_eq!(ack["ok"], true);

    let (rtc, pushes) = rtc_client();
    let unsupported = &fixture()["recovery"]["unsupported"]["retained_grid"];
    let size = |axis: &str| unsupported[axis].as_u64().unwrap() as u16;
    let (cols, rows) = (size("cols"), size("rows"));
    let rtc_attach = screen.attach(&rtc, Some((cols, rows)));
    assert_eq!((rtc_attach.cols, rtc_attach.rows), (cols, rows));
    screen.feed(&vec![b'R'; 128 * 1024 + 1]);
    screen.flush();

    let failed = object(&mut socket).await;
    assert_eq!(failed["type"], "attachment_error");
    assert_eq!(failed["attach_id"], "live");
    assert_eq!(failed["reason"], "snapshot_too_large");
    assert_eq!(pushes.lock().unwrap()[0]["type"], "term.reset");
    assert_eq!(screen.attached(), 1, "RTC registration survives");
    assert_eq!(
        call(
            &mut socket,
            "retired",
            "term.input",
            json!({"term_id":"painted","data":"eA=="})
        )
        .await["error_code"],
        "invalid_params"
    );

    // The handler captures the retained screen without applying the requested
    // viewport. The small request dimensions cannot bypass the actual bound.
    let refused = call(
        &mut socket,
        "retained",
        "term.attach",
        json!({"term_id":"painted","cols":80,"rows":24}),
    )
    .await;
    let expected: Value = serde_json::from_str(case_text(
        &fixture()["messages"]["oversized_attach"]["utf8"],
    ))
    .unwrap();
    for key in ["error", "error_code", "retryable"] {
        assert_eq!(refused[key], expected[key]);
    }
    assert_eq!(refused["id"], "retained");
    assert_eq!(screen.attached(), 1);
    assert_echo(&mut socket, "sibling", b"s").await;
    assert_eq!(server.ticket_requests.load(Ordering::Relaxed), 1);
    assert_eq!(server.upgrades.load(Ordering::Relaxed), 1);
    server.stop().await;
}

fn rtc_client() -> (crate::execution::CallContext, Arc<Mutex<Vec<Value>>>) {
    let pushes = Arc::new(Mutex::new(Vec::new()));
    let events = pushes.clone();
    let sender = crate::execution::CallContext::legacy(
        "rtc",
        crate::execution::session::Opening::new(),
        Arc::new(move |event| {
            events.lock().unwrap().push(event);
            true
        }),
    );
    (sender, pushes)
}

struct Paint {
    bytes: Vec<u8>,
    cursor: u64,
    expected: vt100::Parser,
    cols: u16,
    rows: u16,
}

impl Paint {
    fn new(recipe: &Value, cols: u16, rows: u16) -> Self {
        let mut bytes = case_text(&recipe["prefix"]).as_bytes().to_vec();
        for row in 0..rows {
            for col in 0..cols {
                let cell = &recipe["cells"][usize::from((row + col) % 2)];
                bytes.extend_from_slice(case_text(&cell["sgr"]).as_bytes());
                bytes.extend_from_slice(case_text(&cell["text"]).as_bytes());
            }
        }
        bytes.extend_from_slice(case_text(&recipe["suffix"]).as_bytes());
        let mut expected = vt100::Parser::new(rows, cols, 0);
        expected.process(&bytes);
        Self {
            cursor: bytes.len() as u64,
            bytes,
            expected,
            cols,
            rows,
        }
    }

    fn verify(&self, envelope: &Value, snapshot: &Value, fields: &Value) -> vt100::Parser {
        self.verify_size(envelope);
        assert_eq!(fields["cursor"], self.cursor);
        let mut emulator = vt100::Parser::new(self.rows, self.cols, 0);
        emulator.process(&STANDARD.decode(case_text(snapshot)).unwrap());
        self.verify_grid(emulator.screen());
        emulator
    }

    fn verify_size(&self, envelope: &Value) {
        let len = serde_json::to_vec(envelope).unwrap().len();
        assert!(len > 1024 * 1024 && len <= 12 * 1024 * 1024, "{len}");
    }

    fn verify_grid(&self, actual: &vt100::Screen) {
        assert_eq!(
            actual.cursor_position(),
            self.expected.screen().cursor_position()
        );
        for row in 0..self.rows {
            for col in 0..self.cols {
                assert_eq!(
                    actual.cell(row, col),
                    self.expected.screen().cell(row, col),
                    "cell {row},{col}"
                );
            }
        }
    }
}

fn screen_handler(screens: Vec<(&'static str, ScreenHandle)>) -> FrameHandler {
    screen_handler_with_input(screens, |screen, input| {
        screen.feed(input);
        screen.flush();
    })
}

fn screen_handler_with_input(
    screens: Vec<(&'static str, ScreenHandle)>,
    apply_input: impl Fn(&ScreenHandle, &[u8]) + Send + Sync + 'static,
) -> FrameHandler {
    greeting(FrameHandler::new(
        FrameClock::new(),
        move |sender, frame, _| {
            let params = &frame.payload["params"];
            let term = case_text(&params["term_id"]);
            let (_, screen) = screens.iter().find(|(id, _)| *id == term).unwrap();
            let result = match case_text(&frame.payload["method"]) {
                "term.attach" => {
                    let reading = match screen.attach_checked(&sender.for_terminal_screen(), None) {
                        Ok(reading) => reading,
                        Err(crate::screen::SnapshotTooLarge) => {
                            return api::reply(
                                frame.payload["id"].clone(),
                                Err(ApiError::SnapshotTooLarge),
                            )
                        }
                    };
                    json!({"term_id":term,"live":true,"provider":null,"snapshot":reading.snapshot,
                    "cursor":reading.cursor,"cols":reading.cols,"rows":reading.rows})
                }
                "term.ack" => {
                    screen.ack(
                        sender.terminal_client_id(),
                        params["cursor"].as_u64().unwrap(),
                    );
                    json!({"ok":true})
                }
                "term.input" => {
                    let input = STANDARD.decode(case_text(&params["data"])).unwrap();
                    apply_input(screen, &input);
                    json!({"ok":true})
                }
                other => panic!("unexpected {other}"),
            };
            success(&frame, result)
        },
    ))
}

#[tokio::test]
#[ignore = "runs a real browser and Ghostty renderer against a mounted maximum grid"]
async fn mounted_tls_real_browser_recovers_maximal_snapshot() {
    let server = Server::start_with(maximal_handler(), Duration::from_secs(240)).await;
    let certificate = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(certificate.path(), &server.certificate).unwrap();
    let browser =
        super::snapshot_slots::start_browser_terminal_witness(&server, certificate.path(), "paint");
    let result = browser.await.unwrap().unwrap();
    server.stop().await;
    assert!(
        result.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    print!("{}", String::from_utf8_lossy(&result.stdout));
}

pub(super) fn maximal_handler() -> FrameHandler {
    let recipe = &fixture()["recovery"];
    let cols = recipe["cols"].as_u64().unwrap() as u16;
    let rows = recipe["rows"].as_u64().unwrap() as u16;
    let screen = ScreenHandle::new("painted", cols, rows);
    let mut paint = Paint::new(recipe, cols, rows).bytes;
    screen.feed(&paint);
    screen.flush();
    paint.extend_from_slice(b"\x1b[2;5H?\x1b[6;8H");
    screen_handler_with_input(vec![("painted", screen)], move |screen, input| {
        screen.feed(if input == b"r" { &paint } else { input });
        screen.flush();
    })
}

async fn attach(socket: &mut Client, id: &str, term: &str, cols: u16, rows: u16) -> Value {
    let reply = call(
        socket,
        id,
        "term.attach",
        json!({"term_id":term,"cols":cols,"rows":rows}),
    )
    .await;
    assert_eq!(reply["ok"], true, "{reply:?}");
    reply
}

async fn assert_echo(socket: &mut Client, term: &str, bytes: &[u8]) {
    send(
        socket,
        "echo",
        "term.input",
        json!({"term_id":term,"data":STANDARD.encode(bytes)}),
    )
    .await;
    let mut output = false;
    let mut reply = false;
    while !(output && reply) {
        let event = object(socket).await;
        if event["id"] == "echo" {
            assert_eq!(event["ok"], true, "{event:?}");
            reply = true;
        } else {
            assert_eq!(event["type"], "term.output");
            assert_eq!(event["term_id"], term);
            assert_eq!(STANDARD.decode(case_text(&event["data"])).unwrap(), bytes);
            output = true;
        }
    }
}

async fn take_reset(socket: &mut Client, term: &str, ack_id: Option<&str>) -> Value {
    let mut reset = None;
    let mut acked = ack_id.is_none();
    while reset.is_none() || !acked {
        let event = object(socket).await;
        if event["type"] == "term.reset" {
            assert_eq!(event["term_id"], term);
            assert!(reset.replace(event).is_none(), "one reset per recovery");
        } else {
            assert_eq!(event["id"].as_str(), ack_id);
            assert_eq!(event["ok"], true, "{event:?}");
            acked = true;
        }
    }
    reset.unwrap()
}

#[tokio::test]
async fn mounted_tls_detach_cancels_a_paused_panes_deferred_reset() {
    let hidden = ScreenHandle::new("hidden", 80, 24);
    let sibling = ScreenHandle::new("sibling", 80, 24);
    let server = Server::start(screen_handler(vec![
        ("hidden", hidden.clone()),
        ("sibling", sibling.clone()),
    ]))
    .await;
    let opening = server.opening().await;
    let mut socket = server.socket(&server.ticket(&opening).await).await;
    attach(&mut socket, "attach-hidden", "hidden", 80, 24).await;
    attach(&mut socket, "attach-sibling", "sibling", 80, 24).await;

    let pool = server.state.execution.sessions().terminal_snapshot_pool();
    let held: Vec<_> = (0..pool.available_permits())
        .map(|_| pool.hold_for_test())
        .collect();
    assert_eq!(held.len(), 2);
    let opening_id = server.state.openings.lock().unwrap()[case_text(&opening["session_id"])]
        .session
        .opening()
        .diagnostic_id();
    hidden.feed(&vec![b'x'; 128 * 1024 + 1]);
    hidden.flush();
    let acknowledged = call(
        &mut socket,
        "ack-hidden",
        "term.ack",
        json!({"term_id":"hidden","cursor":0}),
    )
    .await;
    assert_eq!(acknowledged["ok"], true);
    let task = hidden
        .pending_wss_reset()
        .expect("paused pane has a deferred reset");
    timeout(TIMEOUT, async {
        while pool.waiting(opening_id) == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("reset is waiting for the bridge slot");
    assert!(!task.is_finished());

    super::dispatch::detach(&mut socket, "attach-hidden").await;
    assert_eq!(
        call(&mut socket, "after-detach", "ping", json!({})).await["ok"],
        true
    );
    hidden.flush();
    timeout(TIMEOUT, async {
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("detached reset task exits while the bridge slots are still held");
    assert_eq!(pool.waiting(opening_id), 0);
    assert!(!pool.holds(opening_id));
    assert_eq!(hidden.attached(), 0);

    drop(held);
    assert_eq!(pool.available_permits(), 2);
    assert_echo(&mut socket, "sibling", b"s").await;
    assert_eq!(sibling.attached(), 1);
    assert_eq!(server.ticket_requests.load(Ordering::Relaxed), 1);
    assert_eq!(server.upgrades.load(Ordering::Relaxed), 1);
    server.stop().await;
}

#[tokio::test]
async fn mounted_tls_snapshot_waiters_expire_without_closing_siblings() {
    let paused = ScreenHandle::new("paused", 80, 24);
    let sibling = ScreenHandle::new("sibling", 80, 24);
    let server = Server::start(screen_handler(vec![
        ("paused", paused.clone()),
        ("sibling", sibling),
        ("waiting", ScreenHandle::new("waiting", 80, 24)),
    ]))
    .await;
    let opening = server.opening().await;
    let mut socket = server.socket(&server.ticket(&opening).await).await;
    attach(&mut socket, "attach-paused", "paused", 80, 24).await;
    attach(&mut socket, "attach-sibling", "sibling", 80, 24).await;

    let pool = server.state.execution.sessions().terminal_snapshot_pool();
    let held: Vec<_> = (0..2).map(|_| pool.hold_for_test()).collect();
    send(
        &mut socket,
        "wait",
        "term.attach",
        json!({"term_id":"waiting"}),
    )
    .await;
    paused.feed(&vec![b'x'; 128 * 1024 + 1]);
    paused.flush();
    let acked = call(
        &mut socket,
        "ack-paused",
        "term.ack",
        json!({"term_id":"paused","cursor":0}),
    )
    .await;
    assert_eq!(acked["ok"], true);
    assert!(paused.pending_wss_reset().is_some());

    let opening_id = server.state.openings.lock().unwrap()[case_text(&opening["session_id"])]
        .session
        .opening()
        .diagnostic_id();
    timeout(TIMEOUT, async {
        while pool.waiting(opening_id) != 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!pool.holds(opening_id));
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(9)).await;
    assert_eq!(pool.waiting(opening_id), 2);
    tokio::time::advance(Duration::from_secs(1)).await;
    tokio::time::resume();
    let mut messages = Vec::new();
    for _ in 0..2 {
        messages.push(object(&mut socket).await);
    }
    assert_snapshot_busy(&messages);
    assert_eq!(pool.waiting(opening_id), 0);
    assert!(!pool.holds(opening_id));
    assert_echo(&mut socket, "sibling", b"before-release").await;
    drop(held);
    attach(&mut socket, "fresh", "waiting", 80, 24).await;
    assert_echo(&mut socket, "sibling", b"after-release").await;
    assert_eq!(server.upgrades.load(Ordering::Relaxed), 1);
    server.stop().await;
}

fn assert_snapshot_busy(messages: &[Value]) {
    let reply = messages
        .iter()
        .find(|message| message["id"] == "wait")
        .unwrap();
    assert_eq!(reply["error_code"], "snapshot_busy");
    assert_eq!(reply["retryable"], true);
    let reset = messages
        .iter()
        .find(|message| message["type"] == "attachment_error")
        .unwrap();
    assert_eq!(reset["reason"], "snapshot_busy");
    assert_eq!(reset["attach_id"], "attach-paused");
}

#[tokio::test]
async fn mounted_tls_snapshot_hard_ceiling_latches_until_explicit_ticket_retry() {
    let entered = Arc::new(Notify::new());
    let (release, parked) = std::sync::mpsc::channel();
    let parked = Mutex::new(parked);
    let server = Server::start_with(
        greeting(FrameHandler::new(FrameClock::new(), {
            let entered = entered.clone();
            move |_, frame, _| {
                entered.notify_one();
                let _ = parked.lock().unwrap().recv();
                success(&frame, json!({"term_id":"held","snapshot":"","cursor":0}))
            }
        })),
        Duration::from_secs(360),
    )
    .await;
    let opening = server.opening().await;
    let mut socket = server.socket(&server.ticket(&opening).await).await;
    let pool = server.state.execution.sessions().terminal_snapshot_pool();
    send(
        &mut socket,
        "hold",
        "term.attach",
        json!({"term_id":"held"}),
    )
    .await;
    timeout(TIMEOUT, entered.notified()).await.unwrap();
    assert_eq!(pool.available_permits(), 1);

    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(185)).await;
    tokio::time::resume();
    assert_eq!(pool.available_permits(), 1);
    // This ticket is still live at expiry, so redemption must check the latch.
    let preissued = server.ticket(&opening).await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(8)).await;
    tokio::time::resume();
    let close = next(&mut socket).await;
    let Message::Close(Some(close)) = close else {
        panic!("expected timeout Close, got {close:?}")
    };
    let expected = &fixture()["handshake"]["snapshot_timeout_close"];
    assert_eq!(
        u16::from(close.code),
        expected["code"].as_u64().unwrap() as u16
    );
    assert_eq!(close.reason.as_ref(), case_text(&expected["reason"]));
    assert_eq!(
        pool.available_permits(),
        2,
        "release even while handler is blocked"
    );
    assert_ticket_timeout(&server, &opening).await;
    let (head, _) = server.upgrade(&server.handshake(&preissued)).await;
    assert_eq!(
        status(&head),
        401,
        "a preissued ticket cannot bypass the latch"
    );
    let wrong_generation = server
        .json(
            "POST",
            terminal_tickets::PATH,
            "writer",
            case_text(&opening["session_id"]),
            json!({"opening_generation":"wrong","retry":true}),
        )
        .await;
    assert_eq!(wrong_generation.0, 401);
    assert_ticket_timeout(&server, &opening).await;
    let independent = server.opening().await;
    assert_eq!(server.issue(&independent).await.0, 201);
    let mut retry_body = fixture()["ticket"]["snapshot_timeout"]["explicit_retry_body"].clone();
    retry_body["opening_generation"] = opening["opening_generation"].clone();
    let retry = server
        .json(
            "POST",
            terminal_tickets::PATH,
            "writer",
            case_text(&opening["session_id"]),
            retry_body,
        )
        .await;
    assert_eq!(retry.0, 201, "{:?}", retry.1);
    assert_eq!(server.issue(&opening).await.0, 201);
    release.send(()).unwrap();
    server.stop().await;
}

async fn assert_ticket_timeout(server: &Server, opening: &Value) {
    let (status, body) = server.issue(opening).await;
    let expected = &fixture()["ticket"]["snapshot_timeout"]["automatic_refusal"];
    assert_eq!(status, expected["status"].as_u64().unwrap());
    assert_eq!(body, expected["body"]);
}

#[tokio::test]
async fn terminal_echo_and_application_delivery_continue_during_voice() {
    use crate::voice::{send_synthetic_response, synthetic_provider, VoiceService};
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message;

    let server = Server::start(screen_handler(vec![(
        "voice-baseline",
        ScreenHandle::new("voice-baseline", 80, 24),
    )]))
    .await;
    let opening = server.opening().await;
    let (application, updates) = application_binding(&server, &opening);
    let mut terminal = server.socket(&server.ticket(&opening).await).await;
    attach(
        &mut terminal,
        "attach-voice-baseline",
        "voice-baseline",
        80,
        24,
    )
    .await;

    let start = Instant::now();
    assert_echo(&mut terminal, "voice-baseline", b"off").await;
    let echo_off = start.elapsed();
    application
        .events()
        .push(json!({"type":"app.changed"}))
        .unwrap();

    let (port, provider) = synthetic_provider().await;
    let service = VoiceService::for_test(port);
    let (bridge, browser) = tokio::io::duplex(32 * 1024);
    let voice = tokio::spawn(async move {
        let permit = service.reserve().unwrap();
        let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
        service
            .run(
                &mut socket,
                permit,
                crate::voice::ToolDefinitions::default(),
                || true,
            )
            .await;
    });
    let mut browser = WebSocketStream::from_raw_socket(browser, Role::Client, None).await;
    let ready = voice_message(&mut browser).await;
    let mut provider = provider.await.unwrap();
    send_synthetic_response(&mut provider, 67).await;

    let echo = async {
        let start = Instant::now();
        assert_echo(&mut terminal, "voice-baseline", b"on").await;
        start.elapsed()
    };
    let audio = async {
        let input = json!({"v":1,"stream":ready["stream"],"seq":0,
            "kind":"input_audio_buffer.append","start":0, "audio":STANDARD.encode([39; 1920])});
        browser
            .send(Message::Binary(serde_json::to_vec(&input).unwrap()))
            .await
            .unwrap();
        let bytes = provider.next().await.unwrap().unwrap();
        let mic: Value = serde_json::from_str(bytes.to_text().unwrap()).unwrap();
        assert_eq!(mic["audio"], input["audio"]);
        let reply = voice_message(&mut browser).await;
        assert_eq!(reply["delta"], STANDARD.encode([67; 1920]));
        application
            .events()
            .push(json!({"type":"app.changed"}))
            .unwrap();
    };
    let (echo_on, ()) = timeout(TIMEOUT, async { tokio::join!(echo, audio) })
        .await
        .unwrap();
    assert_eq!(updates.load(Ordering::Relaxed), 2);
    eprintln!("terminal echo off={echo_off:?}, on={echo_on:?}; two application events delivered");

    drop(browser);
    voice.await.unwrap();
    server.stop().await;
}

async fn voice_message(browser: &mut WebSocketStream<tokio::io::DuplexStream>) -> Value {
    use futures_util::StreamExt;
    let frame = timeout(TIMEOUT, browser.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_slice(&frame.into_data()).unwrap()
}
