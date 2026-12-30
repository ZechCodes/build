mod edit_admission;
pub use edit_admission::EditAdmission;
#[cfg(test)]
pub(crate) use edit_admission::{EditOpener, EditWriter, Replacement};

use super::clock::{ClockReadSource, ClockState, Observation, SystemClock};
use super::vault::{format_floor::FormatFloor, Vault};
use super::{
    validate_id, Clock, Result, SecretContext, SecretError, SecretRecord, SecretValue,
    MAX_CONCURRENT_JOBS,
};
use crate::api::v1::secrets::{ManagementRevokeParams, ManagementRevokeReceipt};
use crate::store::{
    secrets::{change::SecretChange, BlobStatus, Payer},
    StoreWriter,
};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const SWEEP_SYNC_RETRY: Duration = Duration::from_millis(100);
const SWEEP_SYNC_RETRY_LIMIT: Duration = Duration::from_secs(1);

struct Inner {
    device_id: String,
    state_root: PathBuf,
    writer: StoreWriter,
    vault: Option<Vault>,
    closed: AtomicBool,
    state: Arc<Mutex<ClockState>>,
    read_clock: Arc<ClockReadSource>,
    prepared_blobs: Mutex<HashSet<String>>,
    jobs: Arc<tokio::sync::Semaphore>,
    stage_jobs: Arc<tokio::sync::Semaphore>,
    unauthenticated: Mutex<release::UnauthenticatedFailures>,
    edit_recovery_budget: Mutex<edit_admission::RecoveryBudget>,
}

/// Device-local storage service. Call from blocking work outside the app lock.
/// Externally usable reads must use the scoped, audited `release` method.
#[derive(Clone)]
pub struct SecretService {
    inner: Arc<Inner>,
}

#[derive(Default, Debug)]
pub struct SweepReport {
    pub deleted: usize,
    pub failed: usize,
}

impl SecretService {
    pub fn device_id(&self) -> &str {
        &self.inner.device_id
    }

    pub fn open(state_root: &Path, device_id: &str, writer: StoreWriter) -> Result<Self> {
        Self::open_with_clock(
            state_root,
            device_id,
            writer,
            Arc::new(SystemClock::default()),
        )
    }

    pub fn open_with_clock(
        state_root: &Path,
        device_id: &str,
        writer: StoreWriter,
        clock: Arc<dyn Clock>,
    ) -> Result<Self> {
        Self::open_with_clock_and_opener(state_root, device_id, writer, clock, Vault::open)
    }

