//! Slow storage calls log fixed phase names and an operation family or source
//! location. The writer reports after releasing its connection mutex.
use crate::timing::workspace_review::{self as profile, Stage};
use std::fmt::Write;
use std::panic::Location;
use std::time::{Duration, Instant};

const SLOW_PHASE: Duration = Duration::from_millis(100);

#[derive(Clone, Copy)]
pub(super) struct Operation {
    family: Option<&'static str>,
    caller: &'static Location<'static>,
}

impl Operation {
    #[track_caller]
    pub(super) fn current() -> Self {
        Self {
            family: crate::app::scopes::entered_family(),
            caller: Location::caller(),
        }
    }

    #[track_caller]
    pub(super) fn named(family: &'static str) -> Self {
        Self {
            family: Some(family),
            caller: Location::caller(),
        }
    }

    pub(super) fn report(self, phases: &[(&'static str, Option<Duration>)]) {
        #[cfg(test)]
        capture_recorded_labels(phases);

        if let Some(action) = profile::current() {
            for (label, elapsed) in phases {
                let stage = match *label {
                    "writer_mutex" => Stage::WriterWait,
                    "writer_hold" => Stage::WriterHold,
                    "sqlite_commit" => Stage::SqliteCommit,
                    _ => continue,
                };
                if let Some(elapsed) = elapsed {
                    action.record(stage, *elapsed);
                }
            }
        }

        if !phases
            .iter()
            .any(|(_, elapsed)| elapsed.is_some_and(|elapsed| elapsed >= SLOW_PHASE))
        {
            return;
        }
        let source = basename(self.caller.file());
        let family = self.family.map_or(source, basename);
        let mut line = format!(
            "store_timing operation={family} source={source}:{} thread={:?}",
            self.caller.line(),
            std::thread::current().id(),
        );
        for (phase, elapsed) in phases {
            if let Some(elapsed) = elapsed {
                write!(line, " {phase}_ms={:.1}", elapsed.as_secs_f64() * 1000.0).unwrap();
            }
        }
        crate::logline::say(line);
    }
}

fn basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

pub(super) struct TransactionTimings {
    operation: Operation,
    pub(super) begin: Option<Duration>,
    pub(super) statement_work: Option<Duration>,
    pub(super) alert_index_wait: Option<Duration>,
    pub(super) commit: Option<Duration>,
}

impl TransactionTimings {
    #[track_caller]
    pub(super) fn new() -> Self {
        Self {
            operation: Operation::current(),
            begin: None,
            statement_work: None,
            alert_index_wait: None,
            commit: None,
        }
    }
}

impl Drop for TransactionTimings {
    fn drop(&mut self) {
        self.operation.report(&[
            ("sqlite_begin", self.begin),
            ("sqlite_statement_work", self.statement_work),
            ("alert_index_wait", self.alert_index_wait),
            ("sqlite_commit", self.commit),
        ]);
    }
}

pub(super) fn measure<T>(phase: &mut Option<Duration>, work: impl FnOnce() -> T) -> T {
    let started = Instant::now();
    let result = work();
    *phase = Some(phase.unwrap_or_default() + started.elapsed());
    result
}

#[cfg(test)]
use std::cell::RefCell;

#[cfg(test)]
thread_local! {
    static CAPTURED_PHASES: RefCell<Option<Vec<&'static str>>> = const { RefCell::new(None) };
}

#[cfg(test)]
pub(super) fn capture_phases(work: impl FnOnce()) -> Vec<&'static str> {
    CAPTURED_PHASES.with(|phases| phases.replace(Some(Vec::new())));
    work();
    CAPTURED_PHASES.with(|phases| phases.take().expect("capture was active"))
}

#[cfg(test)]
fn capture_recorded_labels(phases: &[(&'static str, Option<Duration>)]) {
    CAPTURED_PHASES.with_borrow_mut(|capture| {
        if let Some(labels) = capture {
            labels.extend(
                phases
                    .iter()
                    .filter_map(|(label, elapsed)| elapsed.map(|_| *label)),
            );
        }
    });
}
