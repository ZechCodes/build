use std::{fs, os::unix::fs::PermissionsExt, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, DuplexStream},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::protocol::{frame::coding::CloseCode, Role},
    WebSocketStream,
};

use super::super::tests::FixtureUpgrade;
use super::*;
use crate::test_support::private_tempdir;
use crate::voice::{ToolDefinitions, VoiceDestination, VoiceService};

const SHORT: Duration = Duration::from_millis(90);
const LIMIT: Duration = Duration::from_secs(2);

fn tool_fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../fixtures/api/voice/tools.json")).unwrap()
}

struct Traces(Value);

impl Traces {
    fn load() -> Self {
        Self(
            serde_json::from_str(include_str!("../../../../../voice-service/vectors.json"))
                .unwrap(),
        )
    }

    fn events(&self, name: &str) -> Vec<Value> {
        self.0["vectors"]
            .as_array()
            .unwrap()
            .iter()
            .find(|vector| vector["name"] == name)
            .unwrap()["steps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|step| self.expand(step))
            .collect()
    }

    fn setup(&self, name: &str) -> Vec<Value> {
        self.0["setups"][name]
            .as_array()
            .unwrap()
            .iter()
            .map(|step| self.expand(step))
            .collect()
    }

    fn expand(&self, step: &Value) -> Value {
        let mut event = step["event"].clone();
        if let Some(pcm) = step["pcm"].as_str() {
            let block = &self.0["pcm"][pcm];
            let sample = i16::try_from(block["value"].as_i64().unwrap()).unwrap();
            let n = usize::try_from(block["samples"].as_u64().unwrap()).unwrap();
            let key = match event["type"].as_str() {
                Some("input_audio_buffer.append") => "audio",
                _ => "delta",
            };
            event[key] = json!(STANDARD.encode(sample.to_le_bytes().repeat(n)));
        }
        event
    }
}

struct Line {
    app: WebSocketStream<DuplexStream>,
    provider: WebSocketStream<TcpStream>,
    task: JoinHandle<()>,
    root: TempDir,
    service: std::sync::Arc<VoiceService>,
    stream: Option<Value>,
    seq: u64,
}

impl Line {
    async fn open() -> Self {
        Self::with_options(
            json!(["tools", "announcements"]),
            ToolDefinitions::default(),
        )
        .await
    }

    async fn with_options(features: Value, tools: ToolDefinitions) -> Self {
        Self::with_consent(features, tools, false).await
    }

    async fn with_consent(features: Value, tools: ToolDefinitions, consent: bool) -> Self {
        let root = private_tempdir();
        let directory = root.path().join("voice.d");
        fs::create_dir(&directory).unwrap();
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let registration = directory.join("speech.json");
        let address = listener.local_addr().unwrap();
        fs::write(&registration, json!({"version": 1, "adapter":"build", "name":"Scripted voice", "port":address.port()}).to_string()).unwrap();
        fs::set_permissions(registration, fs::Permissions::from_mode(0o600)).unwrap();
        let service = std::sync::Arc::new(VoiceService::load(root.path()));
        let list = service.list("test-epoch", false).await;
        let row = list
            .services
            .first()
            .expect("Build registration is discoverable");
        let request =
            VoiceDestination::parse(Some(&json!(row.id)), Some(&json!(row.binding))).unwrap();
        let selected = service.select(request.as_ref(), None).unwrap();
        let permit = service.reserve().unwrap();
        let (bridge, app) = tokio::io::duplex(64 * 1024);
        let app = WebSocketStream::from_raw_socket(app, Role::Client, None).await;
        let owner = service.clone();
        let task = tokio::spawn(async move {
            let mut page = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
            owner
                .run_selected_debug(&mut page, permit, tools, (selected, consent), || true)
                .await;
        });
        let provider = timeout(LIMIT, admit(listener, &address.to_string(), features))
            .await
            .unwrap();
        Self {
            app,
            provider,
            task,
            root,
            service,
            stream: None,
            seq: 0,
        }
    }

    async fn setup(&mut self) {
        let trace = Traces::load().events("setup_before_media");
        self.offer(&trace[0], &trace[1]).await;
        self.echo(trace[1].clone()).await;
    }

    async fn offer(&mut self, created: &Value, update: &Value) {
        self.service_event(created).await;
        assert_eq!(self.service_next().await, *update);
    }

    async fn echo(&mut self, mut update: Value) -> Value {
        update["type"] = json!("session.updated");
        self.service_event(&update).await;
        let ready = self.app_next("session.created").await;
        self.stream = Some(ready["stream"].clone());
        ready
    }

    async fn service_event(&mut self, event: &Value) {
        self.provider
            .send(Message::Text(event.to_string()))
            .await
            .unwrap();
    }

