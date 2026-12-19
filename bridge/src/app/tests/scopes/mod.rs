//! Interleavings at the app gate. Nothing here relies on a scheduling delay.
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::{AppMutex, AppState};
use crate::timing::{FrameClock, LoggedAppLock};
use std::sync::{Arc, TryLockError};
use std::time::Duration;

fn fixture() -> (tempfile::TempDir, Arc<AppMutex>) {
    let root = tempfile::tempdir().unwrap();
    let app = AppState::new_unrooted(root.path(), "main", true, "unused");
    (root, Arc::new(AppMutex::new(app)))
}

fn project(id: &str) -> ScopeSet {
    ScopeSet::builder()
        .exclusive(&OwnerChain::project(id), ScopeLevel::Project)
        .build()
}

#[test]
fn all_legacy_guards_and_try_writers_conflict_with_a_borrowed_record() {
    let (_root, state) = fixture();
    let grant = state
        .scopes()
        .reserve("borrow", project("p"), None)
        .unwrap();
    assert!(matches!(state.try_lock(), Err(TryLockError::WouldBlock)));
    assert!(state.try_project_read("p").is_err());
    assert!(state.try_project_read("other").is_ok());
    std::thread::scope(|threads| {
        let raw = threads.spawn(|| drop(state.lock().unwrap()));
        state.scopes().wait_for_queue_len(1);
        let logged = threads.spawn(|| drop(LoggedAppLock::lock(&state, "test.logged")));
        state.scopes().wait_for_queue_len(2);
        let timed = threads.spawn(|| {
            let clock = FrameClock::new();
            let timer = clock.frame("agent.activity");
            drop(timer.lock(&state));
            drop(timer);
            assert_eq!(
                clock.stats()["methods"]["agent.activity"]["scope_wait"]["count"],
                1
            );
        });
        state.scopes().wait_for_queue_len(3);
        drop(grant);
        raw.join().unwrap();
        logged.join().unwrap();
        timed.join().unwrap();
    });
    assert!(state.try_lock().is_ok());
}

#[test]
fn poison_still_returns_a_reserved_guard_for_destructor_cleanup() {
    let (_root, state) = fixture();
    let writer = Arc::clone(&state);
    assert!(std::thread::spawn(move || {
        let _app = writer.lock().unwrap();
        panic!("poison app");
    })
    .join()
    .is_err());
    assert!(state.is_poisoned());
    let guard = state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    crate::app::scopes::assert_exclusive(&ScopeKey::Device);
    drop(guard);
    let Err(TryLockError::Poisoned(poison)) = state.try_lock() else {
        panic!("try_lock lost the poison");
    };
    drop(poison.into_inner());
    assert!(state.scopes().try_reserve("verify", project("p")).is_some());
}

#[test]
fn narrower_guard_on_another_worker_cannot_take_an_uncovered_record() {
    let (_root, state) = fixture();
    let set = ScopeSet::builder()
        .exclusive(
            &OwnerChain {
                record: Some(ScopeKey::Run("permitted".into())),
                ..OwnerChain::project("p")
            },
            ScopeLevel::Record,
        )
        .build();
    let grant = state.scopes().reserve("worker", set, None).unwrap();
    let worker = std::thread::spawn(move || {
        let clock = FrameClock::new();
        let timer = clock.frame("agent.activity");
        let mut app = timer.lock_reserved(&state, grant);
        crate::app::scopes::assert_exclusive(&ScopeKey::Run("permitted".into()));
        app.take_plan("different").err()
    });
    let panic = worker.join().expect_err("uncovered owner mutation");
    assert!(panic
        .downcast_ref::<String>()
        .is_some_and(|s| s.contains("missing exclusive owner scope")));
}

#[test]
fn git_lock_entry_checks_the_entered_operation() {
    let (root, state) = fixture();
    let _app = state.lock().unwrap();
    let refusal = std::panic::catch_unwind(|| {
        crate::source_sync::SyncLock::acquire(root.path(), Duration::ZERO)
    });
    assert!(refusal.is_err());
}

