use super::retirement::ProjectTaskRetirement;
use super::{attach, attach_in, change::SecretChange, records, retirement};
use crate::secrets::{
    GrantScope, Result, SecretContext, SecretError, SecretRecord, SecretStage, MAX_RETAINED_BLOBS,
    MAX_STAGED_PER_CREATOR,
};
use crate::store::StoreWriter;
use rusqlite::{params, Connection, Transaction};
use std::time::Instant;

impl StoreWriter {
    /// Admission hint before encrypted file I/O. The final insert rechecks all
    /// limits and conflicts in its IMMEDIATE transaction.
    pub fn secrets_stage_preflight(&self, record: &SecretRecord) -> Result<()> {
        self.with_read(|connection| {
            validate_stage(record)?;
            check_conflict(
                connection,
                &record.context,
                &record.upload_request_id,
                "browser",
            )?;
            check_quota(connection, &record.context, "browser")
        })?
    }

    pub fn secrets_stage(&self, record: &SecretRecord) -> Result<()> {
        self.stage_thread(record, None, false)
    }

    pub(crate) fn secrets_stage_published(&self, record: &SecretRecord) -> Result<()> {
        self.stage_thread(record, None, true)
    }

    /// Recheck committed target authority in the very transaction that publishes
    /// the staged descriptor. Reset/deletion while encryption waits cannot
    /// resurrect a retired stage after its lifecycle transaction has committed.
    pub fn secrets_stage_authorized(
        &self,
        record: &SecretRecord,
        scope: &crate::api::v1::secrets::SecretScope,
    ) -> Result<()> {
        self.stage_thread(record, Some(scope), true)
    }

    fn stage_thread(
        &self,
        record: &SecretRecord,
        scope: Option<&crate::api::v1::secrets::SecretScope>,
        publish: bool,
    ) -> Result<()> {
        validate_stage(record)?;
        let change = durable(self, |tx| {
            if let Some(scope) = scope {
                super::metadata::authorize(tx, scope)?;
                super::membership::authorize_active_project(tx, &scope.project_id)?;
                super::membership::authorize_grant(tx, &scope.project_id, &record.context.grant)?;
            }
            check_conflict(tx, &record.context, &record.upload_request_id, "browser")?;
            check_quota(tx, &record.context, "browser")?;
            insert(tx, record)?;
            super::append_metadata_in(tx, record, "created", record.created_at)?;
            publish
                .then(|| SecretChange::capture(tx, &record.context.id))
                .transpose()
        })?;
        self.publish_secret_changes(change.as_slice());
        Ok(())
    }

    pub(crate) fn secrets_authorize_upload(
        &self,
        authority: &crate::api::v1::secrets::SecretScope,
        expected: &crate::secrets::upload::UploadContext,
    ) -> Result<()> {
        if authority.stage.as_ref() != Some(&expected.stage) {
            return Err(SecretError::Unavailable);
        }
        durable(self, |tx| {
            super::metadata::authorize(tx, authority)?;
            super::membership::authorize_active_project(tx, &authority.project_id)?;
            super::membership::authorize_grant(tx, &authority.project_id, &expected.grant)
        })
    }

    /// Internal convenience for foundation tests. Sends use `attach_in` in the
    /// operation transaction instead of independently committing this wrapper.
    pub fn secrets_attach(
        &self,
        ids: &[String],
        operation_id: &str,
        now: i64,
    ) -> Result<Vec<SecretRecord>> {
        durable(self, |tx| {
            let already =
                attach::existing_claim(tx, attach::ClaimKey::thread(operation_id))?.is_some();
            let records = attach_in(tx, ids, operation_id, now)?;
            if !already {
                for record in &records {
                    super::append_metadata_in(tx, record, "attached", now)?;
                }
            }
            Ok(records)
        })
    }

    pub fn secrets_revoke(&self, id: &str, now: i64) -> Result<SecretRecord> {
        tombstone(self, id, now, "revoked")
    }

    /// Persist the observed expiry before deleting bytes or returning denial.
    /// The original tombstone remains authoritative on every retry.
    pub fn secrets_expire(&self, id: &str, now: i64) -> Result<SecretRecord> {
        tombstone(self, id, now, "expired")
    }

    /// FULL commit also flushes earlier lifecycle tombstones before unlink.
    #[track_caller]
    pub fn secret_clock_observe(&self, now: i64) -> Result<bool> {
        if now < 0 {
            return Err(SecretError::Invalid);
        }
        durable(self, |tx| {
            let valid = now >= records::highwater(tx)?;
            observe_in(tx, now)?;
            Ok(valid)
        })
    }

