//! File a backlog task from a live device user and publish its committed row.
use crate::api::{
    v1::tasks::{TasksFileParams, TasksFileResult},
    ApiError,
};
use crate::app::AppState;
use crate::execution::CallContext;
use crate::store::{
    task_filing::{TaskFilingAcceptance, TaskFilingRequest, TaskFilingScope},
    task_receipts::ObservedTaskMutation,
    StoreError,
};
use serde_json::json;

impl AppState {
    pub(crate) fn tasks_file(
        &mut self,
        caller: &CallContext,
        params: TasksFileParams,
    ) -> Result<TasksFileResult, ApiError> {
        if caller.verified_device().is_none() || !caller.execution_is_live() {
            return Err(ApiError::unavailable("unauthorized"));
        }
        let project = &params.project_id;
        self.refuse_archived_project(project)?;
        let project_key = self
            .tracker_project_path(project)
            .map_err(ApiError::classify)?;
        let scope = TaskFilingScope {
            caller,
            project_id: project,
            project_key: &project_key,
            operation_id: &params.operation_id,
            expected_incarnation: params.receipt_incarnation.as_deref(),
        };
        let store = self.tracker_store().map_err(ApiError::classify)?.clone();
        if params.receipt_only == Some(true) {
            if params.title.is_some() || params.body.is_some() {
                return Err(ApiError::invalid_params(
                    "receipt_only accepts no title or body",
                ));
            }
            let (receipt_incarnation, task) = store
                .lookup_task_filing(&scope, None)
                .map_err(filing_error)?;
            return Ok(TasksFileResult {
                task,
                receipt_incarnation,
            });
        }

        let wire = json!({"title":params.title,"body":params.body});
        let mut draft = self
            .prepare_task_create(project, &wire)
            .map_err(ApiError::invalid_params)?
            .draft;
        draft.events.to_mut()[0].payload["source"] = json!("voice");

        let request = TaskFilingRequest::new(&scope, &draft.draft);
        let (receipt_incarnation, existing) = request.replay(&store).map_err(filing_error)?;
        if existing.is_some() {
            return Ok(TasksFileResult {
                task: existing,
                receipt_incarnation,
            });
        }

        let saved = store
            .create_observed_task_with_receipt(
                Some(&request),
                |_| Ok(draft),
                |_, task| Ok(TaskFilingAcceptance::from(task)),
            )
            .map_err(filing_error)?;
        let task = match saved {
            ObservedTaskMutation::Applied {
                observed,
                acceptance,
            } => {
                self.note_observed_tasks_changed(project, &observed);
                acceptance.expect("filing commits a receipt")
            }
            ObservedTaskMutation::Replayed(receipt) => receipt,
        };
        Ok(TasksFileResult {
            task: Some(task),
            receipt_incarnation,
        })
    }
}

fn filing_error(error: StoreError) -> ApiError {
    match error {
        StoreError::OperationConflict { .. } => ApiError::conflict(error.to_string(), None),
        StoreError::TaskFilingStoreChanged => ApiError::conflict(
            "The task receipt store changed",
            Some(json!({"reason":"task_filing_store_changed"})),
        ),
        StoreError::TaskSecretUnavailable => ApiError::not_found("task filing project unavailable"),
        StoreError::TaskFilingUnauthorized => ApiError::unavailable("unauthorized"),
        StoreError::MutationBusy => ApiError::busy("Task receipt reader is busy"),
        _ => ApiError::internal("Could not settle the task filing"),
    }
}
