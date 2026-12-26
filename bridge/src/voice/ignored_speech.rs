//! The bridge against a stand-in for the model's server that ignores speech and
//! drops one `response.create` for each reply that called functions, as the
//! real one does.

use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::{
    io::DuplexStream,
    net::TcpStream,
    time::{timeout, Instant},
};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

use super::edgeinstant::tests::{
    begin_assistant, send, send_synthetic_call, synthetic_provider_offered,
};
use super::{
    page_clock::now_ms, stalls::in_own_time, wire::BLOCK_BYTES, ToolDefinitions, VoiceService,
    BLOCK_SAMPLES,
};

const SPOKEN: &str = "speech_started speech_stopped ignore";
const NOISE: &str = "ignore";
/// Speech over a function or a reply is judged first, and reported afterwards.
/// If it is over by then, the report has no start and its end is never reported.
const OVER_A_FUNCTION: &str = "yield speech_started@0";
const WORD_OVER_A_REPLY: &str = "yield speech_started speech_stopped speech_started@0";
/// The length of the frames that the server hears.
const FRAME_MS: u64 = 160;

/// Both ends of one voice session, with the bridge between them.
pub(super) struct Session {
    pub(super) page: WebSocketStream<DuplexStream>,
    pub(super) model: WebSocketStream<TcpStream>,
    stream: Value,
    sent: u64,
    opened: Instant,
    blocks: u64,
    left_out: u64,
    /// Whether the page says when its sound was recorded.
    has_clock: bool,
    microphone_is_open: bool,
    turn: u64,
    dropped_requests: u64,
    waiting: bool,
    replying: bool,
}

impl Session {
    pub(super) async fn open() -> Self {
        let mut session = Self::open_earlier_page().await;
        session.has_clock = true;
        session.gives_its_time(0).await;
        session.tell(json!({"kind":"build.notices"})).await;
        session.opens_microphone(true).await;
        session
    }

    async fn gives_its_time(&mut self, id: u64) {
        self.tell(json!({"kind":"build.clock", "id":id, "at":now_ms()}))
            .await;
    }

    /// A page from before there were notices ends voice on a frame it doesn't know.
    pub(super) async fn open_earlier_page() -> Self {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../fixtures/api/voice/tools.json")).unwrap();
        let tools: ToolDefinitions =
            serde_json::from_value(fixture["definitions"].clone()).unwrap();
        let (port, model) = synthetic_provider_offered(&tools).await;
        let (bridge, page) = tokio::io::duplex(64 * 1024);
        tokio::spawn(async move {
            let service = VoiceService::for_test(port);
            let permit = service.reserve().unwrap();
            let mut socket = WebSocketStream::from_raw_socket(bridge, Role::Server, None).await;
            service.run(&mut socket, permit, tools, || true).await;
        });
        let mut page = WebSocketStream::from_raw_socket(page, Role::Client, None).await;
        let model = model.await.unwrap();
        let ready = page.next().await.unwrap().unwrap();
        let ready: Value = serde_json::from_slice(&ready.into_data()).unwrap();
        Self {
            page,
            model,
            stream: ready["stream"].clone(),
            sent: 0,
            opened: Instant::now(),
            blocks: 0,
            left_out: 0,
            has_clock: false,
            microphone_is_open: false,
            turn: 0,
            dropped_requests: 0,
            waiting: false,
            replying: false,
        }
    }

    pub(super) async fn opens_microphone(&mut self, open: bool) {
        self.microphone_is_open = open;
        self.tell_from(json!({"kind":"build.input_gate", "open":open}), 0)
            .await;
    }

    /// Tell the bridge what happened this many milliseconds ago.
    async fn tell_from(&mut self, mut frame: Value, ago: i64) {
        if self.has_clock {
            frame["at"] = json!(now_ms() - ago);
        }
        self.tell(frame).await;
    }

    pub(super) async fn tell(&mut self, mut frame: Value) {
        frame["v"] = json!(1);
        frame["stream"] = self.stream.clone();
        frame["seq"] = json!(self.sent);
        self.sent += 1;
        let frame = Message::Binary(serde_json::to_vec(&frame).unwrap());
        self.page.send(frame).await.unwrap();
    }

