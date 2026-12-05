//! User-only sealed upload admission. Value and file work runs off the app lock.
use super::{AppState, DeferredWork};
use crate::api::v1::secrets::{
    CreateParams, ManagementRevokeParams, RevokeParams, RevokeReply, SecretMetadata, SecretScope,
    WireStageContext,
};
use crate::api::v1::{answer, Answer};
use crate::api::ApiError;
use crate::execution::CallContext;
use crate::secrets::upload::{SealedUploadOpener, UploadContext, UploadOpener};
use crate::secrets::{
    GrantScope, SecretRecord, SecretService, SecretStage, StageContext, TaskStageContext,
};
use serde_json::Value;
use std::sync::Arc;

impl AppState {
    pub fn with_sealed_upload_opener(mut self, opener: Arc<SealedUploadOpener>) -> Self {
        self.secret_upload_opener = Some(opener.clone());
        self.task_secret_upload_opener = Some(opener);
        self
    }

    pub fn with_secret_upload_opener(mut self, opener: Arc<dyn UploadOpener>) -> Self {
        self.secret_upload_opener = Some(opener);
        self
    }

    pub(crate) fn secret_user_context(
        &self,
        context: &CallContext,
    ) -> Result<(String, String), String> {
        if !context.execution_is_live() {
            return Err("unauthorized".into());
        }
        let service = self.secret_service.as_ref().ok_or("secret_unavailable")?;
        // Both trusted adapters authorize the device owner as device_user.
        // Session/opening ids identify a connection, never the durable creator.
        Ok((service.device_id().to_string(), "device_user".into()))
    }

    pub(in crate::app) fn authorize_secret_scope(
        &self,
        scope: &SecretScope,
    ) -> Result<(), ApiError> {
        scope
            .validate()
            .map_err(|error| ApiError::classify(error.to_string()))?;
        if let Some(environment) = &scope.environment_id {
            return if self.projects.environment(environment).is_some() {
                Ok(())
            } else {
                Err(ApiError::not_found("secret_unavailable"))
            };
        }
        if self.projects.get(&scope.project_id).is_none() {
            return Err(ApiError::not_found("secret_unavailable"));
        }
        if let Some(stage) = &scope.stage {
            self.authorize_secret_stage(stage, &scope.project_id)?;
        }
        Ok(())
    }

    fn secret_stage_project(&self, stage: &StageContext) -> Result<String, ApiError> {
        self.project_of(&stage.owner_id)
            .or_else(|_| {
                self.projects
                    .get(&stage.owner_id)
                    .map(|p| p.id.clone())
                    .ok_or_else(|| "secret_unavailable".to_string())
            })
            .map_err(|_| ApiError::not_found("secret_unavailable"))
    }

    fn authorize_secret_stage(&self, stage: &StageContext, project: &str) -> Result<(), ApiError> {
        if self.secret_stage_project(stage)? != project {
            return Err(ApiError::not_found("secret_unavailable"));
        }
        if let Some(draft) = &stage.draft_id {
            canonical_uuid(draft)?;
            return Ok(());
        }
        let address = self
            .resolve_conversation_address(&stage.owner_id, Some(&stage.conversation_id))
            .map_err(|_| ApiError::not_found("secret_unavailable"))?;
        let thread = self
            .conversation_at(&address)
            .map_err(|_| ApiError::not_found("secret_unavailable"))?;
        if address.conversation_id != stage.conversation_id || thread.id != stage.generation {
            return Err(ApiError::conflict("secret_conflict", None));
        }
        Ok(())
    }

