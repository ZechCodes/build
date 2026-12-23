//! Work on task sources, cached rows, and the ordered board feed.
use std::cell::Cell;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(in crate::app) struct Counts {
    pub task_sources: usize,
    pub task_index: usize,
    pub ordered_items: usize,
}

thread_local! {
    static COUNTS: Cell<Counts> = const {
        Cell::new(Counts { task_sources: 0, task_index: 0, ordered_items: 0 })
    };
}

pub(in crate::app) fn measure<T>(work: impl FnOnce() -> T) -> (T, Counts) {
    let previous = COUNTS.replace(Counts::default());
    let result = work();
    (result, COUNTS.replace(previous))
}

fn count(record: impl FnOnce(&mut Counts)) {
    let mut counts = COUNTS.get();
    record(&mut counts);
    COUNTS.set(counts);
}

pub(in crate::app) fn task_source() {
    count(|counts| counts.task_sources += 1);
}

pub(in crate::app) fn task_index() {
    count(|counts| counts.task_index += 1);
}

pub(in crate::app) fn ordered_item() {
    count(|counts| counts.ordered_items += 1);
}
