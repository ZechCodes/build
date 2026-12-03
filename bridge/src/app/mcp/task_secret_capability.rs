//! Session-bound rollout admission for MCP task-secret actions.

use super::{AppState, McpConversationGeneration};
use crate::app::runtime::sessions::McpIssuer;
use crate::mcp::{BridgeAction, McpSurface, TASK_SECRET_ATTACHMENTS, TASK_SECRET_MCP_UNAVAILABLE};
use serde_json::{json, Value};

const UNAUTHORIZED: &str = "unauthorized MCP session";

pub(super) fn discover(app: &AppState, frame: &Value, enabled: bool) -> Result<Value, String> {
    let surface = authorized_surface(app, frame)?;
    if frame["discover"] != TASK_SECRET_ATTACHMENTS
        || frame.get("request").is_some()
        || frame.get("report").is_some()
    {
        return Err("invalid MCP capability request".into());
    }
    let capabilities = if enabled {
        &[TASK_SECRET_ATTACHMENTS][..]
    } else {
        &[]
    };
    Ok(json!({ "surface": surface.as_str(), "capabilities": capabilities }))
}

pub(super) fn guard_action(
    app: &AppState,
    frame: &Value,
    generation: &McpConversationGeneration,
    action: &BridgeAction,
    enabled: bool,
) -> Result<(), String> {
    if !action.requires_task_secret_attachments() {
        return generation.guard(app);
    }
    if !enabled {
        return Err(TASK_SECRET_MCP_UNAVAILABLE.into());
    }
    authorized_surface(app, frame)?;
    generation.guard(app).map_err(|_| UNAUTHORIZED.into())
}

/// Check the issued address against the live generation while holding the same
/// app guard used for action dispatch. Neither frame fields nor prior replies
/// determine the session's surface, project or authority.
fn authorized_surface(app: &AppState, frame: &Value) -> Result<McpSurface, String> {
    let agent = frame["task_id"].as_str().ok_or(UNAUTHORIZED)?;
    let token = frame["session_token"].as_str().ok_or(UNAUTHORIZED)?;
    let authority = app.session_registry.mcp_read_authority().load();
    let issued = match authority.authenticate_token(agent, token) {
        Some(McpIssuer::Coding(issued)) => issued,
        Some(McpIssuer::Router(_)) => return Err(TASK_SECRET_MCP_UNAVAILABLE.into()),
        None => return Err(UNAUTHORIZED.into()),
    };
    let owner = &issued.owner;
    let current = app
        .live_mcp_issued_address(owner, agent)
        .map_err(|_| UNAUTHORIZED)?;
    if current != issued {
        return Err(UNAUTHORIZED.into());
    }
    let project = app.projects.project_id_of(owner).ok_or(UNAUTHORIZED)?;
    if app.projects.project_id_of(&issued.canonical_owner) != Some(project)
        || app.projects.get(project).is_none()
    {
        return Err(UNAUTHORIZED.into());
    }
    app.refuse_archived_entity(owner)
        .map_err(|_| UNAUTHORIZED)?;
    app.refuse_run_recovery(owner).map_err(|_| UNAUTHORIZED)?;
    Ok(app.agent_mcp_surface(owner, agent))
}
