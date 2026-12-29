//! Opt-in voice diagnostics. Only this module constructs records for storage.

mod filter;
mod storage;
#[cfg(test)]
mod tests;

use std::{collections::HashMap, sync::Arc, time::Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use super::{
    config::Adapter,
    tools::{ToolCall, ToolResult, MAX_OPEN_CALLS},
};
use filter::Filter;
use storage::SessionWriter;
pub(in crate::voice) use storage::{Writer, DIRECTORY};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Decision {
    Asked,
    Approved,
    Declined,
    Withdrawn,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    Open,
    Ptt,
}

#[derive(Clone, Copy)]
pub(super) enum Boundary {
    Stopped,
    Revoked,
}

impl Boundary {
    fn reason(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Revoked => "revoked",
        }
    }
}

struct Call {
    name: &'static str,
    number: u64,
    started: Instant,
    permission: Option<Decision>,
}

pub(super) struct DebugLog<'a> {
    writer: &'a Writer,
    current: Arc<dyn Fn() -> bool + Send + Sync>,
    metadata: SessionWriter,
    text: Option<SessionWriter>,
    id: Uuid,
    filter: Filter,
    gate: bool,
    heard: bool,
    turn: Option<u64>,
    calls: HashMap<String, Call>,
    number: u64,
    client_seen: bool,
}

impl<'a> DebugLog<'a> {
    pub(super) fn start(
        writer: &'a Writer,
        adapter: Adapter,
        model: Option<&str>,
        current: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        let current: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(current);
        let log = Self {
            writer,
            metadata: guarded_session(writer, &current),
            current,
            text: None,
            id: Uuid::new_v4(),
            filter: Filter::default(),
            gate: false,
            heard: false,
            turn: None,
            calls: HashMap::new(),
            number: 0,
            client_seen: false,
        };
        let mut event = json!({"event":"session_start", "bridge_version":env!("CARGO_PKG_VERSION"),
            "wire_version":crate::api::API_VERSION, "adapter":adapter.as_str()});
        if let Some(model) = model.filter(|label| label.len() <= 64 && log.filter.accepts(label)) {
            let label = if adapter == Adapter::Build {
                "registration"
            } else {
                "model"
            };
            event[label] = json!(model);
        }
        log.record(event);
        log
    }

    pub(super) fn id(&self) -> Uuid {
        self.id
    }

    pub(super) fn provider_ready(&self, service_debug: bool) {
        self.record(
            json!({"event":"provider_ready", "protocol_version":1, "service_debug":service_debug}),
        );
    }

    pub(super) fn client(&mut self, version: &str, mode: Option<Mode>) {
        if self.client_seen || !valid_app_version(version) {
            return;
        }
        self.client_seen = true;
        let mut event = json!({"event":"client", "app_version":version});
        if let Some(mode) = mode {
            event["mode"] = json!(mode);
        }
        self.record(event);
    }

    pub(super) fn gate(&mut self, open: bool) {
        self.boundary();
        self.gate = open;
        self.record(json!({"event":"gate", "open":open}));
    }

    pub(super) fn hold(&mut self, held: bool) {
        self.boundary();
        self.record(json!({"event":"hold", "held":held}));
    }

    pub(super) fn cut(&mut self, origin: &'static str) {
        self.boundary();
        self.record(json!({"event":"cut", "origin":origin}));
    }

    pub(super) fn boundary(&mut self) {
        self.heard = false;
        self.turn = None;
        if let Some(text) = self.text.take() {
            text.cancel();
        }
    }

    pub(super) fn heard(&mut self) {
        self.heard |= self.gate;
    }

    pub(super) fn begin(&mut self, turn: u64, clean: bool, continued: bool) {
        let fresh = std::mem::take(&mut self.heard);
        let bound = fresh || (continued && self.turn.is_some());
        self.turn = (self.gate && clean && bound).then_some(turn);
    }

    pub(super) fn exclude(&mut self, source: &Value) {
        self.filter.exclude(source);
    }

    pub(super) fn exclude_json(&mut self, source: &str) {
        match serde_json::from_str(source) {
            Ok(value) => self.exclude(&value),
            Err(_) => self.filter.disable(),
        }
    }

    pub(super) fn call(&mut self, call: &ToolCall, clean: bool) {
        let Some(name) = tool_name(&call.name) else {
            return;
        };
        if self.calls.len() >= MAX_OPEN_CALLS {
            return;
        }
        self.number += 1;
        let number = self.number;
        self.calls.insert(
            call.call_id.clone(),
            Call {
                name,
                number,
                started: Instant::now(),
                permission: None,
            },
        );
        let event = json!({"event":"tool_call", "name":name, "call":number});
        let arguments = self.call_arguments(call, clean);
        self.record_call(event, arguments);
    }

    fn call_arguments(&self, call: &ToolCall, clean: bool) -> Map<String, Value> {
        if !clean || self.turn != Some(call.turn) || !self.gate {
            return Map::new();
        }
        self.filter.arguments(&call.name, &call.arguments)
    }