    async fn service_next(&mut self) -> Value {
        let message = timeout(LIMIT, self.provider.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_str(message.to_text().unwrap()).unwrap()
    }

    async fn app_event(&mut self, mut event: Value) {
        event["stream"] = self.stream.clone().unwrap();
        event["seq"] = json!(self.seq);
        event["v"] = json!(1);
        self.seq += 1;
        self.app
            .send(Message::Binary(serde_json::to_vec(&event).unwrap()))
            .await
            .unwrap();
    }

    async fn app_next(&mut self, kind: &str) -> Value {
        loop {
            let message = timeout(LIMIT, self.app.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            if message.is_ping() {
                continue;
            }
            let event: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            if event["kind"] == "heartbeat" || event["kind"] == "build.clock" {
                continue;
            }
            assert_eq!(event["kind"], kind);
            return event;
        }
    }

    async fn input(&mut self, event: &Value, start: u64, at: Option<u64>) {
        let mut frame =
            json!({"kind":"input_audio_buffer.append", "start":start, "audio":event["audio"]});
        if let Some(at) = at {
            frame["at"] = json!(at);
        }
        self.app_event(frame).await;
    }

    async fn gate(&mut self, open: bool, at: Option<u64>) {
        let mut frame = json!({"kind":"build.input_gate", "open":open});
        if let Some(at) = at {
            frame["at"] = json!(at);
        }
        self.app_event(frame).await;
        assert_eq!(
            self.service_next().await,
            json!({"type":"input.gate", "open":open})
        );
    }

    async fn stop(mut self) {
        self.app.close(None).await.unwrap();
        timeout(LIMIT, self.task).await.unwrap().unwrap();
        assert!(!self.service.is_busy());
    }
}

async fn admit(
    listener: TcpListener,
    authority: &str,
    features: Value,
) -> WebSocketStream<TcpStream> {
    let (mut probe, _) = listener.accept().await.unwrap();
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") {
        request.push(probe.read_u8().await.unwrap());
        assert!(request.len() < 1024);
    }
    let head = String::from_utf8(request).unwrap().to_ascii_lowercase();
    assert!(head.starts_with("get /readyz http/1.1\r\n"));
    assert!(head.contains(&format!("\r\nhost: {authority}\r\n")));
    let body = json!({"versions":[1], "features":features}).to_string();
    let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
    probe.write_all(response.as_bytes()).await.unwrap();
    let (stream, _) = listener.accept().await.unwrap();
    accept_hdr_async(stream, FixtureUpgrade::accepting(authority))
        .await
        .unwrap()
}

#[tokio::test]
async fn an_exact_echo_is_the_barrier_for_app_readiness_and_every_kind_of_input() {
    let trace = Traces::load().events("setup_before_media");
    let mut line = Line::open().await;
    line.offer(&trace[0], &trace[1]).await;
    let (page, provider) = tokio::join!(
        timeout(SHORT, line.app.next()),
        timeout(SHORT, line.provider.next())
    );
    assert!(page.is_err(), "no app-ready signal while the echo is held");
    assert!(
        provider.is_err(),
        "no gate, gap, audio or context while the echo is held"
    );
    line.echo(trace[1].clone()).await;
    line.app_event(json!({"kind":"build.context", "devices":[], "complete":true}))
        .await;
    line.app_event(tool_fixture()["result"].clone()).await;
    line.app_event(
        json!({"kind":"conversation.item.create","item":{"type":"message","role":"user",
        "content":[{"type":"input_text","text":"Synthetic update"}]}}),
    )
    .await;
    line.gate(true, None).await;
    let input = Traces::load().events("minimal")[2].clone();
    line.input(&input, 0, None).await;
    assert_eq!(line.service_next().await, input);
    line.stop().await;
}

fn app_definitions(update: &Value) -> ToolDefinitions {
    let mut definitions = update["tools"].clone();
    for tool in definitions.as_array_mut().unwrap() {
        tool.as_object_mut().unwrap().remove("type");
    }
    serde_json::from_value(definitions).unwrap()
}

async fn open_tool_trace(traces: &Traces) -> Line {
    tool_trace(traces, false).await
}

async fn tool_trace(traces: &Traces, consent: bool) -> Line {
    let [offer, update, _echo] = <[Value; 3]>::try_from(traces.setup("tool_session")).unwrap();
    let mut line =
        Line::with_consent(offer["features"].clone(), app_definitions(&update), consent).await;
    line.offer(&offer, &update).await;
    let ready = line.echo(update).await;
    assert_eq!(ready["features"], json!(["tools"]));
    line.app_event(json!({"kind":"build.notices"})).await;
    line
}

async fn propose(line: &mut Line, call: &Value) {
    line.service_event(call).await;
    let proposal = line.app_next(call["type"].as_str().unwrap()).await;
    assert_eq!(proposal["call_id"], call["call_id"]);
    assert_eq!(proposal["arguments"], call["arguments"]);
}

async fn settle(line: &mut Line, result: &Value) {
    line.app_event(json!({"kind":result["type"],"item":result["item"]}))
        .await;
    assert_eq!(line.service_next().await, *result);
}

async fn open_proposal_turn(traces: &Traces, events: &[Value]) -> Line {
    let mut line = open_tool_trace(traces).await;
    line.gate(true, None).await;
    line.input(&events[1], 0, None).await;
    line.service_next().await;
    line.gate(false, None).await;
    line.service_event(&events[2]).await;
    line.app_next("build.turn").await;
    line
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
mod debug_attribution {
    use super::*;

    enum GateClose {
        BeforeReply,
        DuringReply,
        ReopenedWithoutInput,
        ReopenedWithInput,
        Damaged,
    }

    async fn call_log(line: &mut Line, events: &[Value]) -> Vec<Value> {
        propose(line, &events[4]).await;
        settle(line, &events[5]).await;
        let directory = crate::voice::debug_log::DIRECTORY;
        let log = line.root.path().join(directory).join("voice.jsonl");
        timeout(LIMIT, async {
            loop {
                let records: Vec<Value> = fs::read_to_string(&log)
                    .unwrap_or_default()
                    .lines()
                    .filter_map(|line| serde_json::from_str(line).ok())
                    .collect();
                if let Some(result) = records
                    .iter()
                    .find(|line| line["event"] == "tool_result" && line["call"] == 1)
                {
                    let session = result["session_id"].clone();
                    return records
                        .into_iter()
                        .filter(|line| line["session_id"] == session && line["call"] == 1)
                        .collect();
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("the writer persisted the matching tool result before logging ended")
    }

    #[tokio::test]
    async fn a_closed_gate_retains_only_arguments_attributed_to_an_undamaged_request() {
        use GateClose::*;

        let traces = Traces::load();
        let events = traces.events("reverse_results");
        let sound = json!({"audio":STANDARD.encode(3000i16.to_le_bytes().repeat(BLOCK_SAMPLES))});
        let silence = json!({"audio":STANDARD.encode([0u8; BLOCK_SAMPLES * 2])});
        for case in [
            BeforeReply,
            DuringReply,
            ReopenedWithoutInput,
            ReopenedWithInput,
            Damaged,
        ] {
            let mut line = tool_trace(&traces, true).await;
            line.app_event(json!({"kind":"build.clock","id":0,"at":1000}))
                .await;
            line.gate(true, Some(1000)).await;
            let first_audio = if matches!(case, ReopenedWithInput) {
                &silence
            } else {
                &sound
            };
            line.input(first_audio, 0, Some(1040)).await;
            assert_eq!(line.service_next().await["audio"], first_audio["audio"]);
            let mut close_at = 1041;
            match case {
                DuringReply => {
                    line.service_event(&events[2]).await;
                    assert_eq!(line.app_next("build.turn").await["input_closed"], false);
                    // A consecutive block confirms the active request's input
                    // boundary. The following gap belongs to pending input.
                    line.input(&silence, BLOCK_SAMPLES as u64, Some(1080)).await;
                    assert_eq!(line.service_next().await["audio"], silence["audio"]);
                    line.input(&silence, (3 * BLOCK_SAMPLES) as u64, Some(1160))
                        .await;
                    assert_eq!(line.app_next("build.input_loss").await["at"], 1160);
                    assert_eq!(line.service_next().await["type"], "input.gap");
                    assert_eq!(line.service_next().await["audio"], silence["audio"]);
                    close_at = 1161;
                }
                ReopenedWithoutInput => {
                    line.gate(false, Some(close_at)).await;
                    line.gate(true, Some(1042)).await;
                    close_at = 1043;
                }
                ReopenedWithInput => {
                    line.gate(false, Some(close_at)).await;
                    line.gate(true, Some(1042)).await;
                    line.input(&sound, BLOCK_SAMPLES as u64, Some(1082)).await;
                    assert_eq!(line.service_next().await["audio"], sound["audio"]);
                    close_at = 1083;
                }
                Damaged => {
                    line.input(&sound, (2 * BLOCK_SAMPLES) as u64, Some(1120))
                        .await;
                    assert_eq!(line.app_next("build.input_loss").await["at"], 1120);
                    assert_eq!(line.service_next().await["type"], "input.gap");
                    assert_eq!(line.service_next().await["audio"], sound["audio"]);
                    close_at = 1121;
                }
                BeforeReply => {}
            }
            line.gate(false, Some(close_at)).await;
            if !matches!(case, DuringReply) {
                line.service_event(&events[2]).await;
                assert_eq!(line.app_next("build.turn").await["input_closed"], true);
            }
            let records = call_log(&mut line, &events).await;
            assert!(records.iter().any(|line| line["event"] == "tool_call"));
            let arguments = records
                .iter()
                .find(|line| line["event"] == "tool_arguments");
            if matches!(case, BeforeReply | DuringReply) {
                assert_eq!(
                    arguments.expect("the pre-close request kept its argument")["arguments"],
                    json!({"text":"Sample message."})
                );
            } else {
                assert!(arguments.is_none(), "unattributed input supplied arguments");
            }
            line.stop().await;
        }
    }
}

async fn proposal_fault(line: &mut Line) -> Message {
    assert_eq!(line.app_next("error").await["code"], "protocol");
    timeout(LIMIT, line.provider.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn invalid_arguments_settle_once_and_a_new_call_can_correct_them() {
    let traces = Traces::load();
    let events = traces.events("reverse_results");
    let mut line = open_proposal_turn(&traces, &events).await;

    let mut invalid = events[4].clone();
    invalid["call_id"] = json!("needs_correction");
    invalid["arguments"]["text"] = json!(true);
    line.service_event(&invalid).await;
    let message = timeout(LIMIT, line.provider.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(
        message.is_text(),
        "expected a correctable result, got {message:?}"
    );
    let result: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
    assert_eq!(result["type"], "conversation.item.create");
    assert_eq!(result["item"]["type"], "function_call_output");
    assert_eq!(result["item"]["call_id"], "needs_correction");
    let output: Value = serde_json::from_str(result["item"]["output"].as_str().unwrap()).unwrap();
    assert_eq!(output["error"], "invalid_arguments");
    assert!(output["hint"].as_str().unwrap().contains("new call ID"));

    line.service_event(&json!({"type":"response.done", "turn":1, "status":"completed"}))
        .await;
    line.service_event(&json!({"type":"response.created", "turn":2}))
        .await;
    // This also checks that the earlier call never reached the app.
    assert_eq!(line.app_next("build.turn").await["continues"], true);
    let mut corrected = events[4].clone();
    corrected["turn"] = json!(2);
    propose(&mut line, &corrected).await;
    settle(
        &mut line,
        &json!({"type":"conversation.item.create", "item":{
            "type":"function_call_output", "call_id":corrected["call_id"], "output":"{}"
        }}),
    )
    .await;

    corrected["call_id"] = invalid["call_id"].clone();
    line.service_event(&corrected).await;
    let closed = proposal_fault(&mut line).await;
    assert!(
        closed.is_close(),
        "expected a close for the reused ID, got {closed:?}"
    );
}

#[tokio::test]
async fn invalid_arguments_recovery_preserves_protocol_faults() {
    let traces = Traces::load();
    let events = traces.events("reverse_results");
    for (field, value) in [
        ("turn", json!(2)),
        ("name", json!("not_offered")),
        ("arguments", json!("{}")),
        ("arguments", json!({"text": "x".repeat(4096)})),
    ] {
        let mut line = open_proposal_turn(&traces, &events).await;
        let mut proposal = events[4].clone();
        proposal[field] = value;
        line.service_event(&proposal).await;
        let closed = proposal_fault(&mut line).await;
        assert!(matches!(closed, Message::Close(Some(frame)) if frame.code == CloseCode::Protocol));
    }
}

#[tokio::test]
async fn the_shared_stale_overflow_trace_preserves_the_new_call_and_audio() {
    let traces = Traces::load();
    let events = traces.events("round_overflow_after_continuation");
    let mut line = open_tool_trace(&traces).await;
    line.gate(true, None).await;
    line.input(&events[1], 0, None).await;
    assert_eq!(line.service_next().await, events[1]);

    line.service_event(&events[2]).await;
    assert_eq!(line.app_next("build.turn").await["turn"], 1);
    propose(&mut line, &events[3]).await;
    line.service_event(&events[4]).await;
    settle(&mut line, &events[5]).await;

    line.service_event(&events[6]).await;
    let turn = line.app_next("build.turn").await;
    assert_eq!(turn["turn"], 2);
    assert_eq!(turn["continues"], true);
    propose(&mut line, &events[7]).await;
    line.service_event(&events[8]).await;
    settle(&mut line, &events[9]).await;
    line.service_event(&events[10]).await;
    line.service_event(&events[11]).await;
    let audio = line.app_next("response.output_audio.delta").await;
    assert_eq!(audio["turn"], 2);
    assert_eq!(audio["delta"], events[10]["delta"]);
    assert!(
        timeout(SHORT, line.provider.next()).await.is_err(),
        "exactly one settlement"
    );
    line.stop().await;
}

#[tokio::test]
async fn the_shared_cut_and_withdrawal_trace_preserves_the_other_pending_call() {
    let traces = Traces::load();
    let events = traces.events("withdraw_and_cut");
    let mut line = open_tool_trace(&traces).await;
    line.gate(true, None).await;
    line.input(&events[1], 0, None).await;
    assert_eq!(line.service_next().await, events[1]);
    line.service_event(&events[2]).await;
    line.app_next("build.turn").await;
    line.service_event(&events[3]).await;
    line.app_next("response.output_audio.delta").await;
    propose(&mut line, &events[4]).await;
    propose(&mut line, &events[5]).await;
    line.service_event(&events[6]).await;

    line.app_event(json!({"kind":"playback.interrupt","turn":1,"samples":0}))
        .await;
    assert_eq!(line.service_next().await, events[7]);
    assert!(
        timeout(SHORT, line.app.next()).await.is_err(),
        "a cut alone leaves calls pending"
    );
    line.service_event(&events[8]).await;
    assert_eq!(
        line.app_next("build.call_retired").await["call_id"],
        "withdraw"
    );
    settle(&mut line, &events[9]).await;
    settle(&mut line, &events[10]).await;

    line.service_event(&events[11]).await;
    line.app_next("build.turn").await;
    line.service_event(&events[12]).await;
    let audio = line.app_next("response.output_audio.delta").await;
    assert_eq!(audio["delta"], events[12]["delta"]);
    line.service_event(&events[13]).await;
    line.stop().await;
}

#[tokio::test]
async fn a_service_approval_in_the_shared_trace_is_a_protocol_fault() {
    let traces = Traces::load();
    let mut line = open_tool_trace(&traces).await;
    let events = traces.events("forged_approval");
    line.gate(true, None).await;
    line.service_event(&events[1]).await;
    assert_eq!(line.app_next("error").await["code"], "protocol");
    let closed = timeout(LIMIT, line.provider.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(closed, Message::Close(Some(frame)) if frame.code == CloseCode::Protocol));
}

#[tokio::test]
async fn a_failed_binding_retirement_ends_a_live_preview_and_queued_proposal() {
    let traces = Traces::load();
    let mut line = open_tool_trace(&traces).await;
    let events = traces.events("reverse_results");
    let original = line.service.list("old", false).await.services[0]
        .binding
        .clone();
    line.app_event(json!({"kind":"build.clock","id":0,"at":1000}))
        .await;
    line.gate(true, Some(1000)).await;
    line.input(&events[1], 0, Some(1040)).await;
    line.service_next().await;
    line.gate(false, Some(1042)).await;
    line.service_event(&events[2]).await;
    line.app_next("build.turn").await;
    propose(&mut line, &events[3]).await;
    line.gate(true, Some(1044)).await;
    line.service_event(&events[4]).await;
    assert!(timeout(
        SHORT,
        line.app_next("response.function_call_arguments.done")
    )
    .await
    .is_err());

    let files = ["voice-bindings.json", "voice-bindings-v1.json"];
    for file in files {
        fs::set_permissions(
            line.root.path().join(file),
            fs::Permissions::from_mode(0o640),
        )
        .unwrap();
    }
    let registration = line.root.path().join("voice.d/speech.json");
    let prior = fs::read(&registration).unwrap();
    let mut replacement: Value = serde_json::from_slice(&prior).unwrap();
    replacement["adapter"] = json!("edgeinstant");
    fs::write(&registration, replacement.to_string()).unwrap();
    let faulted = line.service.list("old", false).await;
    assert!(faulted.registration_error && faulted.services.is_empty());
    assert_eq!(line.app_next("error").await["code"], "destination_changed");
    timeout(LIMIT, &mut line.task).await.unwrap().unwrap();
    let last = timeout(LIMIT, line.provider.next()).await.unwrap();
    assert!(!matches!(last, Some(Ok(Message::Text(_)))));
    assert!(!line.service.is_busy());

    fs::write(registration, prior).unwrap();
    assert!(line.service.list("old", false).await.services.is_empty());
    for file in files {
        fs::set_permissions(
            line.root.path().join(file),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
    }
    let restarted = VoiceService::load(line.root.path())
        .list("fresh", false)
        .await;
    assert_eq!(restarted.services[0].binding, original);
    let retried = line.service.list("old", false).await;
    assert!(!retried.registration_error);
    assert_ne!(retried.services[0].binding, original);
}

#[tokio::test]
async fn a_proposal_waits_for_the_next_input_and_lost_input_cannot_admit_it() {
    let traces = Traces::load();
    let mut line = open_tool_trace(&traces).await;
    let events = traces.events("reverse_results");
    line.app_event(json!({"kind":"build.clock","id":0,"at":1000}))
        .await;
    line.gate(true, Some(1000)).await;
    line.input(&events[1], 0, Some(1040)).await;
    assert_eq!(line.service_next().await, events[1]);
    line.service_event(&events[2]).await;
    let boundary = line.app_next("build.turn").await;
    assert_eq!(boundary["input_at"], 1040);
    assert_eq!(boundary["input_closed"], false);
    line.service_event(&events[4]).await;
    assert!(timeout(SHORT, line.app.next()).await.is_err());

    line.input(&events[1], 1920, Some(1120)).await;
    let loss = line.app_next("build.input_loss").await;
    assert_eq!(loss["at"], 1120);
    assert_eq!(line.service_next().await["type"], "input.gap");
    let audio = line.service_next().await;
    assert_eq!(audio["start"], events[1]["start"].as_u64().unwrap() + 960);
    let refused = line.app_next(events[4]["type"].as_str().unwrap()).await;
    assert_eq!(refused["call_id"], events[4]["call_id"]);
    assert_eq!(refused["incomplete"], true);
    line.stop().await;
}

#[tokio::test]
async fn an_unanswered_announcement_does_not_own_the_next_request() {
    let traces = Traces::load();
    let events = traces.events("reverse_results");
    let [mut offer, mut update, _echo] =
        <[Value; 3]>::try_from(traces.setup("tool_session")).unwrap();
    offer["features"] = json!(["tools", "announcements"]);
    update["features"] = offer["features"].clone();
    let mut line = Line::with_options(offer["features"].clone(), app_definitions(&update)).await;
    line.offer(&offer, &update).await;
    line.echo(update).await;
    line.app_event(json!({"kind":"build.clock","id":0,"at":1000}))
        .await;

    for turn in [1, 2] {
        line.app_event(json!({"kind":"conversation.item.create","item":{
            "type":"message","role":"user","content":[{"type":"input_text","text":"Task 1 has an update"}]
        }})).await;
        assert_eq!(line.service_next().await["type"], "announcement");
        let at = 1000 + 80 * turn;
        line.gate(true, Some(at)).await;
        let sample = if turn == 1 { 0i16 } else { 3000i16 };
        let block = json!({"audio":STANDARD.encode(sample.to_le_bytes().repeat(960))});
        line.input(&block, (turn - 1) * 960, Some(at + 40)).await;
        assert_eq!(
            line.service_next().await["type"],
            "input_audio_buffer.append"
        );
        line.gate(false, Some(at + 41)).await;
        line.service_event(&json!({"type":"response.created","turn":turn}))
            .await;
        let receipt = line.app_next("build.turn").await;
        assert_eq!(
            receipt["input_at"],
            if turn == 1 {
                Value::Null
            } else {
                json!(at + 40)
            }
        );
        let mut call = events[3].clone();
        call["turn"] = json!(turn);
        call["call_id"] = json!(format!("call_{turn}"));
        line.service_event(&call).await;
        let proposal = line.app_next(call["type"].as_str().unwrap()).await;
        assert_eq!(proposal["unprompted"].as_bool().unwrap_or(false), turn == 1);
        line.service_event(&json!({"type":"response.done","turn":turn,"status":"completed"}))
            .await;
        // A full result crosses only after done, so the next announcement
        // cannot race the preceding response's completion.
        let output = format!("\"{}\"", "a".repeat(4094));
        settle(
            &mut line,
            &json!({"type":"conversation.item.create","item":{
                "type":"function_call_output","call_id":call["call_id"],"output":output
            }}),
        )
        .await;
    }
    line.stop().await;
}

#[tokio::test]
async fn input_loss_is_pinned_to_the_request_and_its_continuation() {
    let traces = Traces::load();
    let events = traces.events("reverse_results");
    let mut line = open_tool_trace(&traces).await;
    line.app_event(json!({"kind":"build.clock","id":0,"at":1000}))
        .await;
    line.gate(true, Some(1000)).await;
    let sound = json!({"audio":STANDARD.encode(3000i16.to_le_bytes().repeat(960))});
    let silence = json!({"audio":STANDARD.encode([0u8; 1920])});
    line.input(&sound, 0, Some(1040)).await;
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.input(&sound, 1920, Some(1120)).await;
    assert_eq!(line.app_next("build.input_loss").await["at"], 1120);
    assert_eq!(line.service_next().await["type"], "input.gap");
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1121)).await;

    request_call(&mut line, &events[3], 1, false, true).await;
    request_call(&mut line, &events[3], 2, true, true).await;

    // The first sound of a fresh request can follow without a recovery pause.
    line.gate(true, Some(1122)).await;
    line.input(&sound, 2880, Some(1162)).await;
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1163)).await;
    request_call(&mut line, &events[3], 3, false, false).await;

    // Later input loss with no new captured sound must not taint turn 3.
    tokio::time::sleep(Duration::from_millis(40)).await;
    line.gate(true, Some(1164)).await;
    line.input(&silence, 4800, Some(1244)).await;
    assert_eq!(line.app_next("build.input_loss").await["at"], 1244);
    assert_eq!(line.service_next().await["type"], "input.gap");
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1245)).await;
    request_call(&mut line, &events[3], 4, true, false).await;

    // The silent press with a gap is over. The next press delivers a clean request.
    tokio::time::sleep(Duration::from_millis(40)).await;
    line.gate(true, Some(1246)).await;
    line.input(&sound, 5760, Some(1286)).await;
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1287)).await;
    request_call(&mut line, &events[3], 5, false, false).await;
    line.stop().await;
}

#[tokio::test]
async fn a_voiced_press_can_follow_discarded_damaged_input() {
    let (mut line, sound, call) = discarded_damaged_press().await;
    line.gate(true, Some(1122)).await;
    line.input(&sound, 2880, Some(1162)).await;
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1163)).await;
    request_call(&mut line, &call, 1, false, false).await;
    line.stop().await;
}

#[tokio::test]
async fn reopening_without_a_block_keeps_the_delayed_response_incomplete() {
    let (mut line, _, call) = discarded_damaged_press().await;
    line.gate(true, Some(1122)).await;
    line.gate(false, Some(1123)).await;
    request_call(&mut line, &call, 1, false, true).await;
    line.stop().await;
}

#[tokio::test]
async fn a_silent_reopen_keeps_the_delayed_response_incomplete() {
    let (mut line, _, call) = discarded_damaged_press().await;
    let silence = json!({"audio":STANDARD.encode([0u8; 1920])});
    line.gate(true, Some(1122)).await;
    line.input(&silence, 2880, Some(1162)).await;
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1163)).await;
    request_call(&mut line, &call, 1, false, true).await;
    line.stop().await;
}

