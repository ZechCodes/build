//! The three hold totals come from the guards, excluding both acquisition and
//! logging. Apply through projection are inside install. Checks through receipts
//! are inside publish. An ineligible candidate still drops after unlocking.
use super::{AppMutex, ClockSample, LoggedAppLock};
use crate::app::read_view::{DeltaStep, SnapshotDelta};
use crate::timing::Elapsed;
use std::fmt::Write;

pub(super) struct InstallTimings {
    pub apply: Elapsed,
    pub metadata: Elapsed,
    pub projection: Elapsed,
}

#[derive(Default)]
pub(super) struct PublishTimings {
    pub outcome: &'static str,
    hold: Elapsed,
    pub checks: Elapsed,
    pub swap: Elapsed,
    pub cleanup: Elapsed,
    pub receipts: Elapsed,
    pub off_lock_drop: Elapsed,
}

impl PublishTimings {
    pub(super) fn skipped() -> Self {
        Self {
            outcome: "skipped",
            ..Self::default()
        }
    }

    pub(super) fn publish(state: &AppMutex, delta: SnapshotDelta) -> Self {
        let mut times = Self {
            outcome: "rejected",
            ..Self::default()
        };
        let app = LoggedAppLock::lock(state, "snapshot.maintenance.publish");
        let mut start = ClockSample::now();
        if !app.can_publish_snapshot_projection() {
            times.checks = ClockSample::now().since(start);
            times.hold = app.release();
            let drop_start = ClockSample::now();
            drop(delta);
            times.off_lock_drop = ClockSample::now().since(drop_start);
            return times;
        }

        // The first checks interval includes eligibility and receipt extraction.
        // Each CAS retry adds its own checks, root update and reference drops.
        let accepted = app.publish_projection_observed(delta, |step| {
            let end = ClockSample::now();
            let elapsed = end.since(start);
            start = end;
            match step {
                DeltaStep::Checks => times.checks += elapsed,
                DeltaStep::Swap => times.swap += elapsed,
                DeltaStep::Drop => times.cleanup += elapsed,
            }
        });
        let tail = ClockSample::now().since(start);
        times.hold = app.release();
        if accepted {
            times.outcome = "accepted";
            times.receipts = tail;
        } else {
            // Unacknowledged receipt data was discarded on return.
            times.cleanup += tail;
        }
        times
    }
}

impl InstallTimings {
    pub(super) fn line(
        &self,
        mode: &str,
        capture: Elapsed,
        install: Elapsed,
        publish: PublishTimings,
    ) -> String {
        // Retain the original three positional fields for existing readers.
        let mut line = format!(
            "snapshot.maintenance.install apply_ms={:.3} metadata_ms={:.3} projection_ms={:.3} mode={mode} outcome={} apply_cpu_ms={} metadata_cpu_ms={} projection_cpu_ms={}",
            self.apply.wall_ms(), self.metadata.wall_ms(), self.projection.wall_ms(),
            publish.outcome, self.apply.cpu_ms(), self.metadata.cpu_ms(), self.projection.cpu_ms(),
        );
        for (phase, elapsed) in [
            ("capture", capture),
            ("install", install),
            ("publish", publish.hold),
            ("checks", publish.checks),
            ("swap", publish.swap),
            ("drop", publish.cleanup),
            ("receipts", publish.receipts),
            ("off_lock_drop", publish.off_lock_drop),
        ] {
            write!(
                line,
                " {phase}_ms={:.3} {phase}_cpu_ms={}",
                elapsed.wall_ms(),
                elapsed.cpu_ms()
            )
            .unwrap();
        }
        line
    }
}
