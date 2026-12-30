//! An agent's own webhooks (#1519): create one that delivers to the calling
//! agent, and delete one it owns. The project and the target come from the
//! calling session's binding, never from an argument, and no reply carries a
//! credential: the user gets it once, in Settings.

use std::path::Path;

use super::{acted, refused, required_argument, BridgeAction, Handled};
use crate::webhook_handler::MAX_SCRIPT_BYTES;
use serde_json::{json, Value};

pub(super) const CREATE_TOOL: &str = "create_webhook";
pub(super) const DELETE_TOOL: &str = "delete_webhook";

/// Offered beside `webhooks.v1`, on since calls reach agents (#1520).
pub(super) fn offered() -> bool {
    crate::api::v1::webhooks::WEBHOOKS_ENABLED
}

pub(super) fn tools() -> [Value; 2] {
    [create_webhook_tool(), delete_webhook_tool()]
}

fn create_webhook_tool() -> Value {
    json!({
        "name": CREATE_TOOL,
        "description": format!("Create a webhook that delivers each call to you, in this project. Build pins the handler script now: later edits to the file change nothing until you create the hook again. Each call runs the pinned script once with the request body on stdin; its stdout becomes a message to you. The script must be a regular file of at most {MAX_SCRIPT_BYTES} bytes that starts with #!, and it must have no side effects, because a call may run more than once. Calling again with the same label returns the same hook. The reply gives the endpoint and the header a sender puts the credential in. You never see the credential: the user gets it once from Settings, Webhooks."),
        "inputSchema": {
            "type": "object",
            "properties": {
                "label": { "type": "string", "description": "What the hook is for, as the user will see it in Settings. Unique among your hooks; at most 120 bytes." },
                "script": { "type": "string", "description": "Absolute path of the handler script." }
            },
            "required": ["label", "script"]
        }
    })
}

fn delete_webhook_tool() -> Value {
    json!({
        "name": DELETE_TOOL,
        "description": "Delete a webhook you created. Its credential stops working and calls still waiting for you are cancelled. Only your own hooks can be deleted; any other hook id is not found. Calling again after a lost reply returns the same result.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "hook_id": { "type": "string", "description": "From create_webhook." }
            },
            "required": ["hook_id"]
        }
    })
}

/// The call, or `None` when it names neither tool or webhooks are withheld,
/// so the surface reports it as unknown.
pub(super) fn call(
    id: Value,
    name: &str,
    params: Option<&Value>,
    offered: bool,
) -> Option<Handled> {
    if !offered {
        return None;
    }
    let parsed = match name {
        CREATE_TOOL => parse_create(params),
        DELETE_TOOL => required_argument(params, "hook_id")
            .map(|hook_id| BridgeAction::DeleteWebhook { hook_id }),
        _ => return None,
    };
    Some(match parsed {
        Ok(action) => acted(id, action),
        Err(message) => refused(id, message),
    })
}

