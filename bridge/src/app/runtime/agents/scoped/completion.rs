//! Admission for an authenticated report and a consumed task promotion.

use crate::app::mcp::McpConversationGeneration;
use crate::app::scopes::{Reservation, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::tracker::scoped::mutation::{add_agent_claims, Mutation};
use crate::app::{AppMutex, AppState};
use crate::mcp::DoneStatus;
use crate::timing::{FrameTimer, LockedFor};

pub(in crate::app) fn lock_done<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    caller: &McpConversationGeneration,
    status: DoneStatus,
) -> Result<LockedFor<'a, AppState>, &'static str> {
    let app = state.lock_agent(timer, &caller.entity_id, &caller.agent_id);
    if super::spawn::device(&app) {
        return Ok(app);
    }
    // The old plan/stage report flow can edit both owners and auto-advance.
    // An ordinary conversation's report has only its own roster and task.
    if !ordinary_run(&app, &caller.entity_id) {
        drop(app);
        return Ok(timer.lock(state));
    }
    if status != DoneStatus::Completed {
        return Ok(app);
    }
    let Some((task, operation)) = app.task_completion_claim(&caller.agent_id) else {
        return Ok(app);
    };
    let (task, operation) = (task.to_owned(), operation.to_owned());
    let mut app = Mutation::for_task(&task, Some(caller))
        .claim(state, timer, app)
        .unwrap_or_else(|| timer.lock(state));
    if !super::spawn::device(&app) && !ordinary_run(&app, &caller.entity_id) {
        drop(app);
        app = timer.lock(state);
    }
    if app.task_completion_claim(&caller.agent_id) != Some((task.as_str(), operation.as_str())) {
        return Err("task completion authority changed during admission");
    }
    Ok(app)
}

fn ordinary_run(app: &AppState, entity: &str) -> bool {
    !app.device_lifecycle_dirty.get()
        && app.runs.get(entity).is_some_and(|active| {
            active.run.plan_id.is_none()
                && active.revising_stage_id.is_none()
                && active.current_stage_id.is_none()
        })
}

pub(in crate::app) fn lock_promotion<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    owner: &str,
    agent: &str,
) -> LockedFor<'a, AppState> {
    if super::spawn::device(&app) {
        return app;
    }
    for _ in 0..=3 {
        let Some(required) = promotion_scope(&app, owner, agent) else {
            break;
        };
        if app.reservation().set() == &required {
            return app;
        }
        let grant = Reservation::from(app)
            .recompute(state.scopes(), required, None)
            .expect("unbounded task promotion admission");
        app = timer.lock_reserved(state, grant);
    }
    drop(app);
    timer.lock(state)
}

fn promotion_scope(app: &AppState, owner: &str, agent: &str) -> Option<ScopeSet> {
    if app.device_lifecycle_dirty.get() {
        return None;
    }
    let mut claims = add_agent_claims(app, ScopeSet::builder(), owner, agent)?;
    if let Some(task) = app.pending_promotion_task(agent) {
        let chain = app
            .resolve_scope_owner(Some(&ScopeKey::Task(task.into())), None)
            .ok()?;
        if chain.project.as_deref() != app.projects.project_id_of(owner) {
            return None;
        }
        claims = claims.exclusive(&chain, ScopeLevel::Task);
    }
    Some(claims.build())
}
