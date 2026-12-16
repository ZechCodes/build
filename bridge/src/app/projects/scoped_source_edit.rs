//! Source requests claim their live owner after routed dispatch has released Device.
use crate::api::ApiError;
use crate::app::rpc::{allowed_during_project_deletion, PROJECT_DELETION_IN_PROGRESS};
use crate::app::runtime::deferred::DeferredNext;
use crate::app::scopes::{OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet};
use crate::app::{AppMutex, AppState, DeferredWork};
use crate::timing::{FrameTimer, LockedFor};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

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

    fn project_ids(self, app: &AppState, params: &Value) -> Vec<String> {
        if params["remote"].is_string() {
            // A remote change can rewire an independent workspace repository
            // or a shared source reached from another project.
            return Vec::new();
        }
        if matches!(self, Self::ProjectUpdate) {
            return project_source_owner(app, params).into_iter().collect();
        }
        if matches!(self, Self::ProjectSync) {
            return params["project_id"]
                .as_str()
                .and_then(|id| app.projects.get(id))
                .map(|project| project.id.clone())
                .into_iter()
                .collect();
        }
        params["environment_id"]
            .as_str()
            .map(|id| app.environment_project_ids(id))
            .unwrap_or_default()
    }
}

fn project_source_owner(app: &AppState, params: &Value) -> Option<String> {
    let project = params["project_id"].as_str()?;
    let source = params["source_id"].as_str()?;
    app.projects
        .owns_added_source(project, source)
        .then(|| project.to_owned())
}

fn project_scope(projects: &[String]) -> ScopeSet {
    if projects.is_empty() {
        return ScopeSet::legacy_exclusive();
    }
    projects
        .iter()
        .fold(ScopeSet::builder(), |scope, id| {
            scope.exclusive(&OwnerChain::project(id), ScopeLevel::Project)
        })
        .build()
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
    projects: Vec<String>,
}

impl DeferredSourceEdit {
    fn lock<'a>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
    ) -> Result<LockedFor<'a, AppState>, String> {
        let mut grant = state
            .scopes()
            .reserve(timer.family(), project_scope(&self.projects), None)
            .expect("unbounded source edit reservation");
        for attempt in 0..3 {
            let guard = timer.lock_reserved(state, grant);
            if guard
                .reservation()
                .covers(&ScopeKey::Device, ScopeMode::Exclusive)
            {
                return Ok(guard);
            }
            let mut current = self.operation.project_ids(&guard, &self.params);
            if current.is_empty() {
                drop(guard);
                return Ok(timer.lock(state));
            }
            if current.iter().all(|id| {
                guard
                    .reservation()
                    .covers(&ScopeKey::Project(id.clone()), ScopeMode::Exclusive)
            }) {
                return Ok(guard);
            }
            if attempt == 2 {
                break;
            }
            // A settle still owns the fences it set for the former members.
            current.extend(self.projects.iter().cloned());
            grant = Reservation::from(guard)
                .recompute(state.scopes(), project_scope(&current), None)
                .expect("unbounded source edit reservation");
        }
        Err("source project membership changed during admission; retry the edit".into())
    }

    fn run(mut self, state: &AppMutex, timer: &FrameTimer) -> Result<Value, String> {
        let method = self.operation.method();
        let (admitted, next) = {
            let mut app = self.lock(state, timer)?;
            if app.project_deletion_in_progress && !allowed_during_project_deletion(method) {
                return Err(super::archive_error_string(ApiError::unavailable(
                    PROJECT_DELETION_IN_PROGRESS,
                )));
            }
            app.guard_archived_rpc(method, &self.params)
                .map_err(super::archive_error_string)?;
            self.projects = self.operation.project_ids(&app, &self.params);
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
            // A claim already exists. If ownership keeps changing, Device
            // covers cleanup while the job's topology validation refuses it.
            let mut app = self
                .lock(state, timer)
                .unwrap_or_else(|_| timer.lock(state));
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
            projects: operation.project_ids(self, params),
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
    let projects = operation.project_ids(&state.lock().unwrap(), params);
    let edit = DeferredSourceEdit {
        operation,
        params: params.clone(),
        projects,
    };
    let clock = crate::timing::FrameClock::new();
    let timer = clock.frame(operation.method());
    Reservation::from(edit.lock(state, &timer).unwrap())
}
