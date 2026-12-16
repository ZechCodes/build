//! Per-acquisition resource counts. Plain phase clocks never touch the baseline.
use super::{ClockSample, Elapsed};
use std::cell::Cell;
use std::time::Instant;

// In log order: voluntary and involuntary switches, minor and major faults.
type Counters = [u64; 4];

thread_local! {
    // Reservations prohibit nested app holds and the guard is thread-bound.
    // Keep the baseline here so ordinary guards and poison errors stay small.
    static BASELINE: Cell<Option<(Instant, Counters)>> = const { Cell::new(None) };
}

#[derive(Clone, Copy)]
pub(crate) struct Hold {
    pub(super) elapsed: Elapsed,
    counters: Option<Counters>,
}

impl Hold {
    pub(super) fn begin() -> ClockSample {
        let start = ClockSample::now();
        BASELINE.set(sample().map(|counts| (start.wall, counts)));
        start
    }

    // Keep both usage reads within the timed hold. The condvar path records
    // the sample before its implicit release and buffers it until after wake.
    pub(super) fn finish<R>(start: ClockSample, release: impl FnOnce() -> R) -> (Self, R) {
        let baseline = BASELINE.take();
        let current = sample();
        let end = ClockSample::at_release();
        let result = release();
        let elapsed = end.since(start);
        let counters = baseline
            .filter(|(wall, _)| *wall == start.wall)
            .zip(current)
            .and_then(|((_, before), after)| {
                #[cfg(test)]
                SUBTRACTIONS.set(SUBTRACTIONS.get() + 1);
                Some([
                    after[0].checked_sub(before[0])?,
                    after[1].checked_sub(before[1])?,
                    after[2].checked_sub(before[2])?,
                    after[3].checked_sub(before[3])?,
                ])
            });
        (Self { elapsed, counters }, result)
    }

    pub(super) fn append_usage(self, line: &mut String) {
        use std::fmt::Write;
        match self.counters {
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

#[cfg(test)]
thread_local! {
    static SUBTRACTIONS: Cell<usize> = const { Cell::new(0) };
    static SAMPLES: Cell<&'static [Option<Counters>]> =
        const { Cell::new(&[]) };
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
}