    pub(super) async fn answer(&mut self, id: u64) {
        self.tell(json!({"kind":"build.answer", "id":id})).await;
    }

    async fn hold(&mut self, held: bool, generation: u64) {
        self.tell(json!({
            "kind":"build.hold", "held":held, "turn":0, "samples":0, "generation":generation
        }))
        .await;
    }

    pub(super) async fn announce(&mut self, text: &str) {
        self.tell(json!({"kind":"conversation.item.create", "item":{
            "type":"message", "role":"user", "content":[{"type":"input_text", "text":text}]
        }}))
        .await;
    }

    pub(super) async fn result(&mut self) {
        self.tell(json!({"kind":"conversation.item.create", "item":{
            "type":"function_call_output", "call_id":format!("call_{}", self.turn), "output":"{}"
        }}))
        .await;
    }

    /// The next frame that the page is sent, but for the ones that ask its time.
    pub(super) async fn next_frame(&mut self) -> Value {
        loop {
            let message = self.page.next().await.expect("the session ended").unwrap();
            let Message::Binary(frame) = message else {
                continue;
            };
            let frame: Value = serde_json::from_slice(&frame).unwrap();
            if frame["kind"] != "build.clock" {
                return frame;
            }
            self.gives_its_time(frame["id"].as_u64().unwrap()).await;
        }
    }

    /// Why voice ended.
    pub(super) async fn ending(&mut self) -> Value {
        loop {
            let mut frame = self.next_frame().await;
            if frame["kind"] == "error" {
                return frame["code"].take();
            }
        }
    }

    /// The next frame of this kind that the page is sent.
    pub(super) async fn shown(&mut self, kind: &str) -> Value {
        loop {
            let frame = self.next_frame().await;
            assert_ne!(frame["kind"], "error", "{frame}");
            if frame["kind"] == kind {
                return frame;
            }
        }
    }

    /// What the page is told the model passed over: its number, and whether
    /// speech was reported.
    async fn ignored(&mut self) -> (u64, bool) {
        let frame = self.shown("build.speech_ignored").await;
        (
            frame["id"].as_u64().unwrap(),
            frame["spoken"].as_bool().unwrap(),
        )
    }

    /// The server names the frame that each event is about. It is the latest
    /// unless the event names one, as in `speech_started@2`.
    pub(super) async fn hears(&mut self, events: &str) {
        let latest = self.opened.elapsed().as_millis() as u64 / FRAME_MS + 1;
        for event in events.split(' ') {
            let (event, frame) = event
                .split_once('@')
                .map_or((event, latest), |(event, at)| (event, at.parse().unwrap()));
            let event = match event {
                "speech_started" => json!({
                    "type":"input_audio_buffer.speech_started", "audio_start_ms":frame * FRAME_MS,
                }),
                "speech_stopped" => json!({
                    "type":"input_audio_buffer.speech_stopped", "audio_end_ms":frame * FRAME_MS,
                }),
                action => json!({
                    "type":"edgeinstant.decision", "frame":frame, "action":action,
                    "playback":self.waiting || self.replying, "waiting":self.waiting,
                    "probabilities":[0.2, 0.1, 0.7],
                }),
            };
            send(&mut self.model, event).await;
        }
    }

    /// The server is asked for a reply while it gives another.
    async fn is_busy(&mut self) {
        let busy = json!({"type":"error", "error":{"type":"invalid_request_error",
            "code":"conversation_already_has_active_response", "message":"busy"}});
        send(&mut self.model, busy).await;
    }

    pub(super) async fn ignores(&mut self, events: &str) -> u64 {
        self.hears(events).await;
        self.ignored().await.0
    }

    async fn calls_a_function(&mut self) {
        self.calls_a_function_and_shows().await;
    }

    pub(super) async fn calls_a_function_and_shows(&mut self) -> Value {
        self.model_calls_a_function().await;
        self.gets_the_call().await
    }