fn parse_create(params: Option<&Value>) -> Result<BridgeAction, String> {
    let label = required_argument(params, "label")?;
    let script = required_argument(params, "script")?;
    if !Path::new(&script).is_absolute() {
        return Err(format!("{CREATE_TOOL}: script must be an absolute path"));
    }
    Ok(BridgeAction::CreateWebhook { label, script })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::{CreationHarnesses, DoneServer, McpSurface};

    fn names(server: &DoneServer, webhooks: bool) -> Vec<String> {
        server
            .tools_offering(false, webhooks, CreationHarnesses::default())
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_string())
            .collect()
    }

    fn reply_text(handled: &Handled) -> Value {
        serde_json::from_str(handled.reply.as_deref().unwrap()).unwrap()
    }

    fn arguments(arguments: Value) -> Value {
        json!({ "arguments": arguments })
    }

    #[test]
    fn both_working_surfaces_list_the_tools_only_while_webhooks_are_offered() {
        let working = [
            DoneServer::new("task-1"),
            DoneServer::for_owner("project-01H"),
        ];
        for server in &working {
            let listed = names(server, true);
            assert!(listed.iter().any(|name| name == CREATE_TOOL), "{listed:?}");
            assert!(listed.iter().any(|name| name == DELETE_TOOL), "{listed:?}");
            let withheld = names(server, false);
            assert!(
                !withheld.iter().any(|name| name.ends_with("_webhook")),
                "{withheld:?}"
            );
        }
        let router = DoneServer::for_owner("router-abc");
        assert!(!names(&router, true)
            .iter()
            .any(|name| name.ends_with("_webhook")));
        assert!(offered(), "offered since delivery is wired (#1520)");
        for surface in [McpSurface::Coding, McpSurface::Project] {
            let listed = DoneServer::tool_names_of(surface);
            for tool in [CREATE_TOOL, DELETE_TOOL] {
                assert!(listed.iter().any(|name| name == tool), "{surface:?}");
            }
        }
        assert!(!DoneServer::tool_names_of(McpSurface::Router)
            .iter()
            .any(|name| name.ends_with("_webhook")));
    }

    #[test]
    fn a_withheld_tool_is_not_handled_and_the_router_never_knows_it() {
        let params = arguments(json!({"label": "CI", "script": "/srv/hook.sh"}));
        for tool in [CREATE_TOOL, DELETE_TOOL] {
            assert!(call(json!(1), tool, Some(&params), false).is_none());
        }
        let handled = DoneServer::for_owner("router-abc").handle_message(
            &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name": CREATE_TOOL,
                "arguments": {"label": "CI", "script": "/srv/hook.sh"}}})
            .to_string(),
        );
        assert!(handled.action.is_none());
        assert_eq!(reply_text(&handled)["result"]["isError"], true);
    }

    #[test]
    fn create_takes_a_label_and_an_absolute_script_and_nothing_else() {
        let params = arguments(json!({
            "label": " CI results ", "script": "/srv/hooks/ci.sh",
            "project_id": "project-other", "agent_id": "agent-other"
        }));
        let handled = call(json!(1), CREATE_TOOL, Some(&params), true).unwrap();
        let action = handled.action.expect("an action");
        assert_eq!(action.tool_name(), CREATE_TOOL);
        assert_eq!(
            action.surfaces(),
            &[McpSurface::Coding, McpSurface::Project]
        );
        assert_eq!(
            serde_json::to_value(action).unwrap(),
            json!({"action": "create_webhook", "label": "CI results", "script": "/srv/hooks/ci.sh"})
        );
    }

    #[test]
    fn create_refuses_a_missing_label_or_a_relative_script() {
        for (given, error) in [
            (json!({"script": "/srv/hook.sh"}), "label is required"),
            (json!({"label": "CI"}), "script is required"),
            (
                json!({"label": "CI", "script": "hooks/ci.sh"}),
                "absolute path",
            ),
        ] {
            let handled = call(json!(1), CREATE_TOOL, Some(&arguments(given)), true).unwrap();
            assert!(handled.action.is_none());
            let reply = reply_text(&handled);
            assert_eq!(reply["result"]["isError"], true);
            let text = reply["result"]["content"][0]["text"].as_str().unwrap();
            assert!(text.contains(error), "{text}");
        }
    }

    #[test]
    fn delete_takes_only_a_hook_id() {
        let handled = call(
            json!(1),
            DELETE_TOOL,
            Some(&arguments(json!({"hook_id": "hk_1"}))),
            true,
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(handled.action.unwrap()).unwrap(),
            json!({"action": "delete_webhook", "hook_id": "hk_1"})
        );
        let missing = call(json!(1), DELETE_TOOL, Some(&arguments(json!({}))), true).unwrap();
        assert!(missing.action.is_none());
    }

    #[test]
    fn no_tool_description_promises_the_agent_a_credential() {
        for tool in tools() {
            let description = tool["description"].as_str().unwrap();
            assert!(!description.contains("secret"), "{description}");
            assert!(tool["inputSchema"]["properties"]
                .get("project_id")
                .is_none());
        }
    }
}
