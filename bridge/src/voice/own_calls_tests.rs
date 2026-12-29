//! A voice program that looks after its own calls (#2020). Cutting off what it
//! says leaves them open, and it hears how each call it withdraws has ended.

use std::{future::Future, time::Duration};

use serde_json::{json, Value};
use tokio::time::timeout;

use super::edgeinstant::tests::{
    add_synthetic_call, audio_delta, begin_assistant, begin_synthetic_call, finish_synthetic_reply,
    send, send_synthetic_call,
};
use super::end_turn_tests::{fixture, retired, Session};
use super::page_clock::now_ms;

const DEADLINE: Duration = Duration::from_secs(5);
/// Longer than the bridge takes to pass anything on.
const QUIET: Duration = Duration::from_millis(150);

async fn in_time(test: impl Future<Output = ()>) {
    timeout(DEADLINE, test).await.unwrap();
}

async fn open(abilities: Value) -> Session {
    let mut session = Session::connect_to(fixture()["definitions"].clone(), abilities).await;
    session.send(json!({"kind":"build.notices"})).await;
    session
}

async fn owner() -> Session {
    open(json!({"owns_calls":true})).await
}

async fn withdraw(session: &mut Session, turn: u64) {
    let cancelled = json!({"type":"edgeinstant.function_calls.cancelled", "turn":turn,
        "response_id":format!("resp_{turn}"), "call_ids":[format!("call_{turn}")]});
    send(&mut session.model, cancelled).await;
}

/// The program calls a function and goes on to speak, as while it waits.
async fn call_then_speak(session: &mut Session, turn: u64) {
    session.call(turn).await;
    begin_assistant(&mut session.model, turn + 1).await;
    hears_sound(session, turn + 1).await;
}

async fn hears_sound(session: &mut Session, turn: u64) {
    send_sound(session, turn).await;
    let sound = session.heard().await;
    assert_eq!(sound["kind"], "response.output_audio.delta", "{sound}");
}

async fn send_sound(session: &mut Session, turn: u64) {
    let sound = audio_delta(turn, 0, 960, &"A".repeat(2560));
    send(&mut session.model, sound).await;
}

async fn page_cuts(session: &mut Session, turn: u64) {
    session
        .send(json!({"kind":"playback.interrupt", "turn":turn, "samples":960}))
        .await;
    assert_eq!(
        session.told().await["type"],
        "conversation.item.truncate",
        "the program hears that it was cut off"
    );
}

async fn is_answered(session: &mut Session, turn: u64, output: &str) {
    let answer = session.told().await;
    assert_eq!(answer["item"]["call_id"], format!("call_{turn}"));
    assert_eq!(answer["item"]["output"], output);
}

async fn page_answers(session: &mut Session, turn: u64, output: &str) {
    session
        .send(json!({"kind":"conversation.item.create", "item":{
            "type":"function_call_output", "call_id":format!("call_{turn}"), "output":output}}))
        .await;
}

/// Neither side has anything more to hear.
async fn is_quiet(session: &mut Session) {
    assert!(timeout(QUIET, session.heard()).await.is_err());
    assert!(timeout(QUIET, session.told()).await.is_err());
}

