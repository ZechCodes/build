use super::*;
use crate::http::hosted::webhook_device::{HostedCall, HostedHook};

fn hosted_call(status: &str) -> HostedCall {
    HostedCall {
        delivery_id: "dl_1".into(),
        status: status.into(),
        received_at_ms: 1_000,
        expires_at_ms: 1_000 + 7 * 24 * 3_600_000,
        stored_at_ms: Some(1_100),
        closed_at_ms: None,
        closed_code: None,
        settled_at_ms: None,
        failure_code: None,
        body_bytes: 64,
    }
}

fn hosted_hook(credential_version: u64) -> HostedHook {
    HostedHook {
        hook_id: "hk_1".into(),
        label: "CI".into(),
        state: "active".into(),
        project_id: "proj-1".into(),
        target_agent_id: "agent-1".into(),
        handler_revision: format!("sha256:{}", "ab".repeat(32)),
        created_at_ms: 500,
        pending_count: 0,
        oldest_pending_received_at_ms: None,
        stored_count: 0,
        oldest_stored_received_at_ms: None,
        credential_version,
        rotated_at_ms: Some(600),
        previous_valid_until_ms: None,
        last_call: None,
    }
}

#[test]
fn a_late_successful_settlement_is_delivered_not_expired() {
    let mut call = hosted_call("delivered");
    call.closed_at_ms = Some(2_000);
    call.closed_code = Some("retention_elapsed".into());
    call.settled_at_ms = Some(3_000);

    let view = call_view(&call, None);
    assert_eq!(view.state, "delivered");
    assert_eq!(view.failure_code, None);
    assert_eq!(view.settled_at_ms, Some(3_000));

    let mut hook = hosted_hook(1);
    hook.last_call = Some(call);
    let listed = hook_view(&hook, &HookContext::default());
    let last = listed.last_call.unwrap();
    assert_eq!(
        (last.state.as_str(), last.failure_code),
        ("delivered", None)
    );
}

#[test]
fn a_timeout_settled_after_deletion_shows_the_timeout_at_settlement_in_both_views() {
    let mut call = hosted_call("script_failed");
    call.closed_at_ms = Some(2_000);
    call.closed_code = Some("hook_revoked".into());
    call.settled_at_ms = Some(3_000);
    call.failure_code = Some("script_timeout".into());

    let view = call_view(&call, None);
    assert_eq!(view.state, "script_failed");
    assert_eq!(view.failure_code.as_deref(), Some("script_timeout"));
    assert_eq!(view.settled_at_ms, Some(3_000));

    let mut hook = hosted_hook(1);
    hook.state = "revoked".into();
    hook.last_call = Some(call);
    let last = hook_view(&hook, &HookContext::default()).last_call.unwrap();
    assert_eq!(last.failure_code.as_deref(), Some("script_timeout"));
    assert_eq!(last.settled_at_ms, Some(3_000));
}

#[test]
fn only_expired_and_cancelled_calls_take_their_closed_code() {
    let mut expired = hosted_call("expired");
    expired.closed_at_ms = Some(9_000);
    expired.closed_code = Some("retention_elapsed".into());
    let view = call_view(&expired, None);
    assert_eq!(view.failure_code.as_deref(), Some("retention_elapsed"));
    assert_eq!(view.settled_at_ms, Some(9_000));

    let mut cancelled = hosted_call("cancelled");
    cancelled.closed_at_ms = Some(9_500);
    cancelled.closed_code = Some("pairing_replaced".into());
    assert_eq!(
        call_view(&cancelled, None).failure_code.as_deref(),
        Some("pairing_replaced")
    );

    let mut refused = hosted_call("refused");
    refused.closed_code = Some("hook_revoked".into());
    refused.failure_code = Some("target_closed".into());
    refused.settled_at_ms = Some(4_000);
    let view = call_view(&refused, None);
    assert_eq!(view.failure_code.as_deref(), Some("target_closed"));
    assert_eq!(view.settled_at_ms, Some(4_000));
}

#[test]
fn local_progress_overlays_a_stored_call_but_never_a_terminal_one() {
    let running = LocalProgress {
        state: LocalState::Running,
        attempts: 2,
        failure_code: None,
        settled_at_ms: None,
    };
    let view = call_view(&hosted_call("stored"), Some(&running));
    assert_eq!((view.state.as_str(), view.attempts), ("running", 2));

    let failed = LocalProgress {
        state: LocalState::ScriptFailed,
        attempts: 1,
        failure_code: Some("script_timeout".into()),
        settled_at_ms: Some(5_000),
    };
    let view = call_view(&hosted_call("pending"), Some(&failed));
    assert_eq!(view.state, "script_failed");
    assert_eq!(view.failure_code.as_deref(), Some("script_timeout"));

    let mut delivered = hosted_call("delivered");
    delivered.settled_at_ms = Some(6_000);
    let view = call_view(&delivered, Some(&failed));
    assert_eq!(
        (view.state.as_str(), view.failure_code),
        ("delivered", None)
    );
}

