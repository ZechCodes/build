use super::scoped_mutex::{ReservedGuard, ScopedMutex};
use super::usage::Hold;
use super::{ClockSample, Elapsed};
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use std::time::{Duration, Instant};

#[cfg(test)]
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex, Weak,
};

/// How many times a planned section reserves what it read before it falls
/// back to exclusive Device.
const PLANNED_ATTEMPTS: usize = 3;

/// A single AppState acquisition held past the read latency budget.
pub(super) const LONG_APP_HOLD: Duration = Duration::from_millis(100);

/// A raw AppState guard that only logs long holds. The static label identifies
/// this particular acquisition without putting it in the per-frame stats.
pub struct LoggedAppLock<'a, T, S: Fn(&str)> {
    guard: Option<ReservedGuard<'a, T>>,
    callsite: &'static str,
    acquired_at: ClockSample,
    sink: S,
}

impl<'a, T> LoggedAppLock<'a, T, fn(&str)> {
    pub(crate) fn lock(state: &'a ScopedMutex<T>, callsite: &'static str) -> Self {
        Self::with_sink(state, callsite, say_raw_hold)
    }

    pub(crate) fn with_reservation(
        state: &'a ScopedMutex<T>,
        grant: crate::app::scopes::Reservation,
        callsite: &'static str,
    ) -> Self {
        Self::acquired(state.lock_reserved(grant).unwrap(), callsite, say_raw_hold)
    }

    pub(crate) fn lock_job(
        state: &'a ScopedMutex<T>,
        callsite: &'static str,
        kind: &'static str,
        settlement: &'static str,
    ) -> LoggedAppLock<'a, T, impl Fn(&str) + 'a> {
        Self::lock_job_with_suffix(state, callsite, kind, settlement, || "")
    }

    pub(crate) fn lock_job_with_suffix<F: std::fmt::Display>(
        state: &'a ScopedMutex<T>,
        callsite: &'static str,
        kind: &'static str,
        settlement: &'static str,
        suffix: impl Fn() -> F + 'a,
    ) -> LoggedAppLock<'a, T, impl Fn(&str) + 'a> {
        // Only a settlement carries these labels. Capture them before
        // reservation and format them in the post-unlock sink.
        Self::lock_with_suffix(state, callsite, move |line| {
            use std::fmt::Write as _;
            write!(line, " job_kind={kind} settlement={settlement}{}", suffix()).unwrap();
        })
    }

    pub(crate) fn lock_with_suffix(
        state: &'a ScopedMutex<T>,
        callsite: &'static str,
        append: impl Fn(&mut String) + 'a,
    ) -> LoggedAppLock<'a, T, impl Fn(&str) + 'a> {
        LoggedAppLock::with_sink(state, callsite, move |line| {
            let mut line = line.to_owned();
            append(&mut line);
            say_raw_hold(&line);
        })
    }
}

impl<'a, T> LoggedAppLock<'a, T, fn(&str)> {
    /// Hold the mutex for a device-wide read: exclusive Device writers wait,
    /// grants below Device do not.
    pub(crate) fn lock_device_read(state: &'a ScopedMutex<T>, callsite: &'static str) -> Self {
        Self::lock_planned(state, callsite, |_| Some(device_read()))
    }

    /// Hold the mutex under the scopes `plan` reads off the state, or under
    /// exclusive Device when it answers none. The plan is read under shared
    /// Device, then again under the grant it asked for; a plan that keeps
    /// changing falls back to Device.
    pub(crate) fn lock_planned(
        state: &'a ScopedMutex<T>,
        callsite: &'static str,
        plan: impl Fn(&T) -> Option<ScopeSet>,
    ) -> Self {
        let mut grant = state.scopes().reserve(callsite, device_read(), None);
        for _ in 0..PLANNED_ATTEMPTS {
            let guard = state
                .lock_reserved(grant.expect("unbounded planned reservation"))
                .unwrap();
            let required = plan(&guard).unwrap_or_else(ScopeSet::legacy_exclusive);
            if guard.reservation().set() == &required {
                return Self::acquired(guard, callsite, say_raw_hold);
            }
            grant = guard
                .into_reservation()
                .recompute(state.scopes(), required, None);
        }
        drop(grant);
        Self::lock(state, callsite)
    }
}

