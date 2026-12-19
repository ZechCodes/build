//! Source settlement samples this path once per board callback.
use crate::timing::{ClockSample, Elapsed};
use std::fmt::Write as _;

#[derive(Default)]
pub(in crate::app) struct BoardNoticeTiming {
    pub board_calls: usize,
    pub registry_runs: usize,
    pub snapshot_runs: usize,
    phases: [Elapsed; 6],
}

pub(in crate::app) enum BoardNoticePhase {
    RegistryMarker,
    RegistryReconcile,
    SnapshotPrepare,
    SnapshotCommit,
    ReadMetadata,
    NoticeWatchers,
}

#[derive(Default)]
pub(in crate::app) struct BoardNoticeTimer<'a>(pub Option<&'a mut BoardNoticeTiming>);

impl BoardNoticeTimer<'_> {
    pub fn measure<T>(&mut self, phase: BoardNoticePhase, work: impl FnOnce() -> T) -> T {
        let Some(timing) = self.0.as_deref_mut() else {
            return work();
        };
        let start = ClockSample::now();
        let value = work();
        timing.phases[phase as usize] += ClockSample::now().since(start);
        value
    }

    pub fn record(&mut self, update: impl FnOnce(&mut BoardNoticeTiming)) {
        if let Some(timing) = self.0.as_deref_mut() {
            update(timing);
        }
    }
}

impl BoardNoticeTiming {
    pub fn append_to_hold(&self, line: &mut String, prefix: &str) {
        write!(
            line,
            " {prefix}_board_calls={} {prefix}_registry_runs={} {prefix}_snapshot_runs={}",
            self.board_calls, self.registry_runs, self.snapshot_runs
        )
        .unwrap();
        let names = [
            "registry_marker",
            "registry_reconcile",
            "snapshot_prepare",
            "snapshot_commit",
            "read_metadata",
            "notice_watchers",
        ];
        for (name, elapsed) in names.into_iter().zip(self.phases) {
            write!(
                line,
                " {prefix}_{name}_ms={:.3} {prefix}_{name}_cpu_ms={}",
                elapsed.wall_ms(),
                elapsed.cpu_ms()
            )
            .unwrap();
        }
    }
}
