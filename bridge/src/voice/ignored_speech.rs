//! The bridge against a stand-in for the model's server that ignores speech and
//! drops one `response.create` for each reply that called functions, as the
//! real one does.

use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::{io::DuplexStream, net::TcpStream, time::timeout};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

use super::edgeinstant::tests::{
    begin_assistant, send, send_synthetic_call, synthetic_provider_offered,
};
use super::{ToolDefinitions, VoiceService, BLOCK_BYTES, BLOCK_SAMPLES};

const SPOKEN: &str = "speech_started speech_stopped ignore";
const NOISE: &str = "ignore";

/// Both ends of one voice session, with the bridge between them.
struct Session {
    page: WebSocketStream<DuplexStream>,
    model: WebSocketStream<TcpStream>,
    stream: Value,
    sent: u64,
    blocks: u64,
    turn: u64,
    dropped_requests: u64,
    waiting: bool,
    replying: bool,
}

impl Session {
    async fn open() -> Self {
        let mut session = Self::open_earlier_page().await;
        session.tell(json!({"kind":"build.notices"})).await;
        session.opens_microphone(true).await;
        session
    }

    /// A page from before there were notices ends voice on a frame it doesn't know.
    async fn open_earlier_page() -> Self {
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
            blocks: 0,
            turn: 0,
            dropped_requests: 0,
            waiting: false,
            replying: false,
        }
    }

    async fn opens_microphone(&mut self, open: bool) {
        self.tell(json!({"kind":"build.input_gate", "open":open}))
            .await;
    }

    async fn tell(&mut self, mut frame: Value) {
        frame["v"] = json!(1);
        frame["stream"] = self.stream.clone();
        frame["seq"] = json!(self.sent);
        self.sent += 1;
        let frame = Message::Binary(serde_json::to_vec(&frame).unwrap());
        self.page.send(frame).await.unwrap();
    }

    async fn answer(&mut self, id: u64) {
        self.tell(json!({"kind":"build.answer", "id":id})).await;
    }

    async fn hold(&mut self, held: bool, generation: u64) {
        self.tell(json!({
            "kind":"build.hold", "held":held, "turn":0, "samples":0, "generation":generation
        }))
        .await;
    }

    async fn announce(&mut self, text: &str) {
        self.tell(json!({"kind":"conversation.item.create", "item":{
            "type":"message", "role":"user", "content":[{"type":"input_text", "text":text}]
        }}))
        .await;
    }

    async fn result(&mut self) {
        self.tell(json!({"kind":"conversation.item.create", "item":{
            "type":"function_call_output", "call_id":format!("call_{}", self.turn), "output":"{}"
        }}))
        .await;
    }

    /// The next frame that the page is sent.
    async fn next_frame(&mut self) -> Value {
        loop {
            let message = self.page.next().await.expect("the session ended").unwrap();
            if let Message::Binary(frame) = message {
                return serde_json::from_slice(&frame).unwrap();
            }
        }
    }

    /// The next frame of this kind that the page is sent.
    async fn shown(&mut self, kind: &str) -> Value {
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

    async fn hears(&mut self, events: &str) {
        for event in events.split(' ') {
            let event = match event {
                "speech_started" | "speech_stopped" => {
                    json!({"type":format!("input_audio_buffer.{event}")})
                }
                action => json!({
                    "type":"edgeinstant.decision", "frame":9, "action":action,
                    "playback":self.waiting || self.replying, "waiting":self.waiting,
                    "probabilities":[0.2, 0.1, 0.7],
                }),
            };
            send(&mut self.model, event).await;
        }
    }

    async fn ignores(&mut self, events: &str) -> u64 {
        self.hears(events).await;
        self.ignored().await.0
    }

    async fn calls_a_function(&mut self) {
        self.turn += 1;
        let arguments = json!({"query":"Layout"});
        send_synthetic_call(&mut self.model, self.turn, "find_tasks", &arguments).await;
        self.dropped_requests += 1;
        self.waiting = true;
        self.replying = false;
        self.shown("response.function_call_arguments.done").await;
    }

    async fn begins(&mut self) {
        self.turn += 1;
        self.waiting = false;
        self.replying = true;
        begin_assistant(&mut self.model, self.turn).await;
    }

    async fn ends(&mut self, status: &str) {
        self.replying = false;
        let done = json!({"type":"response.done", "turn":self.turn,
            "response":{"id":format!("resp_{}", self.turn), "status":status}});
        send(&mut self.model, done).await;
    }

    async fn drops_the_calls(&mut self) {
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
    async fn answers(&mut self) -> usize {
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

    async fn speak(&mut self, mark: u8) {
        self.tell(json!({
            "kind":"input_audio_buffer.append", "start":self.blocks * BLOCK_SAMPLES as u64,
            "audio":STANDARD.encode([mark; BLOCK_BYTES]),
        }))
        .await;
        self.blocks += 1;
        // More than the bridge forwards at once is thrown away.
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

async fn within<T>(test: impl std::future::Future<Output = T>) -> T {
    timeout(Duration::from_secs(10), test).await.unwrap()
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
        session.hears("yield").await;
        session.drops_the_calls().await;
        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        assert_eq!(session.dropped_requests, 0);
    })
    .await;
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

        let id = session.ignores(SPOKEN).await;
        session.answer(id).await;
        assert_eq!(session.answers().await, 1);
        // The user asked for this one, so it may do what they say.
        session.turn += 1;
        let arguments = json!({"query":"Layout"});
        send_synthetic_call(&mut session.model, session.turn, "find_tasks", &arguments).await;
        let call = session.shown("response.function_call_arguments.done").await;
        assert_eq!(call.get("unprompted"), None);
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
        session.begins().await;
        let pcm = STANDARD.encode([17; 3840]);
        let audio = json!({"type":"response.output_audio.delta", "turn":1, "response_id":"resp_1",
            "item_id":"item_1", "output_index":0, "content_index":0, "rate":24000,
            "sample_start":0, "sample_end":1920, "delta":pcm});
        send(&mut session.model, audio).await;
        for event in [
            json!({"type":"response.output_item.added", "turn":1, "response_id":"resp_1", "output_index":1,
                "item":{"type":"function_call", "id":"call_item_1", "name":"find_tasks", "call_id":"call_1"}}),
            json!({"type":"response.function_call_arguments.done", "turn":1, "response_id":"resp_1",
                "output_index":1, "item_id":"call_item_1", "name":"find_tasks", "call_id":"call_1",
                "arguments":"{\"query\":\"Layout\"}"}),
        ] {
            send(&mut session.model, event).await;
        }
        session.ends("completed").await;
        session.dropped_requests += 1;
        session.waiting = true;
        session.shown("response.output_audio.delta").await;
        let stop = json!({"type":"edgeinstant.playback.stop_requested", "turn":1,
            "response_id":"resp_1", "emitted_samples":1920, "played_samples":960, "reason":"yield"});
        send(&mut session.model, stop).await;
        assert_eq!(session.shown("output_audio_buffer.cleared").await["turn"], 1);
        session
            .tell(json!({"kind":"playback.cut_ack", "turn":1, "samples":960}))
            .await;
        session.drops_the_calls().await;
        let id = session.ignores(SPOKEN).await;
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