#[tokio::test]
async fn a_gap_before_any_sound_on_the_new_press_stays_on_its_response() {
    let (mut line, sound, call) = discarded_damaged_press().await;
    line.gate(true, Some(1122)).await;
    line.input(&sound, 3840, Some(1202)).await;
    assert_eq!(line.app_next("build.input_loss").await["at"], 1202);
    assert_eq!(line.service_next().await["type"], "input.gap");
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1203)).await;
    request_call(&mut line, &call, 1, false, true).await;
    request_call(&mut line, &call, 2, true, true).await;
    line.stop().await;
}

async fn discarded_damaged_press() -> (Line, Value, Value) {
    let traces = Traces::load();
    let events = traces.events("reverse_results");
    let mut line = open_tool_trace(&traces).await;
    line.app_event(json!({"kind":"build.clock","id":0,"at":1000}))
        .await;
    line.gate(true, Some(1000)).await;
    let sound = json!({"audio":STANDARD.encode(3000i16.to_le_bytes().repeat(960))});
    line.input(&sound, 0, Some(1040)).await;
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.input(&sound, 1920, Some(1120)).await;
    assert_eq!(line.app_next("build.input_loss").await["at"], 1120);
    assert_eq!(line.service_next().await["type"], "input.gap");
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1121)).await;
    (line, sound, events[3].clone())
}

