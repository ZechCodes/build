//! Count repeated observations and summary searches, independent of timing noise.
use std::cell::Cell;

#[derive(Clone, Copy, Debug, Default)]
pub(in crate::app) struct Counts {
    pub statuses: usize,
    pub joins: usize,
    pub joined_workspaces: usize,
    pub inputs: usize,
    pub renders: usize,
}

thread_local! {
    static COUNTS: Cell<Counts> = const { Cell::new(Counts {
        statuses: 0,
        joins: 0,
        joined_workspaces: 0,
        inputs: 0,
        renders: 0,
    }) };
}

pub(in crate::app) fn measure<T>(work: impl FnOnce() -> T) -> (T, Counts) {
    let previous = COUNTS.replace(Counts::default());
    let value = work();
    (value, COUNTS.replace(previous))
}

pub(in crate::app) fn status_visit() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.statuses += 1;
        held.set(count);
    });
}

pub(in crate::app) fn join_visit() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.joins += 1;
        held.set(count);
    });
}

pub(in crate::app) fn workspace_join_visit() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.joined_workspaces += 1;
        held.set(count);
    });
}

pub(in crate::app) fn summary_input() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.inputs += 1;
        held.set(count);
    });
}

pub(in crate::app) fn summary_render() {
    COUNTS.with(|held| {
        let mut count = held.get();
        count.renders += 1;
        held.set(count);
    });
}
