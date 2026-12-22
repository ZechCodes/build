//! Paired samples for synchronous work on a single thread. No process CPU,
//! lock wait or time on another worker belongs to a hold.
use super::app_lock::app_lock_now;
use std::num::NonZeroU64;
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
pub(crate) struct ClockSample {
    pub(super) wall: Instant,
    // Nanoseconds plus one keeps a valid zero distinct from a failed read
    // in a single word. The bias cancels when the samples are subtracted.
    cpu: Option<NonZeroU64>,
}

impl ClockSample {
    pub(crate) fn now() -> Self {
        Self {
            wall: app_lock_now(),
            cpu: thread_cpu(),
        }
    }

    /// Keep both CPU reads inside the measured wall interval. Take the
    /// release wall timestamp last so a delayed CPU read counts as held.
    pub(super) fn at_release() -> Self {
        Self {
            cpu: thread_cpu(),
            wall: app_lock_now(),
        }
    }

    pub(crate) fn since(self, start: Self) -> Elapsed {
        Elapsed {
            wall: self.wall.duration_since(start.wall),
            cpu: self
                .cpu
                .zip(start.cpu)
                .and_then(|(end, start)| end.get().checked_sub(start.get()))
                .map(Duration::from_nanos),
        }
    }
}

#[cfg(test)]
thread_local! {
    // Let a single CPU read straddle the long-hold threshold without sleeping.
    pub(super) static DELAY_CPU_READ: std::cell::Cell<Option<std::sync::Arc<super::TestLockClock>>> =
        const { std::cell::Cell::new(None) };
}

fn thread_cpu() -> Option<NonZeroU64> {
    #[cfg(test)]
    if let Some(clock) = DELAY_CPU_READ.take() {
        clock.advance_ms(25);
    }
    let mut ts = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: ts is a writable timespec. The clock measures this calling thread.
    let result = unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) };
    if result != 0 {
        return None;
    }
    let nanos = Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32).as_nanos();
    NonZeroU64::new(u64::try_from(nanos).ok()?.checked_add(1)?)
}

#[derive(Clone, Copy)]
pub(crate) struct Elapsed {
    pub(crate) wall: Duration,
    cpu: Option<Duration>,
}

impl Default for Elapsed {
    fn default() -> Self {
        Self {
            wall: Duration::ZERO,
            cpu: Some(Duration::ZERO),
        }
    }
}

impl std::ops::AddAssign for Elapsed {
    fn add_assign(&mut self, other: Self) {
        self.wall += other.wall;
        self.cpu = self.cpu.zip(other.cpu).map(|(a, b)| a + b);
    }
}

impl Elapsed {
    pub(crate) fn cpu(self) -> Option<Duration> {
        self.cpu
    }

    pub(crate) fn wall_ms(self) -> f64 {
        self.wall.as_secs_f64() * 1000.
    }

    // A failed CPU sample must never be mistaken for time spent blocked.
    pub(crate) fn cpu_ms(self) -> String {
        self.cpu.map_or_else(
            || "unavailable".into(),
            |d| format!("{:.3}", d.as_secs_f64() * 1000.),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_lock_cpu_distinguishes_zero_from_an_unavailable_endpoint() {
        let sample = ClockSample::now();
        let missing = ClockSample {
            cpu: None,
            ..sample
        };
        assert_eq!(sample.since(sample).cpu_ms(), "0.000");
        assert_eq!(sample.since(missing).cpu_ms(), "unavailable");
        assert_eq!(missing.since(sample).cpu_ms(), "unavailable");
    }
}