async fn request_call(
    line: &mut Line,
    template: &Value,
    turn: u64,
    continues: bool,
    incomplete: bool,
) {
    line.service_event(&json!({"type":"response.created","turn":turn}))
        .await;
    assert_eq!(line.app_next("build.turn").await["continues"], continues);
    let mut call = template.clone();
    call["turn"] = json!(turn);
    call["call_id"] = json!(format!("request_{turn}"));
    line.service_event(&call).await;
    let proposal = line.app_next(call["type"].as_str().unwrap()).await;
    assert_eq!(
        proposal["incomplete"].as_bool().unwrap_or(false),
        incomplete
    );
    line.service_event(&json!({"type":"response.done","turn":turn,"status":"completed"}))
        .await;
    let output = format!("\"{}\"", "a".repeat(4094));
    settle(
        line,
        &json!({"type":"conversation.item.create","item":{
            "type":"function_call_output","call_id":call["call_id"],"output":output
        }}),
    )
    .await;
}

#[tokio::test]
async fn a_stalled_offer_closes_the_provider_without_releasing_media() {
    check_setup_stall(false).await;
}

#[tokio::test]
async fn a_stalled_echo_closes_the_provider_without_releasing_media() {
    check_setup_stall(true).await;
}

async fn check_setup_stall(send_offer: bool) {
    let mut line = Line::open().await;
    if send_offer {
        let trace = Traces::load().events("setup_before_media");
        line.offer(&trace[0], &trace[1]).await;
    }
    let close = timeout(SETUP_TIMEOUT + LIMIT, line.provider.next())
        .await
        .unwrap()
        .expect("the provider receives a WebSocket Close")
        .expect("the connection stays live until the Close frame");
    assert!(
        matches!(close, Message::Close(Some(frame)) if frame.code == CloseCode::Error && frame.reason.is_empty())
    );
    let error = line.app_next("error").await;
    assert_eq!(error["code"], "provider_unavailable");
    timeout(LIMIT, line.task).await.unwrap().unwrap();
    assert!(!line.service.is_busy());
}