#[tokio::test]
async fn a_noise_over_its_words_leaves_a_waiting_call_open() {
    in_time(async {
        let mut session = owner().await;
        call_then_speak(&mut session, 1).await;
        page_cuts(&mut session, 2).await;
        is_quiet(&mut session).await;
        session.answer("call_1").await;
        is_answered(&mut session, 1, "{}").await;
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn stopping_itself_leaves_a_waiting_call_open() {
    in_time(async {
        let mut session = owner().await;
        call_then_speak(&mut session, 1).await;
        let stop = json!({"type":"edgeinstant.playback.stop_requested", "turn":2,
            "response_id":"resp_2", "emitted_samples":960, "played_samples":0, "reason":"yield"});
        send(&mut session.model, stop).await;
        let done = json!({"type":"response.done", "turn":2,
            "response":{"id":"resp_2", "status":"cancelled"}});
        send(&mut session.model, done).await;
        assert_eq!(session.heard().await["kind"], "output_audio_buffer.cleared");
        is_quiet(&mut session).await;
        session.answer("call_1").await;
        is_answered(&mut session, 1, "{}").await;
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn a_call_made_in_a_reply_that_was_cut_off_still_reaches_the_page() {
    in_time(async {
        let mut session = owner().await;
        begin_assistant(&mut session.model, 1).await;
        hears_sound(&mut session, 1).await;
        page_cuts(&mut session, 1).await;
        let query = json!({"query":"x"});
        add_synthetic_call(&mut session.model, (1, 1), "call_1", "find_tasks", &query).await;
        session.hear_call(1).await;
        // What it still says in that reply is not heard.
        let rest = audio_delta(1, 960, 960, &"A".repeat(2560));
        send(&mut session.model, rest).await;
        is_quiet(&mut session).await;
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn a_withdrawn_call_leaves_the_page_and_its_one_answer_gets_through() {
    in_time(async {
        for output in [r#"{"error":"interrupted"}"#, r#"{"status":"unknown"}"#] {
            let mut session = owner().await;
            session.call(1).await;
            withdraw(&mut session, 1).await;
            assert!(retired(&session.heard().await, "call_1"));
            page_answers(&mut session, 1, output).await;
            is_answered(&mut session, 1, output).await;

            // It is told once, and withdrawing it again changes nothing.
            page_answers(&mut session, 1, output).await;
            withdraw(&mut session, 1).await;
            is_quiet(&mut session).await;
            session.close().await;
        }
    })
    .await;
}

#[tokio::test]
async fn an_answer_that_came_before_the_withdrawal_stands() {
    in_time(async {
        let mut session = owner().await;
        session.call(1).await;
        page_answers(&mut session, 1, r#"{"status":"queued"}"#).await;
        is_answered(&mut session, 1, r#"{"status":"queued"}"#).await;
        withdraw(&mut session, 1).await;
        is_quiet(&mut session).await;
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn withdrawn_calls_leave_room_for_new_ones() {
    in_time(async {
        let mut session = owner().await;
        for turn in 1..=10 {
            session.call(turn).await;
            withdraw(&mut session, turn).await;
            assert!(retired(&session.heard().await, &format!("call_{turn}")));
        }
        session.close().await;
    })
    .await;
}

/// The page is asked only once the user's sound has caught up.
async fn page_waits_for_sound(session: &mut Session) {
    session
        .send(json!({"kind":"build.clock", "id":0, "at":now_ms()}))
        .await;
    session
        .send(json!({"kind":"build.input_gate", "open":true, "at":now_ms()}))
        .await;
    assert_eq!(session.heard().await["kind"], "build.clock");
}

#[tokio::test]
async fn a_call_the_page_never_saw_is_answered_when_it_is_withdrawn() {
    in_time(async {
        let mut session = owner().await;
        page_waits_for_sound(&mut session).await;
        send_synthetic_call(&mut session.model, 1, "find_tasks", &json!({"query":"x"})).await;
        withdraw(&mut session, 1).await;
        is_answered(&mut session, 1, r#"{"error":"interrupted"}"#).await;
        is_quiet(&mut session).await;
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn holding_to_talk_ends_every_call() {
    in_time(async {
        let mut session = owner().await;
        call_then_speak(&mut session, 1).await;
        session
            .send(
                json!({"kind":"build.hold", "held":true, "turn":2, "samples":960, "generation":1}),
            )
            .await;
        assert!(retired(&session.heard().await, "call_1"));
        session.answer("call_1").await;
        session
            .send(json!({"kind":"build.hold", "held":false, "turn":0, "samples":0, "generation":2}))
            .await;
        assert_eq!(session.heard().await["kind"], "build.resumed");
        session.answer("call_1").await;
        assert_eq!(session.told().await["type"], "conversation.item.truncate");
        is_quiet(&mut session).await;
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn ending_a_turn_ends_its_calls() {
    in_time(async {
        let mut session = owner().await;
        let query = json!({"query":"x"});
        begin_synthetic_call(&mut session.model, 1, "find_tasks", &query).await;
        session.hear_call(1).await;
        session.end_turn("call_1").await;
        assert!(retired(&session.heard().await, "call_1"));
        assert_eq!(session.told().await["type"], "conversation.item.truncate");
        add_synthetic_call(&mut session.model, (1, 2), "call_1b", "find_tasks", &query).await;
        finish_synthetic_reply(&mut session.model, 1).await;
        is_quiet(&mut session).await;
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn the_page_loses_the_session_when_the_program_dies() {
    in_time(async {
        let mut session = owner().await;
        call_then_speak(&mut session, 1).await;
        session.program_dies().await;
        assert_eq!(session.heard().await["kind"], "error");
        session.ends().await;
    })
    .await;
}

#[tokio::test]
async fn the_program_loses_the_session_when_the_page_goes() {
    in_time(async {
        let mut session = owner().await;
        session.call(1).await;
        session.page_goes().await;
    })
    .await;
}

/// `connect_to` checks that the bridge repeats what a program said, and only
/// that.
#[tokio::test]
async fn a_program_that_says_nothing_about_its_calls_loses_them_with_its_words() {
    in_time(async {
        for abilities in [Value::Null, json!({"input_gate":true})] {
            let mut session = open(abilities).await;
            call_then_speak(&mut session, 1).await;
            page_cuts(&mut session, 2).await;
            assert!(retired(&session.heard().await, "call_1"));
            session.answer("call_1").await;
            is_quiet(&mut session).await;
            session.close().await;
        }
    })
    .await;
}

#[tokio::test]
async fn a_withdrawn_call_of_another_program_gets_no_answer() {
    in_time(async {
        let mut session = open(Value::Null).await;
        session.call(1).await;
        withdraw(&mut session, 1).await;
        assert!(retired(&session.heard().await, "call_1"));
        page_answers(&mut session, 1, r#"{"error":"interrupted"}"#).await;
        is_quiet(&mut session).await;
        session.close().await;
    })
    .await;
}

async fn gates(session: &mut Session, open: bool) {
    session
        .send(json!({"kind":"build.input_gate", "open":open}))
        .await;
}

fn gate_told(open: bool) -> Value {
    json!({"type":"edgeinstant.input.gate", "open":open})
}

/// Before any of the silence that stands in for the microphone, and once.
#[tokio::test]
async fn a_program_that_asks_for_it_hears_when_the_user_mutes() {
    in_time(async {
        let mut session = open(json!({"input_gate":true})).await;
        for open in [true, true, false, false, true] {
            gates(&mut session, open).await;
        }
        for open in [true, false] {
            assert_eq!(session.told().await, gate_told(open));
        }
        let mut told = session.told().await;
        while told["type"] == "input_audio_buffer.append" {
            told = session.told().await;
        }
        assert_eq!(told, gate_told(true));
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn another_program_does_not_hear_when_the_user_mutes() {
    in_time(async {
        for abilities in [Value::Null, json!({"owns_calls":true})] {
            let mut session = open(abilities).await;
            gates(&mut session, true).await;
            gates(&mut session, false).await;
            for _ in 0..3 {
                assert_eq!(session.told().await["type"], "input_audio_buffer.append");
            }
            session.close().await;
        }
    })
    .await;
}

async fn app_waits_for(session: &mut Session, waiting: Value) {
    session
        .send(json!({"kind":"build.approvals", "waiting":waiting}))
        .await;
}

/// The whole list each time, so the empty one also says that this app tells.
#[tokio::test]
async fn a_program_that_asks_for_it_hears_which_calls_wait_for_the_user() {
    in_time(async {
        let mut session = open(json!({"owns_calls":true, "approvals":true})).await;
        app_waits_for(&mut session, json!([])).await;
        session.call(1).await;
        app_waits_for(&mut session, json!(["call_1"])).await;
        app_waits_for(&mut session, json!([])).await;
        for waiting in [json!([]), json!(["call_1"]), json!([])] {
            assert_eq!(
                session.told().await,
                json!({"type":"edgeinstant.approvals", "waiting":waiting})
            );
        }
        // The call is as open as it was: only the app answers it.
        is_quiet(&mut session).await;
        page_answers(&mut session, 1, r#"{"status":"done"}"#).await;
        assert_eq!(session.told().await["item"]["call_id"], "call_1");
        session.close().await;
    })
    .await;
}

#[tokio::test]
async fn another_program_does_not_hear_which_calls_wait_for_the_user() {
    in_time(async {
        for abilities in [
            Value::Null,
            json!({"owns_calls":true}),
            json!({"input_gate":true}),
        ] {
            let mut session = open(abilities).await;
            session.call(1).await;
            app_waits_for(&mut session, json!(["call_1"])).await;
            page_answers(&mut session, 1, r#"{"status":"done"}"#).await;
            assert_eq!(session.told().await["item"]["call_id"], "call_1");
            session.close().await;
        }
    })
    .await;
}

/// Nothing but call IDs gets through, and no more than can be open.
#[tokio::test]
async fn what_waits_for_the_user_is_a_short_list_of_call_ids() {
    in_time(async {
        for wrong in [
            json!("call_1"),
            json!(["two words"]),
            json!([1]),
            json!(["call_1", ""]),
            json!(vec!["call"; 9]),
        ] {
            let mut session = open(json!({"approvals":true})).await;
            app_waits_for(&mut session, wrong).await;
            assert_eq!(session.heard().await["code"], "protocol");
            session.close().await;
        }
    })
    .await;
}
