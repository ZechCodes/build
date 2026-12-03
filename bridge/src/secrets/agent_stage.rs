//! Plaintext is accepted only from the private runtime's authenticated frame.
use super::{ClockState, Observation, SecretService, SweepReport};
use crate::secrets::upload::UploadContext;
use crate::secrets::{
    validate_uuid, GrantScope, Result, SecretCaller, SecretError, SecretRecord, SecretValue,
    TaskStageContext,
};
use crate::store::secrets::{require_current, TaskSecretCreator, TaskSecretRecord};
use tokio::sync::OwnedSemaphorePermit;

pub(crate) struct AgentStageJob {
    _stage: OwnedSemaphorePermit,
    _shared: OwnedSemaphorePermit,
}

impl SecretService {
    pub(crate) fn agent_stage_job(&self) -> Result<AgentStageJob> {
        let stage = self
            .inner
            .stage_jobs
            .clone()
            .try_acquire_owned()
            .map_err(|_| SecretError::Limit)?;
        Ok(AgentStageJob {
            _stage: stage,
            _shared: self.job()?,
        })
    }

    pub(crate) fn agent_stage_preflight(
        &self,
        expected: &UploadContext<TaskStageContext>,
        caller: &SecretCaller,
        project_key: &str,
        is_current: impl Fn() -> bool,
    ) -> Result<Option<TaskSecretRecord>> {
        self.validate_agent_stage(expected, caller)?;
        require_current(&is_current)?;
        let saved = self
            .inner
            .writer
            .agent_task_stage_preflight(expected, caller, project_key)?;
        require_current(&is_current)?;
        Ok(saved)
    }

    pub(crate) fn agent_stage_status(
        &self,
        caller: &SecretCaller,
        project_key: &str,
        request_id: &str,
        is_current: impl Fn() -> bool,
    ) -> Result<(TaskSecretRecord, bool)> {
        self.validate_agent_device(caller)?;
        validate_uuid(request_id)?;
        require_current(&is_current)?;
        let mut state = self.state();
        let observation = state.observe(&self.inner.writer)?;
        let saved = self
            .inner
            .writer
            .agent_task_stage_status(caller, project_key, request_id)?;
        require_current(&is_current)?;
        let expired = state.expired(&saved.record, &observation);
        Ok((saved, expired))
    }

    pub(crate) fn stage_agent_task(
        &self,
        expected: &UploadContext<TaskStageContext>,
        caller: &SecretCaller,
        project_key: &str,
        value: SecretValue,
        is_current: impl Fn() -> bool,
    ) -> Result<(TaskSecretRecord, bool)> {
        if value.as_bytes().is_empty() || std::str::from_utf8(value.as_bytes()).is_err() {
            return Err(SecretError::Invalid);
        }
        let vault = self.vault()?;
        let mut state = self.state();
        let observation = state.observe(&self.inner.writer)?;
        if observation.rollback {
            return Err(SecretError::ClockRollback);
        }
        // The vault mutex excludes local competing writers and sweep. A second
        // admitted connection can learn the first result without another blob.
        if let Some(saved) =
            self.agent_stage_preflight(expected, caller, project_key, &is_current)?
        {
            return Ok((saved, false));
        }
        let staged = TaskSecretRecord {
            creator: TaskSecretCreator::from_agent(caller),
            record: SecretRecord {
                context: expected.secret_context(format!("sec_{}", uuid::Uuid::new_v4())),
                created_at: observation.now,
                attached_at: None,
                expires_at: None,
                revoked_at: None,
                revocation_reason: None,
                revision: 1,
                message_operation_id: None,
                upload_request_id: expected.request_id.clone(),
                upload_digest: None,
                blob_present: true,
            },
        };
        vault.write(&staged.record.context, &value)?;
        drop(value);
        // An interrupted publication leaves an inaccessible orphan for sweep.
        let saved = self.inner.writer.commit_agent_task_stage(
            &staged,
            expected,
            caller,
            project_key,
            is_current,
        )?;
        if let Some(saved) = saved {
            return Ok((saved, false));
        }
        state.expired(&staged.record, &observation);
        Ok((staged, true))
    }

    fn validate_agent_device(&self, caller: &SecretCaller) -> Result<()> {
        if caller.device_id != self.device_id() {
            return Err(SecretError::Unauthorized);
        }
        Ok(())
    }

    fn validate_agent_stage(
        &self,
        expected: &UploadContext<TaskStageContext>,
        caller: &SecretCaller,
    ) -> Result<()> {
        self.validate_agent_device(caller)?;
        expected.validate()?;
        let grant = GrantScope::Project {
            project_id: caller.project_id.clone(),
        };
        if expected.device_id != caller.device_id
            || expected.grant != grant
            || expected.creator != TaskSecretCreator::from_agent(caller).key()
        {
            return Err(SecretError::Unauthorized);
        }
        Ok(())
    }
}

impl SecretService {
    pub(super) fn sweep_private_task_stages(
        &self,
        state: &mut ClockState,
        observation: &Observation,
        report: &mut SweepReport,
    ) -> Result<()> {
        for task in self.inner.writer.private_task_stage_blobs()? {
            let record = &task.record;
            let id = &record.context.id;
            let retired = record.revoked_at.is_some()
                || (state.expired(record, observation)
                    && self
                        .inner
                        .writer
                        .expire_private_task_stage(id, observation.effective_now)?);
            if retired {
                if self.delete_record(&task.record, state) {
                    report.deleted += 1;
                } else {
                    report.failed += 1;
                }
            }
        }
        Ok(())
    }
}