#[tokio::test]
async fn a_bad_echo_never_releases_held_input_or_falls_back() {
    let trace = Traces::load().events("bad_echo");
    let mut line = Line::open().await;
    line.offer(&trace[0], &trace[1]).await;
    line.service_event(&trace[2]).await;
    let error = line.app_next("error").await;
    assert_eq!(error["code"], "service_incompatible");
    let last = timeout(LIMIT, line.provider.next()).await.unwrap();
    assert!(last.is_none_or(|message| message.is_err() || message.unwrap().is_close()));
    timeout(LIMIT, line.task).await.unwrap().unwrap();
    assert!(!line.service.is_busy());
}

#[tokio::test]
async fn mute_finishes_only_the_audio_already_delivered() {
    let trace = Traces::load().events("finish_pre_mute");
    let mut line = Line::open().await;
    line.setup().await;
    line.gate(true, None).await;
    line.input(&trace[1], 0, None).await;
    assert_eq!(line.service_next().await, trace[1]);
    line.service_event(&trace[2]).await;
    line.input(&trace[3], 960, None).await;
    assert_eq!(line.service_next().await, trace[3]);
    line.gate(false, None).await;
    for event in &trace[5..=8] {
        line.service_event(event).await;
    }
    let audio = line.app_next("response.output_audio.delta").await;
    assert_eq!(audio["delta"], trace[7]["delta"]);
    assert!(
        timeout(SHORT, line.provider.next()).await.is_err(),
        "no muted samples, including synthetic silence"
    );
    line.gate(true, None).await;
    line.input(&trace[10], 1920, None).await;
    assert_eq!(line.service_next().await, trace[10]);
    line.stop().await;
}

