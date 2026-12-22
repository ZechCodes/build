//! A slow frame's handler wall time and thread CPU sit side by side. CPU is
//! only a number when both samples pair inside one synchronous span; across an
//! await — even one that resumes on the same thread — it is unavailable.
use super::*;
use std::future::Future;
use std::task::{Context, Poll, Waker};

/// A frame already past the slow threshold, so its line is written on drop.
fn slow_frame(clock: &Arc<FrameClock>, method: &str) -> FrameTimer {
    let arrived = WaitTimer(Instant::now() - SLOW_FRAME - Duration::from_millis(50));
    clock
        .queued_since(Priority::Foreground, arrived)
        .start(method)
}

fn field<'a>(line: &'a str, name: &str) -> &'a str {
    let start = line
        .find(&format!(" {name}="))
        .unwrap_or_else(|| panic!("{name} missing from {line}"))
        + name.len()
        + 2;
    line[start..].split(' ').next().unwrap()
}

fn only_line(lines: &Mutex<Vec<String>>) -> String {
    let lines = lines.lock().unwrap();
    assert_eq!(lines.len(), 1, "{lines:?}");
    lines[0].clone()
}

#[test]
fn a_synchronous_frame_logs_its_handler_wall_and_thread_cpu() {
    let (clock, lines) = recording_clock();
    synchronous(|| drop(slow_frame(&clock, "board.list")));
    let line = only_line(&lines);
    assert!(field(&line, "handler").ends_with("ms"), "{line}");
    let cpu: f64 = field(&line, "handler_cpu_ms")
        .parse()
        .unwrap_or_else(|_| panic!("a paired span reports a number, zero included: {line}"));
    assert!(cpu >= 0.0, "{line}");
}

#[test]
fn a_frame_outside_any_synchronous_span_logs_cpu_unavailable() {
    let (clock, lines) = recording_clock();
    drop(slow_frame(&clock, "board.list"));
    let line = only_line(&lines);
    assert!(field(&line, "handler").ends_with("ms"), "{line}");
    assert_eq!(field(&line, "handler_cpu_ms"), "unavailable", "{line}");
}

#[test]
fn a_frame_published_on_another_worker_logs_cpu_unavailable() {
    let (clock, lines) = recording_clock();
    let timer = synchronous(|| slow_frame(&clock, "board.list"));
    std::thread::spawn(move || synchronous(|| drop(timer)))
        .join()
        .unwrap();
    assert_eq!(field(&only_line(&lines), "handler_cpu_ms"), "unavailable");
}

/// The case a thread-id check misses: the frame suspends on a oneshot, the
/// worker is free to poll other tasks meanwhile, and it resumes on the same
/// thread. Each poll is its own synchronous span, as a dispatch would be, so
/// the frame starts and ends under two distinct nonempty span ids.
#[test]
fn a_frame_that_awaits_and_resumes_on_the_same_thread_logs_cpu_unavailable() {
    let (clock, lines) = recording_clock();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let (send, receive) = tokio::sync::oneshot::channel::<()>();
    let measured = {
        let clock = Arc::clone(&clock);
        async move {
            let timer = slow_frame(&clock, "board.list");
            let started = (
                std::thread::current().id(),
                sync_span::current_span_for_test(),
            );
            receive.await.unwrap();
            let resumed = (
                std::thread::current().id(),
                sync_span::current_span_for_test(),
            );
            drop(timer);
            (started, resumed)
        }
    };
    let mut measured = std::pin::pin!(measured);
    let mut context = Context::from_waker(Waker::noop());
    let _entered = runtime.enter();
    let first = synchronous(|| measured.as_mut().poll(&mut context));
    assert!(
        first.is_pending(),
        "the frame must really suspend on the oneshot"
    );
    assert!(lines.lock().unwrap().is_empty(), "still in flight");
    send.send(()).unwrap();
    let Poll::Ready((started, resumed)) = synchronous(|| measured.as_mut().poll(&mut context))
    else {
        panic!("the oneshot was sent, so the frame resumes");
    };
    assert_eq!(started.0, resumed.0, "it resumed on the same thread");
    assert_ne!(started.1, 0);
    assert_ne!(resumed.1, 0);
    assert_ne!(started.1, resumed.1, "each poll ran in its own span");
    let line = only_line(&lines);
    assert!(
        field(&line, "handler").ends_with("ms"),
        "wall is still logged: {line}"
    );
    assert_eq!(field(&line, "handler_cpu_ms"), "unavailable", "{line}");

    // The synchronous control on that same worker keeps a real sample.
    lines.lock().unwrap().clear();
    synchronous(|| drop(slow_frame(&clock, "board.list")));
    let control = only_line(&lines);
    assert!(
        field(&control, "handler_cpu_ms").parse::<f64>().is_ok(),
        "{control}"
    );
}

/// `block_on` inside a dispatch (peer-connection calls, direct SQL reads) can
/// poll other tasks on this thread, so it ends the span for frames before it.
#[test]
fn a_frame_that_spans_a_runtime_driver_logs_cpu_unavailable() {
    let (clock, lines) = recording_clock();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    synchronous(|| {
        let spanning = slow_frame(&clock, "board.list");
        driving_runtime(|| {
            assert_eq!(
                sync_span::current_span_for_test(),
                0,
                "no span covers a driver"
            );
            runtime.block_on(async {});
        });
        drop(spanning);
    });
    assert_eq!(field(&only_line(&lines), "handler_cpu_ms"), "unavailable");

    // A frame wholly after the driver is still inside a synchronous span.
    lines.lock().unwrap().clear();
    synchronous(|| {
        driving_runtime(|| runtime.block_on(async {}));
        drop(slow_frame(&clock, "board.list"));
    });
    assert!(field(&only_line(&lines), "handler_cpu_ms")
        .parse::<f64>()
        .is_ok());
}

/// A frame that outlives a nested span still reports, once back in its own.
#[test]
fn a_nested_span_restores_the_outer_span_on_exit() {
    let (clock, lines) = recording_clock();
    synchronous(|| {
        let timer = slow_frame(&clock, "board.list");
        synchronous(|| ());
        drop(timer);
    });
    assert!(field(&only_line(&lines), "handler_cpu_ms")
        .parse::<f64>()
        .is_ok());
}

/// A driver ends every enclosing span, not just the innermost: restoring the
/// outer id after a nested span exits must not let a frame from before the
/// driver pair across work the driver polled.
#[test]
fn a_frame_spanning_a_nested_runtime_driver_logs_cpu_unavailable() {
    let (clock, lines) = recording_clock();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let drive = || driving_runtime(|| runtime.block_on(async {}));
    synchronous(|| {
        let spanning = slow_frame(&clock, "board.list");
        synchronous(drive);
        drop(spanning);
    });
    assert_eq!(field(&only_line(&lines), "handler_cpu_ms"), "unavailable");

    // A frame started after the nested driver, back in the outer span, pairs.
    lines.lock().unwrap().clear();
    synchronous(|| {
        synchronous(drive);
        drop(slow_frame(&clock, "board.list"));
    });
    assert!(field(&only_line(&lines), "handler_cpu_ms")
        .parse::<f64>()
        .is_ok());
}