    pub(crate) fn advance_sweep_clock(&self, now: i64) -> Result<i64> {
        let connection = self.connection();
        // Append on the ordinary writer. A separate checkpoint confirms the
        // commit before sweep uses the clock for cleanup.
        connection.execute(
            "INSERT INTO secret_clock(singleton,high_water,revision) VALUES (1,?1,1)
             ON CONFLICT(singleton) DO UPDATE
             SET high_water=excluded.high_water,revision=revision+1
             WHERE high_water<excluded.high_water",
            [now],
        )?;
        records::highwater(&connection)
    }

    pub(crate) fn confirm_sweep_durability(&self, allow_fallback: bool) -> Result<bool> {
        let Some(cause) = crate::store::wal_checkpoint::sync_committed(&self.checkpoint_database)?
        else {
            return Ok(true);
        };
        if !allow_fallback {
            return Ok(false);
        }
        let started = Instant::now();
        let result = self.secrets_flush();
        crate::logline::say(format_args!(
            "store_timing operation=secrets.sweep.clock_fallback cause={cause} fallback_ms={:.1} result={}",
            started.elapsed().as_secs_f64() * 1000.0,
            if result.is_ok() { "committed" } else { "failed" },
        ));
        result.map(|()| true)
    }

    /// Retire project grants before committing removal of its external config.
    pub fn secrets_retire_project(&self, project_id: &str) -> Result<()> {
        self.retire_project_secrets(project_id, ProjectTaskRetirement::All)
    }

    pub(crate) fn secrets_retire_project_before_deletion(
        &self,
        project_id: &str,
        task_retirement: ProjectTaskRetirement,
    ) -> Result<()> {
        self.retire_project_secrets(project_id, task_retirement)
    }

    fn retire_project_secrets(
        &self,
        project_id: &str,
        task_retirement: ProjectTaskRetirement,
    ) -> Result<()> {
        let (threads, tasks) = durable(self, |tx| {
            retirement::retire_project_in(tx, project_id, task_retirement)
        })?;
        self.publish_secret_changes(&threads);
        self.finish_task_secret_retirements(&tasks);
        Ok(())
    }

    pub fn secrets_retire_environment(&self, environment_id: &str) -> Result<()> {
        let retired = durable(self, |tx| {
            retirement::retire_environment_in(tx, environment_id)
        })?;
        self.publish_secret_changes(&retired);
        Ok(())
    }

    #[track_caller]
    pub fn secrets_flush(&self) -> Result<()> {
        durable(self, |_| Ok(()))
    }
}

fn tombstone(
    writer: &StoreWriter,
    id: &str,
    now: i64,
    reason: &'static str,
) -> Result<SecretRecord> {
    if now < 0 {
        return Err(SecretError::Invalid);
    }
    let (record, change) = durable(writer, |tx| {
        let before = records::required(tx, id)?;
        if before.revoked_at.is_some() {
            return Ok((before, None));
        }
        let change = SecretChange::capture(tx, id)?.retired()?;
        Ok((tombstone_in(tx, id, now, reason)?, Some(change)))
    })?;
    writer.publish_secret_changes(change.as_slice());
    Ok(record)
}

pub(super) fn tombstone_in(
    tx: &Transaction<'_>,
    id: &str,
    now: i64,
    reason: &'static str,
) -> Result<SecretRecord> {
    let before = records::required(tx, id)?;
    tx.execute("UPDATE secret_records SET revoked_at=?2,revocation_reason=?3,revision=revision+1 WHERE id=?1 AND revoked_at IS NULL",params![id,now,reason])?;
    let record = records::required(tx, id)?;
    if before.revoked_at.is_none() {
        super::append_metadata_in(tx, &record, reason, now)?;
    }
    Ok(record)
}

pub(super) fn observe_in(tx: &Transaction<'_>, now: i64) -> Result<()> {
    // Incrementing revision guarantees a WAL write even at an unchanged time.
    tx.execute("INSERT INTO secret_clock(singleton,high_water,revision) VALUES (1,?1,1) ON CONFLICT(singleton) DO UPDATE SET high_water=MAX(high_water,excluded.high_water),revision=revision+1",[now])?;
    Ok(())
}

