//! No app mutex handle exposes the underlying std mutex. Even an unlabelled
//! lock, a failed try or a poisoned guard follows the same admission rules.
use crate::app::scopes::{self, ActiveReservation, Reservation, ScopeSet, ScopeTable, StateGuard};
use std::sync::{LockResult, Mutex, MutexGuard, PoisonError, TryLockError, TryLockResult};
#[cfg(test)]
use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, OnceLock,
    },
    time::{Duration, Instant},
};

use super::app_lock::{say_raw_hold, LoggedAppLock};
use super::usage::{Baseline, Hold};
use super::ClockSample;

pub struct ScopedMutex<T> {
    data: Mutex<Protected<T>>,
    table: ScopeTable,
    #[cfg(test)]
    holds: OnceLock<Arc<AppHoldSamples>>,
}

// Only the current acquisition can use this slot. Keeping it under the
// same mutex isolates overlapping holds without enlarging poison errors.
pub(super) struct Protected<T> {
    value: T,
    baseline: Baseline,
    #[cfg(test)]
    hold: Option<AppHoldSample>,
}

/// Fields drop in order. Always unlock state before returning the grant.
pub(super) struct ReservedGuard<'a, T> {
    data: DataGuard<'a, T>,
    state: StateGuard,
    operation: ActiveReservation,
}

#[cfg(not(test))]
type DataGuard<'a, T> = MutexGuard<'a, Protected<T>>;

#[cfg(test)]
struct DataGuard<'a, T>(MutexGuard<'a, Protected<T>>);

#[cfg(test)]
impl<T> std::ops::Deref for DataGuard<'_, T> {
    type Target = Protected<T>;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

#[cfg(test)]
impl<T> std::ops::DerefMut for DataGuard<'_, T> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

#[cfg(test)]
impl<T> Drop for DataGuard<'_, T> {
    fn drop(&mut self) {
        drop(self.0.hold.take());
    }
}

pub type AppGuard<'a, T> = LoggedAppLock<'a, T, fn(&str)>;

impl<T> ScopedMutex<T> {
    pub fn new(value: T) -> Self {
        Self {
            data: Mutex::new(Protected {
                value,
                baseline: Baseline::default(),
                #[cfg(test)]
                hold: None,
            }),
            table: ScopeTable::default(),
            #[cfg(test)]
            holds: OnceLock::new(),
        }
    }

    pub(crate) fn scopes(&self) -> &ScopeTable {
        &self.table
    }

    /// Include raw service guards and internal acquisitions without a frame timer.
    #[cfg(test)]
    pub(crate) fn capture_app_holds(&self, family: &'static str) -> &AppHoldSamples {
        self.holds.get_or_init(|| {
            Arc::new(AppHoldSamples {
                all: HoldTotals::default(),
                family,
                selected: HoldTotals::default(),
            })
        })
    }

    #[cfg(test)]
    fn measure_hold<'a>(
        &self,
        mut data: MutexGuard<'a, Protected<T>>,
        family: &str,
    ) -> DataGuard<'a, T> {
        data.hold = self.holds.get().map(|samples| AppHoldSample {
            started: Instant::now(),
            samples: Arc::clone(samples),
            selected: samples.family == family,
        });
        DataGuard(data)
    }

    #[cfg(test)]
    pub(crate) fn into_inner(self) -> LockResult<T> {
        map_guard(self.data.into_inner(), |protected| protected.value)
    }

    pub fn is_poisoned(&self) -> bool {
        self.data.is_poisoned()
    }

    #[track_caller]
    pub fn lock(&self) -> LockResult<AppGuard<'_, T>> {
        let label = std::panic::Location::caller().file();
        let result = self.lock_reserved(self.table.legacy(label));
        map_guard(result, |guard| {
            LoggedAppLock::acquired(guard, label, say_raw_hold as fn(&str))
        })
    }

    #[track_caller]
    pub fn try_lock(&self) -> TryLockResult<AppGuard<'_, T>> {
        self.try_scoped(
            std::panic::Location::caller().file(),
            ScopeSet::legacy_exclusive(),
        )
    }

    pub(crate) fn try_scoped(
        &self,
        family: &'static str,
        set: ScopeSet,
    ) -> TryLockResult<AppGuard<'_, T>> {
        // A synchronous callback probing the already-held mutex sees busy.
        if scopes::is_entered() {
            return Err(TryLockError::WouldBlock);
        }
        let reservation = self
            .table
            .try_reserve(family, set)
            .ok_or(TryLockError::WouldBlock)?;
        map_try_guard(self.try_reserved(reservation), |guard| {
            LoggedAppLock::acquired(guard, family, say_raw_hold as fn(&str))
        })
    }

    fn activate(&self, grant: Reservation) -> (ActiveReservation, StateGuard) {
        assert!(
            grant.belongs_to(&self.table),
            "reservation belongs to another app"
        );
        let operation = ActiveReservation::enter(grant);
        (operation, StateGuard::enter())
    }

    pub(super) fn lock_reserved(&self, grant: Reservation) -> LockResult<ReservedGuard<'_, T>> {
        let (operation, state) = self.activate(grant);
        #[cfg(test)]
        super::witness_contended_lock(&self.data);
        map_guard(self.data.lock(), |data| {
            #[cfg(test)]
            let data = self.measure_hold(data, operation.grant().family());
            ReservedGuard {
                data,
                state,
                operation,
            }
        })
    }

    pub(super) fn try_reserved(&self, grant: Reservation) -> TryLockResult<ReservedGuard<'_, T>> {
        let (operation, state) = self.activate(grant);
        map_try_guard(self.data.try_lock(), |data| {
            #[cfg(test)]
            let data = self.measure_hold(data, operation.grant().family());
            ReservedGuard {
                data,
                state,
                operation,
            }
        })
    }
}

