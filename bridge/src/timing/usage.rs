//! Per-acquisition resource counts. Plain phase clocks never touch the baseline.
use super::app_lock::LONG_APP_HOLD;
use super::{ClockSample, Elapsed};
#[cfg(test)]
use std::cell::Cell;

// In log order: voluntary and involuntary switches, minor and major faults.
type Counters = [u64; 4];

#[derive(Default)]
pub(super) struct Baseline {
    usage: Option<Counters>,
    run_delay_ns: Option<u64>,
}

impl Baseline {
    pub(super) fn begin(&mut self) -> ClockSample {
        let start = ClockSample::now();
        self.usage = sample();
        self.run_delay_ns = run_delay_sample();
        start
    }

    // Both usage reads fall inside the timed hold. A condvar wait releases
    // implicitly, so keep both endpoints until the post-unlock log flush.
    pub(super) fn finish<R>(self, start: ClockSample, release: impl FnOnce() -> R) -> (Hold, R) {
        let after = sample();
        let (end, run_delay_ns) = self.release_endpoint(start);
        let elapsed = end.since(start);
        let result = release();
        let held = Hold {
            elapsed,
            before: self.usage,
            after,
            run_delay_ns,
        };
        (held, result)
    }

    // Only a hold long enough to log pays for the second schedstat read. That
    // read happens under the guard, so the final endpoint is taken after it:
    // a slow read counts as held, and the run-queue interval stays inside the
    // wall interval it is read against.
    fn release_endpoint(&self, start: ClockSample) -> (ClockSample, Option<u64>) {
        let end = ClockSample::at_release();
        if end.since(start).wall <= LONG_APP_HOLD {
            return (end, None);
        }
        let run_delay_ns = run_delay_sample()
            .zip(self.run_delay_ns)
            .and_then(|(after, before)| after.checked_sub(before));
        (ClockSample::at_release(), run_delay_ns)
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Hold {
    pub(super) elapsed: Elapsed,
    before: Option<Counters>,
    after: Option<Counters>,
    /// Time the thread spent runnable but waiting for a CPU during the hold.
    run_delay_ns: Option<u64>,
}

impl Hold {
    fn deltas(&self) -> Option<Counters> {
        let (before, after) = self.before.zip(self.after)?;
        #[cfg(test)]
        SUBTRACTIONS.set(SUBTRACTIONS.get() + 1);
        Some([
            after[0].checked_sub(before[0])?,
            after[1].checked_sub(before[1])?,
            after[2].checked_sub(before[2])?,
            after[3].checked_sub(before[3])?,
        ])
    }

    pub(super) fn append_usage(&self, line: &mut String) {
        use std::fmt::Write;
        match self.run_delay_ns {
            Some(ns) => write!(line, " runq_ms={:.1}", ns as f64 / 1e6).unwrap(),
            None => line.push_str(" runq_ms=unavailable"),
        }
        match self.deltas() {
            Some([nvcsw, nivcsw, minflt, majflt]) => {
                write!(
                    line,
                    " nvcsw={nvcsw} nivcsw={nivcsw} minflt={minflt} majflt={majflt}"
                )
                .unwrap();
            }
            None => line.push_str(
                " nvcsw=unavailable nivcsw=unavailable minflt=unavailable majflt=unavailable",
            ),
        }
    }
}

fn sample() -> Option<Counters> {
    #[cfg(test)]
    if let Some((next, rest)) = SAMPLES.get().split_first() {
        SAMPLES.set(rest);
        return *next;
    }
    thread_usage()
}

#[cfg(target_os = "linux")]
fn thread_usage() -> Option<Counters> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
    // SAFETY: getrusage writes the supplied rusage on success. Read it only then.
    let usage = unsafe {
        if libc::getrusage(libc::RUSAGE_THREAD, usage.as_mut_ptr()) != 0 {
            return None;
        }
        usage.assume_init()
    };
    Some([
        usage.ru_nvcsw.try_into().ok()?,
        usage.ru_nivcsw.try_into().ok()?,
        usage.ru_minflt.try_into().ok()?,
        usage.ru_majflt.try_into().ok()?,
    ])
}

#[cfg(not(target_os = "linux"))]
fn thread_usage() -> Option<Counters> {
    None
}

fn run_delay_sample() -> Option<u64> {
    #[cfg(test)]
    if let Some(clock) = DELAY_RUNQ_READ.take() {
        clock.advance_ms(125);
    }
    #[cfg(test)]
    if let Some((next, rest)) = RUNQ_SAMPLES.get().split_first() {
        RUNQ_SAMPLES.set(rest);
        return *next;
    }
    thread_run_delay_ns()
}

/// The second field of this thread's schedstat: nanoseconds spent runnable
/// but waiting for a CPU. Each thread opens its own file once and re-reads it
/// from offset 0, so a sample is one pread.
#[cfg(target_os = "linux")]
fn thread_run_delay_ns() -> Option<u64> {
    use std::fs::File;
    use std::os::unix::fs::FileExt;

    thread_local! {
        static SCHEDSTAT: Option<File> = File::open("/proc/thread-self/schedstat").ok();
    }
    SCHEDSTAT.with(|file| {
        let mut buf = [0u8; 96];
        let len = file.as_ref()?.read_at(&mut buf, 0).ok()?;
        let text = std::str::from_utf8(&buf[..len]).ok()?;
        text.split_ascii_whitespace().nth(1)?.parse().ok()
    })
}

#[cfg(not(target_os = "linux"))]
fn thread_run_delay_ns() -> Option<u64> {
    None
}

#[cfg(test)]
thread_local! {
    static SUBTRACTIONS: Cell<usize> = const { Cell::new(0) };
    static SAMPLES: Cell<&'static [Option<Counters>]> =
        const { Cell::new(&[]) };
    static RUNQ_SAMPLES: Cell<&'static [Option<u64>]> =
        const { Cell::new(&[]) };
    // Stall one schedstat read on the test clock, as a slow procfs read would.
    static DELAY_RUNQ_READ: Cell<Option<std::sync::Arc<super::TestLockClock>>> =
        const { Cell::new(None) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timing::{recording_clock, ScopedMutex, SpawnWaitLog, TestLockClock};
    use std::mem::MaybeUninit;
    use std::sync::Condvar;
    use std::time::Duration;

    #[test]
    fn app_lock_usage_is_per_acquisition_even_when_logged_after_wake() {
        let (clock, lines) = recording_clock();
        let timer = clock.frame("agent.deliver");
        let time = TestLockClock::start();
        let state = ScopedMutex::new(());
        let mut scratch = MaybeUninit::<[_; 1]>::uninit();
        let mut log = SpawnWaitLog::new(&timer, &mut scratch);

        // Counters advance sharply while the condition variable has the mutex.
        SAMPLES.set(&[
            Some([10, 20, 30, 40]),
            Some([11, 22, 33, 44]),
            Some([100, 200, 300, 400]),
            Some([105, 206, 307, 408]),
        ]);
        let guard = timer.lock(&state);
        time.advance_ms(125);
        SUBTRACTIONS.set(0);
        let guard = guard.wait_until(&Condvar::new(), Duration::ZERO, &mut log, |_| false);
        assert_eq!(SUBTRACTIONS.get(), 0, "buffer both endpoints until unlock");
        time.advance_ms(150);
        drop(guard);
        assert_eq!(SUBTRACTIONS.get(), 1, "only the new guard has logged");
        drop(log);
        assert_eq!(SUBTRACTIONS.get(), 2, "the pre-wait log flushed");
        let lines = lines.lock().unwrap();
        assert_eq!(lines.len(), 2);
        assert!(
            lines[0].ends_with(" nvcsw=5 nivcsw=6 minflt=7 majflt=8"),
            "{lines:?}"
        );
        assert!(lines[1].contains(" released_at="));
        assert!(
            lines[1].ends_with(" nvcsw=1 nivcsw=2 minflt=3 majflt=4"),
            "{lines:?}"
        );
        assert!(SAMPLES.get().is_empty());
    }

    #[test]
    fn poisoned_guard_recovery_starts_a_new_sample() {
        let state = ScopedMutex::new(0);
        SAMPLES.set(&[Some([10; 4]), Some([11; 4]), Some([100; 4]), Some([102; 4])]);
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            let result = std::panic::catch_unwind(|| {
                let _held = state.lock().unwrap();
                panic!("poison the lock");
            });
            assert!(result.is_err());
            assert!(state.is_poisoned());
            let mut recovered = state.lock().unwrap_or_else(|error| error.into_inner());
            *recovered = 42;
        });
        assert_eq!(lines.len(), 2);
        assert!(lines[0].ends_with(" nvcsw=1 nivcsw=1 minflt=1 majflt=1"));
        assert!(lines[1].ends_with(" nvcsw=2 nivcsw=2 minflt=2 majflt=2"));
        assert_eq!(state.into_inner().unwrap_err().into_inner(), 42);
    }

