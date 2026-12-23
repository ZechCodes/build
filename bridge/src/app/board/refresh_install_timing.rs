//! Timing for one diff-refresh apply: the cache install's two sub-phases
//! under the app lock, and the free of what the install displaced, which
//! runs after the lock is released.
use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use super::super::board_index::{Displaced, RefreshOutcome, RunStatFill, ScanResult};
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

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum PublishOutcome {
    Superseded,
    Deferred,
    Published,
    Retry,
    SyncFallback,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum ApplyOutcome {
    Install(RefreshOutcome),
    Scan(ScanResult),
    NoScan,
    Publish(PublishOutcome),
}

impl fmt::Display for ApplyOutcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Install(outcome) => return outcome.fmt(f),
            Self::Scan(ScanResult::Unchanged) => "unchanged",
            Self::Scan(ScanResult::AgeOnly) => "age_only",
            Self::Scan(ScanResult::Material) => "material",
            Self::NoScan => "no_scan_result",
            Self::Publish(PublishOutcome::Superseded) => "superseded",
            Self::Publish(PublishOutcome::Deferred) => "deferred",
            Self::Publish(PublishOutcome::Published) => "published",
            Self::Publish(PublishOutcome::Retry) => "retry",
            Self::Publish(PublishOutcome::SyncFallback) => "sync_fallback",
        })
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct ApplyLabels {
    // The OffLockJob kind is a fixed label, never a job's owner or path.
    kind: &'static str,
    outcome: ApplyOutcome,
    fill: Option<RunStatFill>,
}

impl ApplyLabels {
    pub(super) fn install(
        kind: &'static str,
        outcome: Option<RefreshOutcome>,
        scan_result: Option<ScanResult>,
        fill: Option<RunStatFill>,
    ) -> Self {
        let outcome = match (outcome, scan_result) {
            (Some(outcome), _) => ApplyOutcome::Install(outcome),
            (None, Some(result)) => ApplyOutcome::Scan(result),
            (None, None) => ApplyOutcome::NoScan,
        };
        Self {
            kind,
            outcome,
            fill,
        }
    }

    pub(super) fn publish(kind: &'static str, outcome: PublishOutcome) -> Self {
        Self {
            kind,
            outcome: ApplyOutcome::Publish(outcome),
            fill: None,
        }
    }

    /// Include short holds, with only the fixed labels retained after unlock.
    pub(super) fn record(self, elapsed: Elapsed, insert_full_snapshots: usize) -> ApplySample {
        let mut all = APPLY_TOTALS.lock().unwrap();
        let totals = all.entry(self).or_default();
        totals.applies += 1;
        totals.wall += elapsed.wall;
        totals.insert_full_snapshots += insert_full_snapshots;
        ApplySample {
            labels: self,
            totals: *totals,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct ApplyTotals {
    applies: u64,
    last_reported: u64,
    wall: Duration,
    insert_full_snapshots: usize,
}

static APPLY_TOTALS: LazyLock<Mutex<HashMap<ApplyLabels, ApplyTotals>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The upkeep tick reports the final short holds even when no following hold
/// meets the per-hold logging threshold.
pub(in crate::app) fn report_diff_refresh_apply_totals() {
    let samples = {
        let mut all = APPLY_TOTALS.lock().unwrap();
        all.iter_mut()
            .filter_map(|(&labels, totals)| {
                if totals.applies == totals.last_reported {
                    return None;
                }
                totals.last_reported = totals.applies;
                Some(ApplySample {
                    labels,
                    totals: *totals,
                })
            })
            .collect::<Vec<_>>()
    };
    for sample in samples {
        crate::logline::say(format_args!(
            "diff_refresh_apply_totals job_kind={}{sample}",
            sample.labels.kind
        ));
    }
}

#[derive(Clone, Copy)]
pub(super) struct ApplySample {
    labels: ApplyLabels,
    totals: ApplyTotals,
}

pub(super) struct ApplySuffix(pub(super) Option<ApplySample>);

impl fmt::Display for ApplySuffix {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.map_or(Ok(()), |sample| sample.fmt(f))
    }
}

impl fmt::Display for ApplySample {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let guard = if matches!(self.labels.outcome, ApplyOutcome::Publish(_)) {
            "publish"
        } else {
            "install"
        };
        write!(
            f,
            " apply_guard={guard} apply_outcome={} apply_count_total={} apply_hold_ms_total={:.3} apply_insert_full_snapshots_total={}",
            self.labels.outcome,
            self.totals.applies,
            self.totals.wall.as_secs_f64() * 1000.0,
            self.totals.insert_full_snapshots,
        )?;
        if let Some(fill) = self.labels.fill {
            write!(f, " run_stat_fill={}", fill.label())?;
        }
        Ok(())
    }
}

#[cfg(test)]
pub(in crate::app) fn workspace_summary_inserts_for_test() -> (u64, Duration) {
    let labels = ApplyLabels::install(
        "workspace_summary",
        Some(RefreshOutcome::Inserted),
        None,
        None,
    );
    let totals = APPLY_TOTALS
        .lock()
        .unwrap()
        .get(&labels)
        .copied()
        .unwrap_or_default();
    (totals.applies, totals.wall)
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