    /// While the page listens, its next sound decides what becomes of a call.
    async fn gets_the_call(&mut self) -> Value {
        if !(self.has_clock && self.microphone_is_open) {
            return self.shown_call().await;
        }
        loop {
            self.sends_a_block(1, 0).await;
            let block = Duration::from_millis(40);
            if let Ok(call) = timeout(block, self.shown_call()).await {
                return call;
            }
        }
    }

    pub(super) async fn model_calls_a_function(&mut self) {
        self.turn += 1;
        let arguments = json!({"query":"Layout"});
        send_synthetic_call(&mut self.model, self.turn, "find_tasks", &arguments).await;
        self.dropped_requests += 1;
        self.waiting = true;
        self.replying = false;
    }

    pub(super) async fn shown_call(&mut self) -> Value {
        self.shown("response.function_call_arguments.done").await
    }

    /// A reply that says something before it calls a function. Its sound can
    /// still be playing when it ends.
    async fn speaks_and_calls(&mut self) {
        self.begins().await;
        let (turn, reply, call) = (
            self.turn,
            format!("resp_{}", self.turn),
            format!("call_{}", self.turn),
        );
        for event in [
            json!({"type":"response.output_audio.delta", "turn":turn, "response_id":reply,
                "item_id":format!("item_{turn}"), "output_index":0, "content_index":0, "rate":24000,
                "sample_start":0, "sample_end":1920, "delta":STANDARD.encode([17; 3840])}),
            json!({"type":"response.output_item.added", "turn":turn, "response_id":reply, "output_index":1,
                "item":{"type":"function_call", "id":"call_item", "name":"find_tasks", "call_id":call}}),
            json!({"type":"response.function_call_arguments.done", "turn":turn, "response_id":reply,
                "output_index":1, "item_id":"call_item", "name":"find_tasks", "call_id":call,
                "arguments":"{\"query\":\"Layout\"}"}),
        ] {
            send(&mut self.model, event).await;
        }
        self.ends("completed").await;
        self.dropped_requests += 1;
        self.waiting = true;
        self.shown("response.output_audio.delta").await;
        self.gets_the_call().await;
    }

    /// The model calls a function in the reply it was last asked for. Returns
    /// whether the page is told that nobody asked for it.
    async fn calls_unprompted(&mut self) -> bool {
        self.calls_a_function_and_shows().await.get("unprompted") == Some(&json!(true))
    }

    pub(super) async fn begins(&mut self) {
        self.turn += 1;
        self.waiting = false;
        self.replying = true;
        begin_assistant(&mut self.model, self.turn).await;
    }

    pub(super) async fn ends(&mut self, status: &str) {
        self.replying = false;
        let done = json!({"type":"response.done", "turn":self.turn,
            "response":{"id":format!("resp_{}", self.turn), "status":status}});
        send(&mut self.model, done).await;
    }

    pub(super) async fn drops_the_calls(&mut self) {
        self.cancels_the_calls("yield").await;
    }

    async fn cancels_the_calls(&mut self, reason: &str) {
        self.waiting = false;
        self.dropped_requests -= 1;
        let cancelled = json!({"type":"edgeinstant.function_calls.cancelled", "turn":self.turn,
            "response_id":format!("resp_{}", self.turn), "reason":reason,
            "call_ids":[format!("call_{}", self.turn)]});
        send(&mut self.model, cancelled).await;
    }

    async fn finds_the_results_too_long(&mut self) {
        assert_eq!(self.answers().await, 0, "the results are unanswered");
        self.cancels_the_calls("tool_result_too_large").await;
        let error = json!({"type":"error", "error":{"type":"invalid_request_error",
            "code":"invalid_input", "message":"Synthetic"}});
        send(&mut self.model, error).await;
        self.shown("build.results_too_long").await;
    }