    fn authorize_thread_upload(&self, expected: &UploadContext) -> Result<SecretScope, ApiError> {
        let stage = &expected.stage;
        let project = self.secret_stage_project(stage)?;
        self.refuse_archived_project(&project)?;
        let authority = SecretScope {
            task_attachments: false,
            task_stage: None,
            environment_id: None,
            project_id: project.clone(),
            stage: Some(stage.clone()),
        };
        self.authorize_secret_scope(&authority)?;
        let valid = match &expected.grant {
            GrantScope::Project { project_id } => project_id == &project,
            GrantScope::Environment { environment_id } => self
                .projects
                .get(&project)
                .is_some_and(|p| p.archived_at.is_none() && p.environment_id == *environment_id),
            GrantScope::Agent {
                agent_id,
                conversation_id,
                generation,
            } => {
                let same =
                    conversation_id == &stage.conversation_id && generation == &stage.generation;
                if stage.draft_id.is_some() {
                    same && !agent_id.is_empty()
                } else {
                    same && self
                        .resolve_conversation_address(&stage.owner_id, Some(agent_id))
                        .is_ok_and(|address| address.conversation_id == *conversation_id)
                }
            }
        };
        if !valid {
            return Err(ApiError::invalid_params("secret_invalid"));
        }
        Ok(authority)
    }

    pub(crate) fn secret_create(
        &mut self,
        context: Option<&CallContext>,
        params: CreateParams,
    ) -> Result<Answer<SecretMetadata>, ApiError> {
        let caller = context.ok_or_else(|| ApiError::unavailable("unauthorized"))?;
        let (device, creator) = self
            .secret_user_context(caller)
            .map_err(ApiError::classify)?;
        let service = self.secret_service.clone().ok_or_else(secret_unavailable)?;
        let work = match params.scope.clone() {
            WireStageContext::Thread(stage) => {
                let (expected, sealed) = authorized_upload(params, stage, device, creator)?;
                self.prepare_thread_upload(caller.clone(), service, expected, sealed)?
            }
            WireStageContext::Task(stage) => {
                let (expected, sealed) = authorized_upload(params, stage, device, creator)?;
                self.prepare_task_upload(caller.clone(), service, expected, sealed)?
            }
        };
        self.deferred_work = Some(work);
        answer(Ok(Value::Null))
    }

    fn prepare_thread_upload(
        &self,
        caller: CallContext,
        service: SecretService,
        expected: UploadContext,
        sealed: String,
    ) -> Result<DeferredWork, ApiError> {
        let authority = self.authorize_thread_upload(&expected)?;
        expected
            .validate()
            .map_err(|error| ApiError::classify(error.to_string()))?;
        let opener = self
            .secret_upload_opener
            .clone()
            .ok_or_else(secret_unavailable)?;
        Ok(DeferredWork::External(Box::new(move || {
            if !caller.execution_is_live() {
                return Err("unauthorized".into());
            }
            let record = service
                .stage_upload_authorized(&expected, &sealed, opener.as_ref(), &authority)
                .map_err(|error| error.to_string())?;
            upload_metadata(&record)
        })))
    }

    fn prepare_task_upload(
        &self,
        caller: CallContext,
        service: SecretService,
        expected: UploadContext<TaskStageContext>,
        sealed: String,
    ) -> Result<DeferredWork, ApiError> {
        expected
            .validate()
            .map_err(|error| ApiError::classify(error.to_string()))?;
        let project = expected.stage.project_id().to_owned();
        let project_key = self
            .tracker_project_path(&project)
            .map_err(|_| secret_unavailable())?;
        self.refuse_archived_project(&project)?;
        let opener = self
            .task_secret_upload_opener
            .clone()
            .ok_or_else(secret_unavailable)?;
        let changes = Arc::clone(&self.changes);
        Ok(DeferredWork::External(Box::new(move || {
            let (staged, created) = service
                .stage_task_upload_authorized(
                    &expected,
                    &sealed,
                    opener.as_ref(),
                    &project_key,
                    &caller,
                )
                .map_err(|error| error.to_string())?;
            if created {
                changes.note_task_secret_change(
                    &project,
                    &staged.record.context.id,
                    staged.record.revision,
                );
            }
            upload_metadata(&staged.record)
        })))
    }

