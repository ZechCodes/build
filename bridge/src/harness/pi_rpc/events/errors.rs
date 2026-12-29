//! Classify native provider diagnostics into a small, safe vocabulary.

use serde_json::Value;
use time::OffsetDateTime;

use crate::harness::usage_limit::{usage_limit_said, UsageLimited};

const MAX_DIAGNOSTIC_BYTES: usize = 8192;

pub(in crate::harness::pi_rpc) const MODEL_UNAVAILABLE: &str =
    "The Pi provider rejected this model. Choose a model your account can use, then send your message again.";
pub(super) const AUTHENTICATION_FAILED: &str =
    "Pi could not authenticate with the selected provider. Sign in with Pi on this device, then send your message again.";
pub(super) const PROVIDER_UNAVAILABLE: &str =
    "The Pi provider is temporarily unavailable. Try sending your message again.";
pub(super) const PROVIDER_ERROR: &str =
    "The Pi provider could not finish this turn. Check the selected model and provider configuration, then try again.";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::harness::pi_rpc) enum AssistantOutcome {
    Success,
    Aborted,
    ModelRejected,
    Failed(&'static str),
    Limited(UsageLimited),
}

pub(in crate::harness::pi_rpc) fn assistant_outcome(
    message: &Value,
    now: OffsetDateTime,
) -> Option<AssistantOutcome> {
    if message["role"] != "assistant" {
        return None;
    }
    match message["stopReason"].as_str()? {
        "error" => Some(failure_outcome(
            message["errorMessage"].as_str().unwrap_or_default(),
            now,
        )),
        "aborted" => Some(AssistantOutcome::Aborted),
        reason if successful_reason(reason) => Some(AssistantOutcome::Success),
        _ => None,
    }
}

pub(super) fn successful(message: &Value) -> bool {
    message["stopReason"]
        .as_str()
        .is_some_and(successful_reason)
}

fn successful_reason(reason: &str) -> bool {
    matches!(reason, "stop" | "length" | "toolUse")
}

pub(in crate::harness::pi_rpc) fn failure_outcome(
    diagnostic: &str,
    now: OffsetDateTime,
) -> AssistantOutcome {
    let diagnostic = diagnostic
        [..diagnostic.floor_char_boundary(diagnostic.len().min(MAX_DIAGNOSTIC_BYTES))]
        .trim();
    let status = diagnostic
        .strip_prefix("HTTP ")
        .unwrap_or(diagnostic)
        .split([':', ' '])
        .next()
        .and_then(|word| word.parse::<u16>().ok());
    let body = diagnostic
        .find('{')
        .and_then(|start| serde_json::from_str::<Value>(&diagnostic[start..]).ok());
    let error = body
        .as_ref()
        .map(|body| body.get("error").unwrap_or(body))
        .unwrap_or(&Value::Null);
    let text = diagnostic.to_ascii_lowercase();
    if let Some(limit) = provider_limit(status, error, &text, diagnostic, now) {
        return AssistantOutcome::Limited(limit);
    }
    if status == Some(404) || model_refusal(error, &text) {
        return AssistantOutcome::ModelRejected;
    }
    let summary = match status {
        Some(401 | 403) => AUTHENTICATION_FAILED,
        _ if authentication_refusal(error, &text) => AUTHENTICATION_FAILED,
        Some(408 | 500..=599) => PROVIDER_UNAVAILABLE,
        _ => PROVIDER_ERROR,
    };
    AssistantOutcome::Failed(summary)
}

fn provider_limit(
    status: Option<u16>,
    error: &Value,
    text: &str,
    diagnostic: &str,
    now: OffsetDateTime,
) -> Option<UsageLimited> {
    let reported_limit = status == Some(429)
        || error_kind(
            error,
            &[
                "usage_limit_reached",
                "usage_not_included",
                "rate_limit_error",
                "rate_limit_exceeded",
                "insufficient_quota",
            ],
        );
    let plain_limit = status.is_none()
        && error.is_null()
        && mentions(
            text,
            &[
                "hit your usage limit",
                "hit your chatgpt usage limit",
                "usage limit reached",
                "rate limit exceeded",
                "too many requests",
            ],
        );
    if !(reported_limit || plain_limit) {
        return None;
    }
    let reset = error["resets_at"]
        .as_i64()
        .and_then(|timestamp| OffsetDateTime::from_unix_timestamp(timestamp).ok())
        .or_else(|| {
            let seconds = error["resets_in_seconds"]
                .as_i64()
                .filter(|seconds| *seconds >= 0)?;
            now.checked_add(time::Duration::seconds(seconds))
        })
        .or_else(|| codex_reset(text, now))
        .or_else(|| usage_limit_said(diagnostic).resolved(now).resets_at);
    Some(UsageLimited {
        said: "The Pi provider reached a usage limit.".into(),
        resets_at: reset,
    })
}

// Pi's ChatGPT provider can convert an exact upstream reset into this
// approximate number of minutes before emitting the assistant error.
fn codex_reset(text: &str, now: OffsetDateTime) -> Option<OffsetDateTime> {
    if !text.contains("hit your chatgpt usage limit") {
        return None;
    }
    let (_, waiting) = text.rsplit_once("try again in ~")?;
    let (minutes, _) = waiting.split_once(" min.")?;
    let minutes = i64::from(minutes.parse::<u32>().ok()?);
    now.checked_add(time::Duration::minutes(minutes))
}

fn model_refusal(error: &Value, text: &str) -> bool {
    error_kind(
        error,
        &[
            "model_not_found",
            "model_not_supported",
            "model_not_available",
            "model_access_denied",
        ],
    ) || mentions(
        text,
        &[
            "unsupported model",
            "no access to model",
            "model is not supported",
            "model is not available",
            "no model selected",
        ],
    )
}

fn authentication_refusal(error: &Value, text: &str) -> bool {
    error_kind(
        error,
        &["authentication_error", "invalid_api_key", "invalid_token"],
    ) || mentions(
        text,
        &[
            "no api key",
            "missing api key",
            "invalid api key",
            "authentication required",
            "not logged in",
            "failed to refresh",
        ],
    )
}

fn error_kind(error: &Value, kinds: &[&str]) -> bool {
    ["type", "code"].iter().any(|field| {
        error[field]
            .as_str()
            .is_some_and(|kind| kinds.contains(&kind))
    })
}

fn mentions(text: &str, clues: &[&str]) -> bool {
    clues.iter().any(|clue| text.contains(clue))
}
