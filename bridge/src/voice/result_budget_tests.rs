//! The room the results of one reply share (#1976).

use std::{collections::BTreeMap, time::Duration};

use futures_util::SinkExt;
use serde_json::{json, Value};
use tokio::{net::TcpStream, time::timeout};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

use super::edgeinstant::tests::{add_synthetic_call, begin_assistant, finish_synthetic_reply};
use super::end_turn_tests::{fixture, print, run_wire_probe, user_speaks, ProbedModel, Session};
use super::tools::{EDGEIN_RESULT_TOKENS, MAX_OPEN_CALLS};

const DEADLINE: Duration = Duration::from_secs(5);
/// What the provider says about an overflow, which nobody else should read.
const PROVIDER_WORDS: &str = "Tool results exceed 4096 tokens";
/// More than what marks off one result from the next takes.
const TOKENS_BETWEEN: usize = 32;

/// A model that makes several calls in one reply and has room for so much in
/// answer to all of them, like EdgeIn. It counts a token for each byte, which
/// is the most that text in any script can take.
#[derive(Default)]
struct BudgetedModel {
    turn: u64,
    /// Each call of the open turn, with its result once that has come.
    results: BTreeMap<String, Option<String>>,
    /// It uses the results once its reply has ended.
    ended: bool,
    /// The conversation has no room left for any results at all.
    full: bool,
}

impl BudgetedModel {
    async fn call(
        &mut self,
        name: &str,
        arguments: &Value,
        socket: &mut WebSocketStream<TcpStream>,
    ) {
        let index = self.results.len() + 1;
        let id = format!("call_{}_{index}", self.turn);
        add_synthetic_call(socket, (self.turn, index), &id, name, arguments).await;
        self.results.insert(id, None);
    }

    async fn begin(&mut self, socket: &mut WebSocketStream<TcpStream>) {
        self.turn += 1;
        self.ended = false;
        self.results.clear();
        begin_assistant(socket, self.turn).await;
    }

    async fn end(&mut self, socket: &mut WebSocketStream<TcpStream>) {
        self.ended = true;
        finish_synthetic_reply(socket, self.turn).await;
        self.go_on(socket).await;
    }

    /// Once it has every result, it takes them all, or drops the turn.
    async fn go_on(&mut self, socket: &mut WebSocketStream<TcpStream>) {
        if !self.ended || self.results.is_empty() || self.results.values().any(Option::is_none) {
            return;
        }
        let bytes: usize = self.results.values().flatten().map(String::len).sum();
        let tokens = bytes + TOKENS_BETWEEN * (self.results.len() - 1);
        let fits = !self.full && tokens as u64 <= EDGEIN_RESULT_TOKENS;
        print(
            &json!({"model":{"type":if fits { "went_on" } else { "overflowed" }, "tokens":tokens}}),
        );
        if fits {
            self.begin(socket).await;
            finish_synthetic_reply(socket, self.turn).await;
            return;
        }
        for event in overflow(self.turn, self.results.keys()) {
            socket.send(Message::Text(event.to_string())).await.unwrap();
        }
        self.results.clear();
    }
}

impl ProbedModel for BudgetedModel {
    /// `more` says that further calls of the same reply follow, and `full` that
    /// the conversation has no room for their results.
    async fn asked(&mut self, request: &Value, socket: &mut WebSocketStream<TcpStream>) {
        if self.ended || self.results.is_empty() {
            user_speaks(socket).await;
            self.begin(socket).await;
        }
        self.full = request["full"] == true;
        for call in request["calls"].as_array().unwrap() {
            self.call(call["name"].as_str().unwrap(), &call["arguments"], socket)
                .await;
        }
        if request["more"] != true {
            self.end(socket).await;
        }
    }

    async fn told(&mut self, event: Value, socket: &mut WebSocketStream<TcpStream>) {
        let item = &event["item"];
        if item["type"] == "function_call_output" {
            let id = item["call_id"].as_str().unwrap();
            let result = item["output"].as_str().unwrap().to_owned();
            *self.results.get_mut(id).unwrap() = Some(result);
        }
        if event["type"] == "input_audio_buffer.append" {
            return;
        }
        print(&json!({"model":event}));
        if item["type"] == "function_call_output" {
            self.go_on(socket).await;
        }
        // It says the line it was given.
        if event["type"] == "response.create" {
            self.begin(socket).await;
            finish_synthetic_reply(socket, self.turn).await;
        }
    }
}

/// What the provider sends when the results of a turn are too long for it. The
/// reply that made the calls has ended by then.
fn overflow<'a>(turn: u64, calls: impl Iterator<Item = &'a String>) -> [Value; 2] {
    let calls: Vec<_> = calls.collect();
    [
        json!({"type":"edgeinstant.function_calls.cancelled", "turn":turn,
            "response_id":format!("resp_{turn}"), "call_ids":calls, "reason":"tool_result_too_large"}),
        json!({"type":"error", "error":{"type":"invalid_request_error", "code":"invalid_input",
            "message":PROVIDER_WORDS}}),
    ]
}

