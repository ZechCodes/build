//! What an agent does with alerts (#426): attach one to a message or comment,
//! choose a level for what it creates, and list, answer, pass up and clear the
//! alerts it raised or holds. `fixtures/api/alerts/agent-tools.json` holds the shapes.

use super::{acted, refused, BridgeAction, Handled};
use crate::alert::{AlertAnswer, MAX_ALERT_TEXT_CHARS};
use crate::thread::{MAX_MESSAGE_OPTIONS, MAX_OPTION_LABEL_CHARS};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) const LIST: &str = "list_alerts";
pub(super) const ANSWER: &str = "answer_alert";
pub(super) const SURFACE: &str = "surface_alert";
pub(super) const CLEAR: &str = "clear_alert";

/// The `alert` a sending tool takes.
pub(super) fn alert_schema() -> Value {
    json!({
        "type": "object",
        "description": "Pin this message above the reader's composer. update: something important happened. ask: you need an answer.",
        "properties": {
            "kind": { "type": "string", "enum": ["update", "ask"] },
            "text": { "type": "string", "maxLength": MAX_ALERT_TEXT_CHARS, "description": "One line for the panel. Omit to use the message's first line." },
            "options": {
                "type": "array",
                "maxItems": MAX_MESSAGE_OPTIONS,
                "items": {
                    "type": "object",
                    "properties": {
                        "label": { "type": "string", "maxLength": MAX_OPTION_LABEL_CHARS },
                        "message": { "type": "string", "description": "What picking it says, when more than its label." }
                    },
                    "required": ["label"],
                    "additionalProperties": false
                },
                "description": "Choices for an ask. The reader can always answer in their own words."
            },
            "multi_select": { "type": "boolean", "description": "Let the reader pick several options. Off by default." }
        },
        "required": ["kind"],
        "additionalProperties": false
    })
}

/// The `level` of an agent this one creates.
pub(super) fn agent_level_schema() -> Value {
    level_schema("How much of this agent reaches the user. Omit for muted: you get its messages and alerts, and decide what the user needs. Raise it only when the user asked to hear from it directly.")
}

/// The `level` of a task this agent files.
pub(super) fn task_level_schema() -> Value {
    level_schema("Turns on the user's notifications for this task. Leave it out unless the user explicitly asked to be notified about this task: asking for the work is not enough. Without it the task is muted: you get the alerts others raise on it, and decide what the user needs.")
}

fn level_schema(description: &str) -> Value {
    json!({
        "type": "string",
        "enum": ["messages", "alerts", "muted"],
        "description": description
    })
}

pub(super) fn tools() -> [Value; 4] {
    [list_tool(), answer_tool(), surface_tool(), clear_tool()]
}

fn list_tool() -> Value {
    json!({
        "name": LIST,
        "description": "Alerts you raised and alerts you hold, newest first. You hold an alert when an agent or task you own is muted and it was handed to you; its holder is you. Name an agent or task you own to list the alerts raised there.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "held": { "type": "boolean", "description": "Only alerts you hold: the ones waiting for you to answer or clear." },
                "agent_id": { "type": "string" },
                "task_id": { "type": "string" },
                "state": { "type": "string", "enum": ["open", "all"], "description": "open by default." },
                "cursor": { "type": "string" }
            },
            "additionalProperties": false
        }
    })
}

fn answer_tool() -> Value {
    json!({
        "name": ANSWER,
        "description": "Answer an ask you hold, from an agent or task you own that is muted. Answer when the user already gave you an answer that covers it. If not, pass it up with surface_alert.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "alert_id": { "type": "string" },
                "option_ids": { "type": "array", "items": { "type": "string" } },
                "text": { "type": "string" }
            },
            "required": ["alert_id"],
            "additionalProperties": false
        }
    })
}

fn surface_tool() -> Value {
    json!({
        "name": SURFACE,
        "description": "Pass an alert you hold up toward the user when you do not have the user's answer. It stays the same alert: the user answers the original question in the conversation it came from, and the answer goes straight to the agent that asked. If you are muted, your owner holds it next. Once it ends you get one notice, with nothing to relay. Raise your own ask instead when you need the user in your conversation, or when the question needs rewording or combining with others.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "alert_id": { "type": "string" },
                "note": { "type": "string", "maxLength": MAX_ALERT_TEXT_CHARS, "description": "One short line of context from you, shown under the question as your words." }
            },
            "required": ["alert_id"],
            "additionalProperties": false
        }
    })
}

