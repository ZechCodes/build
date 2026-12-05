use super::*;
use crate::secrets::{SelectedVersion, VersionContext};
use crate::store::secrets::Payer;
use rusqlite::Transaction;
use std::fs::File;
use tokio::sync::OwnedSemaphorePermit;

/// A prepared value may be published only by a trusted settings writer. Its
/// reservation is durable, and its live handle pins it against local sweep.
pub struct PreparedSecretVersion {
    service: SecretService,
    version: SelectedVersion,
    _job: OwnedSemaphorePermit,
}

impl SecretService {
    /// Prepare a device-user allocation outside the app and SQL writer locks.
    /// A production publish caller must durably write the vault format floor
    /// before committing the transaction that selects a v2 version.
    pub fn prepare_secret_version(
        &self,
        context: VersionContext,
        material_version: i64,
        value: SecretValue,
    ) -> Result<PreparedSecretVersion> {
        self.prepare_version_with_sync(context, material_version, value, File::sync_all)
    }

    fn prepare_version_with_sync(
        &self,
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
        let candidate = self.reserve_version(version, job, material_version)?;
        vault.write_version_with_sync(&candidate.version, &value, sync)?;
        Ok(candidate)
    }

    fn reserve_version(
        &self,
        version: SelectedVersion,
        job: OwnedSemaphorePermit,
        material_version: i64,
    ) -> Result<PreparedSecretVersion> {
        let _state = self.state();
        self.inner.writer.reserve_secret_blob(
            &version.physical_id,
            self.device_id(),
            Payer::DeviceUser,
            material_version,
        )?;
        self.prepared_blobs().insert(version.physical_id.clone());
        Ok(PreparedSecretVersion {
            service: self.clone(),
            version,
            _job: job,
        })
    }

    pub(super) fn prepared_blobs(&self) -> MutexGuard<'_, HashSet<String>> {
        self.inner
            .prepared_blobs
            .lock()
            .unwrap_or_else(|p| p.into_inner())
    }
}

impl PreparedSecretVersion {
    /// The writer must validate the operation's principal, authority and edit
    /// intents and commit its metadata, receipt and audit in the callback.
    /// The storage layer verifies that the transaction selected this fsynced
    /// context and that the predecessor still has the expected revision.
    pub fn publish<T>(
        self,
        source_id: &str,
        expected_revision: i64,
        commit: impl FnOnce(&Transaction<'_>, &str) -> Result<T>,
    ) -> Result<T> {
        let mut state = self.service.state();
        let (result, previous) = self.service.inner.writer.publish_secret_version(
            &self.version,
            source_id,
            expected_revision,
            commit,
        )?;
        if let Ok(vault) = self.service.vault() {
            self.service.collect_blob(vault, &previous);
        }
        if source_id != self.version.context.id {
            state.forget(source_id);
        }
        Ok(result)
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