    pub(crate) fn open_with_clock_and_opener<F>(
        state_root: &Path,
        device_id: &str,
        writer: StoreWriter,
        clock: Arc<dyn Clock>,
        opener: F,
    ) -> Result<Self>
    where
        F: FnOnce(&Path, bool) -> Result<Vault>,
    {
        if device_id.is_empty() || device_id.len() > 128 {
            return Err(SecretError::Invalid);
        }
        FormatFloor::admit_open(state_root, writer.secret_vault_format_floor()?)?;
        let highwater = writer.secret_clock_highwater()?;
        let recovery_time = clock.wall_seconds().max(highwater).max(0);
        let vault = super::recovery::open_vault_with(state_root, &writer, recovery_time, opener)?;
        let state = ClockState::new(clock, highwater);
        let service = Self {
            inner: Arc::new(Inner {
                device_id: device_id.into(),
                state_root: state_root.to_path_buf(),
                writer,
                vault,
                closed: AtomicBool::new(false),
                read_clock: state.read_source(),
                state: Arc::new(Mutex::new(state)),
                prepared_blobs: Mutex::new(HashSet::new()),
                jobs: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_JOBS)),
                stage_jobs: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_JOBS - 1)),
                unauthenticated: Mutex::new(release::UnauthenticatedFailures::default()),
                edit_recovery_budget: Mutex::default(),
            }),
        };
        if service.sweep().is_err() {
            service.inner.closed.store(true, Ordering::Release);
            super::recovery::report_unavailable(
                service.inner.writer.secrets_unretired_count().unwrap_or(0),
            );
        }
        service
            .inner
            .writer
            .register_secret_clock(&service.inner.state);
        let service_ref = Arc::downgrade(&service.inner);
        service
            .inner
            .writer
            .set_task_secret_cleanup(Arc::new(move |task| {
                if let Some(inner) = service_ref.upgrade() {
                    let service = Self { inner };
                    service.delete_record(&task.record, &mut service.state());
                }
            }));
        Ok(service)
    }

    fn vault(&self) -> Result<&Vault> {
        if self.inner.closed.load(Ordering::Acquire) {
            return Err(SecretError::Unavailable);
        }
        self.inner.vault.as_ref().ok_or(SecretError::Unavailable)
    }

    /// The only writer boundary that can commit a new material selection.
    pub(crate) fn commit_edit<T>(
        &self,
        edit: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<T>,
        selects_material: impl FnOnce(&T) -> bool,
        authorize: impl FnOnce() -> Result<()>,
    ) -> Result<T> {
        let vault = self.vault()?;
        let transition = std::cell::Cell::new(None);
        self.inner.writer.durable_transaction_with_recovery(
            edit,
            |tx, result| {
                if selects_material(result) {
                    crate::update::installer::require_edit_admission(&self.inner.state_root)?;
                    let floor = vault.stage_format_floor(tx)?;
                    transition.set(Some(floor));
                    vault.sync_edit_floor(floor)?;
                }
                authorize()
            },
            |connection| {
                if let Some(floor) = transition.get() {
                    // If the commit outcome is uncertain, leave the higher floor
                    // on disk. Admission must still refuse mismatched metadata.
                    let _ = vault.recover_edit_floor(connection, floor);
                }
            },
        )
    }

    fn state(&self) -> MutexGuard<'_, ClockState> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn job(&self) -> Result<tokio::sync::OwnedSemaphorePermit> {
        self.inner
            .jobs
            .clone()
            .try_acquire_owned()
            .map_err(|_| SecretError::Limit)
    }

    pub fn stage(
        &self,
        context: SecretContext,
        value: SecretValue,
        upload_request_id: String,
        upload_digest: String,
    ) -> Result<SecretRecord> {
        let job = self.job()?;
        self.stage_with_job(context, value, upload_request_id, upload_digest, job, None)
    }

    fn stage_with_job(
        &self,
        context: SecretContext,
        value: SecretValue,
        upload_request_id: String,
        upload_digest: String,
        _job: tokio::sync::OwnedSemaphorePermit,
        authority: Option<&crate::api::v1::secrets::SecretScope>,
    ) -> Result<SecretRecord> {
        let vault = self.vault()?;
        context.validate()?;
        if context.device_id != self.inner.device_id {
            return Err(SecretError::Unavailable);
        }
        let mut state = self.state();
        let observation = state.observe(&self.inner.writer)?;
        if observation.rollback {
            return Err(SecretError::ClockRollback);
        }
        // Never overwrite an already accepted blob while reconciling a retry.
        if self.inner.writer.secret_record(&context.id)?.is_some() {
            return Err(SecretError::Conflict);
        }
        let record = SecretRecord {
            context,
            created_at: observation.now,
            attached_at: None,
            expires_at: None,
            revoked_at: None,
            revocation_reason: None,
            revision: 1,
            message_operation_id: None,
            upload_request_id,
            upload_digest,
            blob_present: true,
        };
        self.inner.writer.secrets_stage_preflight(&record)?;
        self.inner.writer.reserve_secret_blob(
            &record.context.id,
            self.device_id(),
            Payer::DeviceUser,
            1,
        )?;
        vault.write(&record.context, &value)?;
        // A failed SQL commit deliberately leaves an inaccessible orphan. Only
        // the serialized sweeper removes it; no accepted value can be unlinked.
        match authority {
            Some(scope) => self.inner.writer.secrets_stage_authorized(&record, scope)?,
            None => self.inner.writer.secrets_stage_published(&record)?,
        }
        state.expired(&record, &observation);
        Ok(record)
    }

    /// Storage composition helper, not message admission. A secret-bearing send
    /// MUST use store::secrets::attach_in in the message's own transaction.
    pub fn attach(&self, ids: &[String], operation_id: &str) -> Result<Vec<SecretRecord>> {
        self.vault()?;
        let mut state = self.state();
        let observation = state.observe(&self.inner.writer)?;
        let before: Vec<_> = ids
            .iter()
            .map(|id| self.inner.writer.secret_record(id))
            .collect::<Result<_>>()?;
        for record in before
            .iter()
            .flatten()
            .filter(|record| record.attached_at.is_none())
        {
            if record.context.device_id != self.inner.device_id {
                return Err(SecretError::Unavailable);
            }
            self.require_unexpired(record, &mut state, &observation)?;
        }
        if observation.rollback {
            return Err(SecretError::ClockRollback);
        }
        let records = self
            .inner
            .writer
            .secrets_attach(ids, operation_id, observation.now)?;
        for (record, previous) in records.iter().zip(before) {
            if previous.is_some_and(|prior| prior.attached_at.is_none()) {
                state.attached(record, &observation);
            }
        }
        Ok(records)
    }

    #[cfg(test)]
    pub(crate) fn read(&self, id: &str) -> Result<SecretValue> {
        let vault = self.vault()?;
        let _job = self.job()?;
        validate_id(id)?;
        let mut state = self.state();
        let observation = state.observe(&self.inner.writer)?;
        let record = self
            .inner
            .writer
            .secret_record(id)?
            .ok_or(SecretError::Unavailable)?;
        if record.context.device_id != self.inner.device_id
            || record.revoked_at.is_some()
            || record.attached_at.is_none()
            || !record.blob_present
        {
            return Err(SecretError::Unavailable);
        }
        let value = self
            .inner
            .writer
            .secret_selected_version(id)?
            .map(|version| {
                if version.context.expires_at != record.expires_at {
                    return Err(SecretError::Unavailable);
                }
                vault.read_version(&version)
            })
            .transpose()
            .map_err(|_| SecretError::Unavailable)?;
        self.require_unexpired(&record, &mut state, &observation)?;
        if observation.rollback && record.expires_at.is_some() {
            return Err(SecretError::ClockRollback);
        }
        match value {
            Some(value) => Ok(value),
            None => vault
                .read(&record.context)
                .map_err(|_| SecretError::Unavailable),
        }
    }

    #[cfg(test)]
    pub(crate) fn read_selected_for_test(&self, id: &str) -> Result<SecretValue> {
        let selected = self
            .inner
            .writer
            .secret_selected_version(id)?
            .ok_or(SecretError::Unavailable)?;
        self.vault()?.read_version(&selected)
    }

    fn require_unexpired(
        &self,
        record: &SecretRecord,
        state: &mut ClockState,
        observation: &Observation,
    ) -> Result<()> {
        if state.expired(record, observation) {
            // Persist a monotonic expiry too: a restart while UTC is stalled
            // must not reopen a value that this process already denied.
            self.inner
                .writer
                .secrets_expire(&record.context.id, observation.effective_now)?;
            return Err(SecretError::Unavailable);
        }
        Ok(())
    }

    pub fn revoke(&self, id: &str) -> Result<SecretRecord> {
        validate_id(id)?;
        let mut state = self.state();
        let observation = state.observe(&self.inner.writer)?;
        let record = self
            .inner
            .writer
            .secrets_revoke(id, observation.effective_now)?;
        // Unlink failure does not undo or fail the committed revocation.
        self.delete_record(&record, &mut state);
        Ok(record)
    }

    /// Freeze the accepted metadata response with its user operation identity.
    pub fn revoke_operation(
        &self,
        creator: &str,
        params: &crate::api::v1::secrets::RevokeParams,
    ) -> Result<crate::api::v1::secrets::SecretMetadata> {
        self.revoke_operation_with_task_hint(creator, params, |_| {})
    }

    pub(crate) fn revoke_operation_with_task_hint(
        &self,
        creator: &str,
        params: &crate::api::v1::secrets::RevokeParams,
        publish_task_hint: impl FnOnce(&crate::api::v1::secrets::SecretMetadata),
    ) -> Result<crate::api::v1::secrets::SecretMetadata> {
        use crate::store::secrets::Revocation;

        let mut state = self.state();
        let (response, record) = self.inner.writer.secrets_revoke_operation(
            &self.inner.device_id,
            creator,
            params,
            |tx, record| {
                let observation = state.observe_in(tx)?;
                let expired = match record {
                    Revocation::Thread(record) => state.expired(record, &observation),
                    Revocation::Task(task) => state.expired(&task.record, &observation),
                };
                Ok((observation.effective_now, expired))
            },
        )?;
        match record {
            Some(Revocation::Thread(record)) => {
                self.delete_record(&record, &mut state);
            }
            Some(Revocation::Task(task)) => {
                self.delete_record(&task.record, &mut state);
                publish_task_hint(&response);
            }
            None => {}
        }
        Ok(response)
    }

    pub(crate) fn revoke_management(
        &self,
        principal: &str,
        params: &ManagementRevokeParams,
        live: impl Fn() -> bool,
    ) -> Result<ManagementRevokeReceipt> {
        let mut state = self.state();
        let (response, changed) = self.inner.writer.secret_management_revoke(
            &self.inner.device_id,
            principal,
            params,
            live,
            |tx, record| {
                let clock = state.observe_in(tx)?;
                let expired = state.expired_at(
                    &record.id,
                    record.created_at,
                    record.attached_at,
                    record.expires_at,
                    &clock,
                );
                Ok((clock.effective_now, expired))
            },
        )?;
        if changed && self.delete_retired_blob(&response.secret.secret_id).is_ok() {
            state.forget(&response.secret.secret_id);
        }
        Ok(response)
    }

    pub(crate) fn delete_retired_task_blobs(
        &self,
        retired: &[crate::store::secrets::TaskSecretRecord],
    ) {
        let mut state = self.state();
        for task in retired {
            self.delete_record(&task.record, &mut state);
        }
    }

    fn delete_record<S, D>(&self, record: &SecretRecord<S, D>, state: &mut ClockState) {
        if self.delete_retired_blob(&record.context.id).is_ok() {
            state.forget(&record.context.id);
        }
    }

    fn delete_retired_blob(&self, logical_id: &str) -> Result<bool> {
        let Some(physical_id) = self.inner.writer.retired_secret_blob(logical_id)? else {
            return Ok(false);
        };
        self.delete_blob(self.vault()?, &physical_id)?;
        Ok(true)
    }

    fn delete_blob(&self, vault: &Vault, physical_id: &str) -> Result<()> {
        vault.delete_entry(physical_id)?;
        self.inner.writer.secrets_mark_deleted(physical_id)
    }

    fn collect_blob(&self, vault: &Vault, physical_id: &str) -> bool {
        self.inner
            .writer
            .secret_blob_collectible(physical_id)
            .unwrap_or(false)
            && self.delete_blob(vault, physical_id).is_ok()
    }

    pub fn sweep(&self) -> Result<SweepReport> {
        let mut retry_until = None;
        loop {
            let allow_fallback = retry_until.is_some_and(|deadline| Instant::now() >= deadline);
            if let Some(report) = self.sweep_attempt(allow_fallback)? {
                return Ok(report);
            }
            // The store and vault locks have both been released. Short-lived
            // read snapshots can finish before we fall back to a FULL commit.
            let deadline =
                *retry_until.get_or_insert_with(|| Instant::now() + SWEEP_SYNC_RETRY_LIMIT);
            std::thread::sleep(
                SWEEP_SYNC_RETRY.min(deadline.saturating_duration_since(Instant::now())),
            );
        }
    }

    fn sweep_attempt(&self, allow_fallback: bool) -> Result<Option<SweepReport>> {
        let mut state = self.state();
        let vault = self.vault().ok();
        // Capture existing tombstones before the barrier. Some lifecycle
        // changes are committed at NORMAL, and no ciphertext can be unlinked
        // until its denial is durable. New retirements below commit at FULL.
        let statuses = match vault {
            Some(_) => self.inner.writer.selected_blob_statuses()?,
            None => Vec::new(),
        };
        let has_retired = statuses.iter().any(|status| status.revoked_at.is_some());
        let Some(observation) =
            state.observe_for_sweep(&self.inner.writer, has_retired, allow_fallback)?
        else {
            return Ok(None);
        };
        self.flush_unauthenticated_failures(observation.effective_now, true);
        self.inner
            .writer
            .secrets_audit_maintain(observation.effective_now)?;
        let Some(vault) = vault else {
            return Ok(Some(SweepReport::default()));
        };
        let retired = self.sweep_retirement(statuses, &mut state, &observation)?;
        self.sweep_files(vault, retired, &mut state).map(Some)
    }

    fn sweep_retirement(
        &self,
        statuses: Vec<BlobStatus>,
        state: &mut ClockState,
        observation: &Observation,
    ) -> Result<Vec<String>> {
        let mut retired = Vec::new();
        for status in statuses {
            if status.revoked_at.is_some() {
                retired.push(status.id);
                continue;
            }
            let reason = if status.device_id != self.device_id() {
                "revoked"
            } else if state.expired_at(
                &status.id,
                status.created_at,
                status.attached_at,
                status.expires_at,
                observation,
            ) {
                "expired"
            } else {
                continue;
            };
            if let Some(change) = self.inner.writer.retire_blob_if_unchanged(
                &status,
                observation.effective_now,
                reason,
            )? {
                self.notify_retired(change);
                retired.push(status.id);
            }
        }
        Ok(retired)
    }

    fn notify_retired(&self, change: SecretChange) {
        self.inner.writer.publish_secret_changes(&[change]);
    }

    fn sweep_files(
        &self,
        vault: &Vault,
        retired: Vec<String>,
        state: &mut ClockState,
    ) -> Result<SweepReport> {
        // Read the inventory before deleting retired selections so the orphan
        // pass cannot try the same physical file again in this sweep.
        let (selected, allocated) = self.inner.writer.secret_blob_inventory()?;
        let retained: HashSet<_> = selected
            .into_iter()
            .chain(self.prepared_blobs().iter().cloned())
            .collect();
        let allocated: HashSet<_> = allocated.into_iter().collect();
        let entries: HashSet<_> = vault.entries()?.into_iter().collect();
        self.inner.writer.account_for_discovered_blobs(
            self.device_id(),
            entries
                .difference(&allocated)
                .filter(|name| !retained.contains(*name) && !name.starts_with(".vault-key-")),
        )?;
        let mut report = self.sweep_retired_files(retired, state);
        for entry in allocated
            .union(&entries)
            .filter(|entry| !retained.contains(*entry))
        {
            let deleted = if entry.starts_with(".vault-key-") {
                vault.delete_entry(entry).is_ok()
            } else {
                self.collect_blob(vault, entry)
            };
            if deleted {
                report.deleted += 1;
            } else {
                report.failed += 1;
            }
        }
        Ok(report)
    }
    fn sweep_retired_files(&self, retired: Vec<String>, state: &mut ClockState) -> SweepReport {
        let mut report = SweepReport::default();
        for id in retired {
            match self.delete_retired_blob(&id) {
                Ok(true) => {
                    state.forget(&id);
                    report.deleted += 1;
                }
                Ok(false) => {}
                Err(_) => report.failed += 1,
            }
        }
        report
    }
}

#[path = "inventory.rs"]
mod inventory;
#[path = "versions.rs"]
mod versions;
pub use versions::PreparedSecretVersion;

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "startup_sweep_tests.rs"]
mod startup_sweep_tests;

#[cfg(test)]
#[path = "release_tests.rs"]
mod release_tests;

#[path = "release.rs"]
mod release;

#[path = "staging.rs"]
mod staging;

#[path = "task_staging.rs"]
mod task_staging;

#[path = "agent_stage.rs"]
mod agent_stage;
pub(crate) use agent_stage::AgentStageJob;

#[cfg(test)]
#[path = "task_grant_fixture.rs"]
mod task_grant_fixture;