    /// Requests the model would act on, out of everything it has been sent.
    pub(super) async fn answers(&mut self) -> usize {
        // The bridge has read everything before this, and has asked by the
        // time it reads the second.
        self.speak(90).await;
        self.speak(91).await;
        let last = STANDARD.encode([91; BLOCK_BYTES]);
        let mut answers = 0;
        loop {
            let message = self.model.next().await.unwrap().unwrap();
            let event: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            match event["type"].as_str().unwrap() {
                "input_audio_buffer.append" if event["audio"] == last => return answers,
                "response.create" if self.dropped_requests > 0 => self.dropped_requests -= 1,
                "response.create" => {
                    assert!(!self.replying && !self.waiting, "asked during a reply");
                    answers += 1;
                }
                "conversation.item.create" if event["item"]["type"] == "message" => {
                    self.dropped_requests = 0;
                }
                "response.cancel" => self.drops_the_calls().await,
                _ => {}
            }
        }
    }

    /// Speech in frame 1 is over by the end of this.
    async fn speaks_a_while(&mut self) {
        for _ in 0..12 {
            self.speak(1).await;
        }
    }

    async fn mutes_and_unmutes(&mut self) {
        self.opens_microphone(false).await;
        self.opens_microphone(true).await;
        assert_eq!(self.answers().await, 0);
    }

