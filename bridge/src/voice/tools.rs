use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};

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

#[derive(Clone, Default, Deserialize)]
#[serde(try_from = "Vec<ToolDefinition>")]
pub struct ToolDefinitions(Option<Vec<ToolDefinition>>);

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
        Ok(Self(Some(value)))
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
    pub(super) fn supplied(&self) -> bool {
        self.0.is_some()
    }

    pub(super) fn provider_schema(&self) -> Vec<Value> {
        self.0.iter().flatten().map(|tool| json!({
            "type": "function", "name": tool.name, "description": tool.description, "parameters": tool.parameters
        })).collect()
    }

    pub(super) fn offered(&self, name: &str) -> bool {
        self.0.iter().flatten().any(|tool| tool.name == name)
    }

    pub(super) fn valid_arguments(&self, name: &str, args: &Map<String, Value>) -> bool {
        self.0
            .iter()
            .flatten()
            .find(|tool| tool.name == name)
            .is_some_and(|tool| {
                tool.parameters
                    .required
                    .iter()
                    .all(|key| args.contains_key(key))
                    && args.iter().all(|(key, value)| {
                        tool.parameters
                            .properties
                            .get(key)
                            .is_some_and(|field| field.accepts(key, value))
                    })
            })
    }
}

impl Parameter {
    fn accepts(&self, key: &str, value: &Value) -> bool {
        match self.kind {
            ParameterType::String => value.as_str().is_some_and(|text| {
                let max = match key {
                    "path" => 1024,
                    "text" | "summary" | "body" => 2400,
                    _ => 192,
                };
                text.len() <= max && !text.contains('\0')
            }),
            ParameterType::Integer => value.as_u64().is_some_and(|value| value < (1 << 53)),
            ParameterType::Boolean => value.is_boolean(),
        }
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
    pub(super) const INVALID_ARGUMENTS_OUTPUT: &str = r#"{"error":"invalid_arguments","hint":"Check the offered tool schema and send corrected arguments with a new call ID."}"#;

    pub(super) fn invalid_arguments(call_id: String) -> Self {
        Self {
            _kind: ResultType::Output,
            call_id,
            output: Self::INVALID_ARGUMENTS_OUTPUT.to_owned(),
        }
    }

    /// What the page would say of a call that was withdrawn before it had done
    /// anything. Here the page was never asked.
    pub(super) fn interrupted(call_id: String) -> Self {
        Self {
            _kind: ResultType::Output,
            call_id,
            output: json!({"error":"interrupted"}).to_string(),
        }
    }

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

/// Whether these can be calls that are open together.
pub(super) fn open_calls(ids: &[String]) -> bool {
    ids.len() <= MAX_OPEN_CALLS && ids.iter().all(|id| call_id(id))
}

pub(super) fn call_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}
