//! Explicit reclaim probes own their workspace and its observed aliases.
//! Both probe settlements, including the final one that hands the checkout to
//! the removal worker, revalidate and keep that grant.
use crate::api::ApiError;
use crate::app::scopes::{ScopeKey, ScopeMode, ScopeSet};
use crate::app::{mcp::McpConversationGeneration, read_context::ReadContext, AppMutex, AppState};
use crate::execution::CallContext;
use crate::timing::{FrameTimer, LockedFor};
use serde_json::json;
use serde_json::Value;

const RECLAIM: &str = "workspace.reclaim";

pub(in crate::app) fn scope(
    context: &ReadContext,
    verb: &str,
    params: &Value,
    caller: Option<&McpConversationGeneration>,
) -> Option<ScopeSet> {
    if verb != RECLAIM || caller.is_some() {
        return None;
    }
    context.reclaim_probe_claims(params["workspace_id"].as_str()?)
}

pub(in crate::app) fn route(method: &str) -> Option<crate::app::rpc::ReservedRoute> {
    if method == RECLAIM {
        Some(dispatch_reclaim)
    } else {
        None
    }
}

fn dispatch_reclaim<'a>(
    _state: &'a AppMutex,
    _timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &CallContext,
) -> (Result<Value, ApiError>, Option<crate::app::DeferredJob>) {
    if !probe_grant_current(&app, params["workspace_id"].as_str()) {
        return (
            Err(ApiError::busy(
                "workspace ownership changed during admission",
            )),
            None,
        );
    }
    app.dispatch_deferring_with_context(method, params, Some(context))
}

pub(in crate::app) fn lock_reclaim_settlement<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    workspace_id: &str,
) -> LockedFor<'a, AppState> {
    if let Ok(app) = crate::app::rpc::route_guard(
        state,
        timer,
        RECLAIM,
        &json!({"workspace_id": workspace_id}),
    ) {
        if probe_grant_current(&app, Some(workspace_id)) {
            return app;
        }
    }
    // Even a stale or removed owner must release the probe and wake delivery.
    timer.lock(state)
}

fn probe_grant_current(app: &LockedFor<'_, AppState>, id: Option<&str>) -> bool {
    app.reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive)
        || id
            .and_then(|id| app.current_reclaim_probe_claims(id))
            .is_some_and(|current| &current == app.reservation().set())
}
