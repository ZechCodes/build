//! Large calls (a request body over 1 MiB: attachments, file writes and upload
//! chunks) wait their turn at admission instead of being refused.
use super::project_unread::{open_fixture, serve_fixture, APP_ORIGIN};
use super::*;
use crate::http::limits::BufferBudget;
use std::time::Duration;

const ATTACH: (&str, &str) = ("POST", "/v1/entities/run-1/attachments");
const WRITE: (&str, &str) = ("PUT", "/v1/files/content");

fn large_body((_, uri): (&str, &str)) -> serde_json::Value {
    if uri == WRITE.1 {
        json!({"project_id": "project-1", "path": "notes.md", "expected_revision": "r1", "content_b64": "AAAA"})
    } else {
        json!({"agent_id": "agent-1", "filename": "shot.png", "content_b64": "AAAA"})
    }
}

struct Bridge {
    runtime: HttpRuntime,
    app: Router,
    entered: tokio::sync::mpsc::UnboundedReceiver<()>,
    release: std::sync::mpsc::SyncSender<()>,
    calls: Arc<AtomicUsize>,
}

impl Bridge {
    fn refusals_logged(&self) -> Vec<String> {
        self.runtime.state.refusals.said.lock().unwrap().clone()
    }
}

/// A bridge whose first executed call stays in flight until released.
fn bridge_with_one_call_held() -> Bridge {
    bridge_whose_large_calls_wait(crate::http::limits::LARGE_CALL_WAIT)
}

fn bridge_whose_large_calls_wait(wait: Duration) -> Bridge {
    let (handler, entered, release, calls) = blocking_handler(FrameClock::new());
    let mut runtime = runtime_with(
        ExecutionService::new(handler),
        Arc::new(WitnessVerifier {
            calls: Arc::new(AtomicUsize::new(0)),
            authority: Some(authority()),
        }),
    );
    runtime.state.buffers = Arc::new(BufferBudget::waiting(wait));
    Bridge {
        app: runtime.router(),
        runtime,
        entered,
        release,
        calls,
    }
}

async fn open_session(app: &Router) -> String {
    let opened = app
        .clone()
        .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
        .await
        .unwrap();
    opening_id(opened).await
}

type InFlight = tokio::task::JoinHandle<(StatusCode, serde_json::Value)>;

fn send_large(app: &Router, session_id: &str, call: (&'static str, &'static str)) -> InFlight {
    let (app, session_id) = (app.clone(), session_id.to_owned());
    tokio::spawn(async move {
        resource_json(&app, call.0, call.1, &session_id, Some(large_body(call))).await
    })
}

