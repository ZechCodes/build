use super::{Result, SecretError, SecretRecord, STAGED_LIFETIME_SECONDS};
use crate::store::StoreWriter;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// UTC is persisted; monotonic time only orders deadlines within this process.
pub trait Clock: Send + Sync {
    fn wall_seconds(&self) -> i64;
    fn monotonic_seconds(&self) -> u64;
}

pub(crate) struct SystemClock(Instant);
impl Default for SystemClock {
    fn default() -> Self {
        Self(Instant::now())
    }
}
impl Clock for SystemClock {
    fn wall_seconds(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|time| i64::try_from(time.as_secs()).ok())
            .unwrap_or(-1)
    }
    fn monotonic_seconds(&self) -> u64 {
        self.0.elapsed().as_secs()
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Observation {
    pub now: i64,
    pub effective_now: i64,
    pub monotonic: u64,
    pub rollback: bool,
}

#[derive(Clone, Copy)]
pub(super) struct Deadline {
    absolute: i64,
    attached_at: Option<i64>,
    monotonic: u64,
}

impl Deadline {
    fn calibrated(&self, absolute: i64) -> u64 {
        (i128::from(self.monotonic) + i128::from(absolute) - i128::from(self.absolute))
            .clamp(0, i128::from(u64::MAX)) as u64
    }

    fn expired(&self, observation: &Observation) -> bool {
        observation.effective_now >= self.absolute || observation.monotonic >= self.monotonic
    }

    pub(super) fn recheck(&mut self, prepared: Self, observation: &Observation) -> Result<()> {
        self.monotonic = self.monotonic.min(prepared.monotonic);
        if observation.monotonic >= self.monotonic {
            return Err(SecretError::Expired);
        }
        Ok(())
    }
}

/// Lets metadata callers use the vault's calibration without owning its service.
#[derive(Default)]
pub(crate) struct SecretReadClock(Mutex<Weak<Mutex<ClockState>>>);

impl SecretReadClock {
    pub(crate) fn register(&self, clock: &Arc<Mutex<ClockState>>) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = Arc::downgrade(clock);
    }

    pub(crate) fn with<T>(source: Option<&Self>, read: impl FnOnce(Option<&ClockState>) -> T) -> T {
        let clock =
            source.and_then(|source| source.0.lock().unwrap_or_else(|p| p.into_inner()).upgrade());
        let state = clock
            .as_ref()
            .map(|clock| clock.lock().unwrap_or_else(|p| p.into_inner()));
        read(state.as_deref())
    }
}

pub(crate) struct ClockState {
    clock: Arc<dyn Clock>,
    highwater: i64,
    deadlines: HashMap<String, Deadline>,
}

impl ClockState {
    pub fn new(clock: Arc<dyn Clock>, highwater: i64) -> Self {
        Self {
            clock,
            highwater,
            deadlines: HashMap::new(),
        }
    }

    /// A FULL-sync metadata write precedes every read and physical deletion.
    pub fn observe(&mut self, writer: &StoreWriter) -> Result<Observation> {
        let now = self.clock.wall_seconds();
        if now < 0 {
            return Err(SecretError::Unavailable);
        }
        let rollback = !writer.secret_clock_observe(now)?;
        self.highwater = self.highwater.max(writer.secret_clock_highwater()?);
        Ok(Observation {
            now,
            effective_now: self.highwater,
            monotonic: self.clock.monotonic_seconds(),
            rollback,
        })
    }

    #[cfg(test)]
    pub(super) fn clock(&self) -> Arc<dyn Clock> {
        Arc::clone(&self.clock)
    }

    #[cfg(test)]
    pub(super) fn edit_observation(&self, persisted_highwater: i64) -> Result<Observation> {
        let now = self.clock.wall_seconds();
        if now < 0 {
            return Err(SecretError::Unavailable);
        }
        let highwater = self.highwater.max(persisted_highwater);
        Ok(Observation {
            now,
            effective_now: now.max(highwater),
            monotonic: self.clock.monotonic_seconds(),
            rollback: now < highwater,
        })
    }

    pub fn wall_now(&self) -> i64 {
        self.clock.wall_seconds()
    }

    /// Release already holds the metadata writer: sample and persist the clock
    /// in that same transaction so a queued release cannot cross an expiry.
    pub fn observe_in(&mut self, tx: &rusqlite::Transaction<'_>) -> Result<Observation> {
        let now = self.clock.wall_seconds();
        let (valid, highwater) = crate::store::secrets::clock_observe_in(tx, now)?;
        self.highwater = self.highwater.max(highwater);
        Ok(Observation {
            now,
            effective_now: self.highwater,
            monotonic: self.clock.monotonic_seconds(),
            rollback: !valid,
        })
    }

    pub(crate) fn inspect(&self, highwater: i64) -> Observation {
        let now = self.wall_now();
        Observation {
            now,
            effective_now: now.max(highwater).max(self.highwater),
            monotonic: self.clock.monotonic_seconds(),
            rollback: now < highwater || now < self.highwater,
        }
    }

    pub(crate) fn attached_expired(
        &self,
        id: &str,
        attached_at: i64,
        expires_at: i64,
        observation: &Observation,
    ) -> bool {
        self.project_deadline(id, Some(attached_at), expires_at, observation)
            .expired(observation)
    }

    fn project_deadline(
        &self,
        id: &str,
        attached_at: Option<i64>,
        absolute: i64,
        observation: &Observation,
    ) -> Deadline {
        let remaining = absolute.saturating_sub(observation.effective_now).max(0) as u64;
        let observed = observation.monotonic.saturating_add(remaining);
        // Preserve calibration when an attachment commits outside this service.
        let monotonic = self.deadlines.get(id).map_or(observed, |deadline| {
            deadline.calibrated(absolute).min(observed)
        });
        Deadline {
            absolute,
            attached_at,
            monotonic,
        }
    }

