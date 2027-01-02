//! Explicit reclaim probes own their workspace and its observed aliases.
//! Both probe settlements, including the final one that hands the checkout to
//! the removal worker, revalidate and keep that grant. `workspace.delete` and
//! `workspace.finish` admit under the same claims; a merged Done also takes
//! its project, since it completes the open tasks linking the workspace.
use crate::api::ApiError;
use crate::app::scopes::{OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet};
use crate::app::{mcp::McpConversationGeneration, read_context::ReadContext, AppMutex, AppState};
use crate::execution::CallContext;
use crate::timing::{FrameTimer, LockedFor};
use serde_json::json;
use serde_json::Value;

const RECLAIM: &str = "workspace.reclaim";
const SUSPEND: &str = "workspace.suspend";
const RESUME: &str = "workspace.resume";
const DELETE: &str = "workspace.delete";
const FINISH: &str = "workspace.finish";
const OWNERSHIP_CHANGED: &str = "workspace ownership changed during admission";

pub(in crate::app) fn scope(
    context: &ReadContext,
    verb: &str,
    params: &Value,
    caller: Option<&McpConversationGeneration>,
) -> Option<ScopeSet> {
    if ![RECLAIM, DELETE, FINISH, SUSPEND, RESUME].contains(&verb) || caller.is_some() {
        return None;
    }
    context.reclaim_probe_claims(params["workspace_id"].as_str()?)
}

pub(in crate::app) fn route(method: &str) -> Option<crate::app::rpc::ReservedRoute> {
    match method {
        RECLAIM | SUSPEND | RESUME => Some(dispatch_reclaim),
        DELETE | FINISH => Some(dispatch_removal),
        _ => None,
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
        return (Err(ApiError::busy(OWNERSHIP_CHANGED)), None);
    }
    app.dispatch_deferring_with_context(method, params, Some(context))
}

/// Admit a delete or Done under the probe claims it was reserved with. A
/// merged Done widens once to its project, then checks the claims again.
fn dispatch_removal<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &CallContext,
) -> (Result<Value, ApiError>, Option<crate::app::DeferredJob>) {
    if !app
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive)
    {
        let id = params["workspace_id"].as_str();
        match id.and_then(|id| removal_claims(&app, method, id)) {
            Some((_, required)) if app.reservation().set() == &required => {}
            Some((probe, required)) if app.reservation().set() == &probe => {
                let wider = Reservation::from(app)
                    .recompute(state.scopes(), required, None)
                    .expect("unbounded workspace removal reservation");
                app = timer.lock_reserved(state, wider);
                if !context.method_is_live(method) {
                    return (
                        Err(ApiError::unavailable("request authorization has ended")),
                        None,
                    );
                }
                let covered = id
                    .and_then(|id| removal_claims(&app, method, id))
                    .is_some_and(|(_, required)| app.reservation().set().includes(&required));
                if !covered {
                    return (Err(ApiError::busy(OWNERSHIP_CHANGED)), None);
                }
            }
            _ => return (Err(ApiError::busy(OWNERSHIP_CHANGED)), None),
        }
    }
    app.dispatch_deferring_with_context(method, params, Some(context))
}

/// The probe claims, and the grant the removal needs: those claims, plus the
/// workspace's project exclusively for a merged Done.
fn removal_claims(app: &AppState, method: &str, id: &str) -> Option<(ScopeSet, ScopeSet)> {
    let probe = app.current_reclaim_probe_claims(id)?;
    let workspace = app.workspaces.get(id)?;
    if method != FINISH || !app.workspace_finished_after_merge(workspace) {
        return Some((probe.clone(), probe));
    }
    let required = ScopeSet::builder()
        .include(&probe)
        .exclusive(
            &OwnerChain::project(&workspace.project_id),
            ScopeLevel::Project,
        )
        .build();
    Some((probe, required))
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
