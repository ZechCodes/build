use super::*;
use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
use std::sync::{mpsc, Condvar, Mutex};
use std::time::Duration;

const WAIT_FOR_JOB: Duration = Duration::from_secs(5);

#[test]
fn compute_overlaps_up_to_the_worker_bound() {
    const WORKERS: usize = MAX_STARTUP_WARMUP_WORKERS;
    let jobs: Vec<_> = (0..12).collect();
    let active = AtomicUsize::new(0);
    let threads = Mutex::new(HashSet::new());
    let peak = AtomicUsize::new(0);
    let (started, incoming) = mpsc::channel();
    let (released, release) = (Mutex::new(false), Condvar::new());

    let overlapping = std::thread::scope(|scope| {
        scope.spawn(|| {
            run_group(
                &jobs,
                WORKERS,
                |job| {
                    threads.lock().unwrap().insert(std::thread::current().id());
                    let simultaneous = active.fetch_add(1, SeqCst) + 1;
                    peak.fetch_max(simultaneous, SeqCst);
                    started.send(()).unwrap();
                    drop(
                        release
                            .wait_while(released.lock().unwrap(), |open| !*open)
                            .unwrap(),
                    );
                    active.fetch_sub(1, SeqCst);
                    Some(*job)
                },
                |_| {},
            );
        });
        let overlapping = (0..WORKERS)
            .take_while(|_| incoming.recv_timeout(WAIT_FOR_JOB).is_ok())
            .count();
        *released.lock().unwrap() = true;
        release.notify_all();
        overlapping
    });
    assert_eq!(overlapping, WORKERS, "jobs must overlap");
    assert_eq!(threads.into_inner().unwrap().len(), WORKERS);
    assert_eq!(
        peak.load(SeqCst),
        WORKERS,
        "jobs must stay within the bound"
    );
}

#[test]
fn installs_in_capture_order_on_the_calling_thread() {
    let startup_thread = std::thread::current().id();
    let (third_started, start_third) = (Mutex::new(false), Condvar::new());
    let mut installed = Vec::new();
    run_group(
        &[0, 1, 2],
        2,
        |job| {
            if *job == 0 {
                // With only two workers and job 0 held here, job 2 can start
                // only after a worker has stored the result for job 1.
                let (started, _) = start_third
                    .wait_timeout_while(third_started.lock().unwrap(), WAIT_FOR_JOB, |started| {
                        !*started
                    })
                    .unwrap();
                assert!(*started, "the later job must finish computing first");
            }
            if *job == 2 {
                *third_started.lock().unwrap() = true;
                start_third.notify_one();
            }
            Some(*job)
        },
        |result| {
            assert_eq!(std::thread::current().id(), startup_thread);
            installed.extend(result);
        },
    );
    assert_eq!(installed, [0, 1, 2]);
}

#[test]
fn failed_and_panicked_jobs_leave_other_results_available() {
    let mut installed = Vec::new();
    let timing = run_group(
        &[0, 1, 2, 3, 4],
        2,
        |job| match job {
            1 => None,
            2 => panic!("injected startup compute panic"),
            _ => Some(*job),
        },
        |result| installed.push(result),
    );
    assert_eq!(installed, [Some(0), None, None, Some(3), Some(4)]);
    assert_eq!(timing.jobs, 5);
}
