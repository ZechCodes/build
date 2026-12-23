//! Count checkout row rendering and subject construction in publication tests.
use std::cell::Cell;

#[derive(Clone, Copy, Debug, Default)]
pub(in crate::app) struct Counts {
    pub rows: usize,
    pub subjects: usize,
}

thread_local! {
    static COUNTS: Cell<Counts> = Cell::new(Counts::default());
}

pub(in crate::app) fn measure<T>(work: impl FnOnce() -> T) -> (T, Counts) {
    let previous = COUNTS.replace(Counts::default());
    let result = work();
    (result, COUNTS.replace(previous))
}

pub(in crate::app) fn render_row() {
    let mut current = COUNTS.get();
    current.rows += 1;
    COUNTS.set(current);
}

pub(in crate::app) fn build_subjects(count: usize) {
    let mut current = COUNTS.get();
    current.subjects += count;
    COUNTS.set(current);
}
