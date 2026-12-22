//! How long each fork took on the thread that called it. Observation only:
//! the core policy's atfork hook is the one place every ordinary child's
//! fork passes, so its prepare and parent slots stamp the monotonic clock
//! around the fork. A fork of a large process copies its page tables while
//! holding `mmap_lock`, and every other thread's page fault or mmap waits
//! behind it; these samples name that wait.
//!
//! The handlers run between fork's halves, so they only read the clock and
//! write atomics into a preallocated ring. Nothing in them allocates, locks
//! or logs; a reporter thread drains the ring and writes the lines.
use std::cell::Cell;
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::time::Duration;

/// Forks slower than this get a line of their own; every fork counts.
const SLOW_FORK: Duration = Duration::from_millis(10);
const REPORT_EVERY: Duration = Duration::from_secs(1);
const SLOTS: usize = 256;

static FORKS: Ring<SLOTS> = Ring::new();

thread_local! {
    // Const native TLS with no destructor: the handlers allocate and lock nothing.
    static PREPARED_NS: Cell<u64> = const { Cell::new(0) };
}

/// One fork, on the monotonic clock: entering the prepare handler, and
/// returning to the parent handler.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ForkSample {
    pub(super) tid: libc::pid_t,
    pub(super) prepare_ns: u64,
    pub(super) parent_ns: u64,
}

impl ForkSample {
    fn elapsed(self) -> Duration {
        Duration::from_nanos(self.parent_ns.saturating_sub(self.prepare_ns))
    }
}

pub(super) extern "C" fn before_fork() {
    PREPARED_NS.set(monotonic_ns());
}

pub(super) extern "C" fn after_fork_in_parent() {
    // SAFETY: gettid has no arguments and touches no memory.
    let tid = unsafe { libc::gettid() };
    FORKS.record(ForkSample {
        tid,
        prepare_ns: PREPARED_NS.get(),
        parent_ns: monotonic_ns(),
    });
}

fn monotonic_ns() -> u64 {
    let mut now = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: clock_gettime writes only the valid local timespec; it is async-signal-safe.
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut now) };
    let secs = u64::try_from(now.tv_sec).unwrap_or(0);
    let nanos = u64::try_from(now.tv_nsec).unwrap_or(0);
    secs.saturating_mul(1_000_000_000).saturating_add(nanos)
}

/// Every fork recorded since the last drain, oldest first.
pub(super) fn drain() -> Vec<ForkSample> {
    FORKS.drain()
}

/// Write a line for each slow fork, once a second, for the daemon's lifetime.
pub(super) fn report() {
    let spawned = std::thread::Builder::new()
        .name("bridge-forks".into())
        .spawn(|| {
            let mut totals = ForkTotals::default();
            loop {
                std::thread::sleep(REPORT_EVERY);
                totals.report(drain(), FORKS.dropped(), monotonic_ns());
            }
        });
    if let Err(error) = spawned {
        crate::logline::say(format_args!("fork_timing: reporter not started: {error}"));
    }
}

/// Every fork since the bridge started, so the cost shows even when no
/// single fork is slow enough to log.
#[derive(Default)]
struct ForkTotals {
    forks: u64,
    total: Duration,
    max: Duration,
}

impl ForkTotals {
    fn report(&mut self, forks: Vec<ForkSample>, dropped: u64, now_ns: u64) {
        for fork in forks {
            let elapsed = fork.elapsed();
            self.forks += 1;
            self.total += elapsed;
            self.max = self.max.max(elapsed);
            if elapsed >= SLOW_FORK {
                let ago = Duration::from_nanos(now_ns.saturating_sub(fork.prepare_ns));
                let started = time::OffsetDateTime::now_utc() - ago;
                crate::logline::say(format_args!(
                    "fork_timing slow_fork fork_ms={:.3} tid={} started={} forks_total={} fork_ms_total={:.3} fork_ms_max={:.3} dropped_total={dropped}",
                    ms(elapsed),
                    fork.tid,
                    crate::logline::stamp_at(started),
                    self.forks,
                    ms(self.total),
                    ms(self.max),
                ));
            }
        }
    }
}

fn ms(elapsed: Duration) -> f64 {
    elapsed.as_secs_f64() * 1000.0
}

/// A bounded multi-writer, single-drainer queue of samples made of atomics
/// only. A writer that finds it full counts a drop rather than wait.
struct Ring<const N: usize> {
    slots: [Slot; N],
    /// The next index a writer claims.
    head: AtomicU64,
    /// The next index the drainer reads. Only the drainer advances it.
    tail: AtomicU64,
    dropped: AtomicU64,
    draining: std::sync::Mutex<()>,
}

struct Slot {
    /// One past the index whose sample this slot holds, once fully written.
    filled: AtomicU64,
    tid: AtomicI32,
    prepare_ns: AtomicU64,
    parent_ns: AtomicU64,
}

