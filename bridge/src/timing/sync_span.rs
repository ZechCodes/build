//! Thread CPU for a frame, only where both samples are known to pair.
//!
//! A thread's CPU clock counts everything that thread runs. Between two
//! samples taken around an `.await`, a runtime worker may have polled other
//! tasks, so their difference is plausible but wrong — even when both samples
//! come from the same thread. A synchronous span cannot suspend: from entry to
//! exit its thread runs only the closure. Each span gets a process-unique id,
//! and a frame reports CPU only if the span it started in is still the
//! innermost span on the thread that publishes it.
use super::ClockSample;
use std::cell::Cell;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

thread_local! {
    static CURRENT_SPAN: Cell<u64> = const { Cell::new(NO_SPAN) };
}

const NO_SPAN: u64 = 0;
static NEXT_SPAN: AtomicU64 = AtomicU64::new(1);

/// Run `work` as one synchronous span. Frames started and published inside
/// it carry their thread CPU; any other frame logs it as unavailable.
pub(crate) fn synchronous<R>(work: impl FnOnce() -> R) -> R {
    struct Restore(u64);
    impl Drop for Restore {
        fn drop(&mut self) {
            CURRENT_SPAN.set(self.0);
        }
    }
    let span = NEXT_SPAN.fetch_add(1, Ordering::Relaxed);
    let _restore = Restore(CURRENT_SPAN.replace(span));
    work()
}

/// Drive a runtime from synchronous code: `block_on` and the like. A driver
/// can suspend its future and poll other tasks on this thread, so no span
/// covers it. The enclosing span resumes under a fresh id afterwards, and a
/// frame that started before the driver can no longer pair its samples.
pub(crate) fn driving_runtime<R>(drive: impl FnOnce() -> R) -> R {
    let enclosing = CURRENT_SPAN.replace(NO_SPAN);
    let driven = drive();
    if enclosing != NO_SPAN {
        CURRENT_SPAN.set(NEXT_SPAN.fetch_add(1, Ordering::Relaxed));
    }
    driven
}

#[cfg(test)]
pub(super) fn current_span_for_test() -> u64 {
    CURRENT_SPAN.get()
}

/// Where a frame started: the span it is in and that thread's CPU there.
#[derive(Clone, Copy)]
pub(super) struct SpanStart {
    span: u64,
    sample: ClockSample,
}

impl SpanStart {
    /// `None` outside a span: the frame's CPU can never be paired.
    pub(super) fn here() -> Option<Self> {
        let span = CURRENT_SPAN.get();
        (span != NO_SPAN).then(|| Self {
            span,
            sample: ClockSample::now(),
        })
    }

    /// The thread's CPU since the start, if this is still the same span.
    pub(super) fn cpu_since(start: Option<Self>) -> Option<Duration> {
        let start = start.filter(|start| start.span == CURRENT_SPAN.get())?;
        ClockSample::at_release().since(start.sample).cpu()
    }
}
