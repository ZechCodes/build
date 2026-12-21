//! Source requests reenter the app for admission and settlement on either side
//! of off-lock work. Each section reserves every project the source reaches:
//! its owner, or every member of the environment that shares it. A reach that
//! cannot be resolved keeps the whole device.
use crate::api::ApiError;
use crate::app::rpc::{allowed_during_project_deletion, PROJECT_DELETION_IN_PROGRESS};
use crate::app::runtime::deferred::DeferredNext;
use crate::app::scopes::{OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet};
use crate::app::{AppMutex, AppState, DeferredWork};
use crate::timing::{FrameTimer, LockedFor};
use serde_json::Value;
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Arc;

/// Attempts to cover a reach that keeps moving before falling back to Device.
const REACH_ATTEMPTS: usize = 3;

#[derive(Clone, Copy)]
pub(in crate::app) enum SourceEditOperation {
    ProjectUpdate,
    ProjectSync,
    EnvironmentUpdate,
    EnvironmentRemove,
    EnvironmentSync,
}

impl SourceEditOperation {
    fn method(self) -> &'static str {
        match self {
            Self::ProjectUpdate => "project.update_source",
            Self::ProjectSync => "project.sync_source",
            Self::EnvironmentUpdate => "environment.update_source",
            Self::EnvironmentRemove => "environment.remove_source",
            Self::EnvironmentSync => "environment.sync_source",
        }
    }

    fn apply(self, app: &mut AppState, params: &Value) -> Result<Value, String> {
        match self {
            Self::ProjectUpdate => app.project_update_source_claimed(params),
            Self::ProjectSync => app.project_sync_source_claimed(params),
            Self::EnvironmentUpdate => app.environment_update_source_claimed(params),
            Self::EnvironmentRemove => app.environment_remove_source_claimed(params),
            Self::EnvironmentSync => app.environment_sync_source_claimed(params),
        }
    }

    /// The projects this edit touches, or `None` when only Device covers it.
    fn reach(self, app: &AppState, params: &Value) -> Option<BTreeSet<String>> {
        if params["remote"].is_string() {
            // A remote change can rewire an independent workspace repository
            // or a shared source reached from another project.
            return None;
        }
        let source_id = params["source_id"].as_str()?;
        let (projects, source) = match self {
            Self::ProjectUpdate | Self::ProjectSync => {
                project_source_reach(app, params["project_id"].as_str()?, source_id)?
            }
            Self::EnvironmentUpdate | Self::EnvironmentRemove | Self::EnvironmentSync => {
                environment_source_reach(app, params["environment_id"].as_str()?, source_id)?
            }
        };
        // The folder the apply will move to; one it cannot resolve has no
        // reach to check.
        let moved_to = match params["path"].as_str() {
            Some(path) => Some(super::resolve_source_move(path).ok()?),
            None => None,
        };
        let reached_elsewhere = app.workspaces.iter().any(|workspace| {
            !projects.contains(&workspace.project_id)
                && std::iter::once(source.as_path())
                    .chain(moved_to.as_deref())
                    .any(|path| super::source_holds::workspace_uses_source(workspace, path))
        });
        (!reached_elsewhere).then_some(projects)
    }
}

/// A project's own source reaches that project. An inherited source reaches
/// every member of the environment that shares it.
fn project_source_reach(
    app: &AppState,
    project_id: &str,
    source_id: &str,
) -> Option<(BTreeSet<String>, PathBuf)> {
    let project = app.projects.get(project_id)?;
    let source = project
        .sources
        .iter()
        .find(|source| source.id == source_id)?;
    if app.projects.owns_added_source(project_id, source_id) {
        return Some((BTreeSet::from([project.id.clone()]), source.path.clone()));
    }
    let (members, _) = environment_source_reach(app, &project.environment_id, source_id)?;
    Some((members, source.path.clone()))
}

fn environment_source_reach(
    app: &AppState,
    environment_id: &str,
    source_id: &str,
) -> Option<(BTreeSet<String>, PathBuf)> {
    let environment = app.projects.environment(environment_id)?;
    let source = environment
        .sources
        .iter()
        .find(|source| source.id == source_id)?;
    let members: BTreeSet<String> = app
        .environment_project_ids(environment_id)
        .into_iter()
        .collect();
    (!members.is_empty()).then(|| (members, source.path.clone()))
}

fn project_scope(projects: &BTreeSet<String>) -> ScopeSet {
    projects
        .iter()
        .fold(ScopeSet::builder(), |scope, id| {
            scope.exclusive(&OwnerChain::project(id), ScopeLevel::Project)
        })
        .build()
}

fn covers_projects(guard: &LockedFor<'_, AppState>, projects: &BTreeSet<String>) -> bool {
    projects.iter().all(|id| {
        guard
            .reservation()
            .covers(&ScopeKey::Project(id.clone()), ScopeMode::Exclusive)
    })
}

fn source_admission_error(message: String) -> String {
    let classified = ApiError::classify(message.clone());
    let original = classified.code();
    let refined = crate::api::v1::board::refine(classified);
    if refined.code() == original {
        return message;
    }
    super::archive_error_string(refined)
}

