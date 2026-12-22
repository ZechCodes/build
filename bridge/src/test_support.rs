#[cfg(test)]
pub mod off_lock;
#[cfg(test)]
pub mod user_involvement;

#[cfg(test)]
pub mod device_sync;

/// A detached Device settle owns the app while it may still write to SQLite.
/// Wait for it before the test reopens the same store.
#[cfg(test)]
pub(crate) fn close_state(mut state: std::sync::Arc<crate::app::AppMutex>) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while let Err(shared) = std::sync::Arc::try_unwrap(state) {
        assert!(
            std::time::Instant::now() < deadline,
            "background work still owns the closed app"
        );
        std::thread::sleep(std::time::Duration::from_millis(1));
        state = shared;
    }
}