    pub(super) async fn speak(&mut self, mark: u8) {
        self.sends_a_block(mark, 0).await;
        // More than the bridge forwards at once is thrown away.
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    /// A block of sound that was recorded this many milliseconds ago.
    pub(super) async fn sends_a_block(&mut self, mark: u8, age: i64) {
        let block = json!({
            "kind":"input_audio_buffer.append", "start":self.blocks * BLOCK_SAMPLES as u64,
            "audio":STANDARD.encode([mark; BLOCK_BYTES]),
        });
        self.tell_from(block, age).await;
        self.blocks += 1;
    }

    pub(super) fn leaves_out(&mut self, blocks: u64) {
        self.blocks += blocks;
        self.left_out += blocks;
    }

    pub(super) fn sent_blocks(&self) -> u64 {
        self.blocks - self.left_out
    }
}

async fn within<T>(test: impl std::future::Future<Output = T>) -> T {
    in_own_time(10, test).await
}

#[tokio::test]
async fn the_page_is_told_when_speech_or_a_noise_is_passed_over() {
    within(async {
        let mut session = Session::open().await;
        session.hears(NOISE).await;
        assert_eq!(session.ignored().await, (1, false));
        session.hears(SPOKEN).await;
        assert_eq!(session.ignored().await, (2, true));
        // A noise after it leaves that speech the latest.
        session.hears(NOISE).await;
        session.hears("listen answer").await;
        session.answer(2).await;
        assert_eq!(session.answers().await, 1);
    })
    .await;
}

/// The bridge can't tell hold to talk from an open microphone that is muted, so
/// it doesn't answer by itself either.
#[tokio::test]
async fn an_earlier_page_keeps_voice_and_is_sent_nothing_it_does_not_know() {
    within(async {
        let mut session = Session::open_earlier_page().await;
        for passed_over in [NOISE, SPOKEN] {
            session.opens_microphone(true).await;
            session.hears(passed_over).await;
            assert_eq!(session.answers().await, 0);
            session.hears("speech_started speech_stopped listen").await;
            session.hears(passed_over).await;
            session.opens_microphone(false).await;
            session.hears(passed_over).await;
        }
        session.calls_a_function().await;
        session.tell(json!({"kind":"heartbeat"})).await;
        let frame = session.next_frame().await;
        assert_eq!(
            (&frame["kind"], &frame["seq"]),
            (&json!("heartbeat"), &json!(2))
        );
    })
    .await;
}

#[tokio::test]
async fn a_noise_after_the_reply_is_not_taken_for_more_of_what_was_said() {
    within(async {
        let mut session = Session::open().await;
        session.begins().await;
        session.hears(NOISE).await;
        session.ends("completed").await;
        session.hears(NOISE).await;
        assert_eq!(session.answers().await, 0);
        // The next time the microphone opens, a short word may be all there is.
        session.opens_microphone(false).await;
        session.opens_microphone(true).await;
        assert_eq!(session.answers().await, 0);
        session.hears(NOISE).await;
        assert_eq!(session.ignored().await, (1, false));
        session.answer(1).await;
        assert_eq!(session.answers().await, 1);
    })
    .await;
}

#[tokio::test]
async fn an_answer_is_given_exactly_once_however_many_functions_were_called() {
    for calls in [0, 1, 2, 5] {
        within(async {
            let mut session = Session::open().await;
            for _ in 0..calls {
                session.calls_a_function().await;
                session.result().await;
            }
            session.begins().await;
            session.ends("completed").await;
            for _ in 0..2 {
                let id = session.ignores(SPOKEN).await;
                assert_eq!(session.answers().await, 0, "nobody asked");
                session.answer(id).await;
                session.answer(id).await;
                assert_eq!(session.answers().await, 1, "after {calls} calls");
                assert_eq!(session.dropped_requests, 0);
                session.answer(id).await;
                session.begins().await;
                session.ends("completed").await;
                assert_eq!(session.answers().await, 0, "it was answered already");
            }
        })
        .await;
    }
}

#[tokio::test]
async fn an_answer_is_given_exactly_once_after_an_interruption() {
    within(async {
        let mut session = Session::open().await;
        session.calls_a_function().await;
        session.result().await;
        session.begins().await;
        session.ends("cancelled").await;
        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        session.begins().await;
        session.ends("completed").await;

        // The user speaks while a function runs, and the model drops it.
        session.calls_a_function().await;
        session.hears(OVER_A_FUNCTION).await;
        session.drops_the_calls().await;
        assert_eq!(session.answers().await, 0);
        session.hears(NOISE).await;
        let (id, spoken) = session.ignored().await;
        assert!(spoken);
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        assert_eq!(session.dropped_requests, 0);
        session.begins().await;

        // One word stops this reply.
        session.hears(WORD_OVER_A_REPLY).await;
        session.ends("cancelled").await;
        session.hears(NOISE).await;
        let (id, spoken) = session.ignored().await;
        assert!(spoken);
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
    })
    .await;
}

/// Hold to talk asks for the answer after the button is let go, which can be
/// before or after the model passes the speech over.
#[tokio::test]
async fn speech_over_a_function_or_a_reply_is_answered_in_hold_to_talk() {
    for (over_a_function, let_go_first) in
        [(true, true), (true, false), (false, true), (false, false)]
    {
        within(async {
            let mut session = Session::open().await;
            if over_a_function {
                session.calls_a_function().await;
            } else {
                session.begins().await;
            }
            session.opens_microphone(false).await;
            session.opens_microphone(true).await;
            session.speaks_a_while().await;
            if let_go_first {
                session.opens_microphone(false).await;
            }
            if over_a_function {
                session.hears(OVER_A_FUNCTION).await;
                session.drops_the_calls().await;
            } else {
                session.hears(WORD_OVER_A_REPLY).await;
                session.ends("cancelled").await;
            }
            let id = session.ignores(NOISE).await;
            if !let_go_first {
                session.opens_microphone(false).await;
            }
            session.answer(id).await;
            session.opens_microphone(true).await;
            assert_eq!(session.answers().await, 1);
        })
        .await;
    }
}

#[tokio::test]
async fn an_answer_is_given_exactly_once_after_an_announcement() {
    within(async {
        let mut session = Session::open().await;
        session.calls_a_function().await;
        session.result().await;
        session.begins().await;
        session.ends("completed").await;
        assert_eq!(session.answers().await, 0);
        let passed_over = session.ignores(SPOKEN).await;
        session.announce("Task 7 is finished.").await;
        session.answer(passed_over).await;
        assert_eq!(session.answers().await, 1, "only the announcement");
        session.begins().await;
        session.ends("completed").await;
        assert_eq!(session.answers().await, 0);

        // What the model passes over before the reply begins is answered after it.
        session.announce("Task 8 is finished.").await;
        assert_eq!(session.answers().await, 1);
        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 0, "the announcement goes first");
        session.begins().await;
        assert_eq!(session.answers().await, 0);
        session.ends("completed").await;
        assert_eq!(session.answers().await, 1);
        session.begins().await;
        session.ends("completed").await;
        assert_eq!(session.answers().await, 0);

        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        // The user asked for this one, so it may do what they say.
        assert!(!session.calls_unprompted().await);
    })
    .await;
}

