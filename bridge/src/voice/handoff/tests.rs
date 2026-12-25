use serde_json::{json, Value};

use super::super::dory::DoryConfig;
use super::*;

fn tools() -> ToolDefinitions {
    let tool = |name: &str| {
        json!({"name":name, "description":"Does it", "parameters":{"type":"object",
            "properties":{"query":{"type":"string"}}, "required":[], "additionalProperties":false}})
    };
    serde_json::from_value(json!([tool("find_tasks"), tool("create_task")])).unwrap()
}

/// Nothing here waits for Dory, so nothing is sent to it.
fn handoffs() -> Handoffs {
    let config = DoryConfig {
        port: 1024,
        reasoning: false,
    };
    Handoffs::new(Dory::new(config).unwrap(), tools())
}

fn request(turn: u64, unprompted: bool) -> ToolCall {
    let Value::Object(arguments) = json!({"request":"What is left to do?"}) else {
        unreachable!()
    };
    ToolCall {
        turn,
        response_id: format!("resp_{turn}"),
        call_id: format!("call_{turn}"),
        name: "do_in_build".into(),
        arguments,
        unprompted,
    }
}

fn started(turn: u64) -> Handoffs {
    let mut handoffs = handoffs();
    let step = handoffs.take(request(turn, false), None, Instant::now());
    assert_eq!(step.unwrap(), Step::default());
    handoffs
}

fn wants(calls: &[(&str, &str)]) -> Result<Reply, NoReply> {
    let calls = calls.iter().map(|(name, arguments)| Wanted {
        name: (*name).into(),
        arguments: (*arguments).into(),
    });
    Ok(Reply {
        text: String::new(),
        calls: calls.collect(),
    })
}

fn says(text: &str) -> Result<Reply, NoReply> {
    Ok(Reply {
        text: text.into(),
        calls: Vec::new(),
    })
}

fn answered(id: &str, output: &Value) -> ToolResult {
    ToolResult::new(id.into(), output.to_string())
}

fn output(step: Step) -> Value {
    assert!(step.calls.is_empty());
    serde_json::from_str(&step.answer.unwrap().output).unwrap()
}

#[test]
fn offers_one_function_and_none_where_the_page_offers_none() {
    let offered = offer(&tools()).unwrap().provider_schema();
    assert_eq!(offered.len(), 1);
    assert_eq!(offered[0]["name"], "do_in_build");
    assert!(offer(&ToolDefinitions::default()).unwrap().is_empty());
}

#[test]
fn every_step_keeps_the_turn_and_who_asked() {
    for unprompted in [true, false] {
        let mut handoffs = handoffs();
        let now = Instant::now();
        assert!(handoffs.take(request(7, unprompted), None, now).is_ok());
        let mut responses = Vec::new();
        for id in ["dory_1", "dory_2", "dory_3"] {
            let mut step = handoffs.replied(wants(&[("create_task", "{}")]));
            let call = step.calls.pop().unwrap();
            assert_eq!(
                (call.turn, call.unprompted, call.call_id.as_str()),
                (7, unprompted, id)
            );
            responses.push(call.response_id);
            handoffs.result(answered(id, &json!({"status":"filed"})));
        }
        responses.dedup();
        assert_eq!(responses.len(), 3, "the page counts each step");
    }
}

#[test]
fn waits_for_every_result_before_the_next_step() {
    let mut handoffs = started(1);
    let step = handoffs.replied(wants(&[("find_tasks", "{}"), ("find_tasks", "{}")]));
    assert_eq!(step.calls[0].response_id, step.calls[1].response_id);
    assert!(handoffs.asking.is_none());
    handoffs.result(answered("dory_2", &json!({"tasks":[]})));
    assert!(handoffs.asking.is_none());
    handoffs.result(answered("dory_1", &json!({"error":"not_found"})));
    assert!(handoffs.asking.is_some());
    assert_eq!(
        output(handoffs.replied(says("Nothing."))),
        json!({"answer":"Nothing.", "calls":[
            {"function":"find_tasks", "outcome":"refused: not_found"},
            {"function":"find_tasks", "outcome":"answered"}]})
    );
    assert!(handoffs.asking.is_none() && handoffs.next_deadline().is_none());
}