#[tokio::test]
async fn clocked_loss_reaches_the_service_as_a_gap_before_the_next_audio() {
    let trace = Traces::load().events("discard_gap");
    let mut line = Line::open().await;
    line.setup().await;
    let at = page_clock::now_ms() as u64;
    line.app_event(json!({"kind":"build.clock","id":0,"at":at}))
        .await;
    line.gate(true, Some(at)).await;
    line.input(&trace[1], 0, Some(at + 40)).await;
    assert_eq!(line.service_next().await, trace[1]);
    line.input(&trace[5], 1920, Some(at + 120)).await;
    assert_eq!(line.service_next().await, trace[3]);
    assert_eq!(line.service_next().await, trace[5]);
    line.gate(false, Some(at + 120)).await;
    line.stop().await;
}

#[tokio::test]
async fn a_generation_change_ends_the_same_running_carrier_before_new_input() {
    let mut line = Line::open().await;
    line.setup().await;
    line.gate(true, None).await;
    fs::remove_file(line.root.path().join("voice.d/speech.json")).unwrap();
    line.service.refresh().await;
    assert_eq!(line.app_next("error").await["code"], "service_gone");
    timeout(LIMIT, line.task).await.unwrap().unwrap();
    assert!(!line.service.is_busy());
}

#[tokio::test]
async fn exact_prefix_on_provider_stop_then_local_cut_after_done() {
    let trace = Traces::load().events("cut_during_and_after");
    let mut line = Line::open().await;
    line.setup().await;
    line.gate(true, None).await;
    line.input(&trace[1], 0, None).await;
    assert_eq!(line.service_next().await, trace[1]);
    for event in &trace[2..=4] {
        line.service_event(event).await;
    }
    for _ in 0..2 {
        line.app_next("response.output_audio.delta").await;
    }
    line.service_event(&trace[5]).await;
    assert_eq!(
        line.app_next("output_audio_buffer.cleared").await["turn"],
        1
    );
    // A local cut crossing the service's stop must still answer the exact request once.
    line.app_event(json!({"kind":"playback.interrupt","turn":1,"samples":960}))
        .await;
    line.app_event(json!({"kind":"playback.cut_ack","turn":1,"samples":960}))
        .await;
    assert_eq!(line.service_next().await, trace[6]);
    line.service_event(&trace[7]).await;
    line.input(&trace[8], 960, None).await;
    assert_eq!(line.service_next().await, trace[8]);
    for event in &trace[9..=11] {
        line.service_event(event).await;
    }
    assert_eq!(
        line.app_next("response.output_audio.delta").await["turn"],
        2
    );
    line.app_event(json!({"kind":"playback.interrupt","turn":2,"samples":0}))
        .await;
    assert_eq!(line.service_next().await, trace[12]);
    line.input(&trace[13], 1920, None).await;
    assert_eq!(line.service_next().await, trace[13]);
    for event in &trace[14..=16] {
        line.service_event(event).await;
    }
    let third = line.app_next("response.output_audio.delta").await;
    assert_eq!(
        (third["turn"].as_u64(), third["start"].as_u64()),
        (Some(3), Some(0))
    );
    line.stop().await;
}

