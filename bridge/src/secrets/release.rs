use super::*;
use crate::secrets::SecretCaller;
use crate::store::secrets::{
    self as store_secrets, BlobOrigin, ExpiredBlob, ReleaseGrant, ReleaseRecord,
};
use rusqlite::Transaction;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct UnauthenticatedFailures {
    pending: i64,
    last_flush: Option<Instant>,
}

impl SecretService {
    /// Only a private authenticated local endpoint may call this method.
    /// `is_current` must read the latest issued-session authority without the
    /// global app lock; it is evaluated at the metadata linearization point.
    /// The client request ID is validated for admission only. Audit generates
    /// an independent server identity and never persists that client input.
    pub fn release(
        &self,
        caller: &SecretCaller,
        id: &str,
        request_id: &str,
        is_current: impl FnOnce() -> bool,
    ) -> Result<SecretValue> {
        let _job = self.job()?;
        // Decrypt before acquiring the final writer. A concurrent retirement
        // can commit here but invalidates the candidate at the audit boundary.
        let candidate = self.release_candidate(caller, id);
        self.finish_release(caller, id, request_id, is_current, candidate)
    }

    #[cfg(test)]
    pub(super) fn release_after_candidate_for_test(
        &self,
        caller: &SecretCaller,
        id: &str,
        after_decryption: impl FnOnce(),
    ) -> Result<SecretValue> {
        let _job = self.job()?;
        let candidate = self
            .release_candidate(caller, id)?
            .expect("authorized candidate");
        assert!(
            candidate.value.is_ok(),
            "value was decrypted before the competing commit"
        );
        after_decryption();
        self.finish_release(
            caller,
            id,
            "synthetic-request",
            || true,
            Ok(Some(candidate)),
        )
    }

    fn finish_release(
        &self,
        caller: &SecretCaller,
        id: &str,
        request_id: &str,
        is_current: impl FnOnce() -> bool,
        candidate: Result<Option<ReleaseCandidate>>,
    ) -> Result<SecretValue> {
        let mut state = self.state();
        let clock = state.clock();
        let mut expired = None;
        let result = self.inner.writer.secrets_release(
            caller,
            id,
            request_id,
            || clock.wall_seconds(),
            is_current,
            |tx, record| {
                let observation = state.observe_in(tx)?;
                let candidate =
                    candidate?.filter(|candidate| matches_revision(&candidate.record, record));
                check_release_status(
                    tx,
                    record,
                    &mut state,
                    &observation,
                    &mut expired,
                    candidate.as_ref(),
                )?;
                candidate.ok_or(SecretError::Unavailable)?.value
            },
        );
        if matches!(result, Err(SecretError::Expired)) {
            if let Some(change) = expired {
                self.notify_retired(change);
            }
        }
        result
    }

    fn release_candidate(
        &self,
        caller: &SecretCaller,
        id: &str,
    ) -> Result<Option<ReleaseCandidate>> {
        let now = self.state().wall_now();
        let Some(record) = self
            .inner
            .writer
            .secret_release_candidate(caller, id, now)?
        else {
            return Ok(None);
        };
        let vault = self.vault()?;
        let value = read_candidate(vault, &record).map_err(|_| SecretError::Unavailable);
        Ok(Some(ReleaseCandidate { record, value }))
    }

    /// Coalesce failures without recording a claimed ID, capability, selector,
    /// payload or argv. At most one durable counter update per minute; a sweep
    /// flushes a pending batch. A failed write retains the bounded counter.
    pub fn record_unauthenticated_failure(&self) {
        let now = self.state().wall_now();
        {
            let mut failures = self
                .inner
                .unauthenticated
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            failures.pending = failures.pending.saturating_add(1);
        }
        self.flush_unauthenticated_failures(now, false);
    }

    pub(super) fn flush_unauthenticated_failures(&self, now: i64, force: bool) {
        let mut failures = self
            .inner
            .unauthenticated
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let due = force
            || failures
                .last_flush
                .is_none_or(|last| last.elapsed() >= Duration::from_secs(60));
        if failures.pending == 0 || !due || now < 0 {
            return;
        }
        // Failed persistence must be coalesced too, rather than turning an
        // unavailable database into one blocking write per rejected request.
        failures.last_flush = Some(Instant::now());
        if self
            .inner
            .writer
            .secrets_audit_unauthenticated(failures.pending, now)
            .is_ok()
        {
            failures.pending = 0;
        }
    }
}

struct ReleaseCandidate {
    record: ReleaseRecord,
    value: Result<SecretValue>,
}

fn read_candidate(vault: &Vault, record: &ReleaseRecord) -> Result<SecretValue> {
    let status = &record.status;
    if status.revoked_at.is_some() || status.attached_at.is_none() || !status.blob_present {
        return Err(SecretError::Unavailable);
    }
    if let Some(version) = &record.version {
        return vault.read_version(version);
    }
    match &record.grant {
        ReleaseGrant::Thread(thread) => vault.read(&thread.context),
        ReleaseGrant::Task(task, _) => vault.read(&task.record.context),
        ReleaseGrant::SettingsMove => Err(SecretError::Unavailable),
    }
}

fn matches_revision(before: &ReleaseRecord, after: &ReleaseRecord) -> bool {
    if before.status != after.status || before.version != after.version {
        return false;
    }
    match (&before.grant, &after.grant) {
        (ReleaseGrant::Thread(before), ReleaseGrant::Thread(after)) => {
            before.context == after.context
        }
        (ReleaseGrant::Task(before, before_owner), ReleaseGrant::Task(after, after_owner)) => {
            before.record.context == after.record.context && before_owner == after_owner
        }
        (ReleaseGrant::SettingsMove, ReleaseGrant::SettingsMove) => true,
        _ => false,
    }
}

fn check_release_status(
    tx: &Transaction<'_>,
    record: &ReleaseRecord,
    state: &mut ClockState,
    observation: &Observation,
    expired: &mut Option<ExpiredBlob>,
    candidate: Option<&ReleaseCandidate>,
) -> Result<()> {
    let status = &record.status;
    if status.revoked_at.is_some() {
        return match status.revocation_reason.as_deref() {
            Some("expired") => Err(SecretError::Expired),
            Some("revoked") => Err(SecretError::Revoked),
            _ => Err(SecretError::Unavailable),
        };
    }
    if status.attached_at.is_none() || !status.blob_present {
        return Err(SecretError::Unavailable);
    }
    // Only the exact live selection can authenticate an edited deadline.
    // Terminal grants use their durable reason even after unlink.
    if record.version.is_some() && !candidate.is_some_and(|candidate| candidate.value.is_ok()) {
        return Err(SecretError::Unavailable);
    }
    check_release_expiry(tx, record, state, observation, expired)
}

fn check_release_expiry(
    tx: &Transaction<'_>,
    record: &ReleaseRecord,
    state: &mut ClockState,
    observation: &Observation,
    expired: &mut Option<ExpiredBlob>,
) -> Result<()> {
    let status = &record.status;
    if state.expired_at(
        &status.id,
        status.created_at,
        status.attached_at,
        status.expires_at,
        observation,
    ) {
        let origin = match record.grant {
            ReleaseGrant::Thread(_) => BlobOrigin::Thread,
            ReleaseGrant::Task(..) => BlobOrigin::Task,
            ReleaseGrant::SettingsMove => BlobOrigin::SettingsMove,
        };
        *expired = Some(store_secrets::retire_blob_in(
            tx,
            status,
            origin,
            observation.effective_now,
            "expired",
        )?);
        return Err(SecretError::Expired);
    }
    if observation.rollback && status.expires_at.is_some() {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}