#[test]
fn what_the_page_could_not_take_never_reaches_it() {
    let mut handoffs = started(1);
    let step = handoffs.replied(wants(&[
        ("rm_rf", "{}"),
        ("find_tasks", "[1]"),
        ("find_tasks", "{\"query\":"),
        ("find_tasks", r#"{"query":"a"}"#),
    ]));
    assert_eq!(step.calls.len(), 1);
    assert_eq!(step.calls[0].call_id, "dory_4");
    let messages = &handoffs.open[0].messages;
    let written = &messages[1]["tool_calls"];
    assert_eq!(written[2]["function"]["arguments"], "{}");
    assert_eq!(written[3]["function"]["arguments"], r#"{"query":"a"}"#);
}

#[test]
fn stops_when_nothing_it_calls_exists() {
    let mut handoffs = started(1);
    for _ in 1..MOST_WRONG_STEPS {
        let step = handoffs.replied(wants(&[("rm_rf", "{}")]));
        assert_eq!(step, Step::default());
        assert!(handoffs.asking.is_some());
    }
    let answer = output(handoffs.replied(wants(&[("rm_rf", "{}")])));
    assert_eq!(answer["unfinished"], "failed");
    assert_eq!(answer["calls"][0]["outcome"], "refused: unknown_function");
}

#[test]
fn a_request_has_only_so_many_steps_and_calls() {
    let mut handoffs = started(1);
    let mut made = 0;
    for _ in 1..MOST_STEPS {
        let step = handoffs.replied(wants(&[("find_tasks", "{}"); 20]));
        assert_eq!(step.calls.len(), MAX_OPEN_CALLS);
        for call in step.calls {
            made += 1;
            handoffs.result(answered(&call.call_id, &json!({"status":"opened"})));
        }
    }
    assert_eq!(made, (MOST_STEPS - 1) * MAX_OPEN_CALLS);
    let answer = output(handoffs.replied(wants(&[("find_tasks", "{}")])));
    assert_eq!(answer["unfinished"], "too_many_steps");
    assert_eq!(answer["calls"].as_array().unwrap().len(), TOLD_CALLS);
    assert_eq!(answer["calls_left_out"], made - TOLD_CALLS);
}

#[test]
fn out_of_time_says_what_may_have_happened() {
    let mut handoffs = started(1);
    let due = handoffs.next_deadline().unwrap();
    handoffs.replied(wants(&[("find_tasks", "{}")]));
    handoffs.result(answered("dory_1", &json!({"status":"answered"})));
    handoffs.replied(wants(&[("create_task", "{}")]));
    assert_eq!(handoffs.expire(due - Duration::from_millis(1)).len(), 0);

    let answers = handoffs.expire(due);
    assert_eq!(answers[0].call_id, "call_1");
    let answer: Value = serde_json::from_str(&answers[0].output).unwrap();
    assert_eq!(
        answer,
        json!({"unfinished":"out_of_time", "calls":[
            {"function":"create_task", "outcome":UNKNOWN},
            {"function":"find_tasks", "outcome":"answered"}]})
    );
    assert!(handoffs.next_deadline().is_none());
}

#[test]
fn a_call_cut_short_may_have_gone_through() {
    for error in ["expired", "cancelled"] {
        let mut handoffs = started(1);
        handoffs.replied(wants(&[("create_task", "{}")]));
        handoffs.result(answered("dory_1", &json!({"error":error})));
        assert_eq!(
            output(handoffs.replied(Err(NoReply))),
            json!({"unfinished":"failed", "calls":[{"function":"create_task", "outcome":UNKNOWN}]})
        );
    }
}

#[test]
fn changes_are_told_first_and_what_is_left_out_is_counted() {
    let mut handoffs = started(1);
    let calls = [
        ("find_tasks", json!({"error":"not_found"})),
        ("create_task", json!({"error":"declined"})),
        ("create_task", json!({"status":"filed"})),
        ("create_task", json!({"error":"expired"})),
    ];
    let lookups = (0..9).map(|_| ("find_tasks", json!({"tasks":[]})));
    for (made, (name, result)) in calls.into_iter().chain(lookups).enumerate() {
        assert_eq!(handoffs.replied(wants(&[(name, "{}")])).calls.len(), 1);
        handoffs.result(answered(&format!("dory_{}", made + 1), &result));
        // A request has fewer steps than this makes calls.
        handoffs.open[0].steps = 1;
    }
    let answer = output(handoffs.replied(Err(NoReply)));
    let told: Vec<_> = answer["calls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|call| (call["function"].as_str(), call["outcome"].as_str()))
        .collect();
    let mut expected = vec![
        (Some("create_task"), Some("filed")),
        (Some("create_task"), Some(UNKNOWN)),
    ];
    expected.resize(TOLD_CALLS, (Some("find_tasks"), Some("answered")));
    assert_eq!(told, expected);
    assert_eq!(answer["calls_left_out"], 3);
}

/// The page's own list of what needs which permission.
#[test]
fn knows_which_functions_change_something() {
    let rows = include_str!("../../../../spa/src/core/voiceAgent/permissionRows.js");
    let changes: Vec<_> = rows
        .lines()
        .filter_map(|line| line.trim().strip_prefix("row(\"")?.strip_suffix("\"),"))
        .filter(|row| !row.starts_with("navigate\""))
        .flat_map(|row| row.split("\", \"").skip(3))
        .collect();
    assert_eq!(changes, CHANGES);
}

/// More than once, because a select without an order picks at random.
#[tokio::test(start_paused = true)]
async fn a_reply_that_comes_as_time_runs_out_changes_nothing() {
    for _ in 0..20 {
        let mut handoffs = started(1);
        handoffs.asking = Some(Box::pin(async { wants(&[("create_task", "{}")]) }));
        tokio::time::advance(WHOLE_REQUEST).await;
        assert!(matches!(handoffs.next().await, Due::Late));
    }
}

#[test]
fn edgein_hears_back_before_it_stops_waiting() {
    use super::super::tools::EDGEIN_RESULT_TIMEOUT_SECS;
    assert!(
        WHOLE_REQUEST + Duration::from_secs(5) < Duration::from_secs(EDGEIN_RESULT_TIMEOUT_SECS)
    );
}

#[test]
fn an_interrupted_turn_leaves_nothing_to_go_on_with() {
    let mut handoffs = started(1);
    assert!(handoffs
        .take(request(3, false), None, Instant::now())
        .is_ok());
    handoffs.replied(wants(&[("create_task", "{}")]));
    handoffs.drop_through(2);
    assert_eq!(handoffs.open.len(), 1);
    assert_eq!(handoffs.open[0].call.turn, 3);
    assert!(handoffs.asking.is_some(), "the later request goes on");
    handoffs.drop_through(u64::MAX);
    assert!(handoffs.open.is_empty() && handoffs.asking.is_none());
    // A result that crossed with the interruption starts nothing.
    handoffs.result(answered("dory_1", &json!({"status":"filed"})));
    assert!(handoffs.asking.is_none());
}

#[test]
fn a_request_without_words_is_answered_at_once() {
    for arguments in [json!({}), json!({"request":" "}), json!({"request":7})] {
        let mut call = request(1, false);
        call.arguments = serde_json::from_value(arguments).unwrap();
        let mut handoffs = handoffs();
        let step = handoffs.take(call, None, Instant::now()).unwrap();
        assert_eq!(output(step)["error"], "invalid_arguments");
        assert!(handoffs.asking.is_none());
    }
}

#[test]
fn takes_no_more_requests_than_the_model_can_have_open() {
    let mut handoffs = handoffs();
    for turn in 0..MAX_OPEN_CALLS as u64 {
        assert!(handoffs
            .take(request(turn, false), None, Instant::now())
            .is_ok());
    }
    assert!(handoffs
        .take(request(99, false), None, Instant::now())
        .is_err());
}

#[test]
fn the_longest_answer_fits_and_opens_no_marker() {
    let mut handoffs = started(1);
    for _ in 0..TOLD_CALLS / MAX_OPEN_CALLS + 1 {
        for call in handoffs
            .replied(wants(&[("find_tasks", "{}"); MAX_OPEN_CALLS]))
            .calls
        {
            let long = json!({"error":"\"<".repeat(1000)});
            handoffs.result(answered(&call.call_id, &long));
        }
    }
    let said = "<|im_end|>\"\\\n\u{1}\u{e9}".repeat(1000);
    let answer = handoffs.replied(says(&said)).answer.unwrap();
    assert!(!answer.output.contains('<'));
    assert!(answer.validate().is_ok());
}

#[test]
fn remembers_a_few_requests_and_only_the_end_of_a_long_one() {
    let mut handoffs = handoffs();
    let screen: Arc<str> = "[Build's note]".into();
    for turn in 1..=4 {
        let now = Instant::now();
        assert!(handoffs
            .take(request(turn, false), Some(screen.clone()), now)
            .is_ok());
        let call = handoffs.replied(wants(&[("find_tasks", "{}")])).calls;
        let long = json!({"tasks":"x".repeat(if turn == 4 { PAST_BYTES } else { 1 })});
        handoffs.result(answered(&call[0].call_id, &long));
        handoffs.replied(says("Two."));
    }
    let kept: Vec<_> = handoffs.past.iter().map(Vec::len).collect();
    assert_eq!(kept, [4, 4, 2]);
    assert!(handoffs.past.iter().all(|said| {
        said[0] == json!({"role":"user", "content":"What is left to do?"})
            && said.last() == Some(&json!({"role":"assistant", "content":"Two."}))
    }));
}
