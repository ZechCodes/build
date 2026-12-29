//! Project Pi's session events onto Build activity without exporting native records.

use std::collections::BTreeMap;
use std::path::{Component, Path};

use serde_json::Value;
use tokio::sync::watch;

use crate::harness::adk::bounded_activity_text;
use crate::harness::{
    publish_context, ActivityReport, AgentActivity, SessionStatusSnapshot, ToolOutcome, TurnContext,
};

mod errors;

use errors::successful;
pub(super) use errors::{assistant_outcome, failure_outcome, AssistantOutcome, MODEL_UNAVAILABLE};

const TEXT_BATCH_BYTES: usize = 240;
const MAX_PARTS: u64 = 128;
const MAX_TOOLS: usize = 1024;
const MAX_TOOL_ID: usize = 256;

#[derive(Default)]
pub(super) struct Observations {
    parts: BTreeMap<u64, TextPart>,
    tools: BTreeMap<String, ObservedTool>,
    cache_read: u64,
    compacting: bool,
}

#[derive(Default)]
struct TextPart {
    thinking: bool,
    emitted_bytes: usize,
    pending: String,
}

struct ObservedTool {
    edits_file: bool,
    completed: bool,
}

impl Observations {
    pub(super) fn event(
        &mut self,
        event: &Value,
        status: &watch::Sender<SessionStatusSnapshot>,
        mut report: impl FnMut(ActivityReport),
    ) {
        match event["type"].as_str() {
            Some("message_start") if event["message"]["role"] == "assistant" => {
                self.finish_text(&mut report);
            }
            Some("message_update") => {
                self.update_text(&event["assistantMessageEvent"], &mut report)
            }
            Some("message_end") => self.end_message(&event["message"], status, &mut report),
            Some("tool_execution_start" | "tool_execution_update" | "tool_execution_end") => {
                self.tool_event(event, &mut report);
            }
            Some("compaction_start") => self.begin_compaction(&mut report),
            Some("compaction_end") => self.end_compaction(event, status, &mut report),
            Some("auto_retry_start") => report(ActivityReport::bounded_task_update(
                "Pi will retry the provider request.",
            )),
            Some("summarization_retry_scheduled") => report(ActivityReport::bounded_task_update(
                "Pi will retry generating the conversation summary.",
            )),
            Some("extension_error") => report(ActivityReport::bounded_task_update(
                "A Pi extension reported an error. Check this session’s extension configuration.",
            )),
            _ => {}
        }
    }

    pub(super) fn session_stats(
        &self,
        stats: &Value,
        status: &watch::Sender<SessionStatusSnapshot>,
    ) {
        if let Some(tokens) = stats["contextUsage"]["tokens"].as_u64() {
            self.publish_context(status, tokens);
        }
    }

    pub(super) fn finish(&mut self, mut report: impl FnMut(ActivityReport)) {
        self.finish_text(&mut report);
        for (call_id, tool) in std::mem::take(&mut self.tools) {
            if !tool.completed {
                report(tool_result(call_id, ToolOutcome::Unanswered, ""));
            }
        }
    }

    fn update_text(&mut self, update: &Value, report: &mut impl FnMut(ActivityReport)) {
        let Some(index) = update["contentIndex"]
            .as_u64()
            .filter(|index| *index < MAX_PARTS)
        else {
            return;
        };
        match update["type"].as_str() {
            Some(kind @ ("text_delta" | "thinking_delta")) => {
                if let Some(delta) = update["delta"].as_str() {
                    self.parts.entry(index).or_default().append(
                        delta,
                        kind == "thinking_delta",
                        report,
                    );
                }
            }
            Some(kind @ ("text_end" | "thinking_end")) => {
                if let Some(content) = update["content"].as_str() {
                    self.parts.entry(index).or_default().complete(
                        content,
                        kind == "thinking_end",
                        report,
                    );
                }
            }
            _ => {}
        }
    }

    fn end_message(
        &mut self,
        message: &Value,
        status: &watch::Sender<SessionStatusSnapshot>,
        report: &mut impl FnMut(ActivityReport),
    ) {
        if message["role"] != "assistant" {
            return;
        }
        if message["stopReason"] == "error" {
            self.parts.clear();
            return;
        }
        self.complete_message_text(&message["content"], report);
        if successful(message) {
            let usage = &message["usage"];
            self.cache_read = self
                .cache_read
                .saturating_add(usage["cacheRead"].as_u64().unwrap_or(0));
            if let Some(tokens) = usage["totalTokens"].as_u64().filter(|tokens| *tokens > 0) {
                self.publish_context(status, tokens);
            }
        }
    }

    fn complete_message_text(&mut self, content: &Value, report: &mut impl FnMut(ActivityReport)) {
        if let Some(parts) = content.as_array() {
            for (index, part) in parts.iter().take(MAX_PARTS as usize).enumerate() {
                let (thinking, text) = match part["type"].as_str() {
                    Some("text") => (false, &part["text"]),
                    Some("thinking") => (true, &part["thinking"]),
                    _ => continue,
                };
                if let Some(text) = text.as_str() {
                    self.parts
                        .entry(index as u64)
                        .or_default()
                        .complete(text, thinking, report);
                }
            }
        }
        self.finish_text(report);
    }

