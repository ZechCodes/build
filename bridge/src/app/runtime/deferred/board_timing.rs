//! Source settlement samples this path once per board callback.
use crate::timing::{ClockSample, Elapsed};
use std::fmt;

#[derive(Clone, Copy, Default)]
pub(in crate::app) struct BoardNoticeTiming {
    pub board_calls: usize,
    pub registry_runs: usize,
    pub snapshot_runs: usize,
    pub full_snapshot_runs: usize,
    phases: [Elapsed; 7],
}

pub(in crate::app) enum BoardNoticePhase {
    // Slot zero stays in the log for the retired source-sync dirty marker.
    RegistryReconcile = 1,
    SnapshotPrepare,
    SnapshotCommit,
    ReadMetadata,
    NoticeWatchers,
    WatcherRoots,
}

impl BoardNoticeTiming {
    pub fn measure<T>(&mut self, phase: BoardNoticePhase, work: impl FnOnce() -> T) -> T {
        let start = ClockSample::now();
        let value = work();
        self.phases[phase as usize] += ClockSample::now().since(start);
        value
    }

    pub fn append_to_hold(&self, line: &mut String, prefix: &str) {
        self.write_to_hold(line, prefix).unwrap();
    }

    fn write_to_hold(&self, line: &mut impl fmt::Write, prefix: &str) -> fmt::Result {
        write!(
            line,
            " {prefix}_board_calls={} {prefix}_registry_runs={} {prefix}_snapshot_runs={}",
            self.board_calls, self.registry_runs, self.snapshot_runs
        )?;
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
            )?;
        }
        Ok(())
    }

    pub fn write_run_stat_insert(&self, line: &mut fmt::Formatter<'_>) -> fmt::Result {
        const PREFIX: &str = "run_stat_insert";
        self.write_to_hold(line, PREFIX)?;
        let watchers = self.phases[BoardNoticePhase::WatcherRoots as usize];
        write!(
            line,
            " {PREFIX}_full_snapshot_runs={} {PREFIX}_watchers_ms={:.3} {PREFIX}_watchers_cpu_ms={}",
            self.full_snapshot_runs,
            watchers.wall_ms(),
            watchers.cpu_ms(),
        )
    }
}