#[track_caller]
pub(super) fn durable<T>(
    writer: &StoreWriter,
    work: impl FnOnce(&Transaction<'_>) -> Result<T>,
) -> Result<T> {
    writer.full_transaction(|tx| {
        observe_in(tx, 0)?;
        work(tx)
    })
}

fn validate_stage(record: &SecretRecord) -> Result<()> {
    validate_new_record(record)?;
    if !valid_digest(&record.upload_digest) {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

pub(super) fn validate_new_record<S: SecretStage, D>(record: &SecretRecord<S, D>) -> Result<()> {
    record.context.validate()?;
    crate::secrets::validate_uuid(&record.upload_request_id)?;
    let clean = record.created_at >= 0
        && record.revision == 1
        && record.attached_at.is_none()
        && record.expires_at.is_none()
        && record.revoked_at.is_none()
        && record.revocation_reason.is_none()
        && record.message_operation_id.is_none()
        && record.blob_present;
    if !clean {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

pub(super) fn valid_digest(digest: &str) -> bool {
    digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub(super) fn check_conflict<S>(
    connection: &Connection,
    context: &SecretContext<S>,
    request_id: &str,
    origin: &str,
) -> Result<()> {
    let conflict: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM secret_records WHERE id=?1 OR
         (device_id=?2 AND origin=?3 AND creator=?4 AND upload_request_id=?5))",
        params![
            context.id,
            context.device_id,
            origin,
            context.creator,
            request_id
        ],
        |row| row.get(0),
    )?;
    if conflict {
        return Err(SecretError::Conflict);
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    static STAGING_QUOTAS_FOR_TEST: std::cell::Cell<Option<(usize, usize)>> = const {
        std::cell::Cell::new(None)
    };
}

#[cfg(test)]
pub(super) fn with_staging_quotas_for_test(staged: usize, retained: usize, run: impl FnOnce()) {
    struct Restore(Option<(usize, usize)>);
    impl Drop for Restore {
        fn drop(&mut self) {
            STAGING_QUOTAS_FOR_TEST.set(self.0);
        }
    }
    let _restore = Restore(STAGING_QUOTAS_FOR_TEST.replace(Some((staged, retained))));
    run();
}

pub(super) fn check_quota<S>(
    tx: &Connection,
    context: &SecretContext<S>,
    origin: &str,
) -> Result<()> {
    let staged: i64 = tx.query_row("SELECT COUNT(*) FROM secret_records WHERE device_id=?1 AND creator=?2 AND origin=?3 AND blob_present=1 AND attached_at IS NULL AND revoked_at IS NULL",params![context.device_id,context.creator,origin],|row|row.get(0))?;
    let quotas = (MAX_STAGED_PER_CREATOR, MAX_RETAINED_BLOBS);
    #[cfg(test)]
    let quotas = STAGING_QUOTAS_FOR_TEST.get().unwrap_or(quotas);
    let (staged_limit, retained_limit) = quotas;
    super::blobs::check_retained(tx, &context.device_id, Some(&context.id), retained_limit)?;
    if staged >= staged_limit as i64 {
        return Err(SecretError::Limit);
    }
    Ok(())
}

fn insert(tx: &Transaction<'_>, record: &SecretRecord) -> Result<()> {
    let context = &record.context;
    let (scope, agent, conversation, generation, project, environment) = match &context.grant {
        GrantScope::Agent {
            agent_id,
            conversation_id,
            generation,
        } => (
            "agent",
            Some(agent_id),
            Some(conversation_id),
            Some(generation),
            None,
            None,
        ),
        GrantScope::Project { project_id } => ("project", None, None, None, Some(project_id), None),
        GrantScope::Environment { environment_id } => {
            ("environment", None, None, None, None, Some(environment_id))
        }
    };
    tx.execute("INSERT INTO secret_records (id,device_id,creator,name,ttl_seconds,grant_scope,grant_agent_id,grant_conversation_id,grant_generation,grant_project_id,stage_owner_id,stage_conversation_id,stage_generation,stage_draft_id,created_at,revision,upload_request_id,upload_digest,blob_present,grant_environment_id) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,1,?16,?17,1,?18)",params![context.id,context.device_id,context.creator,context.name,context.ttl_seconds,scope,agent,conversation,generation,project,context.stage.owner_id,context.stage.conversation_id,context.stage.generation,context.stage.draft_id,record.created_at,record.upload_request_id,record.upload_digest,environment])?;
    Ok(())
}