impl Slot {
    const fn new() -> Self {
        Self {
            filled: AtomicU64::new(0),
            tid: AtomicI32::new(0),
            prepare_ns: AtomicU64::new(0),
            parent_ns: AtomicU64::new(0),
        }
    }
}

impl<const N: usize> Ring<N> {
    const fn new() -> Self {
        Self {
            slots: [const { Slot::new() }; N],
            head: AtomicU64::new(0),
            tail: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            draining: std::sync::Mutex::new(()),
        }
    }

    /// Lock-free and allocation-free: safe inside an atfork handler.
    fn record(&self, sample: ForkSample) {
        self.record_at(sample, self.head.load(Ordering::Relaxed));
    }

    fn record_at(&self, sample: ForkSample, mut index: u64) {
        loop {
            // A writer and the drainer can both advance past our head snapshot.
            // The compare-exchange below refreshes that stale head before we write.
            if index.saturating_sub(self.tail.load(Ordering::Acquire)) >= N as u64 {
                self.dropped.fetch_add(1, Ordering::Relaxed);
                return;
            }
            match self.head.compare_exchange_weak(
                index,
                index + 1,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(current) => index = current,
            }
        }
        let slot = &self.slots[(index % N as u64) as usize];
        slot.tid.store(sample.tid, Ordering::Relaxed);
        slot.prepare_ns.store(sample.prepare_ns, Ordering::Relaxed);
        slot.parent_ns.store(sample.parent_ns, Ordering::Relaxed);
        slot.filled.store(index + 1, Ordering::Release);
    }

    /// Everything fully written, in claim order. Stops at a slot a writer
    /// has claimed and not yet finished; the next drain picks it up.
    fn drain(&self) -> Vec<ForkSample> {
        let _one_drainer = self
            .draining
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut tail = self.tail.load(Ordering::Relaxed);
        let mut samples = Vec::new();
        while tail < self.head.load(Ordering::Acquire) {
            let slot = &self.slots[(tail % N as u64) as usize];
            if slot.filled.load(Ordering::Acquire) != tail + 1 {
                break;
            }
            samples.push(ForkSample {
                tid: slot.tid.load(Ordering::Relaxed),
                prepare_ns: slot.prepare_ns.load(Ordering::Relaxed),
                parent_ns: slot.parent_ns.load(Ordering::Relaxed),
            });
            tail += 1;
            self.tail.store(tail, Ordering::Release);
        }
        samples
    }

    fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(tid: libc::pid_t) -> ForkSample {
        ForkSample {
            tid,
            prepare_ns: 10,
            parent_ns: 20,
        }
    }

    #[test]
    fn a_full_ring_counts_drops_and_keeps_the_oldest() {
        let ring = Ring::<2>::new();
        for tid in 1..=3 {
            ring.record(sample(tid));
        }
        assert_eq!(ring.dropped(), 1);
        assert_eq!(ring.drain(), vec![sample(1), sample(2)]);
        assert!(ring.drain().is_empty());
    }

    #[test]
    fn a_drained_ring_takes_new_samples_in_order() {
        let ring = Ring::<2>::new();
        ring.record(sample(1));
        assert_eq!(ring.drain(), vec![sample(1)]);
        ring.record(sample(2));
        ring.record(sample(3));
        assert_eq!(ring.drain(), vec![sample(2), sample(3)]);
        assert_eq!(ring.dropped(), 0);
    }

    #[test]
    fn a_writer_resumes_after_the_drainer_passes_its_head_snapshot() {
        let ring = Ring::<2>::new();
        let snapshot = ring.head.load(Ordering::Relaxed);
        ring.record(sample(1));
        assert_eq!(ring.drain(), vec![sample(1)]);

        ring.record_at(sample(2), snapshot);

        assert_eq!(ring.dropped(), 0);
        assert_eq!(ring.drain(), vec![sample(2)]);
    }

    #[test]
    fn concurrent_writers_lose_nothing_that_fits() {
        let ring = std::sync::Arc::new(Ring::<64>::new());
        let writers: Vec<_> = (0..4)
            .map(|writer| {
                let ring = std::sync::Arc::clone(&ring);
                std::thread::spawn(move || {
                    for n in 0..16 {
                        ring.record(sample(writer * 100 + n));
                    }
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        let mut tids: Vec<_> = ring.drain().into_iter().map(|fork| fork.tid).collect();
        tids.sort_unstable();
        let mut expected: Vec<_> = (0..4)
            .flat_map(|writer| (0..16).map(move |n| writer * 100 + n))
            .collect();
        expected.sort_unstable();
        assert_eq!(tids, expected);
        assert_eq!(ring.dropped(), 0);
    }
}
