//! Run with cargo test --release --test app_lock_usage. The library's unit
//! tests and debug builds check reservation order before the second lock.
#![cfg(all(target_os = "linux", not(debug_assertions)))]

use build_bridge::timing::{FrameClock, ScopedMutex};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn overlapping_holds(outer_first: bool) {
    let lines = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&lines);
    let clock = FrameClock::reporting_to(Arc::new(move |line| {
        if line.starts_with("app_lock_hold=") {
            sink.lock().unwrap().push(line.to_owned());
        }
    }));
    let first = ScopedMutex::new(());
    let second = ScopedMutex::new(());
    let first_timer = clock.frame("agent.deliver");
    let second_timer = clock.frame("board.list");
    let outer = first_timer.lock(&first);
    let inner = second_timer.lock(&second);
    std::thread::sleep(Duration::from_millis(125));
    if outer_first {
        drop(outer);
        drop(inner);
    } else {
        drop(inner);
        drop(outer);
    }

    let lines = lines.lock().unwrap();
    assert_eq!(lines.len(), 2, "{lines:?}");
    for label in ["agent.deliver", "board.list"] {
        let line = lines
            .iter()
            .find(|line| line.starts_with(&format!("app_lock_hold={label}/")))
            .unwrap_or_else(|| panic!("missing {label} in {lines:?}"));
        for key in ["nvcsw=", "nivcsw=", "minflt=", "majflt="] {
            let count = line
                .split_whitespace()
                .find_map(|word| word.strip_prefix(key))
                .and_then(|value| value.parse::<u64>().ok())
                .unwrap_or_else(|| panic!("missing numeric {key} in {lines:?}"));
            if key == "nvcsw=" {
                assert!(count > 0, "the shared sleep must count in {line}");
            }
        }
    }
}

#[test]
fn dropping_the_inner_guard_first_keeps_both_samples() {
    overlapping_holds(false);
}

#[test]
fn dropping_the_outer_guard_first_keeps_both_samples() {
    overlapping_holds(true);
}
