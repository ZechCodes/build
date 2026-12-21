//! The shared harness for paths that must not join the scope table's queue.
//!
//! The table is strict FIFO: once a legacy whole-device writer is queued
//! behind a narrow holder, every later reservation waits for that writer.
//! A path that reads only published leaves keeps answering in that window.
use super::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::AppMutex;
use std::sync::{mpsc, Arc};
use std::time::Duration;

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
pub(in crate::app) fn with_device_waiter_behind_narrow<T: Send + 'static>(
    state: &Arc<AppMutex>,
    path: impl FnOnce() -> T + Send + 'static,
) -> T {
    let held = state
        .scopes()
        .try_reserve("legacy-waiter.hold", narrow_hold())
        .expect("the narrow hold is free");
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