/// Lets the second call reach admission while the first is still in flight.
async fn let_admission_run(second: &InFlight) {
    for _ in 0..200 {
        if second.is_finished() {
            return;
        }
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn two_images_attached_at_once_in_one_session_both_upload() {
    let mut bridge = bridge_with_one_call_held();
    let session = open_session(&bridge.app).await;
    let first = send_large(&bridge.app, &session, ATTACH);
    bridge.entered.recv().await.unwrap();

    let second = send_large(&bridge.app, &session, ATTACH);
    let_admission_run(&second).await;
    assert_eq!(
        bridge.calls.load(Ordering::SeqCst),
        1,
        "the second large call does not run beside the first"
    );
    bridge.release.send(()).unwrap();

    let (first_status, _) = first.await.unwrap();
    let (second_status, second_reply) = second.await.unwrap();
    assert_eq!(first_status, StatusCode::OK);
    assert_eq!(
        second_status,
        StatusCode::OK,
        "the second large call waits its turn: {second_reply}"
    );
    assert_eq!(bridge.calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn another_sessions_attachment_can_finish_while_the_first_is_running() {
    attachment_finishes_beside(ATTACH).await;
}

#[tokio::test]
async fn another_sessions_attachment_can_finish_while_a_file_write_is_running() {
    attachment_finishes_beside(WRITE).await;
}

async fn attachment_finishes_beside(first_call: (&'static str, &'static str)) {
    let mut bridge = bridge_whose_large_calls_wait(Duration::from_millis(250));
    let first_session = open_session(&bridge.app).await;
    let second_session = open_session(&bridge.app).await;
    let first = send_large(&bridge.app, &first_session, first_call);
    bridge.entered.recv().await.unwrap();

    let (status, reply) = send_large(&bridge.app, &second_session, ATTACH)
        .await
        .unwrap();
    let first_was_running = !first.is_finished();
    bridge.release.send(()).unwrap();
    assert_eq!(first.await.unwrap().0, StatusCode::OK);

    assert!(first_was_running);
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(bridge.calls.load(Ordering::SeqCst), 2);
}

const SHORT_WAIT: Duration = Duration::from_millis(50);

#[tokio::test]
async fn a_large_call_refused_after_its_wait_is_in_the_log_with_the_limit() {
    let mut bridge = bridge_whose_large_calls_wait(SHORT_WAIT);
    let session = open_session(&bridge.app).await;
    let first = send_large(&bridge.app, &session, ATTACH);
    bridge.entered.recv().await.unwrap();

    let (status, reply) = send_large(&bridge.app, &session, ATTACH).await.unwrap();

    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(reply["error_code"], "overloaded");
    assert_eq!(reply["retryable"], true);
    let logged = bridge.refusals_logged();
    let [line] = logged.as_slice() else {
        panic!("one refusal, one line: {logged:?}");
    };
    let waited_ms = line
        .strip_prefix(
            "http_admission_refused method=thread.attach limit=session_large_call waited_ms=",
        )
        .unwrap_or_else(|| panic!("{line}"));
    assert!(
        waited_ms.parse::<u128>().unwrap() >= SHORT_WAIT.as_millis(),
        "{line}"
    );
    assert_eq!(bridge.calls.load(Ordering::SeqCst), 1);

    bridge.release.send(()).unwrap();
    assert_eq!(first.await.unwrap().0, StatusCode::OK);
}

#[tokio::test]
async fn a_refusal_for_another_sessions_call_names_the_bridge_limit() {
    let mut bridge = bridge_whose_large_calls_wait(SHORT_WAIT);
    let first_session = open_session(&bridge.app).await;
    let second_session = open_session(&bridge.app).await;
    let first = send_large(&bridge.app, &first_session, ATTACH);
    bridge.entered.recv().await.unwrap();
    let route = crate::http::routes::operation(ATTACH.0, ATTACH.1, None).unwrap();
    let _second_reservation = bridge
        .runtime
        .state
        .buffers
        .reserve(
            route.request_max_bytes,
            route.response_max_bytes,
            &crate::http::limits::OpeningBudget::default(),
        )
        .unwrap();

    let (status, _) = send_large(&bridge.app, &second_session, ATTACH)
        .await
        .unwrap();

    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    let logged = bridge.refusals_logged();
    assert_eq!(logged.len(), 1, "{logged:?}");
    assert!(
        logged[0].starts_with(
            "http_admission_refused method=thread.attach limit=bridge_large_calls waited_ms="
        ),
        "{logged:?}"
    );
    for private in [
        &first_session,
        &second_session,
        &authority().identity.family_id,
    ] {
        assert!(!logged[0].contains(private.as_str()), "{logged:?}");
    }

    bridge.release.send(()).unwrap();
    assert_eq!(first.await.unwrap().0, StatusCode::OK);
}

#[tokio::test]
async fn repeated_refusals_at_one_limit_write_one_line() {
    let mut bridge = bridge_whose_large_calls_wait(SHORT_WAIT);
    let session = open_session(&bridge.app).await;
    let first = send_large(&bridge.app, &session, ATTACH);
    bridge.entered.recv().await.unwrap();

    for _ in 0..3 {
        let (status, _) = send_large(&bridge.app, &session, ATTACH).await.unwrap();
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    }
    let (status, _) = send_large(&bridge.app, &session, WRITE).await.unwrap();
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);

    let logged = bridge.refusals_logged();
    assert_eq!(logged.len(), 2, "one line per method and limit: {logged:?}");
    assert!(logged[0].contains(" method=thread.attach "), "{logged:?}");
    assert!(logged[1].contains(" method=fs.write "), "{logged:?}");

    bridge.release.send(()).unwrap();
    assert_eq!(first.await.unwrap().0, StatusCode::OK);
}

/// Hyper reads one chunk of a request body ahead of its handler, at most
/// `MAX_HEADER_BYTES` here, and then leaves the socket alone. A body that fits
/// in that chunk it reads to the end, and then it sees the client's close
/// itself. This one does not fit.
fn body_hyper_cannot_read_ahead() -> serde_json::Value {
    let content = "A".repeat(3 * crate::http::limits::MAX_HEADER_BYTES);
    json!({"agent_id": "agent-1", "filename": "shot.png", "content_b64": content})
}

async fn attach_over_tls(client: reqwest::Client, base: String, session: String) -> StatusCode {
    let sent = client
        .post(format!("{base}{}", ATTACH.1))
        .header("origin", APP_ORIGIN)
        .header("x-build-session", session)
        .bearer_auth("account-bound-token")
        .timeout(Duration::from_secs(120))
        .json(&body_hyper_cannot_read_ahead())
        .send();
    sent.await.unwrap().status()
}

async fn until(what: &str, mut reached: impl FnMut() -> bool) {
    for _ in 0..6_000 {
        if reached() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never happened: {what}");
}

/// Hyper is not reading the connection of a call that waits with body still
/// to come, so only the listener's own watch can tell it that its client left.
#[tokio::test]
async fn a_waiting_call_whose_client_hangs_up_leaves_the_line_without_a_turn() {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let mut bridge = bridge_whose_large_calls_wait(Duration::from_secs(600));
    let buffers = bridge.runtime.state.buffers.clone();
    let refusals = bridge.runtime.state.refusals.clone();
    let (client, base, stop, server) = serve_fixture(&root, bridge.runtime).await;
    let session = open_fixture(&client, &base).await;
    let attach = || {
        tokio::spawn(attach_over_tls(
            client.clone(),
            base.clone(),
            session.clone(),
        ))
    };

    let first = attach();
    bridge.entered.recv().await.unwrap();
    let second = attach();
    until("the second call waits", || {
        buffers.large_calls_waiting() == 1
    })
    .await;

    second.abort();
    assert!(second.await.unwrap_err().is_cancelled());
    until("the call whose client left stops waiting", || {
        buffers.large_calls_waiting() == 0
    })
    .await;
    assert_eq!(
        bridge.calls.load(Ordering::SeqCst),
        1,
        "the first call was still in flight, and the second never ran"
    );

    bridge.release.send(()).unwrap();
    assert_eq!(first.await.unwrap(), StatusCode::OK);
    assert_eq!(attach().await.unwrap(), StatusCode::OK);
    assert_eq!(
        bridge.calls.load(Ordering::SeqCst),
        2,
        "the call whose client left never took a turn"
    );
    let logged = refusals.said.lock().unwrap().clone();
    assert!(
        logged.is_empty(),
        "a call nobody waits for is not a refusal: {logged:?}"
    );

    stop.send(true).unwrap();
    server.await.unwrap().unwrap();
}
