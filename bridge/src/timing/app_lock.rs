use super::scoped_mutex::{ReservedGuard, ScopedMutex};
use super::{ClockSample, Elapsed};
use std::time::{Duration, Instant};

#[cfg(test)]
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex, Weak,
};

/// A single AppState acquisition held past the read latency budget.
pub(super) const LONG_APP_HOLD: Duration = Duration::from_millis(100);

/// A raw AppState guard that only logs long holds. The static label identifies
/// this particular acquisition without putting it in the per-frame stats.
pub struct LoggedAppLock<'a, T, S: Fn(&str)> {
    guard: Option<ReservedGuard<'a, T>>,
    callsite: &'static str,
    acquired_at: ClockSample,
    detail: HoldDetail,
    sink: S,
}

impl<'a, T> LoggedAppLock<'a, T, fn(&str)> {
    pub(crate) fn lock(state: &'a ScopedMutex<T>, callsite: &'static str) -> Self {
        Self::with_sink(state, callsite, say_raw_hold)
    }

    pub(crate) fn lock_job(
        state: &'a ScopedMutex<T>,
        callsite: &'static str,
        kind: &'static str,
        settlement: &'static str,
    ) -> Self {
        let detail = HoldDetail::Job { kind, settlement };
        Self::lock_with_detail(state, callsite, detail, say_raw_hold)
    }
}

pub(super) fn say_raw_hold(line: &str) {
    #[cfg(test)]
    if let Some(lines) = TEST_RAW_HOLD_LOG.with(|slot| slot.borrow().upgrade()) {
        lines.lock().unwrap().push(line.to_owned());
        return;
    }
    crate::logline::say(line);
}

impl<'a, T, S: Fn(&str)> LoggedAppLock<'a, T, S> {
    pub(super) fn with_sink(state: &'a ScopedMutex<T>, callsite: &'static str, sink: S) -> Self {
        Self::lock_with_detail(state, callsite, HoldDetail::Plain, sink)
    }

    fn lock_with_detail(
        state: &'a ScopedMutex<T>,
        callsite: &'static str,
        detail: HoldDetail,
        sink: S,
    ) -> Self {
        let guard = state
            .lock_reserved(state.scopes().legacy(callsite))
            .unwrap();
        Self::from_guard(guard, callsite, detail, sink)
    }

    pub(super) fn acquired(guard: ReservedGuard<'a, T>, callsite: &'static str, sink: S) -> Self {
        Self::from_guard(guard, callsite, HoldDetail::Plain, sink)
    }

    fn from_guard(
        guard: ReservedGuard<'a, T>,
        callsite: &'static str,
        detail: HoldDetail,
        sink: S,
    ) -> Self {
        Self {
            guard: Some(guard),
            callsite,
            acquired_at: ClockSample::now(),
            detail,
            sink,
        }
    }
}

impl<T, S: Fn(&str)> std::ops::Deref for LoggedAppLock<'_, T, S> {
    type Target = T;

    fn deref(&self) -> &T {
        self.guard.as_ref().expect("held until drop")
    }
}

impl<T, S: Fn(&str)> std::ops::DerefMut for LoggedAppLock<'_, T, S> {
    fn deref_mut(&mut self) -> &mut T {
        self.guard.as_mut().expect("held until drop")
    }
}

impl<T, S: Fn(&str)> LoggedAppLock<'_, T, S> {
    /// End this acquisition and retain its timing even below the log threshold.
    pub(crate) fn release(mut self) -> Elapsed {
        self.unlock()
    }

    fn unlock(&mut self) -> Elapsed {
        let end = ClockSample::at_release();
        drop(self.guard.take());
        let held = end.since(self.acquired_at);
        report_app_lock_hold(self.callsite, held, self.detail, &self.sink);
        held
    }
}

