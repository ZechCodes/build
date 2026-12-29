use super::*;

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
fn only_current_clean_open_gate_can_supply_dictated_arguments() {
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
fn loss_before_call_delivery_and_legacy_speech_do_not_enable_text() {
    let root = tempfile::tempdir().unwrap();
    let writer = Writer::new(root.path());
    let call = proposal(1, "Safe only with current input", "");
    let mut v1 = DebugLog::start(&writer, Adapter::Build, None, || true);
    v1.gate(true);
    v1.heard();
    v1.begin(1, true, false);
    assert!(!v1.call_arguments(&call, true).is_empty());
    v1.boundary();
    assert!(v1.call_arguments(&call, false).is_empty());

    let mut legacy = DebugLog::start(&writer, Adapter::Edgeinstant, None, || true);
    legacy.gate(true);
    assert!(legacy.call_arguments(&call, false).is_empty());
}

#[test]
fn result_summaries_use_fixed_codes_and_refuse_to_echo_values_or_keys() {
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
    assert_eq!(tool_name("private tool name"), None);
    let mut filter = Filter::default();
    filter.exclude(&json!({"syntheticHiddenKey": {"report": "syntheticHiddenValue"}}));
    for echo in ["synthetichiddenkey", "SYNTHETICHIDDENVALUE"] {
        assert!(!filter.accepts(echo));
    }
}
