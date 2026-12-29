//! Translate scoped native observations into Build's activity and context.

use std::collections::{HashMap, HashSet};

use serde_json::Value;
use time::OffsetDateTime;

use crate::harness::adk::bounded_activity_text;
use crate::harness::usage_limit::UsageLimited;
use crate::harness::{ActivityReport, AgentActivity, ToolOutcome, TurnContext};

use super::chat::Tokens;
use super::events::Event;
use super::session::Shared;

#[derive(Default)]
pub(super) struct Observations {
    text_seen: HashMap<(String, u64), StreamedText>,
    tools: HashSet<String>,
    results: HashSet<String>,
    compaction_open: bool,
    compaction_observed: bool,
    disconnected: bool,
}

#[derive(Default)]
struct StreamedText {
    emitted: usize,
    pending: String,
}

impl Observations {
    pub(super) fn event(&mut self, shared: &Shared, event: &Event) {
        let data = &event.data;
        match event.kind.as_str() {
            "session.text.delta" if !self.disconnected => {
                self.text(shared, data, "delta", false, false)
            }
            "session.text.ended" => self.text(shared, data, "text", false, true),
            "session.reasoning.ended" => self.text(shared, data, "text", true, true),
            "session.tool.input.started" => self.tool(shared, data),
            "session.tool.success" => self.tool_result(shared, data, ToolOutcome::Ok),
            "session.tool.failed" => self.tool_result(shared, data, ToolOutcome::Error),
            "session.compaction.started" => self.compaction(shared, false),
            "session.retry.scheduled" => shared.observe(ActivityReport::bounded_task_update(
                "OpenCode will retry the provider request.",
            )),
            _ => {}
        }
    }

    pub(super) fn disconnected(&mut self) {
        self.disconnected = true;
    }

    fn text(&mut self, shared: &Shared, part: &Value, field: &str, thinking: bool, full: bool) {
        let (Some(id), Some(ordinal), Some(text)) = (
            part["assistantMessageID"].as_str(),
            part["ordinal"].as_u64(),
            part[field].as_str(),
        ) else {
            return;
        };
        if id.len() > 128 {
            return;
        }
        let key = (id.to_owned(), ordinal);
        if self.text_seen.len() >= 2048 && !self.text_seen.contains_key(&key) {
            return;
        }
        let part = self.text_seen.entry(key).or_default();
        if full {
            let offset = text.ceil_char_boundary(part.emitted.min(text.len()));
            part.pending.clear();
            part.pending.push_str(&text[offset..]);
        } else {
            part.pending.push_str(text);
            if part.pending.len() < 220 && !text.contains('\n') {
                return;
            }
        }
        part.emitted = part.emitted.saturating_add(part.pending.len());
        let summary = bounded_activity_text(&std::mem::take(&mut part.pending));
        if summary.trim().is_empty() {
            return;
        }
        shared.observe(ActivityReport::own_work(if thinking {
            AgentActivity::Reasoning { summary }
        } else {
            AgentActivity::Narration { summary }
        }));
    }

    fn tool(&mut self, shared: &Shared, part: &Value) {
        let Some(call_id) = tool_key(part) else {
            return;
        };
        if self.tools.len() < 1024 && self.tools.insert(call_id.clone()) {
            let name = part["name"].as_str().filter(|name| safe_tool_name(name));
            shared.observe(ActivityReport::own_work(AgentActivity::ToolUse {
                call_id,
                summary: name.unwrap_or("OpenCode tool").to_owned(),
            }));
        }
    }

    fn tool_result(&mut self, shared: &Shared, part: &Value, outcome: ToolOutcome) {
        self.tool(shared, part);
        let Some(call_id) = tool_key(part) else {
            return;
        };
        if self.tools.contains(&call_id) && self.results.insert(call_id.clone()) {
            shared.observe(ActivityReport::own_work(AgentActivity::ToolResult {
                call_id,
                outcome,
                summary: String::new(),
            }));
        }
    }

    pub(super) fn finish(&mut self, shared: &Shared) {
        for call_id in self.tools.difference(&self.results) {
            shared.observe(ActivityReport::own_work(AgentActivity::ToolResult {
                call_id: call_id.clone(),
                outcome: ToolOutcome::Unanswered,
                summary: String::new(),
            }));
        }
        self.compaction_open = false;
    }

    fn compaction(&mut self, shared: &Shared, completed: bool) {
        if self.compaction_open != completed {
            return;
        }
        self.compaction_open = !completed;
        shared.observe(ActivityReport::own_work(AgentActivity::Compaction {
            completed,
        }));
        if completed {
            self.compaction_observed = true;
            shared.status.send_modify(|status| {
                status.context = None;
                status.context_reset_count = status.context_reset_count.saturating_add(1);
            });
        }
    }

    pub(super) fn confirm_compaction(&mut self, shared: &Shared) {
        if !self.compaction_observed {
            self.compaction(shared, false);
            self.compaction(shared, true);
        }
    }

