//! Internal frames are named by code constants, so they keep their own name in
//! slow lines and stats. Wire methods come from clients: an unregistered one
//! still collapses into the single overflow record.
use super::*;

fn slow(queued: QueuedFrame) -> QueuedFrame {
    let mut queued = queued;
    queued.since = Instant::now() - SLOW_FRAME - Duration::from_millis(50);
    queued
}

#[test]
fn an_unregistered_internal_frame_keeps_its_name_in_the_slow_line_and_stats() {
    let (clock, lines) = recording_clock();
    drop(slow(clock.queued()).start_internal("tasks.custody.scan"));
    let lines = lines.lock().unwrap();
    assert!(
        lines[0].starts_with("slow frame tasks.custody.scan "),
        "{lines:?}"
    );
    assert_eq!(clock.stats()["methods"]["tasks.custody.scan"]["served"], 1);
    assert!(clock.stats()["methods"].get(OVERFLOW_METHOD).is_none());
}

#[test]
fn the_frame_shorthand_is_an_internal_start() {
    let (clock, _) = recording_clock();
    let timer = clock.frame("tasks.waiting_on.reconcile");
    assert_eq!(timer.family(), "tasks.waiting_on.reconcile");
}

#[test]
fn an_unregistered_wire_method_is_still_reported_as_overflow() {
    let (clock, lines) = recording_clock();
    drop(slow(clock.queued()).start("client.invented"));
    assert!(lines.lock().unwrap()[0].starts_with(&format!("slow frame {OVERFLOW_METHOD} ")));
}

#[test]
fn a_registered_wire_method_keeps_its_name() {
    let (clock, _) = recording_clock();
    assert_eq!(clock.queued().start("board.list").family(), "board.list");
}
