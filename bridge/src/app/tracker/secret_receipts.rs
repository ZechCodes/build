//! Trusted device-user admission to the internal task receipt writer.
use crate::api::ApiError;
use crate::app::AppState;
use crate::execution::CallContext;
use crate::store::{TaskSecretMethod, TaskSecretRequest};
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
            creator,
            project_id,
            project_key,
            method,
            normalized_request,
        )
        .map_err(|error| ApiError::classify(error.to_string()))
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
            .map_err(super::secret_create::task_secret_store_error)?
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