impl<T, S: Fn(&str)> Drop for LoggedAppLock<'_, T, S> {
    fn drop(&mut self) {
        if self.guard.is_some() {
            self.unlock();
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum HoldDetail {
    Plain,
    ReleasedAt(time::OffsetDateTime),
    Job {
        kind: &'static str,
        settlement: &'static str,
    },
}

pub(super) fn report_app_lock_hold(
    callsite: &str,
    held: Elapsed,
    detail: HoldDetail,
    sink: impl FnOnce(&str),
) {
    if held.wall > LONG_APP_HOLD {
        use std::fmt::Write;
        let mut line = format!("app_lock_hold={callsite}/{:.1}", held.wall_ms());
        if let HoldDetail::ReleasedAt(at) = detail {
            write!(line, " released_at={}", crate::logline::stamp_at(at)).unwrap();
        }
        write!(line, " cpu_ms={}", held.cpu_ms()).unwrap();
        if let HoldDetail::Job { kind, settlement } = detail {
            write!(line, " job_kind={kind} settlement={settlement}").unwrap();
        }
        sink(&line);
    }
}

pub(super) fn app_lock_now() -> Instant {
    #[cfg(test)]
    if let Some(now) =
        TEST_LOCK_CLOCK.with(|clock| clock.borrow().upgrade().map(|clock| clock.now()))
    {
        return now;
    }
    Instant::now()
}

#[cfg(test)]
thread_local! {
    static TEST_LOCK_CLOCK: std::cell::RefCell<Weak<TestLockClock>> =
        const { std::cell::RefCell::new(Weak::new()) };
    static TEST_RAW_HOLD_LOG: std::cell::RefCell<Weak<Mutex<Vec<String>>>> =
        const { std::cell::RefCell::new(Weak::new()) };
}

/// Make every raw hold on this test thread take exactly 125 ms.
#[cfg(test)]
pub(crate) fn capture_raw_holds_for_test(run: impl FnOnce()) -> Vec<String> {
    let _time = TestLockClock::stepping(125);
    let lines = Arc::new(Mutex::new(Vec::new()));
    TEST_RAW_HOLD_LOG.with(|slot| slot.replace(Arc::downgrade(&lines)));
    run();
    Arc::try_unwrap(lines).unwrap().into_inner().unwrap()
}

#[cfg(test)]
pub(crate) struct TestLockClock {
    start: Instant,
    elapsed_ms: AtomicU64,
    step_ms: u64,
}

#[cfg(test)]
impl TestLockClock {
    pub(super) fn start() -> Arc<Self> {
        Self::stepping(0)
    }

    pub(crate) fn stepping(step_ms: u64) -> Arc<Self> {
        let clock = Arc::new(Self {
            start: Instant::now(),
            elapsed_ms: AtomicU64::new(0),
            step_ms,
        });
        TEST_LOCK_CLOCK.with(|slot| slot.replace(Arc::downgrade(&clock)));
        clock
    }

    fn now(&self) -> Instant {
        self.start
            + Duration::from_millis(self.elapsed_ms.fetch_add(self.step_ms, Ordering::Relaxed))
    }

    pub(super) fn advance_ms(&self, elapsed_ms: u64) {
        self.elapsed_ms.fetch_add(elapsed_ms, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measure_hold(work: impl FnOnce()) -> (f64, f64) {
        let state = ScopedMutex::new(());
        let line = std::cell::OnceCell::new();
        let guard = LoggedAppLock::with_sink(&state, "probe", |message| {
            assert!(state.try_lock().is_ok());
            line.set(message.to_owned()).unwrap();
        });
        work();
        drop(guard);
        let line = line.get().expect("a long hold logs once");
        let (wall, cpu) = line
            .strip_prefix("app_lock_hold=probe/")
            .unwrap()
            .split_once(" cpu_ms=")
            .expect("thread CPU accompanies wall time");
        (wall.parse().unwrap(), cpu.parse().unwrap())
    }

    #[test]
    fn app_lock_sleep_counts_wall_but_little_thread_cpu() {
        let (wall, cpu) = measure_hold(|| std::thread::sleep(Duration::from_millis(120)));
        assert!(wall >= 110. && cpu < wall / 4., "{wall} wall, {cpu} CPU");
    }

    #[test]
    fn app_lock_spin_counts_running_time_even_under_contention() {
        // Scheduling gaps on a loaded host can inflate wall time. Compare with
        // the CPU budget we actually spent spinning, independent of those gaps.
        let cpu_now = || {
            let mut ts = libc::timespec {
                tv_sec: 0,
                tv_nsec: 0,
            };
            // SAFETY: ts is a valid, writable timespec.
            assert_eq!(
                unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) },
                0
            );
            Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32)
        };
        let (wall, cpu) = measure_hold(|| {
            let start = cpu_now();
            while cpu_now() - start < Duration::from_millis(120) {
                std::hint::spin_loop();
            }
        });
        assert!(
            (119.0..130.0).contains(&cpu) && cpu <= wall + 1.,
            "{wall} wall, {cpu} CPU"
        );
    }
}
