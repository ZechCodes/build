use super::*;
use crate::secrets::{clock::Deadline, SelectedVersion, VersionContext, VersionOrigin};
use crate::store::secrets::{BlobStatus, Payer, VersionPublication, VersionSource};
use rusqlite::Transaction;
use std::fs::File;
use tokio::sync::OwnedSemaphorePermit;

/// A prepared value may be published only by a trusted settings writer. Its
/// reservation is durable, and its live handle pins it against local sweep.
pub struct PreparedSecretVersion {
    service: SecretService,
    version: SelectedVersion,
    source: VersionSource,
    deadline_at_preparation: Option<Deadline>,
    _job: OwnedSemaphorePermit,
}

impl SecretService {
    /// Prepare a device-user allocation outside the app and SQL writer locks.
    /// A production publish caller must durably write the vault format floor
    /// before committing the transaction that selects a v2 version.
    pub fn prepare_secret_version(
        &self,
        source_id: &str,
        expected_revision: i64,
        context: VersionContext,
        material_version: i64,
        value: SecretValue,
    ) -> Result<PreparedSecretVersion> {
        self.prepare_version_with_sync(
            (source_id, expected_revision),
            context,
            material_version,
            value,
            File::sync_all,
        )
    }

    fn prepare_version_with_sync(
        &self,
        source: (&str, i64),
        context: VersionContext,
        material_version: i64,
        value: SecretValue,
        sync: impl Fn(&File) -> std::io::Result<()>,
    ) -> Result<PreparedSecretVersion> {
        let job = self.job()?;
        let vault = self.vault()?;
        context.validate()?;
        if context.device_id != self.device_id() || material_version < 1 {
            return Err(SecretError::Invalid);
        }
        let version = SelectedVersion {
            physical_id: format!("sec_{}", uuid::Uuid::new_v4()),
            material_version: Some(material_version),
            context,
        };
        let candidate = self.reserve_version(source, version, job)?;
        vault.write_version_with_sync(&candidate.version, &value, sync)?;
        Ok(candidate)
    }

    fn reserve_version(
        &self,
        (source_id, expected_revision): (&str, i64),
        version: SelectedVersion,
        job: OwnedSemaphorePermit,
    ) -> Result<PreparedSecretVersion> {
        let mut state = self.state();
        let source = self.inner.writer.secret_version_source(source_id)?;
        if source.status.revision != expected_revision
            || source.status.device_id != self.device_id()
        {
            return Err(SecretError::Conflict);
        }
        validate_version_destination(&source.status, &version.context)?;
        if let Some(previous) = &source.version {
            self.vault()?
                .read_version(previous)
                .map_err(|_| SecretError::Unavailable)?;
        }

        let observation = state.observe(&self.inner.writer)?;
        if expired_source(&source.status, &mut state, &observation) {
            if let Some(change) = self.inner.writer.retire_blob_if_unchanged(
                &source.status,
                observation.effective_now,
                "expired",
            )? {
                self.notify_retired(change);
            }
            return Err(SecretError::Expired);
        }
        let deadline_at_preparation =
            state.edited_deadline(&source.status, &version.context, &observation)?;
        self.inner.writer.reserve_secret_blob(
            &version.physical_id,
            self.device_id(),
            Payer::DeviceUser,
            version.material_version.ok_or(SecretError::Invalid)?,
        )?;
        self.prepared_blobs().insert(version.physical_id.clone());
        Ok(PreparedSecretVersion {
            service: self.clone(),
            version,
            source,
            deadline_at_preparation,
            _job: job,
        })
    }

    pub(super) fn authenticate_expiring_version(
        &self,
        vault: &Vault,
        status: &BlobStatus,
    ) -> Result<bool> {
        let Some(physical_id) = &status.active_blob_id else {
            return Ok(true);
        };
        let selected = self.inner.writer.secret_selected_version(&status.id)?;
        Ok(selected.is_some_and(|version| {
            &version.physical_id == physical_id
                && version.context.expires_at == status.expires_at
                && vault.read_version(&version).is_ok()
        }))
    }

    pub(super) fn prepared_blobs(&self) -> MutexGuard<'_, HashSet<String>> {
        self.inner
            .prepared_blobs
            .lock()
            .unwrap_or_else(|p| p.into_inner())
    }
}

fn validate_version_destination(source: &BlobStatus, target: &VersionContext) -> Result<()> {
    let same_grant = source.id == target.id && source.attached_at == Some(target.attached_at);
    let successor = source.id != target.id
        && target.created_at == target.attached_at
        && matches!(&target.origin, VersionOrigin::SettingsMove { predecessor_id, .. }
            if predecessor_id == &source.id);
    if same_grant || successor {
        Ok(())
    } else {
        Err(SecretError::Conflict)
    }
}

fn expired_source(source: &BlobStatus, state: &mut ClockState, observation: &Observation) -> bool {
    state.expired_at(
        &source.id,
        source.created_at,
        source.attached_at,
        source.expires_at,
        observation,
    )
}

impl PreparedSecretVersion {
    /// The writer validates the operation's authority and commits its
    /// metadata, receipt and audit in the callback. The selected source and
    /// deadlines are rechecked inside the same FULL transaction.
    pub fn publish<T>(self, commit: impl FnOnce(&Transaction<'_>, &str) -> Result<T>) -> Result<T> {
        let mut state = self.service.state();
        let mut deadline = None;
        let publication = self.service.inner.writer.publish_secret_version(
            &self.version,
            &self.source,
            |tx| {
                let observation = state.observe_in(tx)?;
                if expired_source(&self.source.status, &mut state, &observation) {
                    return Ok(Some(observation.effective_now));
                }
                deadline = state.edited_deadline(
                    &self.source.status,
                    &self.version.context,
                    &observation,
                )?;
                if let (Some(deadline), Some(prepared)) =
                    (&mut deadline, self.deadline_at_preparation)
                {
                    deadline.recheck(prepared, &observation)?;
                }
                Ok(None)
            },
            commit,
        )?;
        match publication {
            VersionPublication::Published(result) => {
                let source = &self.source.status;
                let target_id = &self.version.context.id;
                state.install_deadline(target_id, deadline);
                if &source.id != target_id {
                    state.forget(&source.id);
                }
                if let Ok(vault) = self.service.vault() {
                    let previous = source.active_blob_id.as_deref().unwrap_or(&source.id);
                    self.service.collect_blob(vault, previous);
                }
                Ok(result)
            }
            VersionPublication::Expired(change) => {
                self.service.notify_retired(change);
                Err(SecretError::Expired)
            }
        }
    }
}

impl Drop for PreparedSecretVersion {
    fn drop(&mut self) {
        self.service
            .prepared_blobs()
            .remove(&self.version.physical_id);
    }
}

#[cfg(test)]
#[path = "version_tests.rs"]
mod tests;