fn device_read() -> ScopeSet {
    ScopeSet::builder()
        .shared(&OwnerChain::default(), ScopeLevel::Device)
        .build()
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
        let guard = state
            .lock_reserved(state.scopes().legacy(callsite))
            .unwrap();
        Self::acquired(guard, callsite, sink)
    }

    pub(super) fn acquired(
        mut guard: ReservedGuard<'a, T>,
        callsite: &'static str,
        sink: S,
    ) -> Self {
        Self {
            acquired_at: guard.begin_hold(),
            guard: Some(guard),
            callsite,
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

    /// Release, run `after_release` off the lock, then log the hold. The
    /// hold's timing ends at release; the log sink sees what the work recorded.
    pub(crate) fn release_then(mut self, after_release: impl FnOnce(Elapsed)) {
        self.unlock_then(after_release);
    }

    fn unlock(&mut self) -> Elapsed {
        self.unlock_then(|_| {})
    }

    fn unlock_then(&mut self, after_release: impl FnOnce(Elapsed)) -> Elapsed {
        let guard = self.guard.take().expect("held until unlock");
        let (held, ()) = guard.finish_hold(self.acquired_at, drop);
        if let Some(action) = super::workspace_review::current() {
            action.record(
                super::workspace_review::Stage::NestedAppHold,
                held.elapsed.wall,
            );
        }
        after_release(held.elapsed);
        report_app_lock_hold(self.callsite, held, &self.sink);
        held.elapsed
    }
}

impl<T, S: Fn(&str)> Drop for LoggedAppLock<'_, T, S> {
    fn drop(&mut self) {
        if self.guard.is_some() {
            self.unlock();
        }
    }
}

pub(super) fn report_app_lock_hold(callsite: &str, held: Hold, sink: impl FnOnce(&str)) {
    if held.elapsed.wall > LONG_APP_HOLD {
        use std::fmt::Write;
        let mut line = format!("app_lock_hold={callsite}/{:.1}", held.elapsed.wall_ms());
        write!(line, " cpu_ms={}", held.elapsed.cpu_ms()).unwrap();
        held.append_usage(&mut line);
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

    pub(crate) fn advance_ms(&self, elapsed_ms: u64) {
        self.elapsed_ms.fetch_add(elapsed_ms, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn measure_hold(work: impl FnOnce()) -> (f64, f64, String) {
        let state = ScopedMutex::new(());
        let line = std::cell::OnceCell::new();
        let guard = LoggedAppLock::with_sink(&state, "probe", |message| {
            assert!(state.try_lock().is_ok());
            line.set(message.to_owned()).unwrap();
        });
        work();
        drop(guard);
        let line = line.into_inner().expect("a long hold logs once");
        let (wall, cpu) = line
            .strip_prefix("app_lock_hold=probe/")
            .unwrap()
            .split_once(" cpu_ms=")
            .expect("thread CPU accompanies wall time");
        (
            wall.parse().unwrap(),
            cpu.split_whitespace().next().unwrap().parse().unwrap(),
            line,
        )
    }

    #[test]
    fn app_lock_sleep_counts_wall_but_little_thread_cpu() {
        let (wall, cpu, line) = measure_hold(|| std::thread::sleep(Duration::from_millis(120)));
        assert!(wall >= 110. && cpu < wall / 4., "{wall} wall, {cpu} CPU");
        #[cfg(target_os = "linux")]
        {
            let count = |field: &str| {
                line.split_whitespace()
                    .find_map(|word| word.strip_prefix(field))
                    .unwrap_or_else(|| panic!("missing {field} in {line}"))
                    .parse::<u64>()
                    .unwrap()
            };
            assert!(count("nvcsw=") > 0, "{line}");
            count("nivcsw=");
            count("minflt=");
            count("majflt=");
        }
        #[cfg(not(target_os = "linux"))]
        assert!(line.ends_with(
            " nvcsw=unavailable nivcsw=unavailable minflt=unavailable majflt=unavailable"
        ));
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
        let (wall, cpu, _) = measure_hold(|| {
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
