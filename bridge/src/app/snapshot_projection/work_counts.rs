//! Exact producer work counts used by publication regression tests.
use std::cell::Cell;

pub(in crate::app) mod item_order;

#[derive(Clone, Copy, Debug, Default)]
pub(in crate::app) struct Counts {
    pub branches: usize,
    pub run_rows: usize,
    pub workspace_list_rows: usize,
    pub settings_renders: usize,
    pub watched_tasks: usize,
    pub watched_at_review_load: Option<usize>,
    pub agents: usize,
    pub owner_candidates: usize,
    pub external_candidates: usize,
    pub history_updates: usize,
    pub workspace_details_full: usize,
    pub workspace_details_scoped: usize,
}
thread_local! { static COUNTS: Cell<Counts> = const { Cell::new(Counts { branches: 0, run_rows: 0, workspace_list_rows: 0, settings_renders: 0, watched_tasks: 0, watched_at_review_load: None, agents: 0, owner_candidates: 0, external_candidates: 0, history_updates: 0, workspace_details_full: 0, workspace_details_scoped: 0 }) }; }

pub(in crate::app) fn workspace_details(full: bool) {
    COUNTS.with(|held| {
        let mut count = held.get();
        if full {
            count.workspace_details_full += 1;
        } else {
            count.workspace_details_scoped += 1;
        }
        held.set(count);
    });
}

pub(in crate::app) fn measure<T>(work: impl FnOnce() -> T) -> (T, Counts) {
    let previous = COUNTS.replace(Counts::default());
    let value = work();
    (value, COUNTS.replace(previous))
}
pub(in crate::app) fn run_row() {
    let mut count = COUNTS.get();
    count.run_rows += 1;
    COUNTS.set(count);
}

pub(in crate::app) fn workspace_list_row() {
    let mut count = COUNTS.get();
    count.workspace_list_rows += 1;
    COUNTS.set(count);
}

pub(in crate::app) fn settings_render() {
    let mut count = COUNTS.get();
    count.settings_renders += 1;
    COUNTS.set(count);
}

pub(in crate::app) mod elapsed_clock {
    use std::cell::Cell;
    use time::OffsetDateTime;

    thread_local! {
        static NOW: Cell<Option<OffsetDateTime>> = const { Cell::new(None) };
    }

    pub(in crate::app) fn now() -> Option<OffsetDateTime> {
        NOW.get()
    }

    pub(in crate::app) fn at<T>(now: OffsetDateTime, work: impl FnOnce() -> T) -> T {
        struct Restore(Option<OffsetDateTime>);

        impl Drop for Restore {
            fn drop(&mut self) {
                NOW.set(self.0);
            }
        }

        let _restore = Restore(NOW.replace(Some(now)));
        work()
    }
}

pub(in crate::app) fn watched_task() {
    let mut count = COUNTS.get();
    count.watched_tasks += 1;
    COUNTS.set(count);
}
pub(super) fn reviews_loaded() {
    let mut count = COUNTS.get();
    count.watched_at_review_load = Some(count.watched_tasks);
    COUNTS.set(count);
}

pub(in crate::app) fn branch() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.branches += 1;
        held.set(count)
    });
}
pub(in crate::app) fn agent() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.agents += 1;
        held.set(count)
    });
}
pub(in crate::app) fn owner_candidate() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.owner_candidates += 1;
        held.set(count)
    });
}

pub(in crate::app) fn external_candidate() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.external_candidates += 1;
        held.set(count)
    });
}

pub(in crate::app) fn history_update() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.history_updates += 1;
        held.set(count)
    });
}

// Actual dependency-scan and row construction work for detail batching.
pub(in crate::app) mod detail_scans;

// Actual compaction wire rendering used to bound stable-layout capture work.
pub(in crate::app) mod policy_observations;

// Actual digest recursion attributed to the incremental named-row producers.
pub(in crate::app) mod named_branch;

// Actual candidate-local owner index and active discovery work.
pub(in crate::app) mod owner_closure;

// Real native project-list capture work.
pub(in crate::app) mod project_capture;

/// Simulate a slow worker handoff and slow wire builders on this tick's
/// thread. Charge the actual producer calls wherever they run, so a move
/// from one guarded phase to another still breaks the budget.
pub(in crate::app) mod install {
    use crate::timing::TestLockClock;
    use std::cell::RefCell;
    use std::sync::{Arc, Weak};

    thread_local! {
        static SAMPLE: RefCell<(Weak<TestLockClock>, Vec<&'static str>)> =
            const { RefCell::new((Weak::new(), Vec::new())) };
    }

    pub(in crate::app) fn charge(stage: &'static str) {
        SAMPLE.with_borrow_mut(|(clock, calls)| {
            if let Some(clock) = clock.upgrade() {
                clock.advance_ms(125);
                calls.push(stage);
            }
        });
    }

    pub(in crate::app) fn measure(run: impl FnOnce()) -> Vec<&'static str> {
        let clock = TestLockClock::stepping(1);
        SAMPLE.replace((Arc::downgrade(&clock), Vec::new()));
        run();
        SAMPLE.take().1
    }
}
