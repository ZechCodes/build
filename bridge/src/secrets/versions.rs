use super::*;
use crate::secrets::{clock::Deadline, SelectedVersion, VersionContext, VersionOrigin};
use crate::store::secrets::{
    publish_secret_version_in, BlobOrigin, BlobStatus, Payer, VersionPublication, VersionSource,
};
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
    /// Publication advances the vault format floor in the selecting transaction.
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
        self.prepare_version_with_job(
            source,
            context,
            material_version,
            Some(value),
            self.job()?,
            sync,
        )
    }

    pub(super) fn prepare_version_with_job(
        &self,
        source: (&str, i64),
        context: VersionContext,
        material_version: i64,
        replacement: Option<SecretValue>,
        job: OwnedSemaphorePermit,
        sync: impl Fn(&File) -> std::io::Result<()>,
    ) -> Result<PreparedSecretVersion> {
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
        let (candidate, current) = self.reserve_version(source, version, job)?;
        vault.write_version_with_sync(&candidate.version, &replacement.unwrap_or(current), sync)?;
        Ok(candidate)
    }

    fn reserve_version(
        &self,
        (source_id, expected_revision): (&str, i64),
        version: SelectedVersion,
        job: OwnedSemaphorePermit,
    ) -> Result<(PreparedSecretVersion, SecretValue)> {
        let mut state = self.state();
        let source = self.inner.writer.secret_version_source(source_id)?;
        if source.status.revision != expected_revision
            || source.status.device_id != self.device_id()
        {
            return Err(SecretError::Conflict);
        }
        validate_version_destination(&source.status, &version.context)?;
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
        let current = self
            .read_version_source(&source)
            .map_err(|_| SecretError::Unavailable)?;
        self.inner.writer.reserve_secret_blob(
            &version.physical_id,
            self.device_id(),
            Payer::DeviceUser,
            version.material_version.ok_or(SecretError::Invalid)?,
        )?;
        self.prepared_blobs().insert(version.physical_id.clone());
        Ok((
            PreparedSecretVersion {
                service: self.clone(),
                version,
                source,
                deadline_at_preparation,
                _job: job,
            },
            current,
        ))
    }

    fn read_version_source(&self, source: &VersionSource) -> Result<SecretValue> {
        let vault = self.vault()?;
        if let Some(version) = &source.version {
            return vault.read_version(version);
        }
        let id = &source.status.id;
        match source.origin {
            BlobOrigin::Thread => {
                let record = self
                    .inner
                    .writer
                    .secret_record(id)?
                    .ok_or(SecretError::Unavailable)?;
                vault.read(&record.context)
            }
            BlobOrigin::Task => {
                let task = self
                    .inner
                    .writer
                    .task_secret_record(id)?
                    .ok_or(SecretError::Unavailable)?;
                vault.read(&task.record.context)
            }
            BlobOrigin::SettingsMove => Err(SecretError::Unavailable),
        }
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

pub(super) enum PublishGate<T, E> {
    Replay(T),
    Proceed(E),
}

impl PreparedSecretVersion {
    /// The writer validates the operation's authority and commits its
    /// metadata, receipt and audit in the callback. The selected source and
    /// deadlines are rechecked inside the same FULL transaction, and the
    /// vault format floor advances before the new selection commits.
    pub fn publish<T>(self, commit: impl FnOnce(&Transaction<'_>, &str) -> Result<T>) -> Result<T> {
        self.publish_checked(
            |_, _| Ok(PublishGate::Proceed(())),
            |tx, (), prepared| commit(tx, &prepared.physical_id),
            || Ok(()),
        )
    }

    pub(super) fn publish_checked<T, E>(
        self,
        gate: impl FnOnce(&Transaction<'_>, &mut ClockState) -> Result<PublishGate<T, E>>,
        commit: impl FnOnce(&Transaction<'_>, E, &SelectedVersion) -> Result<T>,
        authorize: impl FnOnce() -> Result<()>,
    ) -> Result<T> {
        self.publish_observed(
            gate,
            commit,
            authorize,
            #[cfg(test)]
            || {},
        )
    }

    fn publish_observed<T, E>(
        self,
        gate: impl FnOnce(&Transaction<'_>, &mut ClockState) -> Result<PublishGate<T, E>>,
        commit: impl FnOnce(&Transaction<'_>, E, &SelectedVersion) -> Result<T>,
        authorize: impl FnOnce() -> Result<()>,
        #[cfg(test)] after_commit: impl FnOnce(),
    ) -> Result<T> {
        let vault = self.service.vault()?;
        let mut state = self.service.state();
        let target = &self.version.context;
        let mut replaced_deadline = None;
        let publication = self.service.commit_edit(
            |tx| match gate(tx, &mut state)? {
                PublishGate::Replay(result) => Ok(VersionPublication::Replay(result)),
                PublishGate::Proceed(evidence) => publish_secret_version_in(
                    tx,
                    &self.version,
                    &self.source,
                    |tx| self.recheck_expiry(tx, &mut state, &mut replaced_deadline),
                    |tx, prepared| commit(tx, evidence, prepared),
                ),
            },
            |publication| matches!(publication, VersionPublication::Published(_)),
            authorize,
        );
        if let (Err(_), Some(previous)) = (&publication, replaced_deadline) {
            state.install_deadline(&target.id, previous);
        }
        match publication? {
            VersionPublication::Replay(result) => Ok(result),
            VersionPublication::Published(result) => {
                #[cfg(test)]
                after_commit();
                let source = &self.source.status;
                if target.expires_at.is_none() {
                    state.forget(&target.id);
                }
                if source.id != target.id {
                    state.forget(&source.id);
                }
                let previous = source.active_blob_id.as_deref().unwrap_or(&source.id);
                self.service.collect_blob(vault, previous);
                Ok(result)
            }
            VersionPublication::Expired(change) => {
                self.service.notify_retired(change);
                Err(SecretError::Expired)
            }
        }
    }

    fn recheck_expiry(
        &self,
        tx: &Transaction<'_>,
        state: &mut ClockState,
        replaced_deadline: &mut Option<Option<Deadline>>,
    ) -> Result<Option<i64>> {
        let observation = state.observe_in(tx)?;
        if expired_source(&self.source.status, state, &observation) {
            return Ok(Some(observation.effective_now));
        }
        let target = &self.version.context;
        if let Some(mut deadline) =
            state.edited_deadline(&self.source.status, target, &observation)?
        {
            if let Some(prepared) = self.deadline_at_preparation {
                deadline.recheck(prepared, &observation)?;
            }
            // Readers can see the new selection as soon as SQLite commits.
            *replaced_deadline = Some(state.install_deadline(&target.id, Some(deadline)));
        }
        Ok(None)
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
