//! Admission for tracker verbs that can identify all owners before dispatch.
use super::tracking::dismiss_ask_error;
use crate::api::{v1::tasks::TasksDismissAskParams, ApiError};
use crate::app::scopes::{
    ActiveReservation, OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet,
    ScopeSetBuilder,
};
use crate::app::session_summaries::{now_ms, persist_activity};
use crate::app::{mcp::McpConversationGeneration, read_context::ReadContext, AppMutex, AppState};
use crate::execution::CallContext;
use crate::timing::{FrameTimer, LockedFor};
use serde_json::Value;

pub(super) mod board;
pub(in crate::app) mod filing;
pub(in crate::app) mod mutation;
mod tracker_notice;
#[cfg(test)]
pub(in crate::app) use board::pause_before_board_notices;
pub(super) use tracker_notice::defer_inline_notices;
pub(in crate::app) use tracker_notice::BoardNoticeQueue;

const DISMISS_ASK: &str = "tasks.dismiss_ask";
const COMMENT: &str = "tasks.comment";
const ASSIGN: &str = "tasks.assign";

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
    pub(in crate::app) fn task_notice_owners(
        &self,
        owner: &str,
        agent: &str,
    ) -> Option<Vec<OwnerChain>> {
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

/// Who owns the records a task edit touches. Locked callers read the app;
/// an off-lock board move reads the published context it was admitted from.
pub(in crate::app::tracker) trait EditOwners {
    fn workspace_in_other_project(&self, workspace: &str, project: &str) -> bool;
    fn task_owner(&self, task: &str) -> Option<OwnerChain>;
}

impl EditOwners for AppState {
    fn workspace_in_other_project(&self, workspace: &str, project: &str) -> bool {
        self.workspaces
            .get(workspace)
            .is_some_and(|row| row.project_id != project)
    }

    fn task_owner(&self, task: &str) -> Option<OwnerChain> {
        self.resolve_scope_owner(Some(&ScopeKey::Task(task.to_owned())), None)
            .ok()
    }
}

impl EditOwners for ReadContext {
    fn workspace_in_other_project(&self, workspace: &str, project: &str) -> bool {
        self.tasks().workspace_in_other_project(workspace, project)
    }

    fn task_owner(&self, task: &str) -> Option<OwnerChain> {
        self.resolve_scope_owner(Some(&ScopeKey::Task(task.to_owned())), None)
            .ok()
    }
}

pub(super) fn workspace_claims(
    owners: &impl EditOwners,
    mut set: ScopeSetBuilder,
    project: &str,
    workspaces: &std::collections::BTreeSet<String>,
) -> Option<ScopeSetBuilder> {
    for id in workspaces {
        if owners.workspace_in_other_project(id, project) {
            return None;
        }
        // Keep the key even for a retired workspace named by historical
        // review metadata. A task never inherits a different project here.
        set = set.exclusive(
            &OwnerChain {
                workspaces: vec![id.clone()],
                ..OwnerChain::project(project)
            },
            ScopeLevel::Workspace,
        );
    }
    Some(set)
}

pub(in crate::app) fn scope(
    context: &ReadContext,
    verb: &str,
    params: &Value,
    caller: Option<&McpConversationGeneration>,
) -> Option<ScopeSet> {
    let owner = match caller {
        Some(caller) => mcp_task_owner(context, params, caller)?,
        None => context
            .resolve_scope_owner(Some(&ScopeKey::Task(user_task_id(verb, params)?)), None)
            .ok()?,
    };
    Some(
        ScopeSet::builder()
            .exclusive(&owner, ScopeLevel::Task)
            .build(),
    )
}

fn mcp_task_owner(
    context: &ReadContext,
    params: &Value,
    caller: &McpConversationGeneration,
) -> Option<OwnerChain> {
    let action = serde_json::from_value::<crate::mcp::BridgeAction>(params.clone()).ok()?;
    let write = mutation::Mutation::for_mcp(&action, caller)?;
    let target = context
        .resolve_scope_owner(Some(&ScopeKey::Task(write.task_id().into())), None)
        .ok()?;
    let sender = context
        .resolve_scope_owner(None, Some(&caller.agent_id))
        .ok()?;
    (sender.project == target.project).then_some(target)
}

fn user_task_id(verb: &str, params: &Value) -> Option<String> {
    Some(match verb {
        DISMISS_ASK => {
            serde_json::from_value::<TasksDismissAskParams>(params.clone())
                .ok()?
                .task_id
        }
        board::UPDATE_TASK | COMMENT | ASSIGN => board::request_task(params)?,
        _ => return None,
    })
}

pub(in crate::app) fn route(method: &str) -> Option<crate::app::rpc::ReservedRoute> {
    match method {
        DISMISS_ASK => Some(dismiss_ask),
        board::UPDATE_TASK => Some(board::dispatch_locked),
        COMMENT | ASSIGN => Some(task_mutation),
        _ => None,
    }
}

pub(in crate::app) fn unlocked_route(method: &str) -> Option<crate::app::rpc::UnlockedRoute> {
    (method == board::UPDATE_TASK).then_some(board::dispatch_unlocked)
}

fn task_mutation<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &CallContext,
) -> (Result<Value, ApiError>, Option<crate::app::DeferredJob>) {
    let mutation = match method {
        ASSIGN => {
            let request = match serde_json::from_value::<crate::api::v1::tasks::TasksAssignParams>(
                params.clone(),
            ) {
                Ok(request) => request,
                Err(error) => return (Err(ApiError::invalid_params(error.to_string())), None),
            };
            let assignee = request
                .retry_deferred_id
                .is_none()
                .then_some(&request.assignee);
            Some(mutation::Mutation::assignment(request.task_id, assignee))
        }
        _ => user_task_id(method, params).map(mutation::Mutation::comment),
    };
    let mut app = match mutation {
        Some(mutation) => mutation
            .claim(state, timer, app)
            .unwrap_or_else(|| timer.lock(state)),
        None => app,
    };
    if !context.method_is_live(method) {
        return (
            Err(ApiError::unavailable("request authorization has ended")),
            None,
        );
    }
    if let Err(error) = app.guard_archived_rpc(method, params) {
        return (Err(error), None);
    }
    app.dispatch_deferring_with_context(method, params, Some(context))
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
        .dismiss_task_ask(
            &project_key,
            &request.task_id,
            &request.comment_id,
            &crate::store::now_rfc3339(),
        )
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
    let (project, key) = task_project_identity(app, task_id)?;
    let grant = app.reservation();
    if !grant.covers(&ScopeKey::Task(task_id.to_owned()), ScopeMode::Exclusive)
        || !grant.covers(&ScopeKey::Project(project.clone()), ScopeMode::Shared)
    {
        return Err(ApiError::busy("task ownership changed during admission"));
    }
    Ok((project, key))
}

pub(super) fn task_project_identity(
    app: &AppState,
    task_id: &str,
) -> Result<(String, String), ApiError> {
    let changed = || ApiError::busy("task ownership changed during admission");
    let project_key = app.task_admission_key(task_id).ok_or_else(changed)?;
    let project = app.project_by_key(&project_key).ok_or_else(changed)?;
    app.refuse_archived_project(&project.id)?;
    Ok((project.id.clone(), project_key))
}

#[cfg(test)]
impl AppState {
    /// The scoped claims' task-to-project resolution, for ownership tests.
    pub(in crate::app) fn task_project_identity_for_test(
        &self,
        task_id: &str,
    ) -> Result<(String, String), ApiError> {
        task_project_identity(self, task_id)
    }
}