/// Until the user speaks, nothing may change after an announcement.
#[tokio::test]
async fn asking_for_an_answer_does_not_let_an_announcement_change_anything() {
    within(async {
        let mut session = Session::open().await;
        session.hears("speech_started speech_stopped").await;
        assert_eq!(session.answers().await, 0);
        session.announce("Task 7 is finished.").await;
        assert_eq!(session.answers().await, 1);
        let id = session.ignores(NOISE).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 0);
        assert!(session.calls_unprompted().await, "the announcement's reply");
        session.result().await;
        session.begins().await;
        session.ends("completed").await;
        assert_eq!(session.answers().await, 1);
        assert!(
            session.calls_unprompted().await,
            "the user had spoken before they heard the announcement"
        );
        session.result().await;
        session.begins().await;
        session.ends("completed").await;

        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        assert!(!session.calls_unprompted().await);
    })
    .await;
}

/// The server keeps the text of an announcement that it is too busy for, and
/// the next reply it is asked for speaks it.
#[tokio::test]
async fn an_answer_that_speaks_a_late_announcement_cannot_change_anything() {
    within(async {
        let mut session = Session::open().await;
        session.announce("Task 7 is finished.").await;
        assert_eq!(session.answers().await, 1);
        session.is_busy().await;
        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        assert!(session.calls_unprompted().await);
    })
    .await;
}

#[tokio::test]
async fn an_announcement_the_server_was_twice_too_busy_for_cannot_change_anything() {
    within(async {
        let mut session = Session::open().await;
        session.announce("Task 7 is finished.").await;
        assert_eq!(session.answers().await, 1);
        session.is_busy().await;
        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        session.is_busy().await;
        session.begins().await;
        session.ends("completed").await;
        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        assert!(session.calls_unprompted().await);
    })
    .await;
}

#[tokio::test]
async fn only_the_latest_speech_can_be_answered_and_not_after_new_speech_or_a_reply() {
    within(async {
        let mut session = Session::open().await;
        let old = session.ignores(SPOKEN).await;
        let latest = session.ignores(SPOKEN).await;
        session.answer(old).await;
        session.answer(latest + 1).await;
        assert_eq!(session.answers().await, 0);

        session.hears("speech_started speech_stopped listen").await;
        session.shown("build.speech_resumed").await;
        session.answer(latest).await;
        assert_eq!(session.answers().await, 0, "the user spoke again");

        let id = session.ignores(SPOKEN).await;
        session.begins().await;
        session.ends("completed").await;
        assert_eq!(session.answers().await, 0);
        session.answer(id).await;
        assert_eq!(session.answers().await, 0, "a reply took it in");
    })
    .await;
}

#[tokio::test]
async fn speech_from_before_the_microphone_was_muted_cannot_be_answered() {
    within(async {
        let mut session = Session::open().await;
        let id = session.ignores(SPOKEN).await;
        session.opens_microphone(false).await;
        session.opens_microphone(true).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 0);
    })
    .await;
}

/// The model can take seconds to pass speech over, and its server can report
/// that speech after the microphone has opened again.
#[tokio::test]
async fn speech_from_before_the_mute_is_not_offered_when_it_is_reported_late() {
    for (before, after) in [
        ("speech_started@1 speech_stopped@3", "ignore"),
        ("speech_started@1", "speech_stopped@3 ignore"),
        ("listen@1", "speech_started@1 speech_stopped@3 ignore"),
        ("yield@3", "speech_started@0 ignore"),
        (
            "yield@3",
            "speech_started@1 speech_stopped@3 speech_started@0 ignore",
        ),
    ] {
        within(async {
            let mut session = Session::open().await;
            session.speaks_a_while().await;
            session.hears(before).await;
            assert_eq!(session.answers().await, 0);
            session.mutes_and_unmutes().await;
            session.hears(after).await;
            assert_eq!(session.ignored().await, (1, false), "{before}, {after}");

            session.speaks_a_while().await;
            session.hears(SPOKEN).await;
            assert_eq!(session.ignored().await, (2, true), "said since");
            session.answer(2).await;
            assert_eq!(session.answers().await, 1);
        })
        .await;
    }
}

