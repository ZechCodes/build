//! The three hold totals come from the guards, excluding both acquisition and
//! logging. Apply through projection are inside install. Checks through receipts
//! are inside publish. Retired roots and the delta drop after unlocking.
use super::{AppGuard, AppState, ClockSample};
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
    fn skipped() -> Self {
        Self {
            outcome: "skipped",
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub(super) fn publish(state: &super::AppMutex, delta: SnapshotDelta) -> Self {
        Self::with_admission(&mut Some(delta), || {
            Some(super::LoggedAppLock::lock(state, super::PUBLISH))
        })
        .unwrap()
    }

    pub(super) fn with_admission<'a>(
        pending: &mut Option<SnapshotDelta>,
        acquire: impl FnOnce() -> Option<AppGuard<'a, AppState>>,
    ) -> Option<Self> {
        if pending.is_none() {
            return Some(Self::skipped());
        }
        let mut times = Self {
            outcome: "rejected",
            ..Self::default()
        };
        // One attempt normally pins the old and new roots. Allocate before
        // locking, and keep even lost attempts alive through receipt handling.
        let mut roots = Vec::with_capacity(2);
        let app = acquire()?;
        let delta = pending.take().expect("publication is pending");
        let mut start = ClockSample::now();
        if app.can_publish_snapshot_projection() {
            let accepted = app.publish_projection_observed(&delta, |step| {
                let phase = match step {
                    DeltaStep::Checks => &mut times.checks,
                    DeltaStep::Swap => &mut times.swap,
                    DeltaStep::Retire(root) => {
                        roots.push(root);
                        &mut times.cleanup
                    }
                };
                let end = ClockSample::now();
                *phase += end.since(start);
                start = end;
            });
            if accepted {
                times.outcome = "accepted";
                times.receipts = ClockSample::now().since(start);
            }
        } else {
            times.checks = ClockSample::now().since(start);
        }
        times.hold = app.release();
        let drop_start = ClockSample::now();
        drop((roots, delta));
        times.off_lock_drop = ClockSample::now().since(drop_start);
        Some(times)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::read_view::SharedJson;
    use crate::app::snapshot_projection::work_counts::install;
    use crate::app::AppMutex;

    #[test]
    fn publication_releases_replaced_rows_after_unlock() {
        measure_row_release(true);
    }

    #[test]
    fn publication_releases_stale_rows_after_unlock() {
        measure_row_release(false);
    }

    #[test]
    fn publication_rechecks_a_lost_swap_before_acknowledging_receipts() {
        let root = tempfile::tempdir().unwrap();
        let app = AppState::new_unrooted(root.path(), "main", true, "unused");
        let slot = &app.read_view;
        let old = std::sync::Arc::downgrade(&slot.load());
        let pending = &app.snapshot_observations.pending_owners;
        pending.mark("a");
        let stale = SnapshotDelta::new(slot.next_version())
            .remove("agent.list", "a")
            .with_owner_receipts(pending.snapshot());
        let mut checks = 0;
        let mut retained = Vec::new();
        let accepted = app.publish_projection_observed(&stale, |step| match step {
            DeltaStep::Checks => {
                checks += 1;
                if checks == 1 {
                    // A sibling wins after validation but before our first CAS.
                    assert!(
                        slot.publish_delta(SnapshotDelta::new(slot.next_version()).put(
                            "agent.list",
                            "a",
                            serde_json::json!("winner"),
                        ))
                    );
                }
            }
            DeltaStep::Retire(view) => retained.push(view),
            DeltaStep::Swap => {}
        });
        assert!(!accepted);
        assert_eq!(checks, 2);
        assert_eq!(pending.snapshot(), stale.owner_receipts);
        assert_eq!(
            slot.load().get_owned("agent.list", "a"),
            Some(serde_json::json!("winner"))
        );
        assert!(old.upgrade().is_some());
        drop(retained);
        assert!(old.upgrade().is_none());
    }

    fn measure_row_release(accepted: bool) {
        let root = tempfile::tempdir().unwrap();
        let mut app = AppState::new_unrooted(root.path(), "main", true, "unused");
        app.initialize_snapshot_projection();
        let slot = &app.read_view;
        let first = slot.next_version();
        let second = slot.next_version();
        let (old, candidate, expected) = if accepted {
            (first, second, "accepted")
        } else {
            (second, first, "rejected")
        };
        // Exactly one row loses its last reference. Charge its destructor,
        // regardless of which helper or thread-local timing phase owns it.
        let row = |slow| {
            if slow {
                SharedJson::slow_drop_row()
            } else {
                SharedJson::default()
            }
        };
        assert!(slot.publish_delta(SnapshotDelta::new(old).put_shared(
            "agent.list",
            "a",
            row(accepted)
        )));
        let delta = SnapshotDelta::new(candidate).put_shared("agent.list", "a", row(!accepted));
        let state = AppMutex::new(app);
        let mut times = None;
        let calls = install::measure(|| times = Some(PublishTimings::publish(&state, delta)));
        let times = times.unwrap();
        assert_eq!(times.outcome, expected);
        assert_eq!(calls, ["last row release"]);
        eprintln!(
            "{expected} publish_ms={} drop_ms={} off_lock_drop_ms={}",
            times.hold.wall_ms(),
            times.cleanup.wall_ms(),
            times.off_lock_drop.wall_ms()
        );
        assert!(
            times.hold.wall_ms() < 100.,
            "row release exceeded the publish budget"
        );
        assert!(times.off_lock_drop.wall_ms() >= 125.);
    }
}