fn clear_tool() -> Value {
    json!({
        "name": CLEAR,
        "description": "Take back an alert you raised, or dismiss one from an agent or task you own that is muted. Dismissing an ask tells its agent there is no answer.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "alert_id": { "type": "string" },
                "reason": { "type": "string", "description": "Why, in one or two sentences. Kept with the alert, and told to the agent whose ask you dismiss or to the agent holding the one you take back." }
            },
            "required": ["alert_id"],
            "additionalProperties": false
        }
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListArguments {
    #[serde(default)]
    held: Option<bool>,
    #[serde(default)]
    agent_id: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    state: Option<ListedStates>,
    #[serde(default)]
    cursor: Option<String>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum ListedStates {
    Open,
    All,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AnswerArguments {
    alert_id: String,
    #[serde(default)]
    option_ids: Option<Vec<String>>,
    #[serde(default)]
    text: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SurfaceArguments {
    alert_id: String,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClearArguments {
    alert_id: String,
    #[serde(default)]
    reason: Option<String>,
}

/// The call, or `None` when it names none of these tools.
pub(super) fn call(id: Value, name: &str, params: Option<&Value>) -> Option<Handled> {
    let parsed = match name {
        LIST => arguments(name, params).map(list_action),
        ANSWER => arguments(name, params).map(answer_action),
        SURFACE => arguments(name, params).map(surface_action),
        CLEAR => arguments(name, params).map(clear_action),
        _ => return None,
    };
    Some(match parsed {
        Ok(action) => acted(id, action),
        Err(message) => refused(id, message),
    })
}

fn arguments<T: DeserializeOwned>(tool: &str, params: Option<&Value>) -> Result<T, String> {
    let given = params.and_then(|params| params.get("arguments"));
    let given = given.cloned().unwrap_or_else(|| json!({}));
    serde_json::from_value(given).map_err(|error| format!("{tool}: {error}"))
}

fn list_action(given: ListArguments) -> BridgeAction {
    BridgeAction::ListAlerts {
        held: given.held.unwrap_or(false),
        agent_id: named(given.agent_id),
        task_id: named(given.task_id),
        all: given.state == Some(ListedStates::All),
        cursor: named(given.cursor),
    }
}

fn answer_action(given: AnswerArguments) -> BridgeAction {
    BridgeAction::AnswerAlert {
        alert_id: given.alert_id,
        answer: AlertAnswer {
            option_ids: given.option_ids.unwrap_or_default(),
            text: given.text,
        },
    }
}

fn surface_action(given: SurfaceArguments) -> BridgeAction {
    BridgeAction::SurfaceAlert {
        alert_id: given.alert_id,
        note: named(given.note),
    }
}

fn clear_action(given: ClearArguments) -> BridgeAction {
    BridgeAction::ClearAlert {
        alert_id: given.alert_id,
        reason: named(given.reason),
    }
}

/// An empty argument names nothing.
fn named(given: Option<String>) -> Option<String> {
    given.filter(|given| !given.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::{DoneServer, McpSurface};

    fn contract() -> Value {
        let shapes = include_str!("../../../fixtures/api/alerts/agent-tools.json");
        serde_json::from_str(shapes).unwrap()
    }

    fn action(name: &str, arguments: Value) -> Value {
        let handled = call(json!(1), name, Some(&json!({ "arguments": arguments }))).unwrap();
        serde_json::to_value(handled.action.expect("an action")).unwrap()
    }

    fn refusal(name: &str, arguments: Value) -> String {
        let handled = call(json!(1), name, Some(&json!({ "arguments": arguments }))).unwrap();
        assert!(handled.action.is_none());
        handled.reply.unwrap()
    }

    #[test]
    fn the_tools_are_the_ones_the_contract_names() {
        let named = contract()["tools"].as_array().unwrap().clone();
        assert_eq!(named.len(), tools().len());
        for (tool, contract) in tools().iter().zip(&named) {
            for part in ["name", "description", "inputSchema"] {
                assert_eq!(tool[part], contract[part], "{}", contract["name"]);
            }
        }
        let definitions = &contract()["definitions"];
        assert_eq!(alert_schema(), definitions["alert"]);
        assert_eq!(agent_level_schema(), definitions["agent_level"]);
        assert_eq!(task_level_schema(), definitions["task_level"]);
    }

    #[test]
    fn both_working_surfaces_have_the_tools_and_the_router_has_none() {
        for tool in [LIST, ANSWER, SURFACE, CLEAR] {
            let has = |surface| DoneServer::tool_names_of(surface).contains(&tool.to_string());
            assert!(
                has(McpSurface::Coding) && has(McpSurface::Project),
                "{tool}"
            );
            assert!(!has(McpSurface::Router), "{tool}");
        }
        let handled = DoneServer::for_owner("router-abc").handle_message(
            &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name": LIST, "arguments": {}}})
            .to_string(),
        );
        assert!(handled.action.is_none());
    }

    #[test]
    fn a_call_carries_its_arguments() {
        assert_eq!(
            action(LIST, json!({})),
            json!({"action": "list_alerts", "held": false, "all": false})
        );
        assert_eq!(
            action(
                LIST,
                json!({"held": true, "agent_id": "agent-2", "task_id": "", "state": "all", "cursor": "c"})
            ),
            json!({"action": "list_alerts", "held": true, "agent_id": "agent-2", "all": true, "cursor": "c"})
        );
        assert_eq!(
            action(
                ANSWER,
                json!({"alert_id": "al-1", "option_ids": ["option-1"]})
            ),
            json!({"action": "answer_alert", "alert_id": "al-1", "answer": {"option_ids": ["option-1"]}})
        );
        assert_eq!(
            action(SURFACE, json!({"alert_id": "al-1", "note": "Blocks #7."})),
            json!({"action": "surface_alert", "alert_id": "al-1", "note": "Blocks #7."})
        );
        assert_eq!(
            action(CLEAR, json!({"alert_id": "al-1", "reason": "Settled."})),
            json!({"action": "clear_alert", "alert_id": "al-1", "reason": "Settled."})
        );
    }

    #[test]
    fn what_a_tool_does_not_take_is_refused_by_name() {
        assert!(refusal(ANSWER, json!({"text": "Yes"})).contains("alert_id"));
        assert!(refusal(SURFACE, json!({"alert_id": "al-1", "text": "x"})).contains("text"));
        assert!(refusal(CLEAR, json!({"alert_id": "al-1", "force": true})).contains("force"));
        assert!(refusal(LIST, json!({"state": "answered"})).contains("answered"));
    }
}
