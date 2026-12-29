use super::*;
use std::{fs, path::Path, thread, time::Duration};

fn wait_for_record(root: &Path, marker: &str) -> String {
    let path = root.join(DIRECTORY).join("voice.jsonl");
    let started = Instant::now();
    loop {
        let contents = fs::read_to_string(&path).unwrap_or_default();
        if contents.contains(marker) {
            return contents;
        }
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "missing synthetic record"
        );
        thread::sleep(Duration::from_millis(1));
    }
}

#[test]
fn unqualified_transport_close_creates_no_end_record() {
    let root = tempfile::tempdir().unwrap();
    let writer = Writer::new(root.path());
    let log = DebugLog::start(&writer, Adapter::Build, None, || true);
    let following = writer.session();
    drop(log);
    let started = Instant::now();
    while !following.record(br#"{"event":"test_writer_barrier"}"#.to_vec()) {
        assert!(started.elapsed() < Duration::from_secs(3));
        thread::yield_now();
    }
    assert!(!wait_for_record(root.path(), "test_writer_barrier").contains("session_end"));
}

#[test]
fn opted_out_session_has_one_fixed_record_at_its_boundary() {
    let root = tempfile::tempdir().unwrap();
    let writer = Writer::new(root.path());
    let mut log = DebugLog::start(&writer, Adapter::Build, None, || true);
    let id = log.id().to_string();
    log.gate(true);
    log.heard();
    log.begin(1, true, false);
    log.call(&proposal(1, "Orchid hummingbird", ""), true);
    log.end(Boundary::Revoked);

    assert!(writer
        .session()
        .record_boundary(br#"{"event":"test_writer_barrier"}"#.to_vec()));
    let contents = wait_for_record(root.path(), "test_writer_barrier");
    let session: Vec<Value> = contents
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|line| line["session_id"] == id)
        .collect();
    let end = session.last().unwrap();
    assert_eq!(
        session
            .iter()
            .filter(|line| line["event"] == "session_end")
            .count(),
        1
    );
    assert_eq!(end["event"], "session_end");
    assert_eq!(end["reason"], "revoked");
    assert!(end.get("arguments").is_none());
}

fn proposal(turn: u64, title: &str, body: &str) -> ToolCall {
    ToolCall {
        turn,
        response_id: "unlogged-response-id".into(),
        call_id: "unlogged-id".into(),
        name: "create_task".into(),
        arguments: json!({"title":title, "body":body, "project":"unlogged-project"})
            .as_object()
            .unwrap()
            .clone(),
        unprompted: false,
    }
}

#[test]
fn only_a_clean_attributed_request_can_supply_dictated_arguments() {
    let root = tempfile::tempdir().unwrap();
    let writer = Writer::new(root.path());
    let mut log = DebugLog::start(&writer, Adapter::Build, None, || true);
    for turn in (1..40).step_by(3) {
        let call = proposal(turn, "Plant a fennel border", "password=buried-marker");
        log.gate(true);
        log.heard();
        log.begin(turn, true, false);
        assert_eq!(
            log.call_arguments(&call, true),
            json!({"title":"Plant a fennel border"})
                .as_object()
                .unwrap()
                .clone()
        );
        assert!(log.call_arguments(&call, false).is_empty());
        log.gate(false);
        assert!(!log.call_arguments(&call, true).is_empty());
        log.heard();
        log.begin(turn + 1, true, false);
        assert!(log
            .call_arguments(&proposal(turn + 1, "muted sentinel", ""), true)
            .is_empty());
        log.gate(true);
        log.begin(turn + 2, true, true);
        assert!(log.call_arguments(&call, true).is_empty());
        assert!(log
            .call_arguments(&proposal(turn + 2, "stale sentinel", ""), true)
            .is_empty());
        log.hold(true);
        assert!(log.call_arguments(&call, true).is_empty());
    }
}

#[test]
fn pre_close_input_remains_attributed_through_reply_and_tool_followup() {
    let root = tempfile::tempdir().unwrap();
    let writer = Writer::new(root.path());
    let mut log = DebugLog::start(&writer, Adapter::Build, None, || true);
    log.gate(true);
    log.heard();
    log.gate(false);
    log.begin(1, true, false);
    assert!(!log
        .call_arguments(&proposal(1, "Mulch the rose bed", ""), true)
        .is_empty());
    log.begin(2, true, true);
    assert!(!log
        .call_arguments(&proposal(2, "Mulch the rose bed", ""), true)
        .is_empty());
    assert!(log
        .call_arguments(&proposal(1, "Stale rose bed", ""), true)
        .is_empty());

    log.gate(true);
    assert!(log
        .call_arguments(&proposal(2, "Stale rose bed", ""), true)
        .is_empty());
    log.gate(false);
    log.begin(3, true, true);
    assert!(log
        .call_arguments(&proposal(3, "Reopened rose bed", ""), true)
        .is_empty());
}

#[test]
fn loss_before_call_delivery_and_legacy_speech_do_not_enable_text() {
    let root = tempfile::tempdir().unwrap();
    let writer = Writer::new(root.path());
    let call = proposal(1, "Safe only with current input", "");
    let mut v1 = DebugLog::start(&writer, Adapter::Build, None, || true);
    v1.gate(true);
    v1.heard();
    v1.begin(1, true, false);
    v1.heard();
    v1.input_loss(false);
    assert!(!v1.heard);
    v1.begin(2, true, true);
    let call = ToolCall { turn: 2, ..call };
    assert!(!v1.call_arguments(&call, true).is_empty());
    v1.input_loss(true);
    v1.gate(false);
    assert!(v1.call_arguments(&call, true).is_empty());

    let mut legacy = DebugLog::start(&writer, Adapter::Edgeinstant, None, || true);
    legacy.gate(true);
    assert!(legacy.call_arguments(&call, false).is_empty());
}

#[test]
fn result_summaries_use_fixed_codes() {
    assert_eq!(
        outcome(r#"{"status":"filed","nested":{"notes":"not for logs"}}"#),
        "filed"
    );
    assert_eq!(
        outcome(r#"{"error":"exception includes private words"}"#),
        "refused"
    );
    assert_eq!(
        outcome(r#"{"status":"invented by the provider"}"#),
        "returned"
    );
    assert_eq!(tool_name("assign_task"), Some("assign_task"));
    assert_eq!(tool_name("private tool name"), None);
}

#[test]
fn lookup_does_not_suppress_ordinary_words_in_later_arguments() {
    let root = tempfile::tempdir().unwrap();
    let writer = Writer::new(root.path());
    let mut log = DebugLog::start(&writer, Adapter::Build, None, || true);
    log.gate(true);
    log.heard();
    log.begin(1, true, false);

    let mut lookup = proposal(1, "", "");
    lookup.name = "find_tasks".into();
    log.call(&lookup, true);
    let result = serde_json::from_value(json!({
        "type":"function_call_output",
        "call_id":lookup.call_id,
        "output":r#"{"tasks":[{"title":"Order the garden tools","body":"Check stock and delivery","id":415927}]}"#,
    }))
    .unwrap();
    log.result(&result);
    assert!(log.calls.is_empty());

    let title = "Check the garden lights";
    let body = "Open the garden gate and test each timer. Check it against 415927.";
    assert_eq!(
        Value::Object(log.call_arguments(&proposal(1, title, body), true)),
        json!({"title":title,"body":body})
    );
}