#[tokio::test]
async fn speech_over_a_function_can_be_answered_long_after_a_mute() {
    within(async {
        let mut session = Session::open().await;
        session.speaks_a_while().await;
        session.mutes_and_unmutes().await;
        session.speaks_a_while().await;
        session.calls_a_function().await;
        session.speaks_a_while().await;
        session.hears(OVER_A_FUNCTION).await;
        session.drops_the_calls().await;
        session.hears(NOISE).await;
        assert_eq!(session.ignored().await, (1, true));
        session.answer(1).await;
        assert_eq!(session.answers().await, 1);
    })
    .await;
}

/// While a reply plays, the server keeps what is said over it, and can judge
/// it seconds later, when the sound has ended and the function still runs.
#[tokio::test]
async fn speech_over_the_sound_is_not_offered_if_the_microphone_was_muted_since() {
    for (muted, spoken) in [(true, false), (false, true)] {
        within(async {
            let mut session = Session::open().await;
            session.speaks_and_calls().await;
            session.speaks_a_while().await;
            if muted {
                session.mutes_and_unmutes().await;
            }
            for _ in 0..2 {
                session.speaks_a_while().await;
            }
            session.hears(OVER_A_FUNCTION).await;
            session.drops_the_calls().await;
            session.hears(NOISE).await;
            assert_eq!(session.ignored().await, (1, spoken), "muted: {muted}");
        })
        .await;
    }
}

#[tokio::test]
async fn speech_passed_over_during_a_function_or_a_reply_is_answered_afterwards() {
    within(async {
        let mut session = Session::open().await;
        session.calls_a_function().await;
        session.opens_microphone(false).await;
        session.opens_microphone(true).await;
        assert_eq!(session.answers().await, 0);
        let id = session.ignores("continue").await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 0, "the function is running");
        session.result().await;
        assert_eq!(session.answers().await, 0, "its result is unanswered");
        session.begins().await;
        assert_eq!(session.answers().await, 0, "it is replying");
        session.ends("completed").await;
        assert_eq!(session.answers().await, 1);
        assert_eq!(session.dropped_requests, 0);

        session.begins().await;
        session.opens_microphone(false).await;
        session.opens_microphone(true).await;
        assert_eq!(session.answers().await, 0);
        session.hears("continue").await;
        let id = session.ignores(NOISE).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 0);
        session.ends("completed").await;
        assert_eq!(session.answers().await, 1);
    })
    .await;
}

#[tokio::test]
async fn hold_withdraws_the_answer_and_ends_a_wait_for_dropped_functions() {
    within(async {
        let mut session = Session::open().await;
        let id = session.ignores(SPOKEN).await;
        session.hold(true, 1).await;
        session.answer(id).await;
        session.hold(false, 2).await;
        assert_eq!(session.answers().await, 0);

        session.calls_a_function().await;
        session.hold(true, 3).await;
        session.hold(false, 4).await;
        assert_eq!(session.answers().await, 0);
        assert!(!session.waiting, "the model still waits for the function");
        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        session.begins().await;
        session.ends("completed").await;

        // This call arrives while Hold is on, so no page ever runs it.
        session.hold(true, 5).await;
        session.turn += 1;
        session.dropped_requests += 1;
        session.waiting = true;
        let arguments = json!({"query":"Layout"});
        send_synthetic_call(&mut session.model, session.turn, "find_tasks", &arguments).await;
        assert_eq!(session.answers().await, 0);
        assert_eq!(session.answers().await, 0);
        assert!(!session.waiting, "the model still waits for the function");
    })
    .await;
}

