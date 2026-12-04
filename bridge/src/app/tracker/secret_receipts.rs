//! Trusted device-user admission to the internal task receipt writer.
use crate::api::ApiError;
use crate::app::AppState;
use crate::execution::CallContext;
use crate::store::{
    secrets::{TaskSecretCreator, TaskSecretRecord},
    StoreError, TaskSecretMethod, TaskSecretRequest,
};
use crate::thread::MessageSecret;
use serde_json::Value;

impl AppState {
    /// Capture receipt identity from the live opening and the registered task
    /// project. Callers supply the complete, validated reference-only mutation
    /// as normalized by its method decoder. Check the receipt before preparing
    /// the tracker write or scheduling deferred validation.
    pub fn prepare_task_secret_write(
        &self,
        caller: &CallContext,
        method: TaskSecretMethod,
        normalized_request: Value,
    ) -> Result<TaskSecretRequest, ApiError> {
        let (device, creator) = self
            .secret_user_context(caller)
            .map_err(ApiError::classify)?;
        let (project_id, project_key) = self.task_secret_project(method, &normalized_request)?;
        self.refuse_archived_project(&project_id)?;
        TaskSecretRequest::new(
            caller.clone(),
            device,
            TaskSecretCreator::DeviceUser { id: creator },
            project_id,
            project_key,
            method,
            normalized_request,
        )
        .map_err(|error| ApiError::classify(error.to_string()))
    }

    /// Deferred jobs retain the initiating opening and the captured principal.
    pub(super) fn recheck_task_secret_caller(
        &self,
        request: &TaskSecretRequest,
    ) -> Result<(), String> {
        request.check_caller().map_err(task_secret_store_message)?;
        let Some(context) = request.device_user_context() else {
            return Ok(());
        };
        let (device, creator) = self.secret_user_context(context)?;
        if !request.matches_device_user(&device, &creator) {
            return Err("unauthorized".into());
        }
        self.refuse_archived_project(request.project_id())
            .map_err(|error| {
                crate::api::v1::reviews::errors::encode(
                    error.code(),
                    error.message(),
                    serde_json::json!({"project_id":request.project_id()}),
                )
            })
    }

    pub(super) fn publish_task_secret_claims(
        &mut self,
        project: &str,
        records: Vec<TaskSecretRecord>,
    ) {
        for attached in records {
            self.changes.note_secret_change(serde_json::json!({
                "type":crate::changes::SECRETS_CHANGED_EVENT, "scope":"project",
                "project_id":project, "revision":attached.record.revision,
                "secret_ids":[attached.record.context.id],
            }));
        }
    }

    fn task_secret_project(
        &self,
        method: TaskSecretMethod,
        request: &Value,
    ) -> Result<(String, String), ApiError> {
        let unavailable = || ApiError::unavailable("secret_unavailable");
        if method == TaskSecretMethod::Create {
            let id = request["project_id"].as_str().ok_or_else(unavailable)?;
            let key = self.tracker_project_path(id).map_err(|_| unavailable())?;
            return Ok((id.to_owned(), key));
        }
        let task_id = request["task_id"].as_str().ok_or_else(unavailable)?;
        let task = self
            .tracker_store()
            .map_err(|_| unavailable())?
            .task_secret_reader()
            .map_err(task_secret_store_error)?
            .read(|snapshot| snapshot.load_tracker_task_bounded(task_id))
            .map_err(|_| unavailable())?
            .map_err(|_| unavailable())?
            .ok_or_else(unavailable)?;
        let project = self
            .project_by_key(&task.project_path)
            .ok_or_else(unavailable)?;
        Ok((project.id.clone(), task.project_path))
    }
}

pub(super) fn claim_descriptors(
    records: &[TaskSecretRecord],
) -> Result<Vec<MessageSecret>, StoreError> {
    records
        .iter()
        .map(|record| {
            MessageSecret::from_record(&record.record).map_err(|_| StoreError::TaskSecretInvalid)
        })
        .collect()
}

pub(super) fn task_secret_store_error(error: StoreError) -> ApiError {
    ApiError::classify(task_secret_store_message(error))
}

pub(super) fn task_secret_store_message(error: StoreError) -> String {
    match error {
        StoreError::Db(_) => "secret_database".into(),
        StoreError::Io(error) => error.to_string(),
        StoreError::OperationConflict { .. } => "secret_conflict".into(),
        error => error.to_string(),
    }
}
