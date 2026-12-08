//! Typed RPC admission for edit apply and receipt recovery.
use super::{AppState, DeferredWork};
use crate::api::v1::{answer, Answer};
use crate::api::ApiError;
use crate::execution::CallContext;
use crate::secrets::edit::{EditReply, EditRequest};
use crate::secrets::SecretError;

impl AppState {
    #[cfg(test)]
    pub(crate) fn register_test_secret_edit(
        &mut self,
        registration: crate::secrets::EditAdmission,
    ) {
        self.secret_edit = Some(std::sync::Arc::new(registration));
    }

    #[cfg(test)]
    pub(crate) fn set_secret_management_for_test(&mut self, enabled: bool) {
        self.secret_management =
            crate::api::v1::secrets::ManagementRollout::override_for_test(enabled);
    }

    pub(crate) fn require_secret_management(&self) -> Result<(), ApiError> {
        self.secret_management.require()
    }

    pub(crate) fn secret_edit(
        &mut self,
        caller: &CallContext,
        request: EditRequest,
    ) -> Result<Answer<EditReply>, ApiError> {
        let unavailable = || ApiError::unavailable("secret_unavailable");
        let admission = self.secret_edit.clone().ok_or_else(unavailable)?;
        let service = self.secret_service().ok_or_else(unavailable)?;
        if !caller.is_verified_device(service.device_id()) {
            return Err(ApiError::unavailable("unauthorized"));
        }
        let caller = caller.clone();
        self.deferred_work = Some(DeferredWork::External(Box::new(move || {
            let reply = service
                .admit_edit(&caller, request, &admission)
                .map_err(edit_refusal)?;
            serde_json::to_value(reply).map_err(|_| "secret_unavailable".into())
        })));
        answer(Ok(serde_json::Value::Null))
    }
}

fn edit_refusal(error: SecretError) -> String {
    match error {
        SecretError::Database(_) | SecretError::Io(_) | SecretError::VaultFormatFloor => {
            "secret_unavailable".into()
        }
        _ => error.to_string(),
    }
}