    pub(super) fn messages(&mut self, shared: &Shared, messages: &[Value], cache_total: u64) {
        let mut context = None;
        for message in messages.iter().rev() {
            match message["type"].as_str() {
                Some("assistant") => {
                    self.assistant_message(shared, message);
                    context = serde_json::from_value::<Tokens>(message["tokens"].clone())
                        .ok()
                        .filter(|tokens| tokens.context() > 0)
                        .or(context);
                }
                Some("compaction") if message["status"] == "completed" => {
                    self.confirm_compaction(shared);
                    context = None;
                }
                _ => {}
            }
        }
        if let Some(tokens) = context {
            crate::harness::publish_context(
                &shared.status,
                TurnContext {
                    context_tokens: tokens.context(),
                    cache_read_tokens: cache_total,
                },
            );
        }
    }

    fn assistant_message(&mut self, shared: &Shared, message: &Value) {
        let Some(parts) = message["content"].as_array() else {
            return;
        };
        for (ordinal, part) in parts.iter().enumerate() {
            let mut part = part.clone();
            part["assistantMessageID"] = message["id"].clone();
            part["ordinal"] = ordinal.into();
            match part["type"].as_str() {
                Some("text") => self.text(shared, &part, "text", false, true),
                Some("reasoning") => self.text(shared, &part, "text", true, true),
                Some("tool") => match part["state"]["status"].as_str() {
                    Some("completed") => self.tool_result(shared, &part, ToolOutcome::Ok),
                    Some("error") => self.tool_result(shared, &part, ToolOutcome::Error),
                    _ => self.tool(shared, &part),
                },
                _ => {}
            }
        }
    }
}

fn safe_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 80
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

fn tool_key(part: &Value) -> Option<String> {
    let message = part["assistantMessageID"].as_str()?;
    let tool = part["id"].as_str()?;
    // Keep protocol identifiers out of display and cap their stored size.
    (message.len() <= 128 && tool.len() <= 128).then(|| format!("{message}/{tool}"))
}

pub(super) fn limit(error: &Value, now: OffsetDateTime) -> Option<UsageLimited> {
    let status = error["status"].as_u64();
    let kind = error["type"].as_str().unwrap_or_default();
    if status != Some(429)
        && !matches!(
            kind,
            "RateLimitError" | "rate_limit" | "usage_limit_reached" | "provider.rate_limit"
        )
    {
        return None;
    }
    let provider = error["response"]["body"]
        .as_str()
        .and_then(|body| serde_json::from_str::<Value>(body).ok());
    let resets_at = provider
        .as_ref()
        .and_then(|provider| provider["error"]["resets_at"].as_i64())
        .and_then(|timestamp| OffsetDateTime::from_unix_timestamp(timestamp).ok())
        .or_else(|| {
            let milliseconds = error["retryAfterMs"].as_i64().filter(|value| *value >= 0)?;
            now.checked_add(time::Duration::milliseconds(milliseconds))
        })
        .or_else(|| {
            let message = error["message"].as_str()?;
            crate::harness::usage_limit::usage_limit_said(message)
                .resolved(now)
                .resets_at
        });
    Some(UsageLimited {
        said: "The OpenCode provider reached a usage limit.".into(),
        resets_at,
    })
}

pub(super) fn failure(error: &Value) -> &'static str {
    let kind = error["type"].as_str().unwrap_or_default();
    match error["status"].as_u64() {
        Some(401 | 403) => "OpenCode authentication failed. Sign in to the selected provider on this device and retry.",
        Some(404) => "The OpenCode provider could not find this model. Check the exact model ID and retry.",
        Some(500..=599) => "The OpenCode provider is temporarily unavailable. Retry the turn.",
        _ if missing_credentials(kind, error["message"].as_str()) =>
            "OpenCode could not authenticate the selected provider. Sign in on this device and retry.",
        _ => "OpenCode could not finish this turn. Check the model and provider configuration, then retry.",
    }
}

fn missing_credentials(kind: &str, message: Option<&str>) -> bool {
    if matches!(
        kind,
        "AuthError"
            | "AuthenticationError"
            | "MissingCredentialError"
            | "ProviderAuthError"
            | "AI_LoadAPIKeyError"
            | "provider.auth"
    ) {
        return true;
    }
    let Some(message) = message else { return false };
    let message =
        message[..message.floor_char_boundary(message.len().min(1024))].to_ascii_lowercase();
    [
        "api key is missing",
        "missing api key",
        "authentication required",
        "invalid api key",
        "no credential",
    ]
    .iter()
    .any(|clue| message.contains(clue))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn distinguishes_auth_and_quota_without_repeating_provider_diagnostics() {
        let now = OffsetDateTime::from_unix_timestamp(1_790_000_000).unwrap();
        let auth = json!({"type":"AuthError","status":401,"message":"private diagnostics"});
        assert!(failure(&auth).contains("Sign in"));
        assert!(limit(&auth, now).is_none());
        let quota = json!({
            "type":"APIError", "status":429, "retryAfterMs":1000,
            "message":"private diagnostics", "response":{"body":"{\"error\":{\"resets_at\":1790001000,\"details\":\"private diagnostics\"}}"}
        });
        let quota = limit(&quota, now).unwrap();
        assert_eq!(quota.resets_at.unwrap().unix_timestamp(), 1_790_001_000);
        assert!(!quota.said.contains("private diagnostics"));
    }
}
