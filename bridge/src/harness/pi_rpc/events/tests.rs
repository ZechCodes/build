use serde_json::json;
use time::OffsetDateTime;

use crate::harness::{usage_limit::UsageLimited, AgentStatus};

use super::errors::{AUTHENTICATION_FAILED, PROVIDER_ERROR, PROVIDER_UNAVAILABLE};
use super::*;

#[derive(Default)]
struct Capture {
    view: Observations,
    reports: Vec<ActivityReport>,
}

impl Capture {
    fn event(&mut self, status: &watch::Sender<SessionStatusSnapshot>, event: Value) {
        self.view
            .event(&event, status, |report| self.reports.push(report));
    }

    fn summaries(&self) -> Vec<&str> {
        self.reports
            .iter()
            .map(|report| report.activity.summary())
            .collect()
    }
}

fn status() -> watch::Sender<SessionStatusSnapshot> {
    watch::channel(SessionStatusSnapshot::new(AgentStatus::Working)).0
}

#[test]
fn streams_text_and_reconciles_authoritative_message_once() {
    let mut capture = Capture::default();
    let status = status();
    let prefix = "Ready to edit.\n";
    capture.event(
        &status,
        json!({
            "type":"message_update", "assistantMessageEvent":{
                "type":"text_delta","contentIndex":0,"delta":prefix
            }
        }),
    );
    assert_eq!(capture.summaries(), ["Ready to edit."]);
    capture.event(
        &status,
        json!({
            "type":"message_update", "assistantMessageEvent":{
                "type":"text_end","contentIndex":0,"content":format!("{prefix}Writing now.")
            }
        }),
    );
    capture.event(
        &status,
        json!({
            "type":"message_end", "message":{
                "role":"assistant","stopReason":"toolUse","content":[
                    {"type":"text","text":format!("{prefix}Writing now.")},
                    {"type":"thinking","thinking":"Use the existing API."}
                ], "usage":{"totalTokens":180,"cacheRead":50}
            }
        }),
    );
    assert_eq!(
        capture.summaries(),
        ["Ready to edit.", "Writing now.", "Use the existing API."]
    );
    assert_eq!(
        status.borrow().context,
        Some(TurnContext {
            context_tokens: 180,
            cache_read_tokens: 50
        })
    );
}

#[test]
fn shows_edit_activity_without_copying_tool_arguments_or_diff() {
    let mut capture = Capture::default();
    let status = status();
    capture.event(
        &status,
        json!({
            "type":"tool_execution_start","toolCallId":"write1","toolName":"edit",
            "args":{"path":"src/lib.rs","newText":"synthetic-private-argument"}
        }),
    );
    assert_eq!(capture.summaries(), ["edit src/lib.rs"]);
    capture.event(
        &status,
        json!({
            "type":"tool_execution_update","toolCallId":"write1","toolName":"edit",
            "partialResult":{"content":[{"type":"text","text":"synthetic-private-output"}]}
        }),
    );
    capture.event(
        &status,
        json!({
            "type":"tool_execution_end","toolCallId":"write1","toolName":"edit","isError":false,
            "result":{"details":{"diff":"synthetic-private-diff"}}
        }),
    );
    capture.event(
        &status,
        json!({
            "type":"tool_execution_start","toolCallId":"shell1","toolName":"bash",
            "args":{"command":"synthetic-private-command"}
        }),
    );
    capture.view.finish(|report| capture.reports.push(report));
    assert_eq!(
        capture.summaries(),
        [
            "edit src/lib.rs",
            "File updated. Open Changes to review it.",
            "bash",
            ""
        ]
    );
    assert!(matches!(
        capture.reports[1].activity,
        AgentActivity::ToolResult {
            outcome: ToolOutcome::Ok,
            ..
        }
    ));
    assert!(matches!(
        capture.reports[3].activity,
        AgentActivity::ToolResult {
            outcome: ToolOutcome::Unanswered,
            ..
        }
    ));
}

