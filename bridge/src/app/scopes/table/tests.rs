use super::*;
use crate::app::scopes::{OwnerChain, ScopeLevel};
use std::sync::mpsc::{self, Receiver};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const TEST_TIMEOUT: Duration = Duration::from_secs(5);

fn project(id: &str) -> ScopeSet {
    ScopeSet::builder()
        .exclusive(&OwnerChain::project(id), ScopeLevel::Project)
        .build()
}

fn spawn_waiter(
    table: &ScopeTable,
    family: &'static str,
    set: ScopeSet,
) -> (Receiver<Reservation>, JoinHandle<()>) {
    let table = table.clone();
    let (result, granted) = mpsc::channel();
    let worker = thread::spawn(move || {
        let deadline = Instant::now() + TEST_TIMEOUT;
        result
            .send(table.reserve(family, set, Some(deadline)).unwrap())
            .unwrap();
    });
    (granted, worker)
}

#[test]
fn unrelated_projects_overlap_and_shared_ancestors_are_covered() {
    let table = ScopeTable::default();
    let first = table.try_reserve("first", project("first")).unwrap();
    assert!(first.covers(&ScopeKey::Device, ScopeMode::Shared));
    assert!(!first.covers(&ScopeKey::Device, ScopeMode::Exclusive));
    assert!(first.covers(&ScopeKey::Project("first".into()), ScopeMode::Exclusive));
    assert!(!first.covers(&ScopeKey::Project("second".into()), ScopeMode::Shared));
    assert!(table.try_reserve("second", project("second")).is_some());
    assert!(ScopeTable::default()
        .try_reserve("other_device", project("first"))
        .is_some());
    assert!(table
        .try_reserve("legacy", ScopeSet::legacy_exclusive())
        .is_none());
}

#[test]
fn blocked_multi_key_request_holds_nothing_and_orders_conflicting_waiters() {
    let table = ScopeTable::default();
    let held = table.try_reserve("held", project("p")).unwrap();
    let pair = ScopeSet::builder()
        .exclusive(&OwnerChain::project("p"), ScopeLevel::Project)
        .exclusive(&OwnerChain::project("q"), ScopeLevel::Project)
        .build();
    let (first, first_worker) = spawn_waiter(&table, "first", pair);
    table.wait_for_queue_len(1);

    {
        let state = table.inner.state.lock().unwrap();
        assert_eq!(state.held.len(), 2);
        assert!(!state.held.contains_key(&ScopeKey::Project("q".into())));
    }
    assert!(table.try_reserve("skip", project("q")).is_none());
    let (second, second_worker) = spawn_waiter(&table, "second", project("q"));
    table.wait_for_queue_len(2);
    assert!(table.try_reserve("unrelated", project("r")).is_some());

    drop(held);
    let first = first.recv_timeout(TEST_TIMEOUT).unwrap();
    assert_eq!(first.family(), "first");
    assert!(first.waited() > Duration::ZERO);
    assert!(first
        .set()
        .covers(&ScopeKey::Project("q".into()), ScopeMode::Exclusive));
    assert!(matches!(second.try_recv(), Err(mpsc::TryRecvError::Empty)));
    drop(first);
    drop(second.recv_timeout(TEST_TIMEOUT).unwrap());
    first_worker.join().unwrap();
    second_worker.join().unwrap();
}

#[test]
fn queued_device_writer_blocks_new_shared_ancestor_readers() {
    let table = ScopeTable::default();
    let held = table.try_reserve("held", project("p")).unwrap();
    let (writer, writer_thread) = spawn_waiter(&table, "legacy", ScopeSet::legacy_exclusive());
    table.wait_for_queue_len(1);
    assert!(table.try_reserve("new", project("unrelated")).is_none());
    drop(held);
    let writer = writer.recv_timeout(TEST_TIMEOUT).unwrap();
    assert!(table.try_reserve("new", project("unrelated")).is_none());
    drop(writer);
    assert!(table.try_reserve("new", project("unrelated")).is_some());
    writer_thread.join().unwrap();
}

#[test]
fn deadline_applies_before_grant_and_leaves_queue_available() {
    let table = ScopeTable::default();
    let deadline = Instant::now();
    assert!(table.reserve("late", project("p"), Some(deadline)).is_err());

    let held = table.try_reserve("held", project("p")).unwrap();
    let (signal, queued) = mpsc::channel();
    let (result, expired) = mpsc::channel();
    let blocked = table.clone();
    let waiter = thread::spawn(move || {
        crate::timing::install_test_lock_witness(signal);
        let deadline = Instant::now() + Duration::from_millis(20);
        let outcome = blocked.reserve("blocked", project("p"), Some(deadline));
        result.send((outcome, Instant::now(), deadline)).unwrap();
    });
    // The witness fires at insertion, even if this thread misses the entire wait.
    queued.recv_timeout(TEST_TIMEOUT).unwrap();
    let (outcome, returned, deadline) = expired.recv_timeout(TEST_TIMEOUT).unwrap();
    assert!(matches!(outcome, Err(ScopeWaitExpired)));
    assert!(returned >= deadline, "a blocked reservation expired early");
    waiter.join().unwrap();
    assert!(table.inner.state.lock().unwrap().queue.is_empty());
    drop(held);
    assert!(table.try_reserve("next", project("p")).is_some());
}

