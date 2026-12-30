//! Periodic device work that yields to queued writers.
//!
//! The scope table grants in arrival order, so a tick that asked for the app
//! mutex while a device writer waited would queue behind it and hold up every
//! narrow request that came after. A tick instead takes the guard only if the
//! table grants it at once, and otherwise skips. A monitor that has skipped
//! [`SKIP_LIMIT`] ticks in a row waits on the next one, so a device that is
//! never idle still gets its sweep.
use crate::app::scopes::ScopeSet;
use crate::app::{AppMutex, AppState};
use crate::timing::AppGuard;
use std::sync::TryLockError;

mod background;
pub(in crate::app) use background::{BackgroundAdmission, BACKGROUND_RETRY};

/// Consecutive skipped ticks before a monitor waits for the device.
pub(in crate::app) const SKIP_LIMIT: u32 = 5;

/// One monitor's run of skipped ticks.
#[derive(Default)]
pub(in crate::app) struct BusySkips(u32);

impl BusySkips {
    /// Whether the next tick waits for the device instead of skipping.
    pub(in crate::app) fn wait(&self) -> bool {
        self.0 >= SKIP_LIMIT
    }

    pub(in crate::app) fn record(&mut self, ran: bool) {
        self.0 = if ran { 0 } else { self.0 + 1 };
    }
}

/// The app guard for one tick, labelled `callsite` like
/// [`crate::timing::LoggedAppLock::lock`]. `None` when it would have queued
/// and `wait` is false.
pub(in crate::app) fn tick_lock<'a>(
    state: &'a AppMutex,
    callsite: &'static str,
    wait: bool,
) -> Option<AppGuard<'a, AppState>> {
    if wait {
        return Some(crate::timing::LoggedAppLock::lock(state, callsite));
    }
    match state.try_scoped(callsite, ScopeSet::legacy_exclusive()) {
        Ok(guard) => Some(guard),
        Err(TryLockError::WouldBlock) => None,
        Err(TryLockError::Poisoned(_)) => panic!("{callsite}: the app mutex is poisoned"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_monitor_waits_after_its_skip_limit_and_resets_on_a_run() {
        let mut skips = BusySkips::default();
        for _ in 0..SKIP_LIMIT {
            assert!(!skips.wait(), "a busy device is skipped first");
            skips.record(false);
        }
        assert!(skips.wait(), "the tick after the limit waits");
        skips.record(true);
        assert!(!skips.wait(), "a run starts the count again");
    }
}
