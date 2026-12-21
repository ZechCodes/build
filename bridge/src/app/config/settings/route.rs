//! `settings.set` without the Device-exclusive guard (Bridge Concurrency Plan
//! §3). Settings writes take turns through [`ConfigWrites`], hold only a
//! Device-shared grant, and release the app mutex for the file write, so an
//! unrelated task move never waits on one.
//!
//! [`ConfigWrites`]: crate::app::config::ConfigWrites
use super::write::SettingsStep;
use crate::api::v1::{board::refine, board::SettingsSetParams, normalize_as};
use crate::api::ApiError;
use crate::app::rpc::{UnlockedRoute, PROJECT_DELETION_IN_PROGRESS};
use crate::app::scopes::{ActiveReservation, OwnerChain, Reservation, ScopeLevel, ScopeSet};
use crate::app::session_summaries::{now_ms, persist_activity};
use crate::app::{AppMutex, AppState, DeferredJob};
use crate::execution::CallContext;
use crate::timing::{FrameTimer, LockedFor};
use serde_json::Value;

const SETTINGS_SET: &str = "settings.set";

pub(in crate::app) fn unlocked_route(method: &str) -> Option<UnlockedRoute> {
    (method == SETTINGS_SET).then_some(dispatch_unlocked)
}

fn dispatch_unlocked(
    state: &AppMutex,
    timer: &FrameTimer,
    method: &str,
    params: &Value,
    context: &CallContext,
) -> Option<(Result<Value, ApiError>, Option<DeferredJob>)> {
    let request = normalize_as::<SettingsSetParams>(params).ok()?;
    let writes = state.signals().config_writes().clone();
    let _turn = writes.settings_turn();
    let device = ScopeSet::builder()
        .shared(&OwnerChain::default(), ScopeLevel::Device)
        .build();
    let mut grant = state
        .scopes()
        .reserve(timer.family(), device, None)
        .expect("unbounded settings reservation");
    if let Some(waited) = grant.take_frame_wait() {
        timer.record_scope_wait(waited);
    }
    if !context.method_is_live(method) {
        return Some((Err(request_ended()), None));
    }
    let app = timer.lock_reserved(state, grant);
    Some((set(state, timer, app, method, &request), None))
}

fn set(
    state: &AppMutex,
    timer: &FrameTimer,
    app: LockedFor<'_, AppState>,
    method: &str,
    request: &Value,
) -> Result<Value, ApiError> {
    if app.project_deletion_in_progress {
        return Err(ApiError::unavailable(PROJECT_DELETION_IN_PROGRESS));
    }
    app.guard_archived_rpc(method, request)?;
    let write = match app.begin_settings_write(request).map_err(refused)? {
        SettingsStep::Unchanged(settings) => return Ok(stamped(app, settings)),
        SettingsStep::Write(write) => write,
    };
    let active = ActiveReservation::enter(Reservation::from(app));
    let written = write.write();
    let mut app = timer.lock_reserved(state, active.leave());
    let settings = app.finish_settings_write(written).map_err(refused)?;
    Ok(stamped(app, settings))
}

/// A set that succeeded is user activity, like any locked verb's.
fn stamped(app: LockedFor<'_, AppState>, settings: Value) -> Value {
    let activity = app.observe_user_activity(now_ms());
    let store = app.store.clone();
    drop(app);
    persist_activity(store.as_ref(), activity);
    settings
}

fn refused(error: String) -> ApiError {
    refine(ApiError::classify(error))
}

fn request_ended() -> ApiError {
    ApiError::unavailable("request authorization has ended")
}
