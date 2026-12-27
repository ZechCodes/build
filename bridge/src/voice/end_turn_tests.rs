//! Ending a turn whose calls should not go on (#1968).

use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncWriteExt, DuplexStream},
    net::TcpStream,
    sync::mpsc,
    task::JoinHandle,
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

use super::edgeinstant::tests::{
    begin_synthetic_call, finish_synthetic_reply, send_synthetic_call, synthetic_provider_with,
};
use super::{wire::BLOCK_BYTES, ToolDefinitions, VoiceService};

const DEADLINE: Duration = Duration::from_secs(5);

/// One voice session: the app's end of it, and the model's.
pub(super) struct Session {
    app: WebSocketStream<DuplexStream>,
    pub(super) model: WebSocketStream<TcpStream>,
    bridge: JoinHandle<()>,
    ready: Value,
    seq: u64,
}

impl Session {
    pub(super) async fn open(tools: Value) -> Self {
        let mut session = Self::connect(tools).await;
        session.send(json!({"kind":"build.notices"})).await;
        session
    }

    /// A session whose page has said nothing yet. An earlier page never says that
    /// it takes notices.
    pub(super) async fn connect(tools: Value) -> Self {
        Self::connect_to(tools, Value::Null).await
    }

    /// A session with a model that says at the start what it does itself.
    pub(super) async fn connect_to(tools: Value, abilities: Value) -> Self {
        let tools: ToolDefinitions = serde_json::from_value(tools).unwrap();
        let (port, model) = synthetic_provider_with(&tools, abilities).await;
        let (bridge, app) = tokio::io::duplex(32 * 1024);
        let service = VoiceService::for_test(port);
        let bridge = tokio::spawn(async move {
            let permit = service.reserve().unwrap();
            let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
            service.run(&mut socket, permit, tools, || true).await;
        });
        let mut app = WebSocketStream::from_raw_socket(app, Role::Client, None).await;
        let ready = app.next().await.unwrap().unwrap().into_data();
        Self {
            app,
            model: model.await.unwrap(),
            bridge,
            ready: serde_json::from_slice(&ready).unwrap(),
            seq: 0,
        }
    }

    pub(super) async fn send(&mut self, mut frame: Value) {
        frame["v"] = json!(1);
        frame["stream"] = self.ready["stream"].clone();
        frame["seq"] = json!(self.seq);
        self.seq += 1;
        let frame = Message::Binary(serde_json::to_vec(&frame).unwrap());
        self.app.send(frame).await.unwrap();
    }

    async fn say(&mut self, text: &str) {
        self.send(json!({"kind":"conversation.item.create", "item":{
            "type":"message", "role":"user", "content":[{"type":"input_text", "text":text}]}}))
            .await;
    }

    pub(super) async fn answer(&mut self, call: &str) {
        self.send(json!({"kind":"conversation.item.create", "item":{
            "type":"function_call_output", "call_id":call, "output":"{}"}}))
            .await;
    }

    pub(super) async fn end_turn(&mut self, call: &str) {
        self.send(json!({"kind":"build.end_turn", "call_id":call}))
            .await;
    }

    pub(super) async fn speak(&mut self, marker: u8, start: usize) {
        let audio = STANDARD.encode([marker; BLOCK_BYTES]);
        self.send(json!({"kind":"input_audio_buffer.append", "start":start, "audio":audio}))
            .await;
    }

    /// The next message for the app.
    pub(super) async fn heard(&mut self) -> Value {
        loop {
            let frame = self.app.next().await.unwrap().unwrap();
            if let Message::Binary(frame) = frame {
                return serde_json::from_slice(&frame).unwrap();
            }
        }
    }

    /// The next event for the model.
    pub(super) async fn told(&mut self) -> Value {
        let event = self.model.next().await.unwrap().unwrap();
        serde_json::from_str(event.to_text().unwrap()).unwrap()
    }

    pub(super) async fn call(&mut self, turn: u64) {
        send_synthetic_call(&mut self.model, turn, "find_tasks", &json!({"query":"x"})).await;
        self.hear_call(turn).await;
    }

