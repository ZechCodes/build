use super::*;
use crate::secrets::{SecretCaller, SecretStage};
use crate::store::secrets::{self as store_secrets, ReleaseRecord, TaskSecretRecord};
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
        let mut expired = None;
        let result = self.inner.writer.secrets_release(
            caller,
            id,
            request_id,
            state.wall_now(),
            is_current,
            |tx, record| {
                let observation = state.observe_in(tx)?;
                check_release_status(tx, record, &mut state, &observation, &mut expired)?;
                let candidate = candidate?.ok_or(SecretError::Unavailable)?;
                if !matches_revision(&candidate.record, record) {
                    return Err(SecretError::Unavailable);
                }
                candidate.value
            },
        );
        if matches!(result, Err(SecretError::Expired)) {
            self.publish_release_expiry(id, expired);
        }
        result
    }

    fn publish_release_expiry(&self, id: &str, expired: Option<ReleaseExpiry>) {
        match expired {
            Some(ReleaseExpiry::Thread) => {
                if let Ok(Some(record)) = self.inner.writer.secret_record(id) {
                    self.changed(&record);
                }
            }
            Some(ReleaseExpiry::Task(task)) => self.inner.writer.notify_task_secret_record(&task),
            None => {}
        }
    }

    fn release_candidate(
        &self,
        caller: &SecretCaller,
        id: &str,
    ) -> Result<Option<ReleaseCandidate>> {
        let Some(record) = self.inner.writer.secret_release_candidate(caller, id)? else {
            return Ok(None);
        };
        let vault = self.vault()?;
        let value = match &record {
            ReleaseRecord::Thread(record) => read_candidate(vault, record),
            ReleaseRecord::Task(task, _) => read_candidate(vault, &task.record),
        }
        .map_err(|_| SecretError::Unavailable);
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

enum ReleaseExpiry {
    Thread,
    Task(Box<TaskSecretRecord>),
}

fn read_candidate<S: SecretStage, D>(
    vault: &Vault,
    record: &SecretRecord<S, D>,
) -> Result<SecretValue> {
    if record.revoked_at.is_some() || record.attached_at.is_none() || !record.blob_present {
        return Err(SecretError::Unavailable);
    }
    vault.read(&record.context)
}

fn matches_revision(before: &ReleaseRecord, after: &ReleaseRecord) -> bool {
    match (before, after) {
        (ReleaseRecord::Thread(before), ReleaseRecord::Thread(after)) => {
            before.revision == after.revision && before.context == after.context
        }
        (ReleaseRecord::Task(before, before_owner), ReleaseRecord::Task(after, after_owner)) => {
            before.record.revision == after.record.revision
                && before.record.context == after.record.context
                && before_owner == after_owner
        }
        _ => false,
    }
}

fn check_release_status(
    tx: &Transaction<'_>,
    record: &ReleaseRecord,
    state: &mut ClockState,
    observation: &Observation,
    expired: &mut Option<ReleaseExpiry>,
) -> Result<()> {
    let now = observation.effective_now;
    match record {
        ReleaseRecord::Thread(record) => release_status(record, state, observation, || {
            store_secrets::expire_in(tx, &record.context.id, now)?;
            *expired = Some(ReleaseExpiry::Thread);
            Ok(())
        }),
        ReleaseRecord::Task(task, _) => release_status(&task.record, state, observation, || {
            let retired = store_secrets::expire_task_in(tx, task, now)?;
            *expired = Some(ReleaseExpiry::Task(Box::new(retired)));
            Ok(())
        }),
    }
}

fn release_status<S, D>(
    record: &SecretRecord<S, D>,
    state: &mut ClockState,
    observation: &Observation,
    expire: impl FnOnce() -> Result<()>,
) -> Result<()> {
    if record.revoked_at.is_some() {
        return match record.revocation_reason.as_deref() {
            Some("expired") => Err(SecretError::Expired),
            Some("revoked") => Err(SecretError::Revoked),
            _ => Err(SecretError::Unavailable),
        };
    }
    if record.attached_at.is_none() {
        return Err(SecretError::Unavailable);
    }
    if state.expired(record, observation) {
        expire()?;
        return Err(SecretError::Expired);
    }
    if !record.blob_present || (observation.rollback && record.context.ttl_seconds.is_some()) {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}
