//! The shared harness for paths that must not join the scope table's queue.
//!
//! The table is strict FIFO: once a legacy whole-device writer is queued
//! behind a narrow holder, every later reservation waits for that writer.
//! A path that reads only published leaves keeps answering in that window.
use super::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::AppMutex;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const PATH_TIMEOUT: Duration = Duration::from_secs(5);

/// A narrow holder that no terminal or RPC fixture contends with.
fn narrow_hold() -> ScopeSet {
    ScopeSet::builder()
        .exclusive(
            &OwnerChain::project("legacy-waiter-hold"),
            ScopeLevel::Project,
        )
        .build()
}

/// Run `path` on its own thread while a `state.lock()` waiter is queued
/// behind a narrow Project hold, and require it to return within five
/// seconds. The waiter must still be granted once the hold is released.
///
/// The hold itself waits its turn: the change bus's first flush probes the
/// whole device just after startup, so a fresh fixture is not idle yet.
pub(in crate::app) fn with_device_waiter_behind_narrow<T: Send + 'static>(
    state: &Arc<AppMutex>,
    path: impl FnOnce() -> T + Send + 'static,
) -> T {
    let held = state
        .scopes()
        .reserve(
            "legacy-waiter.hold",
            narrow_hold(),
            Some(Instant::now() + PATH_TIMEOUT),
        )
        .expect("the narrow hold is granted once brief device holds end");
    let (granted, waiter_granted) = mpsc::channel();
    let waiting = Arc::clone(state);
    let waiter = std::thread::spawn(move || {
        let guard = waiting.lock().unwrap_or_else(|error| error.into_inner());
        drop(guard);
        let _ = granted.send(());
    });
    state.scopes().wait_for_queue_len(1);

    let (answered, answer) = mpsc::channel();
    let runner = std::thread::spawn(move || {
        let _ = answered.send(path());
    });
    let outcome = answer.recv_timeout(PATH_TIMEOUT);
    drop(held);
    waiter_granted
        .recv_timeout(PATH_TIMEOUT)
        .expect("the queued device waiter is granted once the hold is released");
    waiter.join().expect("the device waiter ends");
    let Ok(value) = outcome else {
        // Let the blocked path finish so the test does not leak a thread
        // still holding the app, then report the queueing.
        let _ = answer.recv_timeout(PATH_TIMEOUT);
        let _ = runner.join();
        panic!("the path queued behind the legacy device waiter");
    };
    runner.join().expect("the path thread ends");
    value
}

#[test]
fn the_narrow_hold_waits_out_a_brief_device_guard() {
    let home = tempfile::tempdir().unwrap();
    let state = crate::app::AppState::new_unrooted(home.path(), "main", true, "unused").shared();
    let (locked, device_locked) = mpsc::channel();
    let holding = Arc::clone(&state);
    let holder = std::thread::spawn(move || {
        let guard = holding.lock().unwrap();
        locked.send(()).unwrap();
        holding.scopes().wait_for_queue_len(1);
        drop(guard);
    });
    device_locked.recv().unwrap();

    assert_eq!(with_device_waiter_behind_narrow(&state, || 7), 7);
    holder
        .join()
        .expect("the narrow hold queued behind the guard");
}
