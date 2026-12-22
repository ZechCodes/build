//! User task edits own the task and its affected neighbors through publication.

use super::super::{StoredAnswer, TaskWrite};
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
use crate::app::{read_context::ReadContext, AppMutex, AppState, DeferredJob};
use crate::execution::CallContext;
use crate::store::{Store, TaskEditFootprint};
use crate::timing::{FrameTimer, LockedFor};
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

/// The locked route, for moves the off-lock admission declined: a cold or
/// dirty context, an archived or deletion-pending project, an unknown task or
/// footprint. Their refusals and whole-device work keep the Device guard.
pub(super) fn dispatch_locked<'a>(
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
    drop(app);
    let mut app = timer.lock(state);
    if !context.method_is_live(method) {
        return (Err(request_ended()), None);
    }
    if app.project_deletion_in_progress {
        return (
            Err(ApiError::unavailable(
                crate::app::rpc::PROJECT_DELETION_IN_PROGRESS,
            )),
            None,
        );
    }
    if let Err(error) = app.guard_archived_rpc(method, params) {
        return (Err(error), None);
    }
    app.dispatch_deferring_with_context(method, params, Some(context))
}

/// Params `guard_archived_rpc` checks besides `task_id`. A move naming any of
/// them takes the locked route, which checks them under the app guard.
const GUARDED_ADDRESSES: [&str; 6] = [
    "project_id",
    "workspace_id",
    "entity_id",
    "run_id",
    "plan_id",
    "id",
];

/// Admit and save a board move without the app mutex. Only the publication
/// after the commit takes it. `None` hands the request to the locked route.
pub(super) fn dispatch_unlocked(
    state: &AppMutex,
    timer: &FrameTimer,
    method: &str,
    params: &Value,
    context: &CallContext,
) -> Option<(Result<Value, ApiError>, Option<DeferredJob>)> {
    // Raw params: normalization drops what `TasksUpdateParams` does not
    // declare, so only the request as sent still names these addresses.
    if GUARDED_ADDRESSES
        .iter()
        .any(|field| params.get(*field).is_some())
    {
        return None;
    }
    let request = normalize_as::<TasksUpdateParams>(params).ok()?;
    let task = request["task_id"].as_str()?;
    let published = state.read_context()?;
    let initial = super::scope(&published, method, params, None)?;
    published.tasks().editable_task_project(task)?;
    let mut grant = state
        .scopes()
        .reserve(timer.family(), initial, None)
        .expect("unbounded task edit reservation");
    if let Some(waited) = grant.take_frame_wait() {
        timer.record_scope_wait(waited);
    }
    if !context.method_is_live(method) {
        return Some((Err(request_ended()), None));
    }
    let claimed = match claim(state, timer, grant, task, &request) {
        Ok(Some(claimed)) => claimed,
        Ok(None) => return None,
        Err(error) => return Some((Err(error), None)),
    };
    if !context.method_is_live(method) {
        return Some((Err(request_ended()), None));
    }
    Some((claimed.save(state, timer), None))
}

fn request_ended() -> ApiError {
    ApiError::unavailable("request authorization has ended")
}

struct PreparedEdit {
    write: TaskWrite,
    footprint: TaskEditFootprint,
    now: String,
}

impl PreparedEdit {
    /// Identities come from the same snapshot as the task, so a roster save
    /// that failed reaches the captured identity no more than it reaches reads.
    fn load(
        store: &Store,
        published: &ReadContext,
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
            published
                .tasks()
                .identities
                .capture_task(read, &mut write.task, &timeline);
            Ok(Some(Self {
                write,
                footprint,
                now,
            }))
        })
    }
}

struct ClaimedEdit {
    grant: Reservation,
    project: String,
    store: Store,
    prepared: PreparedEdit,
}

/// One published revision admits each round: the task's project must still be
/// editable and the grant must cover the task and every affected neighbor.
fn claim(
    state: &AppMutex,
    timer: &FrameTimer,
    mut grant: Reservation,
    task_id: &str,
    params: &Value,
) -> Result<Option<ClaimedEdit>, ApiError> {
    let Some(store) = state.store() else {
        return Ok(None);
    };
    for retries in 0..=3 {
        let Some(round) = EditRound::admit(state, &grant, task_id)? else {
            return Ok(None);
        };
        let active = ActiveReservation::enter(grant);
        let prepared = PreparedEdit::load(&store, &round.published, &round.key, task_id, params);
        grant = active.leave();
        let prepared = match prepared {
            Ok(prepared) => prepared,
            Err(error) => {
                let app = timer.lock_reserved(state, grant);
                return Err(refine_task_update_error(
                    &app,
                    ApiError::classify(error),
                    task_id,
                ));
            }
        };
        let Some(prepared) = prepared else {
            return Ok(None);
        };
        let Some(required) = edit_claims(
            &*round.published,
            &round.project,
            task_id,
            &prepared.footprint,
        ) else {
            return Ok(None);
        };
        let required = required.build();
        if grant.set() == &required {
            return Ok(Some(ClaimedEdit {
                grant,
                project: round.project,
                store,
                prepared,
            }));
        }
        if retries == 3 {
            break;
        }
        grant = grant
            .recompute(state.scopes(), required, None)
            .expect("unbounded task edit reservation");
    }
    Err(ApiError::busy(
        "affected tasks changed during edit admission",
    ))
}

struct EditRound {
    published: std::sync::Arc<ReadContext>,
    project: String,
    key: String,
}

impl EditRound {
    /// Writers that archive, delete or move task ownership exclude this grant
    /// and publish before they release it, so the latest context read under
    /// the grant is current for these checks. A source edit may mark the
    /// lifecycle dirty holding only its member projects: it excludes moves in
    /// those projects and changes none of these facts for any other, and a
    /// move admitted after its mark takes the locked route.
    fn admit(
        state: &AppMutex,
        grant: &Reservation,
        task_id: &str,
    ) -> Result<Option<Self>, ApiError> {
        if state.lifecycle_dirty.get() {
            return Ok(None);
        }
        let Some(published) = state.read_context() else {
            return Ok(None);
        };
        if published.deleting_project() {
            return Ok(None);
        }
        let Some((project, key)) = published.tasks().editable_task_project(task_id) else {
            return Ok(None);
        };
        if !grant.covers(&ScopeKey::Task(task_id.to_owned()), ScopeMode::Exclusive)
            || !grant.covers(&ScopeKey::Project(project.clone()), ScopeMode::Shared)
        {
            return Err(ApiError::busy("task ownership changed during admission"));
        }
        Ok(Some(Self {
            published,
            project,
            key,
        }))
    }
}

pub(in crate::app::tracker) fn edit_claims(
    owners: &impl super::EditOwners,
    project: &str,
    task: &str,
    footprint: &TaskEditFootprint,
) -> Option<ScopeSetBuilder> {
    let mut set =
        super::workspace_claims(owners, ScopeSet::builder(), project, &footprint.workspaces)?;
    for id in std::iter::once(task).chain(footprint.tasks.iter().map(String::as_str)) {
        let chain = owners.task_owner(id)?;
        if chain.project.as_deref() != Some(project) {
            return None;
        }
        set = set.exclusive(&chain, ScopeLevel::Task);
    }
    Some(set)
}

impl ClaimedEdit {
    fn save(self, state: &AppMutex, timer: &FrameTimer) -> Result<Value, ApiError> {
        let Self {
            grant,
            project,
            store,
            prepared,
        } = self;
        let PreparedEdit {
            mut write,
            footprint,
            now,
            ..
        } = prepared;
        let active = ActiveReservation::enter(grant);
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