    #[test]
    fn app_lock_usage_distinguishes_zero_from_missing_or_decreasing_counters() {
        let state = ScopedMutex::new(());
        SAMPLES.set(&[
            None,
            Some([10; 4]),
            Some([10; 4]),
            None,
            Some([10; 4]),
            Some([11, 9, 12, 13]),
            Some([20; 4]),
            Some([20; 4]),
        ]);
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            for _ in 0..4 {
                drop(state.lock().unwrap());
            }
        });
        assert_eq!(lines.len(), 4);
        for line in &lines[..3] {
            assert!(
                line.ends_with(
                    " nvcsw=unavailable nivcsw=unavailable minflt=unavailable majflt=unavailable"
                ),
                "{line}"
            );
        }
        assert!(lines[3].ends_with(" nvcsw=0 nivcsw=0 minflt=0 majflt=0"));
    }

    #[test]
    fn a_long_hold_logs_how_long_its_thread_waited_for_a_cpu() {
        let state = ScopedMutex::new(());
        RUNQ_SAMPLES.set(&[Some(1_000_000), Some(4_500_000), Some(9_000_000), None]);
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            drop(state.lock().unwrap());
            drop(state.lock().unwrap());
        });
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains(" runq_ms=3.5 nvcsw="), "{lines:?}");
        assert!(
            lines[1].contains(" runq_ms=unavailable nvcsw="),
            "{lines:?}"
        );
        assert!(RUNQ_SAMPLES.get().is_empty());
    }

    #[test]
    fn a_short_hold_reads_the_run_queue_delay_only_once() {
        let _time = TestLockClock::start();
        let state = ScopedMutex::new(());
        RUNQ_SAMPLES.set(&[Some(1), Some(2)]);
        drop(state.lock().unwrap());
        assert_eq!(RUNQ_SAMPLES.get(), &[Some(2)]);
    }

    #[test]
    fn a_slow_second_run_queue_read_counts_as_held() {
        use crate::timing::app_lock::LoggedAppLock;
        use std::sync::Arc;

        let state = ScopedMutex::new(());
        let time = TestLockClock::start();
        RUNQ_SAMPLES.set(&[Some(1_000_000), Some(2_000_000)]);
        let guard = LoggedAppLock::with_sink(&state, "probe", |_| {});
        time.advance_ms(110);
        DELAY_RUNQ_READ.set(Some(Arc::clone(&time)));
        assert_eq!(guard.release().wall, Duration::from_millis(235));
        assert!(RUNQ_SAMPLES.get().is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn this_thread_reports_its_run_queue_delay() {
        let first = thread_run_delay_ns().expect("schedstat is readable");
        std::thread::sleep(Duration::from_millis(1));
        let second = thread_run_delay_ns().expect("the cached file reads again");
        assert!(second >= first);
    }
}
