//! Source requests reenter the app for admission and settlement on either side of off-lock work.
use crate::api::ApiError;
use crate::app::rpc::{allowed_during_project_deletion, PROJECT_DELETION_IN_PROGRESS};
use crate::app::runtime::deferred::DeferredNext;
#[cfg(test)]
use crate::app::scopes::Reservation;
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
}

impl DeferredSourceEdit {
    // Admission checks worker and queue state. Settlement also reconciles the
    // device registry. Both sections need Device while those paths are shared.
    fn lock<'a>(state: &'a AppMutex, timer: &'a FrameTimer) -> LockedFor<'a, AppState> {
        timer.lock(state)
    }

    fn run(self, state: &AppMutex, timer: &FrameTimer) -> Result<Value, String> {
        let method = self.operation.method();
        let (admitted, next) = {
            let mut app = Self::lock(state, timer);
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
            let mut app = Self::lock(state, timer);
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
) -> Reservation {
    let clock = crate::timing::FrameClock::new();
    let timer = clock.frame(operation.method());
    Reservation::from(DeferredSourceEdit::lock(state, &timer))
}
