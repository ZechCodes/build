//! User task edits own the task and its affected neighbors through publication.

use super::super::{StoredAnswer, TaskWrite};
use super::task_project;
use crate::api::{
    v1::{
        normalize_as,
        tasks::{refine_task_update_error, TasksUpdateParams},
    },
    ApiError,
};
use crate::app::scopes::{
    ActiveReservation, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet, ScopeSetBuilder,
};
use crate::app::session_summaries::{now_ms, persist_activity};
use crate::app::{AppMutex, AppState, DeferredJob};
use crate::execution::CallContext;
use crate::store::{Store, TaskEditFootprint};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::TimelineEntry;
use serde_json::{json, Value};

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

pub(super) fn request_task(params: &Value) -> Option<String> {
    if crate::execution::dispatch::has_task_secret_write_fields(params) {
        return None;
    }
    params
        .get("task_id")?
        .as_str()
        .map(crate::renamed_ids::current_id)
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
    let request = match normalize_as::<TasksUpdateParams>(params) {
        Ok(request) => request,
        Err(error) => return (Err(error), None),
    };
    let task = request["task_id"].as_str().expect("typed task ID");
    match claim(state, timer, app, task, &request) {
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
            if let Err(error) = app.guard_archived_rpc(method, &request) {
                return (Err(error), None);
            }
            app.dispatch_deferring_with_context(method, params, Some(context))
        }
        Err(error) => (Err(error), None),
    }
}

struct PreparedEdit {
    write: TaskWrite,
    timeline: Vec<TimelineEntry>,
    footprint: TaskEditFootprint,
    now: String,
}

impl PreparedEdit {
    fn load(
        store: &Store,
        project: &str,
        task_id: &str,
        params: &Value,
    ) -> Result<Option<Self>, String> {
        store.read_task_projection(|read| {
            let task = read
                .load_tracker_task(task_id)
                .stored()?
                .filter(|task| task.project_path == project)
                .ok_or_else(|| format!("unknown task_id: {task_id}"))?;
            let now = crate::store::now_rfc3339();
            let mut write = AppState::prepare_task_update(task.clone(), params, &now, |id| {
                read.load_tracker_task(id).stored()
            })?;
            let Some(footprint) = read.task_edit_footprint(&task, &write.task).stored()? else {
                return Ok(None);
            };
            let mut timeline = read.load_tracker_timeline(task_id).stored()?;
            AppState::prepare_task_activity(&mut write, &mut timeline, &now);
            Ok(Some(Self {
                write,
                timeline,
                footprint,
                now,
            }))
        })
    }
}

struct ClaimedEdit<'a> {
    app: LockedFor<'a, AppState>,
    project: String,
    store: Store,
    prepared: PreparedEdit,
}

fn claim<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    task_id: &str,
    params: &Value,
) -> Result<Option<ClaimedEdit<'a>>, ApiError> {
    let store = app.tracker_store().map_err(ApiError::classify)?.clone();
    for retries in 0..=3 {
        if app.device_lifecycle_dirty.get() {
            return Ok(None);
        }
        let (project, project_key) = task_project(&app, task_id)?;
        let active = ActiveReservation::enter(Reservation::from(app));
        let prepared = PreparedEdit::load(&store, &project_key, task_id, params);
        app = timer.lock_reserved(state, active.leave());
        let prepared = prepared
            .map_err(|error| refine_task_update_error(&app, ApiError::classify(error), task_id))?;
        let Some(prepared) = prepared else {
            return Ok(None);
        };
        let Some(required) = edit_claims(&app, &project, task_id, &prepared.footprint) else {
            return Ok(None);
        };
        let required = required.build();
        if app.reservation().set() == &required {
            return Ok(Some(ClaimedEdit {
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
            .expect("unbounded task edit reservation");
        app = timer.lock_reserved(state, grant);
    }
    Err(ApiError::busy(
        "affected tasks changed during edit admission",
    ))
}

pub(in crate::app::tracker) fn edit_claims(
    app: &AppState,
    project: &str,
    task: &str,
    footprint: &TaskEditFootprint,
) -> Option<ScopeSetBuilder> {
    let mut set =
        super::workspace_claims(app, ScopeSet::builder(), project, &footprint.workspaces)?;
    for id in std::iter::once(task).chain(footprint.tasks.iter().map(String::as_str)) {
        let chain = app
            .resolve_scope_owner(Some(&ScopeKey::Task(id.to_owned())), None)
            .ok()?;
        if chain.project.as_deref() != Some(project) {
            return None;
        }
        set = set.exclusive(&chain, ScopeLevel::Task);
    }
    Some(set)
}

impl<'a> ClaimedEdit<'a> {
    fn save(self, state: &'a AppMutex, timer: &'a FrameTimer) -> Result<Value, ApiError> {
        let Self {
            app,
            project,
            store,
            prepared,
        } = self;
        let PreparedEdit {
            mut write,
            timeline,
            footprint,
            now,
        } = prepared;
        app.capture_task_identities(&mut write.task, &timeline);
        let active = ActiveReservation::enter(Reservation::from(app));
        let result = store.save_scoped_task_edit(&write.task, &write.events, &footprint, &now);
        let parent_to_notify = result
            .as_ref()
            .ok()
            .and_then(|_| super::tracker_notice::PlannedParentNotice::load_parent(&store, &write));

        let mut app = timer.lock_reserved(state, active.leave());
        let (publication, additional) = result.map_err(|error| {
            refine_task_update_error(&app, ApiError::classify(error.to_string()), &write.task.id)
        })?;
        write.apply_publication(&publication, additional);
        app.publish_task_write_observation(&project, &write, &publication);
        let notices = super::tracker_notice::prepare(&app, &project, &write);
        let parent = parent_to_notify.and_then(|parent| {
            super::tracker_notice::PlannedParentNotice::prepare(&app, &project, &write, parent)
        });
        app.push_task_news(&write);
        if write.finishes_a_workspace_task() {
            app.nudge_workspace_reclaim();
        }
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
