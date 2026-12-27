//! What an agent publishes to its project (#410): versioned assets, and pages
//! the user opens beside Tasks, Changes and Files. The project comes from the
//! calling session's binding, never from an argument.

use std::path::Path;

use super::{acted, optional_argument, refused, required_argument, BridgeAction, Handled};
use serde_json::{json, Value};

pub(super) const PUBLISH_ASSET: &str = "publish_asset";
pub(super) const PUBLISH_PAGE: &str = "publish_page";
pub(super) const LIST_LIBRARY: &str = "list_project_library";
pub(super) const REMOVE_PAGE: &str = "remove_page";

pub(super) fn tools() -> [Value; 4] {
    [
        publish_asset_tool(),
        publish_page_tool(),
        list_library_tool(),
        remove_page_tool(),
    ]
}

fn publish_asset_tool() -> Value {
    json!({
        "name": PUBLISH_ASSET,
        "description": "Keep a file you made in this project's Assets, where the user can preview and download it and ask for changes. Use it for a finished deliverable: an image, a document, a video, a data file. Build copies the file, so it outlives your workspace and this conversation, and every version stays downloadable. To answer a request for changes, pass the asset_id the request names: the file becomes the next version. Without asset_id it is a new asset, and a name already in use is refused with the id to pass. Publishing the same bytes again changes nothing. For proof on a task, attach the file to the task instead.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Absolute path of the file, up to 50 MB." },
                "asset_id": { "type": "string", "description": "The asset this is the next version of." },
                "name": { "type": "string", "description": "What the user sees, one line. Defaults to the file's name. With asset_id, it renames the asset." },
                "task_id": { "type": "string", "description": "The task the file was made for. The asset links to it." },
                "note": { "type": "string", "description": "What this version is, or what changed since the last. One line, at most 500 characters." }
            },
            "required": ["path"]
        }
    })
}

fn publish_page_tool() -> Value {
    json!({
        "name": PUBLISH_PAGE,
        "description": "Publish a page of your own HTML, CSS and JavaScript to this project, shown beside Tasks, Changes and Files on desktop and phone. Pages can edit project files, including JSON, through window.build.files. For an editor, try pages init with --template json-editor. Commit the source in .build-pages/<id>/ inside the project or workspace folder to edit. Pass its absolute path with a page.json manifest. Publishing the same id again replaces the page. The page runs isolated, with no network and no access to the app beyond the page API. Before writing one, read the skill: buildctl --env <channel> pages skill. It has a starter, the API, styling, mobile guidance and how to preview.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Absolute path of the page's folder." }
            },
            "required": ["path"]
        }
    })
}

fn list_library_tool() -> Value {
    json!({
        "name": LIST_LIBRARY,
        "description": "This project's pages and assets, with every asset version, who published it and the task it was made for.",
        "inputSchema": { "type": "object", "properties": {} }
    })
}

fn remove_page_tool() -> Value {
    json!({
        "name": REMOVE_PAGE,
        "description": "Take a page out of this project. Assets and their versions stay. Build does not bring back a page that was removed; publish it again to restore it.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "page_id": { "type": "string", "description": "The id from its manifest, as list_project_library gives it." }
            },
            "required": ["page_id"]
        }
    })
}

/// The call, or `None` when it names none of these tools.
pub(super) fn call(id: Value, name: &str, params: Option<&Value>) -> Option<Handled> {
    let parsed = match name {
        PUBLISH_ASSET => parse_asset(params),
        PUBLISH_PAGE => {
            absolute_path(PUBLISH_PAGE, params).map(|path| BridgeAction::PublishPage { path })
        }
        LIST_LIBRARY => Ok(BridgeAction::ListProjectLibrary),
        REMOVE_PAGE => {
            required_argument(params, "page_id").map(|page_id| BridgeAction::RemovePage { page_id })
        }
        _ => return None,
    };
    Some(match parsed {
        Ok(action) => acted(id, action),
        Err(message) => refused(id, message),
    })
}

fn parse_asset(params: Option<&Value>) -> Result<BridgeAction, String> {
    Ok(BridgeAction::PublishAsset {
        path: absolute_path(PUBLISH_ASSET, params)?,
        asset_id: optional_argument(params, "asset_id"),
        name: optional_argument(params, "name"),
        task_id: optional_argument(params, "task_id"),
        note: optional_argument(params, "note"),
    })
}

fn absolute_path(tool: &str, params: Option<&Value>) -> Result<String, String> {
    let path = required_argument(params, "path")?;
    if !Path::new(&path).is_absolute() {
        return Err(format!("{tool}: path must be an absolute path"));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::{DoneServer, McpSurface};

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
    fn both_working_surfaces_have_the_tools_and_the_router_has_none() {
        for tool in [PUBLISH_ASSET, PUBLISH_PAGE, LIST_LIBRARY, REMOVE_PAGE] {
            let has = |surface| DoneServer::tool_names_of(surface).contains(&tool.to_string());
            assert!(
                has(McpSurface::Coding) && has(McpSurface::Project),
                "{tool}"
            );
            assert!(!has(McpSurface::Router), "{tool}");
        }
        let handled = DoneServer::for_owner("router-abc").handle_message(
            &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                "name": LIST_LIBRARY, "arguments": {}}})
            .to_string(),
        );
        assert!(handled.action.is_none());
    }

    #[test]
    fn a_call_carries_its_arguments_and_never_a_project() {
        assert_eq!(
            action(
                PUBLISH_ASSET,
                json!({"path": "/w/hero.png", "asset_id": "asset-1", "project_id": "other"})
            ),
            json!({"action": "publish_asset", "path": "/w/hero.png", "asset_id": "asset-1"})
        );
        assert_eq!(
            action(PUBLISH_PAGE, json!({"path": "/w/page"})),
            json!({"action": "publish_page", "path": "/w/page"})
        );
        assert_eq!(
            action(REMOVE_PAGE, json!({"page_id": "assets"})),
            json!({"action": "remove_page", "page_id": "assets"})
        );
    }

    #[test]
    fn a_path_must_be_absolute() {
        assert!(refusal(PUBLISH_ASSET, json!({})).contains("path is required"));
        for tool in [PUBLISH_ASSET, PUBLISH_PAGE] {
            assert!(refusal(tool, json!({"path": "out/x"})).contains("absolute path"));
        }
        assert!(refusal(REMOVE_PAGE, json!({})).contains("page_id is required"));
    }

    #[test]
    fn pages_are_discoverable_for_project_file_editors() {
        let tool = publish_page_tool();
        let description = tool["description"].as_str().unwrap();
        assert!(description.contains("edit project files"));
        assert!(description.contains(".build-pages/"));
    }
}
