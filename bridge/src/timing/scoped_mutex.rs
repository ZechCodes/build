//! No app mutex handle exposes the underlying std mutex. Even an unlabelled
//! lock, a failed try or a poisoned guard follows the same admission rules.
use crate::app::scopes::{self, ActiveReservation, Reservation, ScopeSet, ScopeTable, StateGuard};
use std::sync::{LockResult, Mutex, MutexGuard, PoisonError, TryLockError, TryLockResult};

use super::app_lock::{say_raw_hold, LoggedAppLock};
use super::usage::{Baseline, Hold};
use super::ClockSample;

pub struct ScopedMutex<T> {
    data: Mutex<Protected<T>>,
    table: ScopeTable,
}

// Only the current acquisition can use this slot. Keeping it under the
// same mutex isolates overlapping holds without enlarging poison errors.
pub(super) struct Protected<T> {
    value: T,
    baseline: Baseline,
}

/// Fields drop in order. Always unlock state before returning the grant.
pub(super) struct ReservedGuard<'a, T> {
    data: MutexGuard<'a, Protected<T>>,
    state: StateGuard,
    operation: ActiveReservation,
}

pub type AppGuard<'a, T> = LoggedAppLock<'a, T, fn(&str)>;

impl<T> ScopedMutex<T> {
    pub fn new(value: T) -> Self {
        Self {
            data: Mutex::new(Protected {
                value,
                baseline: Baseline::default(),
            }),
            table: ScopeTable::default(),
        }
    }

    pub(crate) fn scopes(&self) -> &ScopeTable {
        &self.table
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
        map_guard(self.data.lock(), |data| ReservedGuard {
            data,
            state,
            operation,
        })
    }

    pub(super) fn try_reserved(&self, grant: Reservation) -> TryLockResult<ReservedGuard<'_, T>> {
        let (operation, state) = self.activate(grant);
        map_try_guard(self.data.try_lock(), |data| ReservedGuard {
            data,
            state,
            operation,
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

    /// The spawn predicate and Condvar must stay paired with the std guard.
    /// The caller may only pass this guard straight into wait_timeout.
    pub(super) fn release_for_wait(self) -> MutexGuard<'a, Protected<T>> {
        assert!(self
            .operation
            .grant()
            .covers(&scopes::ScopeKey::Device, scopes::ScopeMode::Exclusive));
        drop(self.state);
        drop(self.operation);
        self.data
    }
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