#[tokio::test]
async fn cut_drains_late_delta_and_one_terminal_marker() {
    let trace = Traces::load().events("cut_race");
    let mut line = Line::open().await;
    line.setup().await;
    line.gate(true, None).await;
    line.input(&trace[1], 0, None).await;
    assert_eq!(line.service_next().await, trace[1]);
    for event in &trace[2..=3] {
        line.service_event(event).await;
    }
    line.app_next("response.output_audio.delta").await;
    line.app_event(json!({"kind":"playback.interrupt","turn":1,"samples":960}))
        .await;
    assert_eq!(line.service_next().await, trace[4]);
    for event in &trace[5..] {
        line.service_event(event).await;
    }
    assert!(
        timeout(SHORT, line.app.next()).await.is_err(),
        "retired audio stayed in the provider leg"
    );
    line.stop().await;
}

#[tokio::test]
async fn hold_keeps_receiving_input_and_release_retires_crossed_rounds() {
    let trace = Traces::load().events("hold_and_cancel");
    let mut line = Line::open().await;
    line.setup().await;
    line.gate(true, None).await;
    line.input(&trace[1], 0, None).await;
    assert_eq!(line.service_next().await, trace[1]);
    for event in &trace[2..=3] {
        line.service_event(event).await;
    }
    line.app_next("response.output_audio.delta").await;
    line.app_event(json!({"kind":"build.hold","held":true,"turn":1,"samples":0,"generation":1}))
        .await;
    assert_eq!(line.service_next().await, trace[5]);
    assert_eq!(line.service_next().await, trace[6]);
    line.service_event(&trace[8]).await;
    line.input(&trace[9], 960, None).await;
    assert_eq!(line.service_next().await, trace[9]);
    line.app_event(json!({"kind":"build.hold","held":false,"turn":0,"samples":0,"generation":2}))
        .await;
    assert_eq!(line.service_next().await, trace[10]);
    assert_eq!(line.app_next("build.resumed").await["turn"], 1);
    line.service_event(&trace[12]).await;
    assert_eq!(line.service_next().await, trace[15]);
    line.service_event(&json!({"type":"response.done","turn":2,"status":"cancelled"}))
        .await;
    line.input(&trace[11], 1920, None).await;
    assert_eq!(line.service_next().await, trace[11]);
    for event in &trace[18..=20] {
        line.service_event(event).await;
    }
    let audio = line.app_next("response.output_audio.delta").await;
    assert_eq!(audio["turn"], 3);
    assert_eq!(audio["start"], 0);
    line.stop().await;
}

