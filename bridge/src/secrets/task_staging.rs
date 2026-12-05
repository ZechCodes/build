//! The sealed browser task stage uses the same vault, clock and job limit as
//! thread uploads. This service never accepts an agent or a plaintext upload.
use super::{Result, SecretError, SecretRecord, SecretService, SecretValue};
use crate::execution::CallContext;
use crate::secrets::upload::{UploadContext, UploadOpener};
use crate::secrets::TaskStageContext;
use crate::store::secrets::{TaskSecretCreator, TaskSecretRecord};
use sha2::{Digest, Sha256};

impl SecretService {
    pub(crate) fn stage_task_upload_authorized(
        &self,
        expected: &UploadContext<TaskStageContext>,
        sealed: &str,
        opener: &dyn UploadOpener<TaskStageContext>,
        project_key: &str,
        caller: &CallContext,
    ) -> Result<(TaskSecretRecord, bool)> {
        expected.validate()?;
        if expected.device_id != self.device_id() || expected.creator != "device_user" {
            return Err(SecretError::Unauthorized);
        }
        require_live(caller)?;
        let digest = format!("{:x}", Sha256::digest(sealed.as_bytes()));
        let preflight = || -> Result<Option<TaskSecretRecord>> {
            let replay = self
                .inner
                .writer
                .task_upload_preflight(expected, project_key, &digest)?;
            require_live(caller)?;
            Ok(replay)
        };
        if let Some(saved) = preflight()? {
            return Ok((saved, false));
        }
        let _job = self.job()?;
        let value = opener.open(sealed, expected)?;
        if value.as_bytes().is_empty() {
            return Err(SecretError::Invalid);
        }
        match self.stage_task_value(expected, value, &digest, project_key, caller) {
            Err(SecretError::Conflict) => preflight()?
                .map(|saved| (saved, false))
                .ok_or(SecretError::Conflict),
            outcome => outcome.map(|staged| (staged, true)),
        }
    }

    fn stage_task_value(
        &self,
        expected: &UploadContext<TaskStageContext>,
        value: SecretValue,
        digest: &str,
        project_key: &str,
        caller: &CallContext,
    ) -> Result<TaskSecretRecord> {
        let vault = self.vault()?;
        let mut state = self.state();
        require_live(caller)?;
        let observation = state.observe(&self.inner.writer)?;
        if observation.rollback {
            return Err(SecretError::ClockRollback);
        }
        let staged = TaskSecretRecord {
            creator: TaskSecretCreator::DeviceUser {
                id: expected.creator.clone(),
            },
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
                upload_digest: Some(digest.into()),
                blob_present: true,
            },
        };
        self.inner.writer.reserve_secret_blob(
            &staged.record.context.id,
            self.device_id(),
            crate::store::secrets::Payer::DeviceUser,
            1,
        )?;
        vault.write(&staged.record.context, &value)?;
        // Failed publication leaves an inaccessible blob for the serialized sweep.
        self.inner
            .writer
            .stage_task_upload(&staged, project_key, caller)?;
        // Initialize the stage's monotonic expiry deadline at creation.
        state.expired(&staged.record, &observation);
        Ok(staged)
    }
}

fn require_live(caller: &CallContext) -> Result<()> {
    if !caller.execution_is_live() {
        return Err(SecretError::Unauthorized);
    }
    Ok(())
}
