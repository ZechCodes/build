//! Admission for tracker verbs that can identify all owners before dispatch.
use super::tracking::dismiss_ask_error;
use crate::api::{v1::tasks::TasksDismissAskParams, ApiError};
use crate::app::scopes::{
    ActiveReservation, OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet,
};
use crate::app::session_summaries::{now_ms, persist_activity};
use crate::app::{mcp::McpConversationGeneration, read_context::ReadContext, AppMutex, AppState};
use crate::execution::CallContext;
use crate::timing::{FrameTimer, LockedFor};
use serde_json::Value;

mod board;
mod tracker_notice;
#[cfg(test)]
pub(in crate::app) use board::pause_before_board_notices;
pub(super) use tracker_notice::defer_inline_notices;
pub(in crate::app) use tracker_notice::BoardNoticeQueue;

const DISMISS_ASK: &str = "tasks.dismiss_ask";

#[cfg(test)]
thread_local! {
    static BEFORE_ASK_PUBLICATION: std::cell::RefCell<Option<crate::test_support::off_lock::OffLockGate>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(in crate::app) fn pause_before_ask_publication(
    gate: crate::test_support::off_lock::OffLockGate,
) {
    BEFORE_ASK_PUBLICATION.with_borrow_mut(|next| *next = Some(gate));
}

impl AppState {
    /// Resolve both sides of a bound conversation before claiming its roster.
    pub(super) fn task_notice_owners(&self, owner: &str, agent: &str) -> Option<Vec<OwnerChain>> {
        let current = self.read_context.load();
        let members = current.as_deref()?.delivery_owners(owner, Some(agent))?;
        for member in &members {
            if !matches!(member.record, Some(ScopeKey::Run(_)))
                || self
                    .resolve_scope_owner(None, Some(member.agent.as_deref()?))
                    .ok()
                    .as_ref()
                    != Some(member)
            {
                return None;
            }
        }
        Some(members)
    }
}

pub(in crate::app) fn scope(
    context: &ReadContext,
    verb: &str,
    params: &Value,
    caller: Option<&McpConversationGeneration>,
) -> Option<ScopeSet> {
    if caller.is_some() {
        return None;
    }
    let task_id = match verb {
        DISMISS_ASK => {
            serde_json::from_value::<TasksDismissAskParams>(params.clone())
                .ok()?
                .task_id
        }
        board::UPDATE_TASK => board::request_task(params)?,
        _ => return None,
    };
    let key = ScopeKey::Task(task_id);
    let owner = context.resolve_scope_owner(Some(&key), None).ok()?;
    Some(
        ScopeSet::builder()
            .exclusive(&owner, ScopeLevel::Task)
            .build(),
    )
}

pub(in crate::app) fn route(method: &str) -> Option<crate::app::rpc::ReservedRoute> {
    match method {
        DISMISS_ASK => Some(dismiss_ask),
        board::UPDATE_TASK => Some(board::dispatch),
        _ => None,
    }
}

fn dismiss_ask<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &CallContext,
) -> (Result<Value, ApiError>, Option<crate::app::DeferredJob>) {
    if app
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive)
    {
        return app.dispatch_deferring_with_context(method, params, Some(context));
    }
    (dismiss_ask_reserved(state, timer, app, params), None)
}

fn dismiss_ask_reserved<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    app: LockedFor<'a, AppState>,
    params: &Value,
) -> Result<Value, ApiError> {
    let request: TasksDismissAskParams = serde_json::from_value(params.clone())
        .map_err(|error| ApiError::invalid_params(error.to_string()))?;
    let (project_id, project_key) = task_project(&app, &request.task_id)?;
    let store = app.tracker_store().map_err(ApiError::classify)?.clone();

    // Keep the task grant across the transaction and projection. The worker
    // has no app guard while it waits for SQLite.
    let active = ActiveReservation::enter(Reservation::from(app));
    let task = store
        .load_tracker_task(&request.task_id)
        .map_err(dismiss_ask_error)?
        .ok_or_else(|| ApiError::not_found(format!("unknown task_id: {}", request.task_id)))?;
    let publication = store
        .dismiss_task_ask(&project_key, &request.task_id, &request.comment_id)
        .map_err(dismiss_ask_error)?;

    #[cfg(test)]
    if let Some(gate) = BEFORE_ASK_PUBLICATION.with_borrow_mut(Option::take) {
        gate.arrive();
    }
    let app = timer.lock_reserved(state, active.leave());
    let reply = app.finish_ask_dismissal(&project_id, task, &request.comment_id, publication)?;
    let activity = app.observe_user_activity(now_ms());
    drop(app);
    persist_activity(Some(&store), activity);
    Ok(reply)
}

fn task_project(
    app: &LockedFor<'_, AppState>,
    task_id: &str,
) -> Result<(String, String), ApiError> {
    let changed = || ApiError::busy("task ownership changed during admission");
    let keys = app.task_admission_keys.borrow();
    let project_key = keys.get(task_id).ok_or_else(changed)?;
    let project = app.project_by_key(project_key).ok_or_else(changed)?;
    let grant = app.reservation();
    if !grant.covers(&ScopeKey::Task(task_id.to_owned()), ScopeMode::Exclusive)
        || !grant.covers(&ScopeKey::Project(project.id.clone()), ScopeMode::Shared)
    {
        return Err(changed());
    }
    app.refuse_archived_project(&project.id)?;
    Ok((project.id.clone(), project_key.clone()))
}