    pub fn expired<S, D>(
        &mut self,
        record: &SecretRecord<S, D>,
        observation: &Observation,
    ) -> bool {
        self.expired_at(
            &record.context.id,
            record.created_at,
            record.attached_at,
            record.expires_at,
            observation,
        )
    }

    pub(super) fn expired_at(
        &mut self,
        id: &str,
        created_at: i64,
        attached_at: Option<i64>,
        expires_at: Option<i64>,
        observation: &Observation,
    ) -> bool {
        let absolute = match attached_at {
            None => Some(created_at.saturating_add(STAGED_LIFETIME_SECONDS)),
            Some(_) => expires_at,
        };
        let Some(absolute) = absolute else {
            return false;
        };
        let deadline = self.project_deadline(id, attached_at, absolute, observation);
        self.deadlines.insert(id.into(), deadline);
        deadline.expired(observation)
    }

    pub fn attached(&mut self, record: &SecretRecord, observation: &Observation) {
        // This helper observes the actual commit. Replays retain the existing
        // monotonic limit instead of restarting the remaining UTC duration.
        let same_claim = self
            .deadlines
            .get(&record.context.id)
            .is_some_and(|deadline| {
                deadline.attached_at == record.attached_at
                    && Some(deadline.absolute) == record.expires_at
            });
        if !same_claim {
            self.deadlines.remove(&record.context.id);
        }
        self.expired(record, observation);
    }

    /// Call after checking the source against this same observation. A kept
    /// expiry carries the existing monotonic limit, even to a fresh public ID.
    pub(super) fn edited_deadline(
        &self,
        source: &crate::store::secrets::BlobStatus,
        target: &super::VersionContext,
        observation: &Observation,
    ) -> Result<Option<Deadline>> {
        let keeps_deadline = source.expires_at == target.expires_at;
        if !keeps_deadline && observation.rollback {
            return Err(SecretError::ClockRollback);
        }
        let Some(absolute) = target.expires_at else {
            return Ok(None);
        };
        let remaining = absolute - observation.effective_now;
        if remaining <= 0 {
            return Err(SecretError::Expired);
        }
        let observed = observation.monotonic.saturating_add(remaining as u64);
        let monotonic = match source.expires_at {
            Some(_) => self
                .deadlines
                .get(&source.id)
                .ok_or(SecretError::Unavailable)?
                .calibrated(absolute)
                .min(observed),
            None => observed,
        };
        if observation.monotonic >= monotonic {
            return Err(SecretError::Expired);
        }
        Ok(Some(Deadline {
            absolute,
            attached_at: Some(target.attached_at),
            monotonic,
        }))
    }

    pub(super) fn install_deadline(&mut self, id: &str, deadline: Option<Deadline>) {
        match deadline {
            Some(deadline) => {
                self.deadlines.insert(id.into(), deadline);
            }
            None => self.forget(id),
        }
    }

    pub fn forget(&mut self, id: &str) {
        self.deadlines.remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{GrantScope, SecretContext, StageContext};
    fn staged() -> SecretRecord {
        SecretRecord {
            context: SecretContext {
                id: format!("sec_{}", uuid::Uuid::new_v4()),
                device_id: "synthetic-device".into(),
                creator: "synthetic-user".into(),
                name: "SYNTHETIC".into(),
                ttl_seconds: Some(10),
                grant: GrantScope::Project {
                    project_id: "synthetic-project".into(),
                },
                stage: StageContext {
                    owner_id: "synthetic-project".into(),
                    conversation_id: "synthetic-conversation".into(),
                    generation: "synthetic-generation".into(),
                    draft_id: None,
                },
            },
            created_at: 1000,
            attached_at: None,
            expires_at: None,
            revoked_at: None,
            revocation_reason: None,
            revision: 1,
            message_operation_id: None,
            upload_request_id: uuid::Uuid::new_v4().to_string(),
            upload_digest: "a".repeat(64),
            blob_present: true,
        }
    }
    #[test]
    fn external_attachment_replaces_stage_deadline_even_if_first_read_is_late() {
        let mut state = ClockState::new(Arc::new(SystemClock::default()), 1000);
        let mut record = staged();
        assert!(!state.expired(
            &record,
            &Observation {
                now: 1000,
                effective_now: 1000,
                monotonic: 0,
                rollback: false
            }
        ));
        // Message admission commits through attach_in rather than the storage
        // helper. Its first read occurs after TTL while the wall clock stalls.
        record.attached_at = Some(1100);
        record.expires_at = Some(1110);
        assert!(state.expired(
            &record,
            &Observation {
                now: 1100,
                effective_now: 1100,
                monotonic: 110,
                rollback: false
            }
        ));
    }
    #[test]
    fn external_long_ttl_does_not_keep_the_shorter_stage_deadline() {
        let mut state = ClockState::new(Arc::new(SystemClock::default()), 1000);
        let mut record = staged();
        assert!(!state.expired(
            &record,
            &Observation {
                now: 1000,
                effective_now: 1000,
                monotonic: 0,
                rollback: false
            }
        ));
        record.context.ttl_seconds = Some(90_000);
        record.attached_at = Some(1100);
        record.expires_at = Some(91_100);
        assert!(!state.expired(
            &record,
            &Observation {
                now: 1100,
                effective_now: 1100,
                monotonic: 86_400,
                rollback: false
            }
        ));
        assert!(state.expired(
            &record,
            &Observation {
                now: 1100,
                effective_now: 1100,
                monotonic: 90_100,
                rollback: false
            }
        ));
    }
}