    pub(crate) fn secret_revoke(
        &mut self,
        context: Option<&CallContext>,
        params: RevokeParams,
    ) -> Result<Answer<RevokeReply>, ApiError> {
        let caller = context.ok_or_else(|| ApiError::unavailable("unauthorized"))?;
        let (_device, creator) = self
            .secret_user_context(caller)
            .map_err(ApiError::classify)?;
        canonical_uuid(&params.operation_id)?;
        self.authorize_secret_scope(&params.scope)?;
        let service = self
            .secret_service
            .clone()
            .ok_or_else(|| ApiError::unavailable("secret_unavailable"))?;
        let caller = caller.clone();
        let changes = Arc::clone(&self.changes);
        self.deferred_work = Some(DeferredWork::External(Box::new(move || {
            if !caller.execution_is_live() {
                return Err("unauthorized".into());
            }
            let metadata = service
                .revoke_operation_with_task_hint(&creator, &params, |record| {
                    changes.note_task_secret_change(
                        &params.scope.project_id,
                        &record.secret_id,
                        record.revision,
                    );
                })
                .map_err(|error| error.to_string())?;
            serde_json::to_value(metadata).map_err(|_| "secret_unavailable".into())
        })));
        answer(Ok(Value::Null))
    }

    pub(crate) fn secret_management_revoke(
        &mut self,
        caller: &CallContext,
        params: ManagementRevokeParams,
    ) -> Result<Answer<RevokeReply>, ApiError> {
        let (device, creator) = self
            .secret_user_context(caller)
            .map_err(ApiError::classify)?;
        if !caller.is_verified_device(&device) {
            return Err(secret_unavailable());
        }
        canonical_uuid(&params.operation_id)?;
        let service = self.secret_service.clone().ok_or_else(secret_unavailable)?;
        let caller = caller.clone();
        let changes = Arc::clone(&self.changes);
        self.deferred_work = Some(DeferredWork::External(Box::new(move || {
            let receipt = service
                .revoke_management(
                    &creator,
                    &params,
                    || caller.execution_is_live(),
                    |receipt| changes.note_management_secret_change(&receipt.secret),
                )
                .map_err(management_revoke_error)?;
            if !caller.execution_is_live() {
                return Err("unauthorized".into());
            }
            serde_json::to_value(receipt).map_err(|_| "secret_unavailable".into())
        })));
        answer(Ok(Value::Null))
    }
}

fn secret_unavailable() -> ApiError {
    ApiError::unavailable("secret_unavailable")
}

fn management_revoke_error(error: crate::secrets::SecretError) -> String {
    use crate::secrets::SecretError;
    match error {
        SecretError::Invalid | SecretError::Conflict | SecretError::Unauthorized => {
            error.to_string()
        }
        _ => "secret_unavailable".into(),
    }
}

fn authorized_upload<S: SecretStage>(
    params: CreateParams,
    stage: S,
    device: String,
    creator: String,
) -> Result<(UploadContext<S>, String), ApiError> {
    canonical_uuid(&params.request_id)?;
    if params.device_id != device || params.creator != creator {
        return Err(ApiError::unavailable("unauthorized"));
    }
    validate_create_size(&params)?;
    let expected = UploadContext {
        device_id: device,
        creator,
        request_id: params.request_id,
        name: params.name,
        ttl_seconds: params.ttl_seconds,
        grant: params.grant,
        stage,
    };
    Ok((expected, params.sealed_payload))
}

fn upload_metadata<S: Clone + Into<WireStageContext>, D>(
    record: &SecretRecord<S, D>,
) -> Result<Value, String> {
    serde_json::to_value(SecretMetadata::from_record(
        record,
        time::OffsetDateTime::now_utc().unix_timestamp(),
    ))
    .map_err(|_| "secret_unavailable".into())
}

fn validate_create_size(params: &CreateParams) -> Result<(), ApiError> {
    let size = serde_json::to_vec(params)
        .map_err(|_| ApiError::invalid_params("secret_invalid"))?
        .len();
    if size > crate::secrets::upload::MAX_CREATE_REQUEST_BYTES {
        return Err(ApiError::invalid_params("secret_invalid"));
    }
    Ok(())
}

pub(in crate::app) fn canonical_uuid(value: &str) -> Result<(), ApiError> {
    if uuid::Uuid::parse_str(value).is_ok_and(|id| id.hyphenated().to_string() == value) {
        Ok(())
    } else {
        Err(ApiError::invalid_params("secret_invalid"))
    }
}

#[cfg(test)]
mod tests;
