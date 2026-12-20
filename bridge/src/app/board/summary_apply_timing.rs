//! Phase timing for one workspace-summary apply. Every phase runs
//! synchronously under the app lock on one thread, so each phase's wall time
//! and thread CPU are a valid pair. Wall above CPU is time the phase was
//! blocked or scheduled out.
use crate::timing::{ClockSample, Elapsed};
use std::fmt;

#[derive(Clone, Copy)]
pub(super) enum SummaryApplyPhase {
    CacheInstall,
    LifecycleSettlement,
    MetadataPublication,
    BoardNotification,
}

const PHASE_NAMES: [&str; 4] = [
    "cache_install",
    "lifecycle_settlement",
    "metadata_publication",
    "board_notification",
];

#[derive(Clone, Copy, Default)]
pub(super) struct SummaryApplyTiming {
    phases: [Elapsed; 4],
}

impl SummaryApplyTiming {
    pub(super) fn measure<T>(&mut self, phase: SummaryApplyPhase, work: impl FnOnce() -> T) -> T {
        let start = ClockSample::now();
        let value = work();
        self.phases[phase as usize] += ClockSample::now().since(start);
        value
    }
}

impl fmt::Display for SummaryApplyTiming {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (name, elapsed) in PHASE_NAMES.into_iter().zip(self.phases) {
            write!(
                f,
                " summary_{name}_ms={:.3} summary_{name}_cpu_ms={}",
                elapsed.wall_ms(),
                elapsed.cpu_ms()
            )?;
        }
        Ok(())
    }
}
