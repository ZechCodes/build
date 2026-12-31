#[cfg(test)]
pub mod off_lock;
#[cfg(test)]
pub mod user_involvement;

#[cfg(test)]
pub mod device_sync;

/// A fixture for code that refuses directories writable by another user.
#[cfg(test)]
pub(crate) fn private_tempdir() -> tempfile::TempDir {
    use std::os::unix::fs::PermissionsExt;

    tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

/// Any thread still holding the app, such as a detached Device settle or a
/// helper that just answered a request, may still write to SQLite. Wait for all
/// of them before the test reopens the same store.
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
