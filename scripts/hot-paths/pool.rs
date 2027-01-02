#[tokio::test]
#[ignore]
async fn profile_pool() {
    use std::time::{Duration, Instant};
    let dir = tempfile::tempdir().unwrap();
    let store = super::Store::new(dir.path()).unwrap();
    let pool = store.read_pool();
    let app = crate::app::AppState::new_unrooted(dir.path(), "main", true, "unused").shared();
    for _ in 0..120 {
        let mut held = Vec::new();
        for _ in 0..READ_CONNECTIONS {
            held.push(pool.acquire().await);
        }
        assert!(pool.try_acquire().is_none());
        pool.inner.overflow.lock().unwrap().clear();
        for cold in [true, false] {
            let guard = app.lock().unwrap();
            let t = Instant::now();
            let mut reader = pool.acquire_for_sync_read().unwrap();
            let open = t.elapsed();
            reader
                .read(|tx| {
                    tx.connection()
                        .query_row("SELECT count(*) FROM attention", [], |r| r.get::<_, i64>(0))
                        .unwrap()
                })
                .unwrap();
            drop(reader);
            let total = t.elapsed();
            drop(guard);
            let t = Instant::now();
            drop(store.writer_for_test());
            println!(
                "HP pool {} {} {} {}",
                cold,
                open.as_nanos(),
                total.as_nanos(),
                t.elapsed().as_nanos()
            );
        }
        let t = Instant::now();
        let mut ninth = Box::pin(pool.acquire());
        assert!(futures_util::poll!(&mut ninth).is_pending());
        std::thread::sleep(Duration::from_millis(10));
        let release = Instant::now();
        drop(held.pop());
        drop(ninth.await);
        println!(
            "HP ninth {} {}",
            t.elapsed().as_nanos(),
            release.elapsed().as_nanos()
        );
    }
}
