use super::AppState;
use crate::api::ApiError;
use crate::execution::CallContext;
use crate::secrets::edit::{EditReply, EditRequest};
use crate::secrets::{EditAdmission, SecretError};
use crate::timing::FrameTimer;
use std::sync::{Arc, Mutex};

impl AppState {
    pub(crate) fn register_test_secret_edit(&mut self, registration: EditAdmission) {
        self.test_secret_edit = Some(Arc::new(registration));
    }
}

pub(super) fn dispatch(
    state: &Arc<Mutex<AppState>>,
    caller: &CallContext,
    params: &serde_json::Value,
    timer: &FrameTimer,
) -> Result<EditReply, ApiError> {
    let (service, registration) = {
        let app = timer.lock(state);
        let registration = app
            .test_secret_edit
            .clone()
            .ok_or_else(|| ApiError::unknown_method(crate::secrets::edit::METHOD))?;
        if app.project_deletion_in_progress {
            return Err(ApiError::unavailable("secret_unavailable"));
        }
        let service = app
            .secret_service()
            .ok_or_else(|| ApiError::unavailable("secret_unavailable"))?;
        (service, registration)
    };
    let request = EditRequest::decode(params)?;
    service
        .admit_edit(caller, request, &registration)
        .map_err(edit_error)
}

fn edit_error(error: SecretError) -> ApiError {
    match error {
        SecretError::EditAbandoned => ApiError::conflict("edit_abandoned", None),
        SecretError::Database(_) | SecretError::Io(_) | SecretError::VaultFormatFloor => {
            ApiError::unavailable("secret_unavailable")
        }
        _ => ApiError::classify(error.to_string()),
    }
}