    pub(super) async fn hear_call(&mut self, turn: u64) {
        let call = self.heard().await;
        assert_eq!(call["kind"], "response.function_call_arguments.done");
        assert_eq!(call["call_id"], format!("call_{turn}"));
    }

    pub(super) async fn program_dies(&mut self) {
        self.model.get_mut().shutdown().await.unwrap();
    }

    /// The bridge ends the session of its own accord.
    pub(super) async fn ends(self) {
        self.bridge.await.unwrap();
    }

    /// The page goes away, and with it the program's connection.
    pub(super) async fn page_goes(self) {
        let mut model = self.model;
        drop(self.app);
        self.bridge.await.unwrap();
        while let Some(Ok(_)) = model.next().await {}
    }

    pub(super) async fn close(self) {
        drop(self.app);
        self.bridge.await.unwrap();
    }
}

pub(super) fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/api/voice/tools.json")).unwrap()
}

fn cut(turn: u64) -> Value {
    json!({"type":"conversation.item.truncate", "item_id":format!("item_{turn}"),
        "content_index":0, "audio_end_ms":0})
}

pub(super) fn retired(frame: &Value, call: &str) -> bool {
    frame["kind"] == "build.call_retired" && frame["call_id"] == call
}

#[tokio::test]
async fn a_silent_turn_ends_and_the_session_takes_the_next_request() {
    timeout(DEADLINE, async {
        let fixture = fixture();
        let mut session = Session::open(fixture["definitions"].clone()).await;
        session.call(1).await;
        session.send(fixture["end_turn"].clone()).await;
        assert!(retired(&session.heard().await, "call_1"));
        assert_eq!(session.told().await, cut(1));

        // An answer that comes late, or the same end again, changes nothing.
        session.answer("call_1").await;
        session.end_turn("call_1").await;
        session.end_turn("call_9").await;
        session.speak(91, 0).await;
        assert_eq!(session.told().await["type"], "input_audio_buffer.append");

        session.call(2).await;
        session.answer("call_2").await;
        let answer = session.told().await;
        assert_eq!(answer["item"]["call_id"], "call_2");
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn a_line_can_be_spoken_as_soon_as_the_turn_has_ended() {
    timeout(DEADLINE, async {
        let mut session = Session::open(fixture()["definitions"].clone()).await;
        let query = json!({"query":"x"});
        begin_synthetic_call(&mut session.model, 1, "find_tasks", &query).await;
        session.hear_call(1).await;

        // The reply is still open, so nothing is said over it.
        session.say("Too early").await;
        session.end_turn("call_1").await;
        session.say("Voice stopped.").await;
        assert_eq!(session.told().await, cut(1));
        let line = session.told().await;
        assert_eq!(line["item"]["content"][0]["text"], "Voice stopped.");
        assert_eq!(session.told().await["type"], "response.create");
        assert!(retired(&session.heard().await, "call_1"));

        // What the ended turn still had to say or do is not passed on.
        finish_synthetic_reply(&mut session.model, 1).await;
        send_synthetic_call(&mut session.model, 2, "find_tasks", &query).await;
        let call = session.heard().await;
        assert_eq!(
            (&call["call_id"], &call["unprompted"]),
            (&json!("call_2"), &json!(true))
        );
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn ending_a_turn_needs_a_call_id() {
    for call in [
        json!(""),
        json!("two words"),
        json!("a".repeat(65)),
        json!(1),
    ] {
        timeout(DEADLINE, async {
            let mut session = Session::open(fixture()["definitions"].clone()).await;
            session
                .send(json!({"kind":"build.end_turn", "call_id":call}))
                .await;
            assert_eq!(session.heard().await["code"], "protocol");
            session.close().await;
        })
        .await
        .unwrap();
    }
}

pub(super) fn print(line: &Value) {
    println!("{line}");
}

/// The JSON lines on stdin, until it closes.
fn read_lines() -> mpsc::UnboundedReceiver<Value> {
    let (sender, lines) = mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let line = serde_json::from_str(&line.unwrap()).unwrap();
            if sender.send(line).is_err() {
                break;
            }
        }
    });
    lines
}

pub(super) async fn user_speaks(socket: &mut WebSocketStream<TcpStream>) {
    for kind in ["speech_started", "speech_stopped"] {
        let event = json!({"type":format!("input_audio_buffer.{kind}")});
        socket.send(Message::Text(event.to_string())).await.unwrap();
    }
}

/// A stand-in for the model, driven by an app test over this adapter.
pub(super) trait ProbedModel {
    /// The user asks it for something.
    async fn asked(&mut self, request: &Value, socket: &mut WebSocketStream<TcpStream>);
    /// The bridge sends it an event.
    async fn told(&mut self, event: Value, socket: &mut WebSocketStream<TcpStream>);
}

/// Runs the app's side of a session over JSON lines on stdin and stdout.
pub(super) async fn run_wire_probe(mut model: impl ProbedModel) {
    let mut lines = read_lines();
    let mut session = Session::connect(lines.recv().await.unwrap()).await;
    print(&json!({"frame":session.ready}));
    loop {
        tokio::select! {
            line = lines.recv() => {
                let Some(line) = line else { break };
                if line["frame"].is_object() {
                    let frame = Message::Binary(line["frame"].to_string().into_bytes());
                    session.app.send(frame).await.unwrap();
                } else {
                    model.asked(&line["ask"], &mut session.model).await;
                }
            }
            frame = session.app.next() => match frame {
                Some(Ok(Message::Binary(frame))) => {
                    print(&json!({"frame":serde_json::from_slice::<Value>(&frame).unwrap()}));
                }
                // Reading a ping answers it.
                Some(Ok(Message::Ping(_))) => {}
                _ => break,
            },
            event = session.model.next() => {
                let Some(Ok(Message::Text(event))) = event else { break };
                model.told(serde_json::from_str(&event).unwrap(), &mut session.model).await;
            }
        }
    }
    session.close().await;
}

/// A model that goes on making calls for as long as it gets answers. It says
/// what it was told, so a test can see where it stopped.
#[derive(Default)]
struct LoopingModel {
    turn: u64,
    name: String,
    /// Each call takes the next of these arguments, and then the first again.
    arguments: Vec<Value>,
    made: usize,
}

impl LoopingModel {
    async fn call(&mut self, socket: &mut WebSocketStream<TcpStream>) {
        // Within the rates the bridge allows a model and an app.
        sleep(Duration::from_millis(60)).await;
        let arguments = &self.arguments[self.made % self.arguments.len()];
        self.turn += 1;
        self.made += 1;
        send_synthetic_call(socket, self.turn, &self.name, arguments).await;
    }
}

impl ProbedModel for LoopingModel {
    async fn asked(&mut self, request: &Value, socket: &mut WebSocketStream<TcpStream>) {
        self.name = request["name"].as_str().unwrap().into();
        self.arguments = request["arguments"].as_array().unwrap().clone();
        self.made = 0;
        user_speaks(socket).await;
        self.call(socket).await;
    }

    async fn told(&mut self, event: Value, socket: &mut WebSocketStream<TcpStream>) {
        match event["type"].as_str().unwrap() {
            "input_audio_buffer.append" => return,
            "conversation.item.truncate" => {
                let turn = self.turn;
                assert_eq!(event["item_id"], format!("item_{turn}"));
                let ended = json!({"type":"edgeinstant.function_calls.cancelled", "turn":turn,
                    "response_id":format!("resp_{turn}"), "call_ids":[format!("call_{turn}")], "reason":"requested"});
                socket.send(Message::Text(ended.to_string())).await.unwrap();
            }
            "conversation.item.create" if event["item"]["type"] == "function_call_output" => {
                self.call(socket).await;
            }
            // Speaking a line is no reason for this model to stop.
            "response.create" => self.call(socket).await,
            _ => {}
        }
        print(&json!({"model":event}));
    }
}

/// Lets `spa/test/voiceRequestLimitsWire.test.js` run the app against a model
/// that never stops. It does nothing unless that test asks for it.
#[tokio::test]
async fn looping_model_wire_probe() {
    if std::env::var_os("BUILD_VOICE_LOOPING_MODEL").is_some() {
        run_wire_probe(LoopingModel::default()).await;
    }
}
