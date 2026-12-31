use super::*;

#[test]
fn linux_status_reports_byte_counts_and_omits_invalid_fields() {
    let mut line = String::from("bridge_memory");
    append_linux_status(
        &mut line,
        "Name:\tthis must stay private\nVmRSS:\t1900 kB\nRssAnon:\t1700 kB\n\
         RssFile:\t200 kB\nVmSwap:\t80 kB\nThreads:\t465\n",
    );
    assert_eq!(
        line,
        "bridge_memory rss_bytes=1945600 anon_rss_bytes=1740800 swap_bytes=81920 threads=465"
    );

    let mut line = String::new();
    append_linux_status(
        &mut line,
        "RssAnon:\t18446744073709551615 kB\nVmSwap:\t0 kB\nVmRSS:\tbad kB\n",
    );
    assert_eq!(line, " swap_bytes=0");
}

#[test]
fn allocator_sampling_is_dev_only_and_starts_at_the_first_ten_minute_tick() {
    for tick in 1..=18 {
        assert!(!takes_allocator_sample(Channel::Prod, tick));
        assert_eq!(
            takes_allocator_sample(Channel::Dev, tick),
            matches!(tick, 1 | 6 | 12 | 18)
        );
    }
}

#[test]
fn count_sampling_skips_a_busy_app_and_keeps_published_counts() {
    let tmp = tempfile::tempdir().unwrap();
    let state = AppState::new(
        tmp.path(),
        tmp.path().join("worktrees"),
        "main",
        true,
        "test.sock",
    );
    let app = AppMutex::new(state);
    let ready = sample_line(&app, None, false);
    assert!(ready.contains(" app_counts_available=1"));
    assert!(ready.contains(" runs=0"));

    let busy = std::thread::scope(|scope| {
        let guard = app.lock().unwrap();
        let (done, result) = mpsc::channel();
        let app = &app;
        scope.spawn(move || {
            let _ = done.send(sample_line(app, None, false));
        });
        let sampled = result.recv_timeout(Duration::from_secs(5));
        drop(guard);
        sampled.expect("a busy app must not stall sampling")
    });
    assert!(busy.contains(" app_counts_available=0"));
    assert!(busy.contains(" published_history_items=0"));
    assert!(!busy.contains(" runs="));
    assert!(!busy.contains(" allocator_"));
    let mut fields = busy.split_whitespace();
    let stamp = fields.next().expect("sample timestamp");
    let stamp = time::OffsetDateTime::parse(stamp, &time::format_description::well_known::Rfc3339)
        .expect("RFC3339 sample timestamp");
    assert_eq!(stamp.offset(), time::UtcOffset::UTC);
    assert_eq!(fields.next(), Some("bridge_memory"));
    assert!(fields.all(|field| field.split_once('=').unwrap().1.parse::<u64>().is_ok()));
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn gnu_allocator_sample_reports_only_numeric_totals_and_its_duration() {
    let mut line = String::new();
    append_allocator(&mut line);
    let keys: Vec<_> = line
        .split_whitespace()
        .map(|field| {
            let (key, count) = field.split_once('=').unwrap();
            assert!(count.parse::<u64>().is_ok());
            key
        })
        .collect();
    assert_eq!(
        keys,
        [
            "allocator_arena_in_use_bytes",
            "allocator_arena_free_bytes",
            "allocator_mmap_bytes",
            "allocator_sample_us",
        ]
    );
}
