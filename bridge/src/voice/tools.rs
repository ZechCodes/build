use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    time::Duration,
};
use tokio::time::Instant;

use super::wire::Protocol;

pub(super) const MAX_OPEN_CALLS: usize = 8;
pub(super) const ARGUMENT_BYTES: usize = 4096;
pub(crate) const TOOL_REQUEST_BYTES: usize = 12 * 1024;
pub(super) const TOOL_WORK_BUDGET_MS: u64 = 12_000;
pub(super) const EDGEIN_RESULT_TIMEOUT_SECS: u64 = 300;
/// The model's room for all the results of one turn together. Text takes no more
/// tokens than bytes, so any one result fits. The app shares it out when a turn
/// makes several calls, spa/src/core/voiceAgent/replyRoom.js.
pub(super) const EDGEIN_RESULT_TOKENS: u64 = ARGUMENT_BYTES as u64;
// EdgeIn starts its timer before emitting the call. Retire at the bridge
// first to leave time for the call and result to cross the provider socket.
const RESULT_LIFETIME: Duration = Duration::from_secs(EDGEIN_RESULT_TIMEOUT_SECS - 5);
const SEEN_CALLS: usize = 1024;

#[derive(Clone, Default, Deserialize)]
#[serde(try_from = "Vec<ToolDefinition>")]
pub struct ToolDefinitions(Vec<ToolDefinition>);

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct ToolDefinition {
    name: String,
    description: String,
    parameters: Parameters,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Parameters {
    #[serde(rename = "type")]
    kind: ObjectType,
    properties: BTreeMap<String, Parameter>,
    required: Vec<String>,
    additional_properties: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ObjectType {
    Object,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Parameter {
    #[serde(rename = "type")]
    kind: ParameterType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ParameterType {
    String,
    Integer,
    Boolean,
}

impl TryFrom<Vec<ToolDefinition>> for ToolDefinitions {
    type Error = &'static str;

    fn try_from(value: Vec<ToolDefinition>) -> Result<Self, Self::Error> {
        if value.len() > 32 {
            return Err("too many tools");
        }
        let mut names = HashSet::new();
        if !value
            .iter()
            .all(|tool| tool.valid() && names.insert(&tool.name))
        {
            return Err("invalid tool definitions");
        }
        Ok(Self(value))
    }
}

impl ToolDefinition {
    fn valid(&self) -> bool {
        tool_name(&self.name) && description(&self.description) && self.parameters.valid()
    }
}

impl Parameters {
    fn valid(&self) -> bool {
        !self.additional_properties
            && self.properties.len() <= 12
            && self.required.len() <= self.properties.len()
            && self.required.iter().collect::<HashSet<_>>().len() == self.required.len()
            && self
                .required
                .iter()
                .all(|key| self.properties.contains_key(key))
            && self.properties.iter().all(|(key, field)| {
                tool_name(key) && field.description.as_deref().is_none_or(description)
            })
    }
}

fn tool_name(value: &str) -> bool {
    (1..=48).contains(&value.len())
        && value.as_bytes()[0].is_ascii_lowercase()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn description(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

impl ToolDefinitions {
    pub(super) fn provider_schema(&self) -> Vec<Value> {
        self.0.iter().map(|tool| json!({
            "type": "function", "name": tool.name, "description": tool.description, "parameters": tool.parameters
        })).collect()
    }

    pub(super) fn offered(&self, name: &str) -> bool {
        self.0.iter().any(|tool| tool.name == name)
    }
}

#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(super) struct ToolCall {
    pub(super) turn: u64,
    pub(super) response_id: String,
    pub(super) call_id: String,
    pub(super) name: String,
    pub(super) arguments: Map<String, Value>,
    /// The model made this call while speaking an announcement.
    pub(super) unprompted: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ToolResult {
    #[serde(rename = "type")]
    _kind: ResultType,
    pub(super) call_id: String,
    pub(super) output: String,
}

#[derive(Deserialize)]
enum ResultType {
    #[serde(rename = "function_call_output")]
    Output,
}

impl ToolResult {
    pub(super) fn validate(self) -> Result<Self, Protocol> {
        if !call_id(&self.call_id)
            || self.output.len() > ARGUMENT_BYTES
            || serde_json::from_str::<Value>(&self.output).is_err()
        {
            return Err(Protocol);
        }
        Ok(self)
    }
}

pub(super) fn call_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

struct Pending {
    turn: u64,
    response_id: String,
    deadline: Instant,
}

#[derive(Default)]
pub(super) struct PendingCalls {
    /// The page has not been asked yet: sound of the user's is still on its way.
    held_back: Vec<ToolCall>,
    pending: HashMap<String, Pending>,
    seen: HashSet<String>,
}

impl PendingCalls {
    pub(super) fn hold_back(&mut self, call: ToolCall) -> Result<(), Protocol> {
        if self.held_back.len() >= MAX_OPEN_CALLS {
            return Err(Protocol);
        }
        self.held_back.push(call);
        Ok(())
    }

    pub(super) fn held_back(&mut self) -> Vec<ToolCall> {
        std::mem::take(&mut self.held_back)
    }

    pub(super) fn open(&mut self, call: &ToolCall, now: Instant) -> Result<(), Protocol> {
        if self.pending.len() >= MAX_OPEN_CALLS
            || self.seen.len() >= SEEN_CALLS
            || !self.seen.insert(call.call_id.clone())
        {
            return Err(Protocol);
        }
        self.pending.insert(
            call.call_id.clone(),
            Pending {
                turn: call.turn,
                response_id: call.response_id.clone(),
                deadline: now + RESULT_LIFETIME,
            },
        );
        Ok(())
    }

    pub(super) fn accept_result(
        &mut self,
        result: &ToolResult,
        now: Instant,
    ) -> Result<(), Protocol> {
        if !self
            .pending
            .get(&result.call_id)
            .is_some_and(|call| now < call.deadline)
        {
            return Err(Protocol);
        }
        self.pending.remove(&result.call_id);
        Ok(())
    }

    /// The turn that is waiting for a call's result.
    pub(super) fn turn_of(&self, call_id: &str) -> Option<u64> {
        self.pending.get(call_id).map(|call| call.turn)
    }

    pub(super) fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().map(|call| call.deadline).min()
    }

    pub(super) fn retire_expired(&mut self, now: Instant) -> Vec<String> {
        self.retire(|_, call| now >= call.deadline)
    }

    pub(super) fn retire_through(&mut self, turn: u64) -> Vec<String> {
        self.held_back.retain(|call| call.turn > turn);
        self.retire(|_, call| call.turn <= turn)
    }

    pub(super) fn retire_cancelled(
        &mut self,
        turn: u64,
        response_id: &str,
        call_ids: &[String],
    ) -> Vec<String> {
        let is_named = |id: &str, of: u64, response: &str| {
            of == turn && response == response_id && call_ids.iter().any(|held| held == id)
        };
        self.held_back
            .retain(|call| !is_named(&call.call_id, call.turn, &call.response_id));
        self.retire(|id, call| is_named(id, call.turn, &call.response_id))
    }

    fn retire(&mut self, should_retire: impl Fn(&str, &Pending) -> bool) -> Vec<String> {
        let mut ids = Vec::new();
        self.pending.retain(|id, call| {
            if !should_retire(id, call) {
                return true;
            }
            ids.push(id.clone());
            false
        });
        ids
    }
}
