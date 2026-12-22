use super::*;
use crate::app::AppMutex;
use std::sync::mpsc;

pub(in crate::app::tests::mcp_task_reads) const READ_BUDGET: Duration = Duration::from_millis(100);
// Report the held read's deadline before the socket worker times out.
pub(super) const DEFAULT_READ_BUDGET: Duration =
    WATCHDOG.saturating_sub(Duration::from_millis(500));

pub(super) fn read_budget() -> Duration {
    if std::env::var("BUILD_TEST_MCP_READ_TIMING").as_deref() == Ok("1") {
        READ_BUDGET
    } else {
        DEFAULT_READ_BUDGET
    }
}

/// Own the holder before waiting for readiness, so unwinding always releases it.
struct HeldApp {
    release: Option<mpsc::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl HeldApp {
    fn new(state: Arc<AppMutex>) -> Self {
        let (ready, waiting) = mpsc::sync_channel(1);
        let (release, released) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            let _guard = state.lock().unwrap();
            let _ = ready.send(());
            let _ = released.recv();
        });
        let held = Self {
            release: Some(release),
            thread: Some(thread),
        };
        waiting
            .recv_timeout(WATCHDOG)
            .expect("the dedicated holder never acquired AppState");
        held
    }
}

impl Drop for HeldApp {
    fn drop(&mut self) {
        self.release.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub(in crate::app::tests::mcp_task_reads) struct Request {
    pub(super) frame: Value,
    pub(super) expected: Value,
    label: String,
}

impl Request {
    pub(in crate::app::tests::mcp_task_reads) fn new(frame: Value, expected: Value) -> Self {
        Self {
            label: frame["request"]["action"].as_str().unwrap().into(),
            frame,
            expected,
        }
    }
}

struct Measured {
    request: Request,
    reading: tokio::task::JoinHandle<Value>,
    replied: bool,
    elapsed: Duration,
}

pub(super) struct Reading {
    task: tokio::task::JoinHandle<Value>,
    replied: mpsc::Receiver<()>,
}

fn start_read(fixture: &Fixture, frame: Value) -> Reading {
    let (reply, replied) = mpsc::channel();
    let state = fixture.state.clone();
    let plane = fixture.plane.clone();
    let task = tokio::spawn(async move {
        let answer = socket_reply(state, plane, frame).await;
        let _ = reply.send(());
        answer
    });
    Reading { task, replied }
}

pub(super) async fn group(
    fixture: &Fixture,
    requests: Vec<Request>,
    release_capacity: impl FnOnce(),
) {
    group_with_budget(fixture, requests, release_capacity, read_budget()).await;
}

pub(super) async fn group_with_budget(
    fixture: &Fixture,
    requests: Vec<Request>,
    release_capacity: impl FnOnce(),
    budget: Duration,
) {
    let turns = fixture.held_turns().await;
    let turn_count = turns.len();
    let holder = HeldApp::new(fixture.state.clone());
    let mut measured = Vec::new();
    for request in requests {
        let frame = request.frame.clone();
        let started = std::time::Instant::now();
        let Reading { task, replied } = start_read(fixture, frame);
        // Keep the test driver's wall-clock wait independent of the runtime
        // workers, which can be parked on a held lock if a read regresses.
        let replied = replied.recv_timeout(budget).is_ok();
        measured.push(Measured {
            request,
            reading: task,
            replied,
            elapsed: started.elapsed(),
        });
        // Release the guards before starting another read if a server may
        // still be blocking a runtime worker on one of the held locks.
        if !replied {
            break;
        }
    }
    // A classifier regression may also wait on writer turns or SQL capacity.
    // Release every test-owned blocker before joining and asserting anything.
    drop(holder);
    drop(turns);
    release_capacity();
    let mut answers = Vec::new();
    for row in measured {
        let timely = row.replied && row.elapsed <= budget;
        let answer = tokio::time::timeout(WATCHDOG, row.reading)
            .await
            .map_err(|error| error.to_string())
            .and_then(|answer| answer.map_err(|error| error.to_string()));
        answers.push((row.request, answer, timely, row.elapsed));
    }
    let late = answers
        .iter()
        .filter(|(_, _, timely, _)| !timely)
        .map(|(request, _, _, elapsed)| (request.label.as_str(), *elapsed))
        .collect::<Vec<_>>();
    assert_eq!(turn_count, 2);
    assert!(
        late.is_empty(),
        "MCP reads did not reply within {budget:?} while AppState and both writer turns were held: {late:?}"
    );
    for (request, answer, _, _) in &answers {
        assert_eq!(
            without_now(answer.as_ref().expect("socket worker failed").clone()),
            without_now(request.expected.clone()),
            "{} wire parity",
            request.label
        );
    }
}

/// Start the complete fast-read wave before joining any response. Each task
/// owns its own deadline; slow replies cannot borrow a later task's budget.
pub(in crate::app::tests::mcp_task_reads) async fn concurrent_group(
    fixture: &Fixture,
    requests: Vec<Request>,
    release_capacity: impl FnOnce(),
    budget: Option<Duration>,
) {
    let turns = fixture.held_turns().await;
    let holder = HeldApp::new(fixture.state.clone());
    let start = Arc::new(tokio::sync::Barrier::new(requests.len() + 1));
    let mut readings = Vec::new();
    for request in requests {
        let state = fixture.state.clone();
        let plane = fixture.plane.clone();
        let start = start.clone();
        readings.push(tokio::spawn(async move {
            start.wait().await;
            let started = std::time::Instant::now();
            let answer = tokio::time::timeout(
                budget.unwrap_or(WATCHDOG),
                socket_reply(state, plane, request.frame.clone()),
            )
            .await;
            (request, answer, started.elapsed())
        }));
    }
    start.wait().await;
    let mut outcomes = Vec::new();
    for reading in readings {
        outcomes.push(reading.await);
    }
    // Release all test blockers before asserting, even if a deadline failed.
    drop(holder);
    drop(turns);
    release_capacity();
    for outcome in outcomes {
        let (request, answer, elapsed) = outcome.expect("fast-read task panicked");
        if let Some(budget) = budget {
            println!(
                "MCP_SQL_ISOLATION {} {:.3}ms",
                request.label,
                elapsed.as_secs_f64() * 1000.0
            );
            assert!(
                elapsed <= budget,
                "{} took {elapsed:?} while slow SQL types were pinned",
                request.label
            );
        }
        let answer = answer.expect("fast read did not return before held readers were released");
        assert_eq!(
            without_now(answer),
            without_now(request.expected),
            "{}",
            request.label
        );
    }
}

/// Test setup can install independent handles before the immutable service is
/// captured. No request is allowed to discover those handles through AppState.
pub(in crate::app::tests::mcp_task_reads) fn recapture_plane(fixture: &mut Fixture) {
    fixture.plane = ControlPlane::new(&fixture.state.lock().unwrap());
}

pub(super) async fn pause(fixture: &mut Fixture, frame: Value) -> (OffLockGateHandle, Reading) {
    let (gate, held) = OffLockGate::new();
    fixture.state.lock().unwrap().off_lock_gate = Some(gate);
    recapture_plane(fixture);
    let reading = start_read(fixture, frame);
    let reached = tokio::time::timeout(WATCHDOG, async {
        while !held.has_pending_arrival() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await;
    fixture.state.lock().unwrap().off_lock_gate = None;
    if reached.is_err() {
        held.release();
        let _ = reading.task.await;
        panic!("read never reached independently admitted query work");
    }
    (held, reading)
}

pub(super) async fn finish(
    fixture: &Fixture,
    gate: OffLockGateHandle,
    reading: Reading,
    expected: Value,
) {
    let turns = fixture.held_turns().await;
    let holder = HeldApp::new(fixture.state.clone());
    let budget = read_budget();
    let started = std::time::Instant::now();
    gate.release();
    let replied = reading.replied.recv_timeout(budget).is_ok();
    let elapsed = started.elapsed();
    drop(holder);
    drop(turns);
    let answer = tokio::time::timeout(WATCHDOG, reading.task).await;
    assert!(
        replied && elapsed <= budget,
        "MCP final validation did not reply within {budget:?} while AppState and both writer turns were held: {elapsed:?}"
    );
    assert_eq!(
        answer
            .expect("final validation remained blocked after release")
            .unwrap(),
        expected
    );
}
