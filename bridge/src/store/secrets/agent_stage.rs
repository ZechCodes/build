//! Private task-stage metadata. Every accepted value already lives in the vault.
use super::{task, task_upload, writes, TaskSecretCreator, TaskSecretRecord};
use crate::secrets::upload::UploadContext;
use crate::secrets::{
    Result, SecretCaller, SecretError, TaskStageContext, MAX_STAGED_PER_CREATOR,
    STAGED_LIFETIME_SECONDS,
};
use crate::store::StoreWriter;
use rusqlite::{params, Connection, OptionalExtension};

const MAX_RETAINED_AGENT_BLOBS: i64 = 800;

impl StoreWriter {
    pub(crate) fn agent_task_stage_preflight(
        &self,
        expected: &UploadContext<TaskStageContext>,
        caller: &SecretCaller,
        project_key: &str,
    ) -> Result<Option<TaskSecretRecord>> {
        let mut connection = self.connection();
        let tx = connection.transaction()?;
        let saved = authorize_request(&tx, expected, caller, project_key)?;
        if saved.is_none() {
            let context = expected.secret_context(format!("sec_{}", uuid::Uuid::nil()));
            writes::check_quota(&tx, &context, "private")?;
            check_quota(&tx, &caller.device_id, &caller.agent_id)?;
        }
        Ok(saved)
    }

    pub(crate) fn agent_task_stage_status(
        &self,
        caller: &SecretCaller,
        project_key: &str,
        request_id: &str,
    ) -> Result<TaskSecretRecord> {
        let mut connection = self.connection();
        let tx = connection.transaction()?;
        check_member(&tx, caller)?;
        task_upload::authorize_project(&tx, &caller.project_id, project_key, None)?;
        let saved = find_request(&tx, caller, request_id)?
            .filter(|saved| saved.record.context.stage.project_id() == caller.project_id)
            .ok_or(SecretError::Unavailable)?;
        task_upload::authorize(&tx, &saved.record.context.stage, project_key)?;
        Ok(saved)
    }

    pub(crate) fn commit_agent_task_stage(
        &self,
        staged: &TaskSecretRecord,
        expected: &UploadContext<TaskStageContext>,
        caller: &SecretCaller,
        project_key: &str,
        is_current: impl Fn() -> bool,
    ) -> Result<Option<TaskSecretRecord>> {
        writes::durable(self, |tx| {
            require_current(&is_current)?;
            let saved = authorize_request(tx, expected, caller, project_key)?;
            if saved.is_none() {
                task::stage_task_secret_in(tx, staged)?;
            }
            require_current(&is_current)?;
            Ok(saved)
        })
    }
}

fn authorize_request(
    connection: &Connection,
    expected: &UploadContext<TaskStageContext>,
    caller: &SecretCaller,
    project_key: &str,
) -> Result<Option<TaskSecretRecord>> {
    check_member(connection, caller)?;
    task_upload::authorize(connection, &expected.stage, project_key)?;
    if let Some(mut saved) = find_request(connection, caller, &expected.request_id)? {
        saved.record = super::records::original_acceptance(connection, saved.record)?;
        if saved.record.context != expected.secret_context(saved.record.context.id.clone()) {
            return Err(SecretError::Conflict);
        }
        return Ok(Some(saved));
    }
    Ok(None)
}

fn check_member(connection: &Connection, caller: &SecretCaller) -> Result<()> {
    if !super::release::committed_member(connection, caller)? {
        return Err(SecretError::Unauthorized);
    }
    Ok(())
}

fn find_request(
    connection: &Connection,
    caller: &SecretCaller,
    request_id: &str,
) -> Result<Option<TaskSecretRecord>> {
    let creator = TaskSecretCreator::from_agent(caller).key();
    let id: Option<String> = connection
        .query_row(
            "SELECT id FROM secret_records WHERE device_id=?1 AND origin='private'
         AND creator=?2 AND upload_request_id=?3",
            params![caller.device_id, creator, request_id],
            |row| row.get(0),
        )
        .optional()?;
    id.map(|id| task::required(connection, &id)).transpose()
}

pub(super) fn check_quota(connection: &Connection, device: &str, agent: &str) -> Result<()> {
    let new_stage_cutoff = super::records::highwater(connection)? - STAGED_LIFETIME_SECONDS;
    let (retained, live): (i64, i64) = connection.query_row(
        "SELECT COUNT(*), COUNT(*) FILTER (WHERE creator_agent_id=?2 AND attached_at IS NULL
         AND revoked_at IS NULL AND created_at>?3)
         FROM secret_records WHERE device_id=?1 AND blob_present=1 AND origin='private'",
        params![device, agent, new_stage_cutoff],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if retained >= MAX_RETAINED_AGENT_BLOBS || live >= MAX_STAGED_PER_CREATOR as i64 {
        return Err(SecretError::Limit);
    }
    Ok(())
}

pub(crate) fn require_current(is_current: impl FnOnce() -> bool) -> Result<()> {
    if !is_current() {
        return Err(SecretError::Unauthorized);
    }
    Ok(())
}
