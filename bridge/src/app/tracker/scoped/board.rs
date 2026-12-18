//! Ordinary board moves own the card and the affected task rows it publishes.

use super::super::{edits, TaskWrite};
use super::task_project;
use crate::api::{v1::tasks::refine_task_update_error, ApiError};
use crate::app::scopes::{
    ActiveReservation, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet,
};
use crate::app::session_summaries::{now_ms, persist_activity};
use crate::app::{AppMutex, AppState, DeferredJob};
use crate::execution::CallContext;
use crate::store::{BoardMoveInputs, Store};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::{Actor, TimelineEntry};
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub(super) const UPDATE_TASK: &str = "tasks.update";

#[cfg(test)]
thread_local! {
    static BEFORE_BOARD_NOTICES: std::cell::RefCell<Option<crate::test_support::off_lock::OffLockGate>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(in crate::app) fn pause_before_board_notices(gate: crate::test_support::off_lock::OffLockGate) {
    BEFORE_BOARD_NOTICES.with_borrow_mut(|next| *next = Some(gate));
}

pub(super) struct MoveRequest {
    pub(super) task_id: String,
    status: String,
}

pub(super) fn request(params: &Value) -> Option<MoveRequest> {
    // Every other combination stays with the typed update route, including
    // secret writes, placement and changes to the task body.
    if params.as_object()?.len() != 2 {
        return None;
    }
    let id = params.get("task_id")?.as_str()?;
    let status = edits::optional_status(params, "status").ok()??;
    Some(MoveRequest {
        task_id: crate::renamed_ids::current_id(id),
        status,
    })
}

pub(super) fn dispatch<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &CallContext,
) -> (Result<Value, ApiError>, Option<DeferredJob>) {
    if app
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive)
    {
        return app.dispatch_deferring_with_context(method, params, Some(context));
    }
    let Some(request) = request(params) else {
        return (Err(ApiError::invalid_params("expected a board move")), None);
    };
    match claim(state, timer, app, &request) {
        Ok(Some(claimed)) if context.method_is_live(method) => (claimed.save(state, timer), None),
        Ok(Some(_)) => (
            Err(ApiError::unavailable("request authorization has ended")),
            None,
        ),
        Ok(None) => {
            let mut app = timer.lock(state);
            if !context.method_is_live(method) {
                return (
                    Err(ApiError::unavailable("request authorization has ended")),
                    None,
                );
            }
            app.dispatch_deferring_with_context(method, params, Some(context))
        }
        Err(error) => (Err(error), None),
    }
}

struct PreparedMove {
    write: TaskWrite,
    timeline: Vec<TimelineEntry>,
    affected: BTreeSet<String>,
    now: String,
}

impl PreparedMove {
    fn new(inputs: BoardMoveInputs, status: &str) -> Self {
        let BoardMoveInputs {
            task,
            mut timeline,
            affected,
        } = inputs;
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(Actor::User, task);
        edits::move_to(&mut write, status, &Actor::User, json!({}), &now);
        AppState::prepare_task_activity(&mut write, &mut timeline, &now);
        Self {
            write,
            timeline,
            affected,
            now,
        }
    }
}

struct ClaimedMove<'a> {
    app: LockedFor<'a, AppState>,
    project: String,
    store: Store,
    prepared: PreparedMove,
}

fn claim<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    request: &MoveRequest,
) -> Result<Option<ClaimedMove<'a>>, ApiError> {
    let store = app.tracker_store().map_err(ApiError::classify)?.clone();
    for retries in 0..=3 {
        if app.device_lifecycle_dirty.get() {
            return Ok(None);
        }
        let (project, project_key) = task_project(&app, &request.task_id)?;
        let active = ActiveReservation::enter(Reservation::from(app));
        let prepared = store
            .board_move_inputs(&project_key, &request.task_id)
            .map_err(|error| ApiError::classify(error.to_string()))?
            .map(|inputs| PreparedMove::new(inputs, &request.status));
        app = timer.lock_reserved(state, active.leave());
        let Some(prepared) = prepared else {
            return Ok(None);
        };
        let Some(required) = move_scope(&app, &project, &request.task_id, &prepared.affected)
        else {
            return Ok(None);
        };
        if app.reservation().set() == &required {
            return Ok(Some(ClaimedMove {
                app,
                project,
                store,
                prepared,
            }));
        }
        if retries == 3 {
            break;
        }
        let grant = Reservation::from(app)
            .recompute(state.scopes(), required, None)
            .expect("unbounded board reservation");
        app = timer.lock_reserved(state, grant);
    }
    Err(ApiError::busy(
        "affected tasks changed during board admission",
    ))
}

fn move_scope(
    app: &AppState,
    project: &str,
    task: &str,
    affected: &BTreeSet<String>,
) -> Option<ScopeSet> {
    let mut set = ScopeSet::builder();
    for id in std::iter::once(task).chain(affected.iter().map(String::as_str)) {
        let chain = app
            .resolve_scope_owner(Some(&ScopeKey::Task(id.to_owned())), None)
            .ok()?;
        if chain.project.as_deref() != Some(project) {
            return None;
        }
        set = set.exclusive(&chain, ScopeLevel::Task);
    }
    Some(set.build())
}

impl<'a> ClaimedMove<'a> {
    fn save(self, state: &'a AppMutex, timer: &'a FrameTimer) -> Result<Value, ApiError> {
        let Self {
            app,
            project,
            store,
            prepared,
        } = self;
        let PreparedMove {
            mut write,
            timeline,
            affected,
            now,
        } = prepared;
        app.capture_task_identities(&mut write.task, &timeline);
        let active = ActiveReservation::enter(Reservation::from(app));
        let result = store.save_board_move(&write.task, &write.events, &affected, &now);
        let parent_to_notify = result
            .as_ref()
            .ok()
            .and_then(|_| super::tracker_notice::PlannedParentNotice::load_parent(&store, &write));

        let mut app = timer.lock_reserved(state, active.leave());
        let (publication, additional) = result.map_err(|error| {
            refine_task_update_error(&app, ApiError::classify(error.to_string()), &write.task.id)
        })?;
        write.task = publication.current.task.clone();
        write.events.extend(additional);
        app.publish_task_write_observation(&project, &write, &publication);
        let notices = super::tracker_notice::prepare(&app, &project, &write);
        let parent = parent_to_notify.and_then(|parent| {
            super::tracker_notice::PlannedParentNotice::prepare(&app, &project, &write, parent)
        });
        app.push_task_news(&write);
        let reply = json!({ "task": app.observed_task_json(&project, &publication.current) });
        let activity = app.observe_user_activity(now_ms());
        #[cfg(test)]
        let has_notices = notices.is_some() || parent.is_some();
        let queue = app.board_notices.clone();
        let drains = notices
            .map(|notices| notices.stage(&queue, &project, &write.task))
            .unwrap_or_default();
        drop(app);
        persist_activity(Some(&store), activity);
        #[cfg(test)]
        if let Some(gate) = has_notices
            .then(|| BEFORE_BOARD_NOTICES.with_borrow_mut(Option::take))
            .flatten()
        {
            gate.arrive();
        }
        for drain in drains {
            drain.deliver(state, timer, &store);
        }
        if let Some(parent) = parent {
            parent.deliver(state, timer, &store, &project, &write.task);
        }
        Ok(reply)
    }
}