fn map_guard<T, U>(result: LockResult<T>, wrap: impl FnOnce(T) -> U) -> LockResult<U> {
    match result {
        Ok(guard) => Ok(wrap(guard)),
        Err(error) => Err(PoisonError::new(wrap(error.into_inner()))),
    }
}

fn map_try_guard<T, U>(result: TryLockResult<T>, wrap: impl FnOnce(T) -> U) -> TryLockResult<U> {
    match result {
        Ok(guard) => Ok(wrap(guard)),
        Err(TryLockError::Poisoned(error)) => Err(TryLockError::Poisoned(PoisonError::new(wrap(
            error.into_inner(),
        )))),
        Err(TryLockError::WouldBlock) => Err(TryLockError::WouldBlock),
    }
}

impl<'a, T> ReservedGuard<'a, T> {
    pub(super) fn begin_hold(&mut self) -> ClockSample {
        self.data.baseline.begin()
    }

    pub(super) fn finish_hold<R>(
        mut self,
        start: ClockSample,
        release: impl FnOnce(Self) -> R,
    ) -> (Hold, R) {
        let baseline = std::mem::take(&mut self.data.baseline);
        baseline.finish(start, || release(self))
    }

    pub(super) fn reservation(&self) -> &Reservation {
        self.operation.grant()
    }

    pub(super) fn into_reservation(self) -> Reservation {
        drop(self.data);
        drop(self.state);
        self.operation.leave()
    }
}

#[cfg(test)]
pub(crate) struct AppHoldSamples {
    pub(crate) all: HoldTotals,
    family: &'static str,
    pub(crate) selected: HoldTotals,
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct HoldTotals {
    count: AtomicU64,
    nanos: AtomicU64,
    longest: AtomicU64,
}

#[cfg(test)]
impl HoldTotals {
    fn record(&self, nanos: u64) {
        self.nanos.fetch_add(nanos, Ordering::Relaxed);
        self.longest.fetch_max(nanos, Ordering::Relaxed);
        self.count.fetch_add(1, Ordering::Relaxed);
    }

    /// Read under a quiet guard for a coherent count, total and longest hold.
    pub(crate) fn summary(&self) -> (u64, Duration, Duration) {
        (
            self.count.load(Ordering::Relaxed),
            Duration::from_nanos(self.nanos.load(Ordering::Relaxed)),
            Duration::from_nanos(self.longest.load(Ordering::Relaxed)),
        )
    }
}

#[cfg(test)]
struct AppHoldSample {
    started: Instant,
    samples: Arc<AppHoldSamples>,
    selected: bool,
}

#[cfg(test)]
impl Drop for AppHoldSample {
    fn drop(&mut self) {
        let nanos = self.started.elapsed().as_nanos() as u64;
        self.samples.all.record(nanos);
        if self.selected {
            self.samples.selected.record(nanos);
        }
    }
}

#[test]
fn app_hold_capture_counts_raw_and_framed_acquisitions() {
    let state = ScopedMutex::new(());
    let samples = state.capture_app_holds("entity.seen");
    let clock = super::FrameClock::new();
    let timer = clock.frame("entity.seen");
    let grant = Reservation::from(timer.lock(&state));
    assert_eq!(samples.all.summary().0, 1);
    assert_eq!(samples.selected.summary(), samples.all.summary());
    drop(timer.lock_reserved(&state, grant));
    drop(state.try_lock().unwrap());
    drop(state.lock().unwrap());
    assert_eq!(samples.all.summary().0, 4);
    assert_eq!(samples.selected.summary().0, 2);
}

impl<T> std::ops::Deref for ReservedGuard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.data.value
    }
}

impl<T> std::ops::DerefMut for ReservedGuard<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        &mut self.data.value
    }
}