/// Lets `spa/test/voiceReplyRoomWire.test.js` run the app against a model with
/// so much room for the results of a reply. It does nothing unless that test
/// asks for it.
#[tokio::test]
async fn budgeted_model_wire_probe() {
    if std::env::var_os("BUILD_VOICE_BUDGETED_MODEL").is_some() {
        run_wire_probe(BudgetedModel::default()).await;
    }
}

async fn open() -> Session {
    Session::open(fixture()["definitions"].clone()).await
}

async fn tell(session: &mut Session, event: Value) {
    let event = Message::Text(event.to_string());
    session.model.send(event).await.unwrap();
}

/// The next result for the model, past what it is told of the microphone.
async fn next_result(session: &mut Session) -> Value {
    loop {
        let mut event = session.told().await;
        if event["item"]["type"] == "function_call_output" {
            return event["item"].take();
        }
        let kind = event["type"].as_str().unwrap();
        assert!(kind.starts_with("input_audio_buffer."), "{kind}");
    }
}

/// The model makes `count` calls in its reply to `turn`.
async fn asked_calls(session: &mut Session, turn: u64, count: usize) -> Vec<String> {
    let calls: Vec<_> = (1..=count).map(|at| format!("call_{turn}_{at}")).collect();
    begin_assistant(&mut session.model, turn).await;
    for (at, call) in calls.iter().enumerate() {
        let arguments = json!({"query":"x"});
        add_synthetic_call(
            &mut session.model,
            (turn, at + 1),
            call,
            "find_tasks",
            &arguments,
        )
        .await;
        assert_eq!(session.heard().await["call_id"], **call);
    }
    finish_synthetic_reply(&mut session.model, turn).await;
    calls
}

/// The app answers all `calls`, and the model gets every result.
async fn answer_all(session: &mut Session, calls: &[String]) {
    for call in calls {
        session.answer(call).await;
    }
    for call in calls {
        assert_eq!(next_result(session).await["call_id"], **call);
    }
}

async fn answered_calls(session: &mut Session, turn: u64, count: usize) -> Vec<String> {
    let calls = asked_calls(session, turn, count).await;
    answer_all(session, &calls).await;
    calls
}

#[tokio::test]
async fn results_that_are_too_long_together_end_the_turn_and_not_the_session() {
    timeout(DEADLINE, async {
        let mut session = open().await;
        for turn in 1..=2 {
            let calls = answered_calls(&mut session, turn, 2).await;
            for event in overflow(turn, calls.iter()) {
                tell(&mut session, event).await;
            }
            let notice = session.heard().await;
            assert_eq!(notice["kind"], "build.results_too_long");
            assert!(!notice.to_string().contains("exceed"));
        }
        // The next request is taken as usual.
        answered_calls(&mut session, 3, 1).await;
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn an_earlier_page_keeps_voice_when_results_are_too_long() {
    timeout(DEADLINE, async {
        let mut session = Session::connect(fixture()["definitions"].clone()).await;
        let calls = answered_calls(&mut session, 1, 2).await;
        for event in overflow(1, calls.iter()) {
            tell(&mut session, event).await;
        }
        // The next thing it hears is the next request's call.
        answered_calls(&mut session, 2, 1).await;
        session.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn only_an_overflow_excuses_an_error_and_only_one() {
    let [cancelled, error] = overflow(1, ["call_1_1".to_owned()].iter());
    let mut interrupted = cancelled.clone();
    interrupted["reason"] = json!("yield");
    let mut other = error.clone();
    other["error"]["code"] = json!("server_error");
    let (excused, reply) = (
        [cancelled.clone(), error.clone()],
        json!({
        "type":"response.output_item.added", "turn":2, "response_id":"resp_2", "output_index":0,
        "item":{"type":"message", "role":"assistant", "id":"item_2"}}),
    );
    for events in [
        vec![error.clone()],
        vec![interrupted, error.clone()],
        vec![cancelled.clone(), other],
        [&excused[..], std::slice::from_ref(&error)].concat(),
        vec![cancelled, reply, error],
    ] {
        timeout(DEADLINE, async {
            let mut session = open().await;
            answered_calls(&mut session, 1, 1).await;
            for event in events {
                tell(&mut session, event).await;
            }
            let mut heard = session.heard().await;
            if heard["kind"] == "build.results_too_long" {
                heard = session.heard().await;
            }
            assert_eq!(heard["code"], "provider_unavailable");
            session.close().await;
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn every_result_of_a_full_reply_can_come_at_once_with_other_messages() {
    timeout(DEADLINE, async {
        let mut session = open().await;
        let calls = asked_calls(&mut session, 1, MAX_OPEN_CALLS).await;
        // Right before the results, so that no time passes to make room for them.
        for open in [true, false].repeat(3) {
            session
                .send(json!({"kind":"build.input_gate", "open":open}))
                .await;
        }
        answer_all(&mut session, &calls).await;
        session.close().await;
    })
    .await
    .unwrap();
}