#[test]
fn pending_count_adds_hosted_queued_and_device_held_calls_once() {
    let mut hook = hosted_hook(1);
    hook.pending_count = 2;
    hook.oldest_pending_received_at_ms = Some(3_000);
    hook.stored_count = 3;
    hook.oldest_stored_received_at_ms = Some(1_000);

    let view = hook_view(&hook, &HookContext::default());
    assert_eq!(view.pending.count, 5);
    assert_eq!(view.pending.oldest_received_at_ms, Some(1_000));

    hook.stored_count = 0;
    hook.oldest_stored_received_at_ms = None;
    let view = hook_view(&hook, &HookContext::default());
    assert_eq!(
        (view.pending.count, view.pending.oldest_received_at_ms),
        (2, Some(3_000))
    );
}

#[test]
fn a_hosted_rotation_marks_the_credential_issued_even_if_the_reply_was_lost() {
    let context = HookContext::default();
    assert!(!hook_view(&hosted_hook(1), &context).credential.issued);
    assert!(hook_view(&hosted_hook(2), &context).credential.issued);
}

fn recorded(key_version: u64) -> HookContext {
    HookContext {
        recorded_credential: Some(WebhookCredentialMeta {
            key_version,
            rotated_at_ms: 7_000,
            previous_valid_until_ms: None,
        }),
        ..HookContext::default()
    }
}

#[test]
fn a_fresh_hosted_version_one_is_not_issued_whatever_the_bridge_remembers() {
    let mut hint = recorded(1);
    let credential = hook_view(&hosted_hook(1), &hint).credential;
    assert_eq!((credential.key_version, credential.issued), (1, false));

    hint.recorded_credential = None;
    assert!(!hook_view(&hosted_hook(1), &hint).credential.issued);
}

#[test]
fn a_stale_hosted_row_racing_a_recorded_rotation_is_discarded() {
    let credential = hook_view(&hosted_hook(2), &recorded(3)).credential;
    assert_eq!(credential.key_version, 3);
    assert_eq!(credential.rotated_at_ms, Some(7_000));
    assert!(credential.issued);

    let newer = hook_view(&hosted_hook(4), &recorded(3)).credential;
    assert_eq!((newer.key_version, newer.rotated_at_ms), (4, Some(600)));
    assert!(newer.issued);
}

#[test]
fn handler_codes_are_reported_in_settings_terms() {
    let progress =
        LocalProgress::from_inbox("script_failed", 1, Some("handler_timed_out"), Some(5));
    assert_eq!(
        progress.unwrap().failure_code.as_deref(),
        Some("script_timeout")
    );
    let progress = LocalProgress::from_inbox("refused", 1, Some("delivery_failed"), Some(5));
    assert_eq!(
        progress.unwrap().failure_code.as_deref(),
        Some("delivery_failed")
    );
}

#[test]
fn an_unknown_hosted_call_status_reaches_settings_as_unknown() {
    let view = call_view(&hosted_call("<b>later</b>"), None);
    assert_eq!(view.state, "unknown");
}

#[test]
fn an_unknown_hosted_hook_state_reaches_settings_as_unknown() {
    let mut hosted = hosted_hook(1);
    hosted.state = "frozen\u{7}".into();
    assert_eq!(hook_view(&hosted, &HookContext::default()).state, "unknown");
}

#[test]
fn every_contract_hook_state_passes_through() {
    for state in ["active", "revoked", "target_missing", "pairing_replaced"] {
        let mut hosted = hosted_hook(1);
        hosted.state = state.into();
        assert_eq!(hook_view(&hosted, &HookContext::default()).state, state);
    }
}

#[test]
fn a_malformed_hosted_failure_code_reaches_settings_as_unknown() {
    let mut call = hosted_call("refused");
    call.failure_code = Some("Bad Code\n".into());
    assert_eq!(
        call_view(&call, None).failure_code.as_deref(),
        Some("unknown")
    );
    let mut call = hosted_call("expired");
    call.closed_code = Some("x".repeat(65));
    assert_eq!(
        call_view(&call, None).failure_code.as_deref(),
        Some("unknown")
    );
    let mut call = hosted_call("refused");
    call.failure_code = Some("target_missing".into());
    assert_eq!(
        call_view(&call, None).failure_code.as_deref(),
        Some("target_missing")
    );
}

#[test]
fn a_hosted_label_outside_the_label_rules_reaches_settings_empty() {
    for label in ["", "   ", "line\nbreak", &"x".repeat(121)] {
        let mut hosted = hosted_hook(1);
        hosted.label = label.into();
        assert_eq!(
            hook_view(&hosted, &HookContext::default()).label,
            "",
            "{label:?}"
        );
    }
    let mut hosted = hosted_hook(1);
    hosted.label = "Deploys · main".into();
    assert_eq!(
        hook_view(&hosted, &HookContext::default()).label,
        "Deploys · main"
    );
}