    fn finish_text(&mut self, report: &mut impl FnMut(ActivityReport)) {
        for part in std::mem::take(&mut self.parts).into_values() {
            observe_text(&part.pending, part.thinking, report);
        }
    }

    fn tool_event(&mut self, event: &Value, report: &mut impl FnMut(ActivityReport)) {
        let Some(id) = event["toolCallId"]
            .as_str()
            .filter(|id| safe_id(id, MAX_TOOL_ID))
        else {
            return;
        };
        if self.tools.len() >= MAX_TOOLS && !self.tools.contains_key(id) {
            return;
        }
        let tool = self.tools.entry(id.to_owned()).or_insert_with(|| {
            let name = event["toolName"]
                .as_str()
                .filter(|name| safe_id(name, 80))
                .unwrap_or("Pi tool");
            let path = matches!(name, "edit" | "write")
                .then(|| relative_tool_path(&event["args"]["path"]))
                .flatten();
            let summary = path.map_or_else(|| name.to_owned(), |path| format!("{name} {path}"));
            report(ActivityReport::own_work(AgentActivity::ToolUse {
                call_id: id.into(),
                summary,
            }));
            ObservedTool {
                edits_file: path.is_some(),
                completed: false,
            }
        });
        if event["type"] != "tool_execution_end" || tool.completed {
            return;
        }
        tool.completed = true;
        let (outcome, summary) = match event["isError"].as_bool() {
            Some(true) => (ToolOutcome::Error, ""),
            Some(false) if tool.edits_file => {
                (ToolOutcome::Ok, "File updated. Open Changes to review it.")
            }
            Some(false) => (ToolOutcome::Ok, ""),
            None => (ToolOutcome::Unanswered, ""),
        };
        report(tool_result(id.into(), outcome, summary));
    }

    fn begin_compaction(&mut self, report: &mut impl FnMut(ActivityReport)) {
        if !std::mem::replace(&mut self.compacting, true) {
            report(ActivityReport::own_work(AgentActivity::Compaction {
                completed: false,
            }));
        }
    }

    fn end_compaction(
        &mut self,
        event: &Value,
        status: &watch::Sender<SessionStatusSnapshot>,
        report: &mut impl FnMut(ActivityReport),
    ) {
        if !std::mem::take(&mut self.compacting) {
            return;
        }
        if event["aborted"] == true {
            report(ActivityReport::bounded_task_update(
                "Pi stopped compacting the conversation.",
            ));
        } else if event["result"].is_object() {
            status.send_modify(|status| {
                status.context = None;
                status.context_reset_count = status.context_reset_count.saturating_add(1);
            });
            report(ActivityReport::own_work(AgentActivity::Compaction {
                completed: true,
            }));
        } else {
            report(ActivityReport::bounded_task_update(
                "Pi could not compact the conversation.",
            ));
        }
    }

    fn publish_context(&self, status: &watch::Sender<SessionStatusSnapshot>, tokens: u64) {
        publish_context(
            status,
            TurnContext {
                context_tokens: tokens,
                cache_read_tokens: self.cache_read,
            },
        );
    }
}

impl TextPart {
    fn append(&mut self, delta: &str, thinking: bool, report: &mut impl FnMut(ActivityReport)) {
        self.thinking = thinking;
        let bytes = self.pending.len().saturating_add(delta.len());
        if bytes < TEXT_BATCH_BYTES && !delta.contains('\n') {
            self.pending.push_str(delta);
            return;
        }
        // Process one bounded excerpt from a large delta, recording its full position.
        self.pending
            .push_str(&delta[..delta.floor_char_boundary(delta.len().min(24 * 1024))]);
        observe_text(&std::mem::take(&mut self.pending), thinking, report);
        self.emitted_bytes = self.emitted_bytes.saturating_add(bytes);
    }

    fn complete(&mut self, content: &str, thinking: bool, report: &mut impl FnMut(ActivityReport)) {
        let offset = content.ceil_char_boundary(self.emitted_bytes.min(content.len()));
        observe_text(&content[offset..], thinking, report);
        self.emitted_bytes = self.emitted_bytes.max(content.len());
        self.pending.clear();
    }
}

fn observe_text(text: &str, thinking: bool, report: &mut impl FnMut(ActivityReport)) {
    let summary = bounded_activity_text(text);
    if !summary.is_empty() {
        report(ActivityReport::own_work(if thinking {
            AgentActivity::Reasoning { summary }
        } else {
            AgentActivity::Narration { summary }
        }));
    }
}

fn safe_id(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':' | b'/')
        })
}

fn relative_tool_path(value: &Value) -> Option<&str> {
    let path = value.as_str()?.trim();
    (!path.is_empty()
        && path.len() <= 512
        && !path.chars().any(char::is_control)
        && Path::new(path)
            .components()
            .all(|part| matches!(part, Component::Normal(_) | Component::CurDir)))
    .then_some(path)
}

fn tool_result(call_id: String, outcome: ToolOutcome, summary: &str) -> ActivityReport {
    ActivityReport::own_work(AgentActivity::ToolResult {
        call_id,
        outcome,
        summary: summary.into(),
    })
}

#[cfg(test)]
mod tests;