#[test]
fn all_orderings_of_cut_and_queued_audio_preserve_the_next_turn() {
    let trace = Traces::load().events("cut_race");
    let enqueue = |speech: &mut Speech, event: &Value, turn: u64| {
        let start = event["start"].as_u64().unwrap();
        let pcm = STANDARD.decode(event["delta"].as_str().unwrap()).unwrap();
        speech.enqueue(turn, start, &pcm);
    };
    let old_audio = &trace[5..=7];
    for cut_at in 0..=old_audio.len() {
        // The cut races with old chunks and with the next turn's first delta.
        for new_before_cut in [false, true] {
            let mut queued = Speech::new(0);
            enqueue(&mut queued, &trace[3], 1);
            let initial = queued.app.output.take().unwrap().1;
            queued.app.output.sent(initial);
            for event in &old_audio[..cut_at] {
                enqueue(&mut queued, event, 1);
            }
            if new_before_cut {
                enqueue(&mut queued, &trace[3], 2);
            }
            queued.retire(1).unwrap();
            for event in &old_audio[cut_at..] {
                enqueue(&mut queued, event, 1);
            }
            if !new_before_cut {
                enqueue(&mut queued, &trace[3], 2);
            }
            let (_, fresh) = queued.app.output.take().unwrap();
            assert_eq!((fresh.turn, fresh.start), (2, 0));
            assert!(queued.app.output.take().is_none());
            let mut next_session = Speech::new(0);
            enqueue(&mut next_session, &trace[3], 1);
            assert_eq!(next_session.app.output.take().unwrap().1.turn, 1);
        }
    }
}

#[tokio::test]
async fn delayed_capture_from_before_reopening_cannot_become_fresh_audio() {
    let trace = Traces::load().events("finish_pre_mute");
    let mut line = Line::open().await;
    line.setup().await;
    let at = page_clock::now_ms() as u64;
    line.app_event(json!({"kind":"build.clock","id":0,"at":at}))
        .await;
    line.gate(false, Some(at)).await;
    line.gate(true, Some(at + 120)).await;
    line.input(&trace[3], 0, Some(at + 80)).await;
    assert_eq!(
        line.service_next().await,
        json!({"type":"input.gap", "at":0})
    );
    line.input(&trace[3], 960, Some(at + 120)).await;
    line.input(&trace[1], 1920, Some(at + 160)).await;
    assert_eq!(line.service_next().await, trace[1]);
    line.stop().await;
}

#[tokio::test]
async fn a_late_stop_can_cut_an_older_turn_without_cutting_the_current_turn() {
    let trace = Traces::load().events("cut_during_and_after");
    let mut line = Line::open().await;
    line.setup().await;
    line.gate(true, None).await;
    line.input(&trace[1], 0, None).await;
    assert_eq!(line.service_next().await, trace[1]);
    for event in &trace[2..=4] {
        line.service_event(event).await;
    }
    line.service_event(&json!({"type":"response.done","turn":1,"status":"completed"}))
        .await;
    for _ in 0..2 {
        line.app_next("response.output_audio.delta").await;
    }
    line.input(&trace[8], 960, None).await;
    assert_eq!(line.service_next().await, trace[8]);
    for event in &trace[9..=10] {
        line.service_event(event).await;
    }
    assert_eq!(
        line.app_next("response.output_audio.delta").await["turn"],
        2
    );
    line.service_event(&trace[5]).await;
    line.service_event(&trace[5]).await;
    assert_eq!(
        line.app_next("output_audio_buffer.cleared").await["turn"],
        1
    );
    line.app_event(json!({"kind":"playback.cut_ack","turn":1,"samples":960}))
        .await;
    assert_eq!(line.service_next().await, trace[6]);
    let mut next = trace[10].clone();
    next["start"] = json!(960);
    line.service_event(&next).await;
    line.service_event(&trace[11]).await;
    let delta = line.app_next("response.output_audio.delta").await;
    assert_eq!(
        (delta["turn"].as_u64(), delta["start"].as_u64()),
        (Some(2), Some(960))
    );
    assert!(timeout(SHORT, line.provider.next()).await.is_err());
    line.stop().await;
}

#[tokio::test]
async fn a_dropped_announcement_preserves_a_gap_in_pending_input() {
    let (mut line, sound, call) = announcement_with_pending_loss().await;
    line.input(&sound, 2880, Some(1160)).await;
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.gate(false, Some(1161)).await;
    request_call(&mut line, &call, 1, false, true).await;
    line.stop().await;
}

#[tokio::test]
async fn an_announcement_only_turn_is_unprompted_with_loss_in_a_separate_request() {
    let (mut line, _, call) = announcement_with_pending_loss().await;
    line.gate(false, Some(1121)).await;
    line.service_event(&json!({"type":"response.created","turn":1}))
        .await;
    assert!(line.app_next("build.turn").await["input_at"].is_null());
    line.service_event(&call).await;
    let proposal = line.app_next(call["type"].as_str().unwrap()).await;
    assert_eq!(proposal["unprompted"], true);
    assert_ne!(proposal["incomplete"], true);
    line.stop().await;
}

async fn announcement_with_pending_loss() -> (Line, Value, Value) {
    let traces = Traces::load();
    let events = traces.events("reverse_results");
    let mut line = open_update_trace(&traces).await;
    line.app_event(json!({"kind":"build.clock","id":0,"at":1000}))
        .await;
    line.gate(true, Some(1000)).await;
    let sound = json!({"audio":STANDARD.encode(3000i16.to_le_bytes().repeat(960))});
    line.input(&sound, 0, Some(1040)).await;
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );
    line.input(&sound, 1920, Some(1120)).await;
    assert_eq!(line.app_next("build.input_loss").await["at"], 1120);
    assert_eq!(line.service_next().await["type"], "input.gap");
    assert_eq!(
        line.service_next().await["type"],
        "input_audio_buffer.append"
    );

    send_update(&mut line).await;
    (line, sound, events[3].clone())
}

async fn open_update_trace(traces: &Traces) -> Line {
    let [mut offer, mut update, _echo] =
        <[Value; 3]>::try_from(traces.setup("tool_session")).unwrap();
    offer["features"] = json!(["tools", "announcements"]);
    update["features"] = offer["features"].clone();
    let mut line = Line::with_options(offer["features"].clone(), app_definitions(&update)).await;
    line.offer(&offer, &update).await;
    line.echo(update).await;
    line
}

async fn send_update(line: &mut Line) {
    let announcement = serde_json::from_str(
        r#"{
            "kind": "conversation.item.create",
            "item": {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "Task 1 has an update"}]
            }
        }"#,
    )
    .unwrap();
    line.app_event(announcement).await;
    assert_eq!(line.service_next().await["type"], "announcement");
}