#[test]
fn observes_retry_and_compaction_without_reporting_a_failed_summary_as_compacted() {
    let mut capture = Capture::default();
    let status = status();
    capture.view.session_stats(
        &json!({
            "contextUsage":{"tokens":182},"tokens":{"cacheRead":51}
        }),
        &status,
    );
    capture.event(
        &status,
        json!({"type":"auto_retry_start","errorMessage":"synthetic-private"}),
    );
    capture.event(
        &status,
        json!({"type":"compaction_start","reason":"overflow"}),
    );
    capture.event(
        &status,
        json!({"type":"compaction_end","errorMessage":"synthetic-private","aborted":false}),
    );
    assert_eq!(status.borrow().context.unwrap().context_tokens, 182);
    assert_eq!(status.borrow().context.unwrap().cache_read_tokens, 0);
    assert_eq!(status.borrow().context_reset_count, 0);
    capture.event(
        &status,
        json!({"type":"compaction_start","reason":"overflow"}),
    );
    // The compact reply can be observed before the queued final event.
    capture.view.finish(|report| capture.reports.push(report));
    capture.event(
        &status,
        json!({
            "type":"compaction_end","result":{"summary":"synthetic-private","tokensBefore":182},
            "aborted":false,"willRetry":true
        }),
    );
    assert_eq!(status.borrow().context, None);
    assert_eq!(status.borrow().context_reset_count, 1);
    assert_eq!(
        capture.summaries(),
        [
            "Pi will retry the provider request.",
            "Compacting",
            "Pi could not compact the conversation.",
            "Compacting",
            "Compacted"
        ]
    );
}

#[test]
fn recognizes_native_provider_refusals_without_disclosing_diagnostics() {
    let now = OffsetDateTime::from_unix_timestamp(1_790_000_000).unwrap();
    let outcome = |error: &str| {
        assistant_outcome(
            &json!({
                "role":"assistant","stopReason":"error","errorMessage":error
            }),
            now,
        )
    };
    let quota = outcome(
        r#"429: {"type":"usage_limit_reached","resets_at":1790001000,"message":"synthetic-private"}"#,
    );
    assert_eq!(
        quota,
        Some(AssistantOutcome::Limited(UsageLimited {
            said: "The Pi provider reached a usage limit.".into(),
            resets_at: Some(OffsetDateTime::from_unix_timestamp(1_790_001_000).unwrap()),
        }))
    );
    let codex_quota =
        outcome("You have hit your ChatGPT usage limit (pro plan). Try again in ~17 min.");
    assert_eq!(
        codex_quota,
        Some(AssistantOutcome::Limited(UsageLimited {
            said: "The Pi provider reached a usage limit.".into(),
            resets_at: Some(now + time::Duration::minutes(17)),
        }))
    );
    for (input, expected) in [
        (
            r#"404: {"type":"invalid_request_error","code":"model_not_found","message":"synthetic-private"}"#,
            AssistantOutcome::ModelRejected,
        ),
        (
            r#"400: {"type":"invalid_request_error","code":"model_not_supported","message":"synthetic-private"}"#,
            AssistantOutcome::ModelRejected,
        ),
        (
            r#"401: {"type":"authentication_error","message":"synthetic-private"}"#,
            AssistantOutcome::Failed(AUTHENTICATION_FAILED),
        ),
        (
            "529 overloaded: synthetic-private",
            AssistantOutcome::Failed(PROVIDER_UNAVAILABLE),
        ),
        (
            "connection closed with synthetic-private",
            AssistantOutcome::Failed(PROVIDER_ERROR),
        ),
    ] {
        assert_eq!(outcome(input), Some(expected));
    }
    assert_eq!(
        assistant_outcome(
            &json!({
                "role":"assistant","stopReason":"stop","content":[{"type":"text","text":"429 usage_limit_reached"}]
            }),
            now
        ),
        Some(AssistantOutcome::Success)
    );
}

#[test]
fn ignores_native_diagnostic_content_and_usage_on_provider_failure() {
    let mut capture = Capture::default();
    let status = status();
    capture.event(
        &status,
        json!({
            "type":"message_end","message":{
                "role":"assistant","stopReason":"error","errorMessage":"401: synthetic-private",
                "content":[{"type":"text","text":"synthetic-private"}],
                "usage":{"totalTokens":91,"cacheRead":82}
            }
        }),
    );
    assert!(capture.reports.is_empty());
    assert_eq!(status.borrow().context, None);
}
