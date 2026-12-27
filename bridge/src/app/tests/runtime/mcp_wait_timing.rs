use super::*;
use crate::app::AppMutex;
use crate::timing::{recording_clock, SLOW_FRAME};
use std::sync::Mutex;

const WAIT: Duration = Duration::from_millis(250);
const WATCHDOG: Duration = Duration::from_secs(5);

type Lines = Arc<Mutex<Vec<String>>>;

fn fixture() -> (tempfile::TempDir, Arc<AppMutex>, Arc<ControlPlane>, Lines) {
    let dir = tempfile::tempdir().unwrap();
    let (clock, lines) = recording_clock();
    let mut app = AppState::new_unrooted(dir.path(), "main", true, "unused");
    app.frame_clock = Arc::clone(&clock);
    let plane = ControlPlane::new(&app);
    (dir, app.shared(), plane, lines)
}

fn duration(line: &str, field: &str) -> f64 {
    line.split_whitespace()
        .find_map(|part| part.strip_prefix(field))
        .and_then(|value| value.strip_suffix("ms"))
        .and_then(|value| value.parse().ok())
        .unwrap_or_else(|| panic!("missing {field} in {line}"))
}

fn measured_wait_for(lines: &Lines, method: &str, field: &str) {
    let lines = lines.lock().unwrap();
    assert_eq!(lines.len(), 1, "one completed slow frame: {lines:?}");
    let line = &lines[0];
    assert!(line.starts_with(&format!("slow frame {method} ")), "{line}");
    assert!(
        duration(line, field) >= SLOW_FRAME.as_secs_f64() * 1000.0,
        "the coordinated wait is charged to {field}: {line}"
    );
}

#[tokio::test]
async fn mcp_control_stats_use_bounded_families() {
    let (_dir, state, plane, _lines) = fixture();
    let cases = [
        (
            json!({"request": {"action": "list_harnesses"}}),
            "mcp.control.read",
        ),
        (
            json!({"request": {"action": "set_topic", "topic": "private value"}}),
            "mcp.control.conversation",
        ),
        (
            json!({"request": {"action": "tracker_close_task", "task_id": "task-1"}}),
            "mcp.control.task",
        ),
        (
            json!({"request": {"action": "list_harnesses"}, "report": {
                "status": "completed", "summary": "private value"
            }}),
            "mcp.control.report",
        ),
        (
            json!({"discover": {}, "request": {"action": "list_harnesses"}}),
            "mcp.control.discover",
        ),
        (
            json!({"request": {"action": "tracker_private_action"}}),
            "mcp.control.other",
        ),
    ];
    for (frame, _) in &cases {
        plane.answer(Arc::clone(&state), frame.clone()).await;
    }
    let stats = plane.clock.stats();
    let methods = stats["methods"].as_object().unwrap();
    let control_methods = methods
        .keys()
        .filter(|method| method.starts_with("mcp.control"))
        .count();
    assert_eq!(control_methods, cases.len(), "{methods:?}");
    assert!(!methods.contains_key("other"), "{methods:?}");
    for (_, method) in cases {
        assert_eq!(methods[method]["served"], 1, "{method}: {stats}");
    }
    assert_eq!(methods["mcp.control.read"]["lock_hold"]["count"], 0);
    assert!(
        methods["mcp.control.conversation"]["lock_hold"]["count"]
            .as_u64()
            .unwrap()
            > 0
    );
}

#[tokio::test]
async fn mcp_initial_semaphore_wait_is_reported() {
    let (_dir, state, plane, lines) = fixture();
    let permits = Arc::clone(&plane.turns)
        .acquire_many_owned(CONTROL_FRAMES_AT_THE_LOCK as u32)
        .await
        .unwrap();
    let answer = plane.answer(
        state,
        json!({"request": {"action": "set_topic", "topic": "topic"}}),
    );
    tokio::pin!(answer);
    assert!(futures_util::poll!(answer.as_mut()).is_pending());
    tokio::time::sleep(WAIT).await;
    drop(permits);
    let (reply, excerpts) = answer.await.unwrap();
    assert!(excerpts.is_empty());
    assert!(reply["error"].as_str().unwrap().contains("unauthorized"));
    measured_wait_for(&lines, "mcp.control.conversation", "permit_wait=");
}

#[tokio::test]
async fn mcp_reacquiring_a_turn_reports_only_the_permit_wait() {
    let (_dir, _state, plane, lines) = fixture();
    let timer = plane.clock.frame("mcp.control.conversation");
    let mut turn = Turn::take(&plane, &timer).await;
    let (reserved, permits) = tokio::sync::oneshot::channel();
    let work = async {
        tokio::time::sleep(WAIT).await;
        let held = Arc::clone(&plane.turns)
            .acquire_many_owned(CONTROL_FRAMES_AT_THE_LOCK as u32)
            .await
            .unwrap();
        reserved.send(held).unwrap();
    };
    {
        let aside = turn.aside(&timer, work);
        tokio::pin!(aside);
        tokio::select! {
            () = &mut aside => panic!("the reacquisition is blocked by the test"),
            held = permits => {
                let held = held.unwrap();
                tokio::time::sleep(WAIT).await;
                drop(held);
            }
        }
        aside.await;
    }
    drop(timer);
    measured_wait_for(&lines, "mcp.control.conversation", "permit_wait=");
    let lines = lines.lock().unwrap();
    assert!(
        duration(&lines[0], "total=") - duration(&lines[0], "permit_wait=") >= 200.0,
        "the deferred work itself is not permit wait: {lines:?}"
    );
}