#[test]
fn recompute_releases_the_old_set_before_waiting_for_the_new_set() {
    let table = ScopeTable::default();
    let old = table.try_reserve("recompute", project("p")).unwrap();
    let blocker = table.try_reserve("blocker", project("q")).unwrap();
    let (result, recomputed) = mpsc::channel();
    let target = table.clone();
    let worker = thread::spawn(move || {
        let deadline = Instant::now() + TEST_TIMEOUT;
        let reservation = old
            .recompute(&target, project("q"), Some(deadline))
            .unwrap();
        result.send(reservation).unwrap();
    });
    table.wait_for_queue_len(1);
    assert!(table.try_reserve("old_scope", project("p")).is_some());
    drop(blocker);

    let reservation = recomputed.recv_timeout(TEST_TIMEOUT).unwrap();
    assert_eq!(reservation.family(), "recompute");
    assert!(reservation.covers(&ScopeKey::Project("q".into()), ScopeMode::Exclusive));
    let result = reservation.recompute(&table, project("r"), Some(Instant::now()));
    assert!(result.is_err());
    assert!(table.try_reserve("released", project("q")).is_some());
    worker.join().unwrap();
}

#[test]
fn unwind_releases_reservation_and_wakes_a_waiter() {
    let table = ScopeTable::default();
    let held = table.try_reserve("held", project("p")).unwrap();
    let (next, worker) = spawn_waiter(&table, "next", project("p"));
    table.wait_for_queue_len(1);

    assert!(std::panic::catch_unwind(move || {
        let _held = held;
        panic!("simulated operation failure");
    })
    .is_err());
    drop(next.recv_timeout(TEST_TIMEOUT).unwrap());
    worker.join().unwrap();
}

#[test]
fn malformed_sets_panic_before_taking_the_table_lock() {
    let table = ScopeTable::default();
    let duplicate = ScopeSet(vec![
        (ScopeKey::Device, ScopeMode::Shared),
        (ScopeKey::Device, ScopeMode::Exclusive),
    ]);
    let reversed = ScopeSet(vec![
        (ScopeKey::Project("p".into()), ScopeMode::Exclusive),
        (ScopeKey::Device, ScopeMode::Shared),
    ]);
    for malformed in [ScopeSet(vec![]), duplicate, reversed] {
        let checked = table.clone();
        assert!(std::panic::catch_unwind(move || checked.try_reserve("bad", malformed)).is_err());
    }
    assert!(table.try_reserve("valid", project("p")).is_some());
}

#[test]
fn cached_device_grants_still_queue_as_distinct_requests() {
    let table = ScopeTable::default();
    let held = table.legacy("held");
    let (granted, next) = mpsc::channel();
    let worker = |name| {
        let table = table.clone();
        let granted = granted.clone();
        thread::spawn(move || granted.send(table.legacy(name)).unwrap())
    };
    let first = worker("first");
    table.wait_for_queue_len(1);
    let second = worker("second");
    table.wait_for_queue_len(2);
    drop(held);
    assert_eq!(next.recv_timeout(TEST_TIMEOUT).unwrap().family(), "first");
    assert_eq!(next.recv_timeout(TEST_TIMEOUT).unwrap().family(), "second");
    first.join().unwrap();
    second.join().unwrap();
}

#[test]
fn immediate_probes_never_queue_behind_admission_bookkeeping() {
    let table = ScopeTable::default();
    let metadata = table.inner.state.lock().unwrap();
    let (sent, received) = mpsc::channel();
    thread::scope(|scope| {
        scope.spawn(|| {
            sent.send(table.try_reserve("probe", project("p")).is_none())
                .unwrap();
        });
        let result = received.recv_timeout(Duration::from_secs(1));
        drop(metadata);
        assert_eq!(result, Ok(true));
    });
}

#[test]
fn lock_witness_observes_admission_while_the_app_mutex_is_free() {
    let table = ScopeTable::default();
    let held = table.try_reserve("borrow", project("p")).unwrap();
    let (signal, observed) = mpsc::channel();
    thread::scope(|workers| {
        let table = table.clone();
        workers.spawn(move || {
            crate::timing::install_test_lock_witness(signal);
            drop(table.legacy("writer"));
        });
        let result = observed.recv_timeout(TEST_TIMEOUT);
        drop(held);
        assert_eq!(result, Ok(()));
    });
}
