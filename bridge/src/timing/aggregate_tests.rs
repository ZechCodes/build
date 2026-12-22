use super::*;

#[test]
fn per_verb_intervals_report_counts_sums_and_distributions() {
    let record = MethodRecord::new("tasks.list");
    for millis in [1, 2, 3, 4, 10] {
        record.record(&Spent {
            queued: Duration::from_millis(millis),
            lock_wait: Duration::from_millis(millis * 2),
            scope_wait: Some(Duration::from_millis(millis)),
            held: Duration::from_millis(millis * 3),
            handler: Duration::from_millis(millis * 5),
            handler_cpu: None,
            total: Duration::from_millis(millis * 6),
            permit_wait: None,
            pool_wait: None,
            spawn_wait: None,
        });
    }
    let stats = record.stats();
    for (phase, sum, p50, max) in [
        ("queued", 20.0, 5.0, 10.0),
        ("lock_wait", 40.0, 10.0, 20.0),
        ("scope_wait", 20.0, 5.0, 10.0),
        ("held", 60.0, 10.0, 30.0),
    ] {
        assert_eq!(stats[phase]["count"], 5, "{phase}: {stats}");
        assert_eq!(stats[phase]["sum_ms"], sum, "{phase}: {stats}");
        assert_eq!(stats[phase]["p50_ms"], p50, "{phase}: {stats}");
        assert_eq!(stats[phase]["p95_ms"], max, "{phase}: {stats}");
        assert_eq!(stats[phase]["max_ms"], max, "{phase}: {stats}");
    }
    // Existing consumers retain the same total and hold keys and meanings.
    assert_eq!(stats["served"], 5);
    assert_eq!(stats["p50_ms"], 25.0);
    assert_eq!(stats["p95_ms"], 60.0);
    assert_eq!(stats["max_ms"], 60.0);
    assert_eq!(stats["held_p99_ms"], 30.0);
    assert_eq!(stats["held_max_ms"], 30.0);
}

#[test]
fn frames_without_locks_use_recorded_zero_wait_and_hold() {
    let (clock, _) = recording_clock();
    drop(clock.frame("bridge.stats"));
    let stats = clock.stats();
    for phase in ["lock_wait", "scope_wait", "held"] {
        assert_eq!(
            stats["methods"]["bridge.stats"][phase],
            json!({
                "count": 1, "sum_ms": 0.0, "p50_ms": 0.0,
                "p95_ms": 0.0, "max_ms": 0.0,
            })
        );
    }
}

#[test]
fn every_registered_method_keeps_its_record_after_unknown_name_flood() {
    let (clock, _) = recording_clock();
    for n in 0..1_000 {
        drop(clock.queued().start(&format!("unknown.{n}")));
    }
    let registered = crate::api::v1::methods()
        .iter()
        .map(|(name, _)| *name)
        .chain(crate::api::LEGACY_METHODS.iter().copied())
        .chain(crate::api::QA_METHODS.iter().copied());
    for name in registered {
        drop(clock.frame(name));
        assert_eq!(clock.stats()["methods"][name]["served"], 1, "{name}");
    }
    let stats = clock.stats();
    assert_eq!(stats["methods"]["other"]["served"], 1_000);
    assert_eq!(
        stats["methods"].as_object().unwrap().len(),
        crate::api::v1::methods().len()
            + crate::api::LEGACY_METHODS.len()
            + crate::api::QA_METHODS.len()
            + 1
    );
}

#[test]
fn slow_frame_format_remains_unchanged() {
    let spent = Spent {
        queued: Duration::from_millis(100),
        lock_wait: Duration::from_millis(200),
        scope_wait: None,
        held: Duration::from_millis(300),
        handler: Duration::from_millis(550),
        handler_cpu: Some(Duration::from_micros(12_500)),
        total: Duration::from_millis(650),
        permit_wait: Some(Duration::from_millis(20)),
        pool_wait: Some(Duration::from_millis(30)),
        spawn_wait: None,
    };
    assert_eq!(slow_frame_line("tasks.list", &spent, 2),
        "slow frame tasks.list total=650.0ms queued=100.0ms lock_wait=200.0ms held=300.0ms handler=550.0ms handler_cpu_ms=12.500 permit_wait=20.0ms pool_wait=30.0ms waiting=2");
}

#[test]
fn scope_wait_accumulates_per_frame_apart_from_app_lock_wait() {
    let (clock, _) = recording_clock();
    let samples = clock.capture_phases();
    let timer = clock.frame("tasks.list");
    timer.record_scope_wait(Duration::from_millis(175));
    timer.record_scope_wait(Duration::from_millis(25));
    let line = slow_frame_line("tasks.list", &timer.spent(), 0);
    assert!(line.contains(" lock_wait=0.0ms"), "{line}");
    assert!(line.contains(" scope_wait=200.0ms"), "{line}");
    drop(timer);

    let stats = clock.stats();
    let method = &stats["methods"]["tasks.list"];
    assert_eq!(method["scope_wait"]["count"], 1);
    assert_eq!(method["scope_wait"]["sum_ms"], 200.0);
    assert_eq!(method["lock_wait"]["sum_ms"], 0.0);
    assert_eq!(method["lock_acquisition_wait"]["count"], 0);
    let exact = samples.snapshot();
    assert_eq!(exact["tasks.list"]["frame.scope_wait"]["sum_ms"], 200.0);
    assert_eq!(exact["tasks.list"]["frame.lock_wait"]["sum_ms"], 0.0);
}

#[test]
fn measured_zero_scope_wait_appears_in_slow_frame_lines() {
    let (clock, _) = recording_clock();
    let timer = clock.frame("tasks.list");
    timer.record_scope_wait(Duration::ZERO);
    let line = slow_frame_line("tasks.list", &timer.spent(), 0);
    assert!(line.contains(" scope_wait=0.0ms"), "{line}");
}
