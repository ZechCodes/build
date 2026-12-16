//! Bounded compute for one startup board warm-up group.
#[cfg(test)]
mod tests;

use crate::app::BoardWarmupJobTiming;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub(super) const MAX_STARTUP_WARMUP_WORKERS: usize = 4;

/// Workers only compute. The caller installs on its own thread, in capture
/// order, even when a later job finishes first or a result is missing.
pub(super) fn run_group<T: Sync, R: Send>(
    jobs: &[T],
    workers: usize,
    compute: impl Fn(&T) -> Option<R> + Sync,
    mut install: impl FnMut(Option<R>),
) -> BoardWarmupJobTiming {
    let workers = workers.min(jobs.len());
    if workers <= 1 {
        let compute = jobs
            .iter()
            .map(|job| {
                let (entry, elapsed) = compute_job(job, &compute);
                install(entry);
                elapsed
            })
            .sum();
        // In a serial group, installs stay between jobs, so the compute
        // wall time is the sum of the individual compute spans.
        return BoardWarmupJobTiming {
            jobs: jobs.len(),
            compute,
            wall: compute,
        };
    }

    let started = Instant::now();
    let results = compute_parallel(jobs, workers, &compute);
    let wall = started.elapsed();
    let mut compute = Duration::ZERO;
    for (entry, elapsed) in results {
        compute += elapsed;
        install(entry);
    }

    BoardWarmupJobTiming {
        jobs: jobs.len(),
        compute,
        wall,
    }
}

fn compute_parallel<T: Sync, R: Send>(
    jobs: &[T],
    workers: usize,
    compute: &(impl Fn(&T) -> Option<R> + Sync),
) -> Vec<(Option<R>, Duration)> {
    let mut results: Vec<_> = jobs.iter().map(|_| (None, Duration::ZERO)).collect();
    // Each worker claims the next job and its exclusive output slot together.
    // Release the queue before computing so a slow walk holds no other job up.
    let pending = Mutex::new(jobs.iter().zip(&mut results));
    let next = || pending.lock().unwrap().next();
    let work = || {
        while let Some((job, result)) = next() {
            *result = compute_job(job, compute);
        }
    };
    std::thread::scope(|scope| {
        for _ in 1..workers {
            if let Err(error) = std::thread::Builder::new().spawn_scoped(scope, work) {
                crate::logline::say(format_args!("startup board warm-up worker spawn: {error}"));
                break;
            }
        }
        // Count the caller toward the bound and make progress even if the host
        // could not start another worker.
        work();
    });
    results
}

fn compute_job<T, R>(job: &T, compute: &impl Fn(&T) -> Option<R>) -> (Option<R>, Duration) {
    let started = Instant::now();
    let entry = catch_unwind(AssertUnwindSafe(|| compute(job))).unwrap_or_else(|_| {
        crate::logline::say("startup board warm-up job panicked");
        None
    });
    (entry, started.elapsed())
}