#[test]
fn mcp_blocking_pool_wait_is_reported() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    let (_dir, state, plane, lines) = fixture();
    runtime.block_on(async {
        let (started, running) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let blocker = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            released.recv_timeout(WATCHDOG)
        });
        running.await.unwrap();
        let answer = plane.answer(state, json!({}));
        tokio::pin!(answer);
        assert!(futures_util::poll!(answer.as_mut()).is_pending());
        tokio::time::sleep(WAIT).await;
        release.send(()).unwrap();
        assert!(answer.await.is_some());
        blocker.await.unwrap().unwrap();
    });
    measured_wait_for(&lines, "mcp.control.other", "pool_wait=");
}

#[tokio::test]
async fn mcp_admission_scope_wait_is_reported() {
    // Create the state outside Tokio so no background service can be the
    // waiter observed by the holder.
    let (_dir, state, plane, lines) = std::thread::spawn(fixture).join().unwrap();
    let (held, is_held) = std::sync::mpsc::channel();
    let (queued, is_queued) = tokio::sync::oneshot::channel();
    let (release, released) = std::sync::mpsc::channel::<()>();
    let locked = Arc::clone(&state);
    let holder = std::thread::spawn(move || {
        let _guard = locked.lock().unwrap();
        held.send(()).unwrap();
        locked.scopes().wait_for_queue_len(1);
        queued.send(()).unwrap();
        released.recv_timeout(WATCHDOG)
    });
    is_held.recv_timeout(WATCHDOG).unwrap();
    let answer = plane.answer(state, json!({}));
    tokio::pin!(answer);
    assert!(futures_util::poll!(answer.as_mut()).is_pending());
    is_queued.await.unwrap();
    tokio::time::sleep(WAIT).await;
    release.send(()).unwrap();
    assert!(answer.await.is_some());
    holder.join().unwrap().unwrap();
    measured_wait_for(&lines, "mcp.control.other", "scope_wait=");
}

#[test]
fn mcp_deferred_pool_wait_excludes_job_execution() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    let (_dir, state, plane, lines) = fixture();
    let job = {
        let mut app = state.lock().unwrap();
        let work = crate::app::DeferredWork::External(Box::new(|| {
            std::thread::sleep(WAIT);
            Ok(json!({ "finished": true }))
        }));
        app.claim_deferred(work, None)
    };
    runtime.block_on(async {
        let timer = plane.clock.frame("mcp.control.workspace");
        let mut turn = Turn::take(&plane, &timer).await;
        let (started, running) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let blocker = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            released.recv_timeout(WATCHDOG)
        });
        running.await.unwrap();
        let applying = apply_off_the_socket(&state, &timer, &mut turn, job);
        tokio::pin!(applying);
        assert!(futures_util::poll!(applying.as_mut()).is_pending());
        tokio::time::sleep(WAIT).await;
        release.send(()).unwrap();
        assert_eq!(applying.await, Ok(json!({ "finished": true })));
        blocker.await.unwrap().unwrap();
    });
    measured_wait_for(&lines, "mcp.control.workspace", "pool_wait=");
    let lines = lines.lock().unwrap();
    assert!(
        duration(&lines[0], "total=") - duration(&lines[0], "pool_wait=") >= 200.0,
        "the job itself is not blocking pool wait: {lines:?}"
    );
}

#[test]
fn rpc_admission_scope_wait_is_reported() {
    let (_dir, state, _plane, lines) = fixture();
    let handler = AppState::handler(Arc::clone(&state));
    let guard = state.lock().unwrap();
    let answering = std::thread::spawn(move || {
        handler.call(
            crate::carrier::SessionSender::detached("admission-timing"),
            crate::transport::Frame {
                session_id: "admission-timing".into(),
                message_id: "timed-request".into(),
                frame_type: "data".into(),
                sender: "client".into(),
                created_at: "test".into(),
                payload: json!({ "id": 1, "method": "capture.cancel", "params": {"capture_id": "missing"} }),
            },
        )
    });
    state.scopes().wait_for_queue_len(1);
    std::thread::sleep(WAIT);
    drop(guard);
    answering.join().unwrap();
    let lines = lines.lock().unwrap();
    assert_eq!(lines.len(), 1, "one completed RPC: {lines:?}");
    assert!(
        lines[0].starts_with("slow frame capture.cancel "),
        "{lines:?}"
    );
    assert!(
        duration(&lines[0], "scope_wait=") >= SLOW_FRAME.as_secs_f64() * 1000.0,
        "RPC admission is charged to scope_wait: {lines:?}"
    );
}
