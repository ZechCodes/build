//! Timing for one diff-refresh apply: the cache install's two sub-phases
//! under the app lock, and the free of what the install displaced, which
//! runs after the lock is released.
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};

use super::super::board_index::{Displaced, RefreshOutcome};
use crate::timing::{ClockSample, Elapsed};

/// The cache install, split into giving the claim back (in-flight key
/// removal and the supersession check) and storing or comparing the value.
#[derive(Clone, Copy, Default)]
pub(super) struct RefreshInstallTiming {
    pub(super) outcome: Option<RefreshOutcome>,
    claim: Elapsed,
    store: Elapsed,
}

impl RefreshInstallTiming {
    pub(super) fn measure_claim<T>(&mut self, work: impl FnOnce() -> T) -> T {
        measure(&mut self.claim, work)
    }

    pub(super) fn measure_store<T>(&mut self, work: impl FnOnce() -> T) -> T {
        measure(&mut self.store, work)
    }
}

fn measure<T>(slot: &mut Elapsed, work: impl FnOnce() -> T) -> T {
    let start = ClockSample::now();
    let value = work();
    *slot += ClockSample::now().since(start);
    value
}

impl fmt::Display for RefreshInstallTiming {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if let Some(outcome) = self.outcome {
            write!(f, " outcome={outcome}")?;
        }
        for (name, elapsed) in [("claim", self.claim), ("store", self.store)] {
            write!(
                f,
                " install_{name}_ms={:.3} install_{name}_cpu_ms={}",
                elapsed.wall_ms(),
                elapsed.cpu_ms()
            )?;
        }
        Ok(())
    }
}

/// Every apply's off-lock free since the bridge started, so the cost shows
/// even when no single hold is long enough to log.
static DISPOSALS: AtomicU64 = AtomicU64::new(0);
static DISPOSAL_NS: AtomicU64 = AtomicU64::new(0);
static DISPOSAL_MAX_NS: AtomicU64 = AtomicU64::new(0);

/// How many applies have freed their displaced value so far.
#[cfg(test)]
pub(in crate::app) fn disposals_for_test() -> u64 {
    DISPOSALS.load(Ordering::Relaxed)
}

/// One apply's free, with the running totals as of it.
#[derive(Clone, Copy)]
pub(super) struct Disposal {
    elapsed: Elapsed,
    applies: u64,
    total_ns: u64,
    max_ns: u64,
}

/// Free what an apply displaced. Call only after the app guard is released.
pub(super) fn dispose(displaced: Displaced) -> Disposal {
    let start = ClockSample::now();
    drop(displaced);
    let elapsed = ClockSample::now().since(start);
    let ns = u64::try_from(elapsed.wall.as_nanos()).unwrap_or(u64::MAX);
    Disposal {
        elapsed,
        applies: DISPOSALS.fetch_add(1, Ordering::Relaxed) + 1,
        total_ns: DISPOSAL_NS
            .fetch_add(ns, Ordering::Relaxed)
            .saturating_add(ns),
        max_ns: DISPOSAL_MAX_NS.fetch_max(ns, Ordering::Relaxed).max(ns),
    }
}

fn ns_to_ms(ns: u64) -> f64 {
    ns as f64 / 1e6
}

impl fmt::Display for Disposal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            " drop_ms={:.3} drop_cpu_ms={} drop_applies_total={} drop_ms_total={:.3} drop_ms_max={:.3}",
            self.elapsed.wall_ms(),
            self.elapsed.cpu_ms(),
            self.applies,
            ns_to_ms(self.total_ns),
            ns_to_ms(self.max_ns)
        )
    }
}