    fn record_call(&mut self, mut event: Value, arguments: Map<String, Value>) {
        // The tool call itself is useful in the log even if the gate closes
        // while its optional dictated arguments are queued.
        if arguments.is_empty() {
            return self.record(event);
        }
        self.record(event.clone());
        event["event"] = json!("tool_arguments");
        event["arguments"] = json!(arguments);
        let id = self.id;
        let writer = self
            .text
            .get_or_insert_with(|| guarded_session(self.writer, &self.current));
        emit(writer, id, event);
    }

    pub(super) fn permission(&mut self, id: &str, decision: Decision) {
        let Some(call) = self.calls.get_mut(id) else {
            return;
        };
        let allowed = match call.permission {
            None => decision == Decision::Asked,
            Some(Decision::Asked) => decision != Decision::Asked,
            _ => false,
        };
        if !allowed {
            return;
        }
        call.permission = Some(decision);
        let event = json!({"event":"permission", "call":call.number, "name":call.name, "decision":decision});
        self.record(event);
    }

    pub(super) fn result(&mut self, result: &ToolResult) {
        // Track what can leak in subsequent arguments even if this result
        // corresponds to a tool outside the diagnostics name allowlist.
        self.exclude_json(&result.output);
        self.settle(&result.call_id, outcome(&result.output));
    }

    pub(super) fn settle(&mut self, id: &str, outcome: &'static str) {
        let Some(call) = self.calls.remove(id) else {
            return;
        };
        if call.permission == Some(Decision::Asked) {
            self.record(json!({"event":"permission", "call":call.number, "name":call.name, "decision":Decision::Withdrawn}));
        }
        self.record(json!({"event":"tool_result", "call":call.number, "name":call.name,
            "outcome":outcome, "duration_ms":call.started.elapsed().as_millis().min(u64::MAX as u128) as u64}));
    }

    fn record(&self, event: Value) {
        emit(&self.metadata, self.id, event);
    }

    pub(super) fn end(self, boundary: Boundary) {
        self.record_end(None, boundary.reason());
    }

    pub(super) fn error(self, code: &'static str) {
        self.record_end(Some(code), code);
    }

    fn record_end(&self, code: Option<&'static str>, reason: &'static str) {
        self.discard();
        let end = self.writer.session();
        if let Some(code) = code {
            emit(&end, self.id, json!({"event":"error", "code":code}));
        }
        emit(
            &end,
            self.id,
            json!({"event":"session_end", "reason":reason}),
        );
    }

    fn discard(&self) {
        self.metadata.cancel();
        if let Some(text) = &self.text {
            text.cancel();
        }
    }
}

impl Drop for DebugLog<'_> {
    fn drop(&mut self) {
        self.discard();
    }
}

fn emit(writer: &SessionWriter, id: Uuid, mut event: Value) {
    let boundary = event["event"] == "session_end";
    event["v"] = json!(1);
    event["session_id"] = json!(id.to_string());
    event["at"] = json!(jiff::Timestamp::now().to_string());
    if let Ok(record) = serde_json::to_vec(&event) {
        if boundary {
            writer.record_boundary(record);
        } else {
            writer.record(record);
        }
    }
}

fn guarded_session(
    writer: &Writer,
    current: &Arc<dyn Fn() -> bool + Send + Sync>,
) -> SessionWriter {
    let current = Arc::clone(current);
    writer.session_while(move || current())
}

fn valid_app_version(version: &str) -> bool {
    version == "dev"
        || ((7..=64).contains(&version.len())
            && version.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

// Never put a name supplied by a service or an app frame directly into a log.
fn tool_name(name: &str) -> Option<&'static str> {
    [
        "get_context",
        "list_devices",
        "list_environments",
        "list_projects",
        "list_workspaces",
        "list_agents",
        "find_tasks",
        "status",
        "read_task",
        "recent_messages",
        "read_review",
        "list_requests",
        "navigate",
        "open_request",
        "send_instruction",
        "answer_request",
        "create_task",
        "change_task_status",
        "assign_task",
        "submit_verdict",
    ]
    .into_iter()
    .find(|known| *known == name)
}

fn outcome(output: &str) -> &'static str {
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return "unknown";
    };
    let code = ["error", "code", "status"]
        .iter()
        .find_map(|key| value[key].as_str());
    [
        "filed",
        "delivered",
        "answered",
        "opened",
        "looked_up",
        "verdict_sent",
        "changed",
        "already_done",
        "declined",
        "denied",
        "failed",
        "interrupted",
        "invalid_arguments",
        "stale",
        "cancelled",
        "expired",
        "part_not_heard",
        "user_must_ask",
        "unavailable",
        "unknown",
    ]
    .into_iter()
    .find(|known| Some(*known) == code)
    .unwrap_or(if value.get("error").is_some() {
        "refused"
    } else {
        "returned"
    })
}
