//! Admission for recurring work that can defer before touching live state.
use crate::app::scopes::ScopeSet;
use crate::app::{AppMutex, AppState};
use crate::timing::{AppGuard, FrameTimer, LockedFor, LoggedAppLock};
use std::sync::TryLockError;
use std::time::{Duration, Instant};

/// The normal path never queues. If probes keep losing to short foreground
/// operations, one expiring FIFO ticket gives the phase a turn.
pub(in crate::app) const BACKGROUND_RETRY: Duration = Duration::from_millis(25);
const BACKGROUND_FAIR_AFTER: Duration = Duration::from_secs(12);
const BACKGROUND_QUEUE_LIMIT: Duration = Duration::from_millis(25);

/// Owned by one recurring phase. The caller retains the work across misses.
#[derive(Default)]
pub(in crate::app) struct BackgroundAdmission {
    deferred: Option<BackgroundDeferrals>,
    report: Option<BackgroundReport>,
}

struct BackgroundDeferrals {
    started: Instant,
    next_fallback: Instant,
    count: u64,
}

struct BackgroundReport {
    callsite: &'static str,
    outcome: &'static str,
    count: u64,
    elapsed: Duration,
    fallback: Option<Duration>,
}

impl BackgroundAdmission {
    pub(in crate::app) fn device<'a>(
        &mut self,
        state: &'a AppMutex,
        callsite: &'static str,
    ) -> Option<AppGuard<'a, AppState>> {
        self.scoped(state, callsite, ScopeSet::legacy_exclusive())
    }

    pub(in crate::app) fn scoped<'a>(
        &mut self,
        state: &'a AppMutex,
        callsite: &'static str,
        set: ScopeSet,
    ) -> Option<AppGuard<'a, AppState>> {
        self.try_then_wait(
            callsite,
            || match state.try_scoped(callsite, set.clone()) {
                Ok(guard) => Some(guard),
                Err(TryLockError::WouldBlock) => None,
                Err(TryLockError::Poisoned(_)) => panic!("{callsite}: the app mutex is poisoned"),
            },
            |deadline| {
                let grant = state
                    .scopes()
                    .reserve(callsite, set.clone(), Some(deadline))
                    .ok()?;
                Some(LoggedAppLock::with_reservation(state, grant, callsite))
            },
        )
    }

    pub(in crate::app) fn framed_device<'a>(
        &mut self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
    ) -> Option<LockedFor<'a, AppState>> {
        self.framed_scoped(state, timer, ScopeSet::legacy_exclusive())
    }

    pub(in crate::app) fn framed_scoped<'a>(
        &mut self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        set: ScopeSet,
    ) -> Option<LockedFor<'a, AppState>> {
        let callsite = timer.family();
        self.try_then_wait(
            callsite,
            || {
                let grant = state.scopes().try_reserve(callsite, set.clone())?;
                timer.try_lock_reserved(state, grant)
            },
            |deadline| {
                let grant = state
                    .scopes()
                    .reserve(callsite, set.clone(), Some(deadline))
                    .ok()?;
                Some(timer.lock_reserved(state, grant))
            },
        )
    }

    fn try_then_wait<T>(
        &mut self,
        callsite: &'static str,
        probe: impl FnOnce() -> Option<T>,
        wait_until: impl FnOnce(Instant) -> Option<T>,
    ) -> Option<T> {
        let now = Instant::now();
        let mut acquired = probe();
        let mut fallback = None;
        if acquired.is_none() {
            let deferred = self.deferred.get_or_insert(BackgroundDeferrals {
                started: now,
                next_fallback: now + BACKGROUND_FAIR_AFTER,
                count: 0,
            });
            deferred.count += 1;
            if now >= deferred.next_fallback && !crate::app::scopes::is_entered() {
                deferred.next_fallback = now + BACKGROUND_FAIR_AFTER;
                acquired = wait_until(now + BACKGROUND_QUEUE_LIMIT);
                fallback = Some(now.elapsed());
            }
        }
        let outcome = if acquired.is_some() {
            "admitted"
        } else {
            "busy"
        };
        if acquired.is_some() || fallback.is_some() {
            self.set_report(callsite, outcome, fallback);
        }
        if acquired.is_some() {
            self.deferred = None;
        }
        acquired
    }

    /// A fresh read can discover that the pending work already settled.
    pub(in crate::app) fn clear(&mut self, callsite: &'static str) {
        self.set_report(callsite, "no_work", None);
        self.deferred = None;
    }

    fn set_report(
        &mut self,
        callsite: &'static str,
        outcome: &'static str,
        fallback: Option<Duration>,
    ) {
        if let Some(deferred) = &self.deferred {
            self.report = Some(BackgroundReport {
                callsite,
                outcome,
                count: deferred.count,
                elapsed: deferred.started.elapsed(),
                fallback,
            });
        }
    }

    /// Call once the attempt has dropped its reservation so logging never
    /// extends a state acquisition or holds up scope admission.
    pub(in crate::app) fn delay(&mut self, idle: Duration) -> Duration {
        if let Some(report) = self.report.take() {
            report.say();
        }
        if self.deferred.is_some() {
            BACKGROUND_RETRY
        } else {
            idle
        }
    }
}