struct DeferredSourceEdit {
    operation: SourceEditOperation,
    params: Value,
    /// Every project reserved so far; `None` once only Device covered it.
    /// Settlement keeps covering the fences admission set for former members.
    reach: Option<BTreeSet<String>>,
}

impl DeferredSourceEdit {
    /// Reserve the carried reach, then resolve it again under the guard and
    /// widen until the grant covers it. Admission checks the workers and
    /// queued turns of those projects only; a reconcile the settlement runs
    /// waits for every device registry job, as it does under Device.
    fn lock<'a>(&mut self, state: &'a AppMutex, timer: &'a FrameTimer) -> LockedFor<'a, AppState> {
        self.lock_observed(state, timer, |_| {})
    }

    /// `under_guard` sees each guard before the reach is resolved under it,
    /// so tests can move membership between attempts.
    fn lock_observed<'a>(
        &mut self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        mut under_guard: impl FnMut(&mut AppState),
    ) -> LockedFor<'a, AppState> {
        let Some(mut reach) = self.reach.take() else {
            return timer.lock(state);
        };
        let mut grant = state
            .scopes()
            .reserve(timer.family(), project_scope(&reach), None)
            .expect("unbounded source edit reservation");
        for attempt in 1..=REACH_ATTEMPTS {
            let mut guard = timer.lock_reserved(state, grant);
            under_guard(&mut guard);
            let Some(live) = self.operation.reach(&guard, &self.params) else {
                break;
            };
            reach.extend(live);
            if covers_projects(&guard, &reach) {
                self.reach = Some(reach);
                return guard;
            }
            if attempt == REACH_ATTEMPTS {
                break;
            }
            grant = Reservation::from(guard)
                .recompute(state.scopes(), project_scope(&reach), None)
                .expect("unbounded source edit reservation");
        }
        timer.lock(state)
    }

    fn run(mut self, state: &AppMutex, timer: &FrameTimer) -> Result<Value, String> {
        let method = self.operation.method();
        let (admitted, next) = {
            let mut app = self.lock(state, timer);
            if app.project_deletion_in_progress && !allowed_during_project_deletion(method) {
                return Err(super::archive_error_string(ApiError::unavailable(
                    PROJECT_DELETION_IN_PROGRESS,
                )));
            }
            app.guard_archived_rpc(method, &self.params)
                .map_err(super::archive_error_string)?;
            app.device_lifecycle_holds += 1;
            let result = self
                .operation
                .apply(&mut app, &self.params)
                .map_err(source_admission_error);
            let next = app.take_deferred();
            app.device_lifecycle_holds -= 1;
            app.settle_device_lifecycle();
            (result, next)
        };
        let Some(mut work) = next else {
            return admitted;
        };
        loop {
            let done = work.run();
            let mut app = self.lock(state, timer);
            // Outer dispatch stamps activity and checks the result once.
            match app.apply_deferred_stage("", &self.params, done) {
                DeferredNext::Answered(answer) => return answer,
                DeferredNext::Again(next) => work = next,
            }
        }
    }
}

impl AppState {
    pub(in crate::app) fn defer_scoped_source_edit(
        &mut self,
        operation: SourceEditOperation,
        params: &Value,
    ) -> Option<Value> {
        let state = self.source_validation_handle()?;
        let clock = Arc::clone(&self.frame_clock);
        let edit = DeferredSourceEdit {
            operation,
            params: params.clone(),
            reach: operation.reach(self, params),
        };
        self.deferred_work = Some(DeferredWork::SourceEdit(Box::new(move || {
            let state = state.upgrade().ok_or("bridge is shutting down")?;
            let timer = clock.frame("project.source_edit");
            edit.run(&state, &timer)
        })));
        Some(Value::Null)
    }

    pub(in crate::app) fn set_source_edit_filesystem_paths(&mut self, paths: Vec<PathBuf>) {
        if let Some(DeferredWork::Lifecycle(job)) = &mut self.deferred_work {
            job.set_filesystem_paths(paths);
        }
    }
}

#[cfg(test)]
pub(in crate::app) fn reserve_source_edit_for_test(
    state: &AppMutex,
    operation: SourceEditOperation,
    params: &Value,
) -> Reservation {
    reserve_source_edit_observed_for_test(state, operation, params, |_| {})
}

/// Reserve as a section does, running `under_guard` under each guard before
/// the reach is resolved again.
#[cfg(test)]
pub(in crate::app) fn reserve_source_edit_observed_for_test(
    state: &AppMutex,
    operation: SourceEditOperation,
    params: &Value,
    under_guard: impl FnMut(&mut AppState),
) -> Reservation {
    let mut edit = DeferredSourceEdit {
        operation,
        params: params.clone(),
        reach: operation.reach(&state.lock().unwrap(), params),
    };
    let clock = crate::timing::FrameClock::new();
    let timer = clock.frame(operation.method());
    Reservation::from(edit.lock_observed(state, &timer, under_guard))
}
