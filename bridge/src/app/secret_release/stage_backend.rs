//! Compose current launch authority with the off-lock vault and writer.
use super::stage_socket::{Header, Operation};
use crate::app::runtime::sessions::SecretReleaseAuthority;
use crate::secrets::upload::UploadContext;
use crate::secrets::{
    AgentStageJob, GrantScope, Result, SecretCaller, SecretError, SecretService, SecretValue,
    TaskStageContext, STAGED_LIFETIME_SECONDS,
};
use crate::store::secrets::{TaskSecretCreator, TaskSecretRecord};
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) struct SecretStageBackend {
    pub(super) authority: SecretReleaseAuthority,
    pub(super) service: Option<SecretService>,
    pub(super) changes: Arc<crate::changes::ChangeBus>,
}

pub(super) enum StageAdmission {
    Ready(Box<PreparedStage>),
    Reply(Value),
}

pub(super) struct StageAuthorization {
    caller: SecretCaller,
    project_key: String,
}

pub(super) struct PreparedStage {
    authorization: StageAuthorization,
    expected: UploadContext<TaskStageContext>,
    pub(super) length: usize,
    _job: AgentStageJob,
}

impl SecretStageBackend {
    pub(super) fn authenticate(&self, header: &Header) -> Result<StageAuthorization> {
        let caller = self
            .authority
            .authenticate_stage(&header.agent_id, &header.capability)
            .ok_or(SecretError::Unauthorized)?;
        let project_key = self
            .authority
            .stage_project_key(&caller)
            .ok_or(SecretError::Unauthorized)?;
        Ok(StageAuthorization {
            caller,
            project_key,
        })
    }

    pub(super) fn prepare(
        &self,
        header: Header,
        authorization: StageAuthorization,
    ) -> Result<StageAdmission> {
        let service = self.service()?;
        let job = service.agent_stage_job()?;
        let result = match header.op {
            Operation::StageTask => {
                let length = header.length.ok_or(SecretError::Invalid)?;
                let expected = stage_context(header, &authorization.caller)?;
                let prepared = PreparedStage {
                    authorization,
                    expected,
                    length,
                    _job: job,
                };
                self.prepare_value(prepared)?
            }
            Operation::StageStatus => {
                let (saved, expired) = service.agent_stage_status(
                    &authorization.caller,
                    &authorization.project_key,
                    &header.request_id,
                    || self.current(&authorization),
                )?;
                let mut reply = metadata("stage_status", &saved);
                reply["state"] = json!(stage_state(&saved, expired));
                StageAdmission::Reply(reply)
            }
        };
        Ok(result)
    }

    fn prepare_value(&self, prepared: PreparedStage) -> Result<StageAdmission> {
        let saved = self.service()?.agent_stage_preflight(
            &prepared.expected,
            &prepared.authorization.caller,
            &prepared.authorization.project_key,
            || self.current(&prepared.authorization),
        )?;
        match saved {
            Some(saved) => Ok(StageAdmission::Reply(metadata("already_staged", &saved))),
            None => Ok(StageAdmission::Ready(Box::new(prepared))),
        }
    }

    pub(super) fn recheck(&self, prepared: &PreparedStage) -> Result<()> {
        if !self.current(&prepared.authorization) {
            return Err(SecretError::Unauthorized);
        }
        Ok(())
    }

    pub(super) fn commit(&self, prepared: PreparedStage, value: SecretValue) -> Result<Value> {
        let (staged, created) = self.service()?.stage_agent_task(
            &prepared.expected,
            &prepared.authorization.caller,
            &prepared.authorization.project_key,
            value,
            || self.current(&prepared.authorization),
        )?;
        let status = if created {
            self.changes.note_secret_change(json!({
                "type": crate::changes::SECRETS_CHANGED_EVENT,
                "scope": "project",
                "project_id": prepared.authorization.caller.project_id,
                "revision": staged.record.revision,
                "secret_ids": [staged.record.context.id],
            }));
            "staged"
        } else {
            "already_staged"
        };
        Ok(metadata(status, &staged))
    }

    fn current(&self, authorization: &StageAuthorization) -> bool {
        self.authority
            .stage_project_key(&authorization.caller)
            .as_deref()
            == Some(authorization.project_key.as_str())
    }

    fn service(&self) -> Result<&SecretService> {
        self.service.as_ref().ok_or(SecretError::Unavailable)
    }
}

fn stage_context(header: Header, caller: &SecretCaller) -> Result<UploadContext<TaskStageContext>> {
    Ok(UploadContext {
        device_id: caller.device_id.clone(),
        creator: TaskSecretCreator::from_agent(caller).key(),
        request_id: header.request_id,
        name: header.name.ok_or(SecretError::Invalid)?,
        ttl_seconds: header.ttl_seconds,
        grant: GrantScope::Project {
            project_id: caller.project_id.clone(),
        },
        stage: header
            .destination
            .ok_or(SecretError::Invalid)?
            .in_project(caller.project_id.clone()),
    })
}

fn stage_state(staged: &TaskSecretRecord, expired: bool) -> &'static str {
    let record = &staged.record;
    match record.revocation_reason.as_deref() {
        Some("expired") => "expired",
        Some(_) => "revoked",
        None if expired => "expired",
        None if record.attached_at.is_some() => "attached",
        None => "staged",
    }
}

fn metadata(status: &str, staged: &TaskSecretRecord) -> Value {
    let record = &staged.record;
    json!({
        "ok": true,
        "status": status,
        "secret": {
            "secret_id": record.context.id,
            "request_id": record.upload_request_id,
            "name": record.context.name,
            "scope": "project",
            "stage": record.context.stage,
            "ttl_seconds": record.context.ttl_seconds,
            "created_at": record.created_at,
            "staged_until": record.created_at.saturating_add(STAGED_LIFETIME_SECONDS),
            "expires_at": record.expires_at,
        },
    })
}
