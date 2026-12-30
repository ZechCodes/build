//! Device-user browser staging and commit-time destination checks.
use super::{membership, records, task, writes, TaskSecretRecord};
use crate::execution::CallContext;
use crate::secrets::upload::UploadContext;
use crate::secrets::{Result, SecretError, TaskStageContext};
use crate::store::{StoreError, StoreWriter};
use rusqlite::{params, Connection, OptionalExtension};

impl StoreWriter {
    /// Resolve current authority before consulting an existing request or opening
    /// a new seal. A thread upload occupies the same browser request namespace.
    pub(crate) fn task_upload_preflight(
        &self,
        expected: &UploadContext<TaskStageContext>,
        project_key: &str,
        digest: &str,
    ) -> Result<Option<TaskSecretRecord>> {
        self.with_read(|tx| {
            authorize(tx, &expected.stage, project_key)?;
            let id: Option<String> = tx
                .query_row(
                    "SELECT id FROM secret_records WHERE device_id=?1 AND origin='browser'
                     AND creator=?2 AND upload_request_id=?3",
                    params![expected.device_id, expected.creator, expected.request_id],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(id) = id else {
                let context = expected.secret_context(format!("sec_{}", uuid::Uuid::nil()));
                writes::check_quota(tx, &context, "browser")?;
                return Ok(None);
            };
            let mut saved = task::load(tx, &id)?.ok_or(SecretError::Conflict)?;
            saved.record = records::original_acceptance(tx, saved.record)?;
            if saved.record.upload_digest.as_deref() != Some(digest)
                || saved.record.context != expected.secret_context(id)
            {
                return Err(SecretError::Conflict);
            }
            Ok(Some(saved))
        })?
    }

    /// Recheck the live caller and destination inside the FULL metadata commit.
    pub(crate) fn stage_task_upload(
        &self,
        staged: &TaskSecretRecord,
        project_key: &str,
        caller: &CallContext,
    ) -> Result<()> {
        writes::durable(self, |tx| {
            authorize(tx, &staged.record.context.stage, project_key)?;
            require_live(caller)?;
            task::stage_task_secret_in(tx, staged)?;
            require_live(caller)
        })
    }
}

fn require_live(caller: &CallContext) -> Result<()> {
    if !caller.execution_is_live() {
        return Err(SecretError::Unauthorized);
    }
    Ok(())
}

pub(super) fn authorize(
    connection: &Connection,
    stage: &TaskStageContext,
    project_key: &str,
) -> Result<()> {
    let target = task::StageColumns::from(stage);
    authorize_project(connection, target.project, project_key, target.task)
}

pub(super) fn authorize_project(
    connection: &Connection,
    project: &str,
    project_key: &str,
    task_id: Option<&str>,
) -> Result<()> {
    task::authorize_task_destination(connection, project, project_key, task_id).map_err(
        |error| match error {
            StoreError::Db(error) => SecretError::Database(error),
            _ => SecretError::Unavailable,
        },
    )?;
    if !membership::clean(connection)? || !membership::current_project(connection, project)? {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}