#[test]
fn dispatch_revalidates_the_owner_and_releases_stale_keys() {
    let (_root, state) = fixture();
    let clock = FrameClock::new();
    let timer = clock.frame("agent.activity");
    let mut owners = ["old", "new", "new"].into_iter();
    let app = state
        .reserve_dispatch(&timer, || Some(project(owners.next().unwrap())))
        .unwrap();
    crate::app::scopes::assert_exclusive(&ScopeKey::Project("new".into()));
    assert!(owners.next().is_none());
    drop(app);
    assert!(state.try_lock().is_ok());
}

#[test]
fn unstable_dispatch_stops_after_three_retries_and_releases_the_device() {
    let (_root, state) = fixture();
    let clock = FrameClock::new();
    let timer = clock.frame("agent.activity");
    let mut index = 0;
    let result = state.reserve_dispatch(&timer, || {
        index += 1;
        Some(project(&index.to_string()))
    });
    assert!(result.is_err());
    assert_eq!(index, 5);
    assert!(state.try_lock().is_ok());
}

#[test]
fn uncontended_app_guards_leave_the_lock_witness_silent() {
    let (_root, state) = fixture();
    let (signal, observed) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        crate::timing::install_test_lock_witness(signal);
        drop(state.lock().unwrap());
        drop(state.lock().unwrap());
    })
    .join()
    .unwrap();
    assert!(matches!(
        observed.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Disconnected)
    ));
}

#[test]
fn worker_handoff_can_unlock_state_without_releasing_the_record_or_charging_wait_twice() {
    use crate::app::scopes::{ActiveReservation, Reservation};
    let (_root, state) = fixture();
    let clock = FrameClock::new();
    let timer = clock.frame("agent.activity");
    let grant = state
        .scopes()
        .reserve("handoff", project("p"), None)
        .unwrap();
    let guard = timer.lock_reserved(&state, grant);
    let mut grant = Reservation::from(guard);
    assert_eq!(grant.take_frame_wait(), None);
    assert!(state.try_project_read("p").is_err());
    assert!(state.try_project_read("sibling").is_ok());
    let grant = std::thread::spawn(move || {
        let active = ActiveReservation::enter(grant);
        crate::app::scopes::assert_exclusive(&ScopeKey::Project("p".into()));
        active.leave()
    })
    .join()
    .unwrap();
    drop(timer.lock_reserved(&state, grant));
    assert!(state.try_lock().is_ok());
}

#[test]
fn dispatch_rechecks_mode_even_when_the_keys_are_unchanged() {
    use crate::app::scopes::{Reservation, ScopeMode};
    let (_root, state) = fixture();
    let clock = FrameClock::new();
    let timer = clock.frame("agent.activity");
    let shared = ScopeSet::builder()
        .shared(&OwnerChain::project("p"), ScopeLevel::Project)
        .build();
    let mut claims = [shared, project("p"), project("p")].into_iter();
    let guard = state.reserve_dispatch(&timer, || claims.next()).unwrap();
    let grant = Reservation::from(guard);
    assert!(grant.covers(&ScopeKey::Project("p".into()), ScopeMode::Exclusive));
    assert!(!grant.covers(&ScopeKey::Device, ScopeMode::Exclusive));
    assert!(claims.next().is_none());
}

#[test]
fn an_unresolved_record_in_a_hook_requires_device() {
    use crate::app::scopes::{Reservation, ScopeMode};
    let (_root, state) = fixture();
    let clock = FrameClock::new();
    let timer = clock.frame("agent.activity");
    let record = OwnerChain {
        record: Some(ScopeKey::Plan("missing".into())),
        ..OwnerChain::project("p")
    };
    let guard = state
        .reserve_dispatch(&timer, || {
            Some(
                ScopeSet::builder()
                    .exclusive(&record, ScopeLevel::Record)
                    .build(),
            )
        })
        .unwrap();
    let grant = Reservation::from(guard);
    assert!(grant.covers(&ScopeKey::Device, ScopeMode::Exclusive));
}
