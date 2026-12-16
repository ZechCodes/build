#[cfg(test)]
thread_local! {
    static SAMPLES: std::cell::Cell<&'static [Option<[u64; 4]>]> =
        const { std::cell::Cell::new(&[]) };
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
        let guard = guard.wait_until(&Condvar::new(), Duration::ZERO, &mut log, |_| false);
        time.advance_ms(150);
        drop(guard);
        drop(log);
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