impl BackgroundReport {
    fn say(self) {
        let Self {
            callsite,
            outcome,
            count,
            elapsed,
            fallback,
        } = self;
        let fallback = fallback
            .map(|wait| {
                format!(
                    " fallback=scope_deadline fallback_ms={:.1}",
                    wait.as_secs_f64() * 1000.0
                )
            })
            .unwrap_or_default();
        crate::logline::say(format_args!(
            "background_admission job={callsite} outcome={outcome} deferrals={count} deferred_ms={:.1}{fallback}",
            elapsed.as_secs_f64() * 1000.0,
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_periodic_job_gets_a_turn_during_steady_short_contention() {
        let root = tempfile::tempdir().unwrap();
        let state = AppMutex::new(AppState::new_unrooted(root.path(), "main", true, "unused"));
        let mut admission = BackgroundAdmission::default();
        let shared = ScopeSet::builder()
            .shared(
                &crate::app::scopes::OwnerChain::default(),
                crate::app::scopes::ScopeLevel::Device,
            )
            .build();
        let reader = || {
            state
                .scopes()
                .reserve("foreground", shared.clone(), None)
                .unwrap()
        };
        let mut held = reader();
        for _ in 0..8 {
            // Each reader is brief, but the device is never idle at a probe.
            let next = reader();
            drop(held);
            held = next;
            assert!(admission.device(&state, "background").is_none());
            assert_eq!(admission.delay(Duration::from_secs(10)), BACKGROUND_RETRY);
        }

        // Age the same streak without spending twelve seconds in the suite.
        let deferred = admission.deferred.as_mut().unwrap();
        assert_eq!(
            deferred.next_fallback - deferred.started,
            BACKGROUND_FAIR_AFTER
        );
        deferred.next_fallback = Instant::now();
        std::thread::scope(|threads| {
            let (queued, waiting) = std::sync::mpsc::channel();
            let worker = threads.spawn(|| {
                crate::app::scopes::observe_queued_scope(queued);
                assert!(admission.device(&state, "background").is_some());
                assert_eq!(
                    admission.delay(Duration::from_secs(10)),
                    Duration::from_secs(10)
                );
            });
            let queued = waiting.recv_timeout(Duration::from_secs(5));
            drop(held);
            assert_eq!(
                *queued.expect("overdue work should use a FIFO ticket"),
                ScopeSet::legacy_exclusive(),
            );
            worker.join().unwrap();
        });
    }

    #[test]
    fn an_expired_fallback_leaves_scope_admission_open_for_other_clients() {
        let root = tempfile::tempdir().unwrap();
        let state = AppMutex::new(AppState::new_unrooted(root.path(), "main", true, "unused"));
        let shared = ScopeSet::builder()
            .shared(
                &crate::app::scopes::OwnerChain::default(),
                crate::app::scopes::ScopeLevel::Device,
            )
            .build();
        let table = state.scopes();
        table.start_trace();
        let held = table.reserve("slow owner", shared.clone(), None).unwrap();
        let mut admission = BackgroundAdmission::default();
        assert!(admission.device(&state, "background").is_none());
        admission.deferred.as_mut().unwrap().next_fallback = Instant::now();
        assert!(admission.device(&state, "background").is_none());
        assert!(admission.device(&state, "background").is_none());
        assert_eq!(admission.delay(Duration::from_secs(1)), BACKGROUND_RETRY);
        drop(
            table
                .try_reserve("unrelated read", shared)
                .expect("expired ticket still in the queue"),
        );
        drop(held);
        let queued: Vec<_> = table
            .take_trace()
            .into_iter()
            .filter(|record| record.queue_ticket.is_some())
            .collect();
        assert_eq!(queued.len(), 1, "{queued:?}");
        assert_eq!(
            queued[0].outcome,
            crate::app::scopes::trace::ScopeTraceOutcome::Expired
        );
    }
}