#[tokio::test]
async fn an_answer_asked_for_while_voice_is_on_hold_is_not_given_after_it() {
    within(async {
        let mut session = Session::open().await;
        session.hold(true, 1).await;
        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 0);
        session.hold(false, 2).await;
        session.mutes_and_unmutes().await;
    })
    .await;
}

#[tokio::test]
async fn an_announcement_waits_for_the_answer_and_for_function_results() {
    within(async {
        let mut session = Session::open().await;
        session.calls_a_function().await;
        session.result().await;
        session.announce("Over the function").await;
        assert_eq!(session.answers().await, 0);
        assert_eq!(session.dropped_requests, 1);
    })
    .await;
}

#[tokio::test]
async fn words_before_a_function_can_be_interrupted_while_they_still_play() {
    within(async {
        let mut session = Session::open().await;
        session.speaks_and_calls().await;
        let stop = json!({"type":"edgeinstant.playback.stop_requested", "turn":1,
            "response_id":"resp_1", "emitted_samples":1920, "played_samples":960, "reason":"yield"});
        send(&mut session.model, stop).await;
        assert_eq!(session.shown("output_audio_buffer.cleared").await["turn"], 1);
        session
            .tell(json!({"kind":"playback.cut_ack", "turn":1, "samples":960}))
            .await;
        session.hears("speech_started@0").await;
        session.drops_the_calls().await;
        let id = session.ignores(NOISE).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
    })
    .await;
}

#[tokio::test]
async fn an_answer_is_given_exactly_once_after_results_were_too_long() {
    for calls in [0, 1, 2] {
        within(async {
            let mut session = Session::open().await;
            for _ in 0..calls {
                session.calls_a_function().await;
                session.result().await;
            }
            session.calls_a_function().await;
            session.result().await;
            session.finds_the_results_too_long().await;
            assert_eq!(session.answers().await, 0, "nobody asked");
            for _ in 0..2 {
                let id = session.ignores(SPOKEN).await;
                session.answer(id).await;
                session.answer(id).await;
                assert_eq!(session.answers().await, 1, "after {calls} earlier calls");
                assert_eq!(session.dropped_requests, 0);
                session.begins().await;
                session.ends("completed").await;
                assert_eq!(session.answers().await, 0, "it was answered already");
            }
            // Functions and announcements work as before.
            session.calls_a_function().await;
            session.result().await;
            session.begins().await;
            session.ends("completed").await;
            assert_eq!(session.answers().await, 0);
            session.announce("Task 7 is finished.").await;
            assert_eq!(session.answers().await, 1);
        })
        .await;
    }
}

#[tokio::test]
async fn an_answer_asked_for_during_a_function_is_given_if_its_results_are_too_long() {
    within(async {
        let mut session = Session::open().await;
        session.calls_a_function().await;
        session.opens_microphone(false).await;
        session.opens_microphone(true).await;
        assert_eq!(session.answers().await, 0);
        let id = session.ignores("continue").await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 0, "the function is running");
        session.result().await;
        session.finds_the_results_too_long().await;
        assert_eq!(session.answers().await, 1);
        assert_eq!(session.dropped_requests, 0);
        session.begins().await;
        session.ends("completed").await;
        assert_eq!(session.answers().await, 0, "it was answered already");
    })
    .await;
}

#[tokio::test]
async fn hold_to_talk_is_answered_exactly_once_after_results_were_too_long() {
    within(async {
        let mut session = Session::open().await;
        session.calls_a_function().await;
        session.result().await;
        session.finds_the_results_too_long().await;

        session.opens_microphone(false).await;
        session.opens_microphone(true).await;
        assert_eq!(session.answers().await, 0);
        let id = session.ignores(SPOKEN).await;
        session.opens_microphone(false).await;
        session.answer(id).await;
        // Pressing again does not take back the answer that was asked for.
        session.opens_microphone(true).await;
        assert_eq!(session.answers().await, 1);
        assert_eq!(session.dropped_requests, 0);
        session.begins().await;
        session.ends("completed").await;
        assert_eq!(session.answers().await, 0, "it was answered already");
    })
    .await;
}
