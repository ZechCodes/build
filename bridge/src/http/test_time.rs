use std::{future::Future, time::Duration};

pub(super) const WALL_CLOCK_TEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Run a paused Tokio test that waits for real I/O or blocking workers.
pub(super) async fn with_manual_time(test: impl Future<Output = ()>) {
    // A pending blocking task inhibits automatic clock advances while the
    // test waits. The wall-clock deadline gives a stuck fixture a bounded failure.
    let (finished, completion) = std::sync::mpsc::channel();
    let mut watchdog =
        tokio::task::spawn_blocking(move || completion.recv_timeout(WALL_CLOCK_TEST_TIMEOUT));
    tokio::select! {
        () = test => {}
        _ = &mut watchdog => panic!("HTTP fixture timed out waiting for I/O or a test signal"),
    }
    finished.send(()).unwrap();
    watchdog.await.unwrap().unwrap();
}
