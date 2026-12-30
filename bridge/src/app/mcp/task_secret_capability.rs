//! Session-bound MCP capability discovery and task-secret admission.

use super::{AppState, McpConversationGeneration};
use crate::app::read_context::IssuedCodingAddress;
use crate::app::runtime::sessions::McpIssuer;
use crate::mcp::{
    BridgeAction, McpSurface, OPENCODE_AGENT_CREATION, PI_RPC_AGENT_CREATION, TASK_APPROVAL_EDGES,
    TASK_SECRET_ATTACHMENTS, TASK_SECRET_MCP_UNAVAILABLE,
};
use crate::models::AgentProvider;
use serde_json::{json, Value};
use std::sync::Weak;

const UNAUTHORIZED: &str = "unauthorized MCP session";

pub(super) fn discover(app: &AppState, frame: &Value) -> Result<Value, String> {
    let session = authorized_session(app, frame)?;
    let capability = frame["discover"]
        .as_str()
        .ok_or("invalid MCP capability request")?;
    if frame.get("request").is_some() || frame.get("report").is_some() {
        return Err("invalid MCP capability request".into());
    }
    let offered = match capability {
        TASK_SECRET_ATTACHMENTS | TASK_APPROVAL_EDGES => true,
        // Offer the schema before discovery finishes, so clients can cache
        // it at startup. The current catalog still governs exact choices.
        OPENCODE_AGENT_CREATION => app
            .cli_readings
            .session_harness(AgentProvider::OpenCode)
            .admit_device_default()
            .is_ok(),
        PI_RPC_AGENT_CREATION => app.cli_readings.pi_rpc_mcp_creation_enabled(),
        _ => return Err("invalid MCP capability request".into()),
    };
    let capabilities: Vec<_> = offered.then_some(capability).into_iter().collect();
    Ok(json!({ "surface": session.surface.as_str(), "capabilities": capabilities }))
}

pub(super) fn guard_action(
    app: &AppState,
    frame: &Value,
    generation: &McpConversationGeneration,
    action: &BridgeAction,
) -> Result<Option<AuthorizedTaskSession>, String> {
    if !action.requires_task_secret_attachments() {
        generation.guard(app)?;
        return Ok(None);
    }
    let session = authorized_session(app, frame)?;
    if !action.allowed_on(session.surface) {
        return Err(TASK_SECRET_MCP_UNAVAILABLE.into());
    }
    generation.guard(app).map_err(|_| UNAUTHORIZED)?;
    Ok(Some(session))
}

pub(super) struct AuthorizedTaskSession {
    issued: IssuedCodingAddress,
    surface: McpSurface,
    incarnation: Weak<str>,
}

/// Check the issued address against the live generation while holding the same
/// app guard used for action dispatch. Neither frame fields nor prior replies
/// determine the session's surface, project or authority.
fn authorized_session(app: &AppState, frame: &Value) -> Result<AuthorizedTaskSession, String> {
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
    Ok(AuthorizedTaskSession {
        surface: app.agent_mcp_surface(owner, agent),
        issued,
        incarnation: authority.token_identity(agent).ok_or(UNAUTHORIZED)?,
    })
}

/// Translate an action only after the per-call gate. The tracker receives the
/// ordinary mutation together with a request fenced by this MCP installation
/// and the committed stage principal.
pub(super) fn prepare_write(
    app: &AppState,
    frame: &Value,
    action: BridgeAction,
    session: Option<AuthorizedTaskSession>,
) -> Result<(BridgeAction, Option<crate::store::TaskSecretRequest>), String> {
    use crate::store::TaskSecretMethod;
    let (method, write) = match action {
        BridgeAction::TrackerAttachTaskSecrets(mut attach) => {
            attach.normalize()?;
            let params = serde_json::to_value(&attach).expect("task secret append serializes");
            let request = agent_request(app, session, TaskSecretMethod::Attach, params)?;
            return Ok((
                BridgeAction::TrackerAttachTaskSecrets(attach),
                Some(request),
            ));
        }
        BridgeAction::TrackerCreateTaskWithSecrets(write) => (TaskSecretMethod::Create, write),
        BridgeAction::TrackerCommentTaskWithSecrets(write) => (TaskSecretMethod::Comment, write),
        action => return Ok((action, None)),
    };
    write.refs.validate()?;
    let task_id = write_target(method, &write.mutation)?;
    let mutation = serde_json::to_value(&write.mutation).expect("typed action serializes");
    verify_mutation_fields(&frame["request"]["mutation"], &mutation)?;
    let mut params = serde_json::to_value(&write.refs).expect("task secret refs serialize");
    params["mutation"] = mutation;
    if let Some(task_id) = task_id {
        params["task_id"] = json!(task_id);
    }

    let request = agent_request(app, session, method, params)?;
    Ok((*write.mutation, Some(request)))
}

fn agent_request(
    app: &AppState,
    session: Option<AuthorizedTaskSession>,
    method: crate::store::TaskSecretMethod,
    params: Value,
) -> Result<crate::store::TaskSecretRequest, String> {
    let session = session.ok_or(UNAUTHORIZED)?;
    app.refuse_deleting_address(&session.issued.owner)
        .map_err(|_| UNAUTHORIZED)?;
    let authority = app.secret_release_authority();
    let principal = authority
        .stage_principal(&session.issued)
        .ok_or(UNAUTHORIZED)?;
    let key = authority
        .stage_project_key(&principal)
        .ok_or(UNAUTHORIZED)?;
    let mcp = app.session_registry.mcp_read_authority();
    let current = {
        let principal = principal.clone();
        let key = key.clone();
        move || {
            mcp.load()
                .token_identity(&principal.agent_id)
                .is_some_and(|token| Weak::ptr_eq(&token, &session.incarnation))
                && authority.stage_project_key(&principal).as_ref() == Some(&key)
        }
    };
    crate::store::TaskSecretRequest::new_agent(principal, current, key, method, params)
        .map_err(|error| error.to_string())
}

fn write_target(
    method: crate::store::TaskSecretMethod,
    action: &BridgeAction,
) -> Result<Option<&str>, String> {
    use crate::store::TaskSecretMethod::{Comment, Create};
    match (method, action) {
        (Create, BridgeAction::TrackerCreateTask { .. }) => Ok(None),
        (Create, BridgeAction::TrackerWithWaitingOn { wrapped, .. })
            if matches!(wrapped.as_ref(), BridgeAction::TrackerCreateTask { .. }) =>
        {
            Ok(None)
        }
        (
            Comment,
            BridgeAction::TrackerCommentTask { task_id, .. }
            | BridgeAction::TrackerReviewCommentTask { task_id, .. },
        ) => Ok(Some(task_id)),
        _ => Err("invalid MCP action request".into()),
    }
}

// Legacy inner actions tolerate unknown keys for compatibility. Secret-bearing
// actions explicitly refuse additional caller selectors or upload fields.
fn verify_mutation_fields(raw: &Value, typed: &Value) -> Result<(), String> {
    let fields = raw.as_object().ok_or("invalid MCP action request")?;
    if fields.keys().any(|field| typed.get(field).is_none()) {
        return Err("invalid MCP action request".into());
    }
    crate::mcp::task_secret::validate_attachments(raw)?;
    if let Some(wrapped) = raw.get("wrapped") {
        verify_mutation_fields(wrapped, &typed["wrapped"])?;
    }
    Ok(())
}
