//! What a test can see of line counting: how often this thread read file
//! bodies to count lines. Thread-local, so each test owns its own count.

use std::cell::Cell;
use std::time::Duration;

thread_local! {
    static LINE_COUNTS: Cell<usize> = const { Cell::new(0) };
    static CLOCK_AHEAD: Cell<Duration> = const { Cell::new(Duration::ZERO) };
}

pub(super) fn record_line_count() {
    LINE_COUNTS.with(|count| count.set(count.get() + 1));
}

/// `work`'s answer, and how many times it counted a checkout's lines.
pub(crate) fn line_counts_in<T>(work: impl FnOnce() -> T) -> (T, usize) {
    let before = LINE_COUNTS.with(Cell::get);
    let answer = work();
    (answer, LINE_COUNTS.with(Cell::get) - before)
}

/// Run `work` as if every file had been left alone for a while. A count over a
/// file written moments ago is not reused, and a test cannot backdate a ctime.
pub(crate) fn once_settled<T>(work: impl FnOnce() -> T) -> T {
    let before = CLOCK_AHEAD.replace(Duration::from_secs(60));
    let answer = work();
    CLOCK_AHEAD.set(before);
    answer
}

/// How far ahead of the real clock this thread's counts believe it is.
pub(super) fn clock_ahead() -> Duration {
    CLOCK_AHEAD.get()
}

/// Long enough for the next write to get a later timestamp than the last one,
/// on a filesystem that stamps from the kernel's coarse clock.
pub(crate) fn let_the_clock_tick() {
    std::thread::sleep(Duration::from_millis(20));
}
