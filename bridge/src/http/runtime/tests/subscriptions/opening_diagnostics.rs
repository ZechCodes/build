use super::*;
use std::time::Duration;

struct TimedVerifier;

#[async_trait]
impl GrantVerifier for TimedVerifier {
    async fn verify(
        &self,
        bearer: &str,
        _source: Option<IpAddr>,
    ) -> Result<VerifiedAuthority, AuthError> {
        match bearer {
            "slow" => tokio::time::advance(Duration::from_millis(240)).await,
            "unavailable" => return Err(AuthError::Overloaded),
            "pending" => return std::future::pending().await,
            _ => {}
        }
        Ok(authority())
    }

    async fn revalidate(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
        permit: Option<OpeningRenewalPermit>,
    ) -> Result<VerifiedAuthority, AuthError> {
        assert!(permit.is_none(), "POST cannot use a live Opening's slot");
        self.verify(bearer, source).await
    }
}

const REQUEST: &str = r#"{"api_range":">=3 <4"}"#;

#[tokio::test(start_paused = true)]
async fn session_open_diagnostics_separate_verification_and_quota_without_identifiers() {
    let runtime = runtime_with(execution(), Arc::new(TimedVerifier));
    let app = runtime.router();
    let post = |token, body| app.clone().oneshot(open_request_with_token(body, token));

    let delayed = Body::from_stream(stream::once(async {
        tokio::time::advance(Duration::from_millis(30)).await;
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(REQUEST.as_bytes()))
    }));
    assert_eq!(
        post("slow", delayed).await.unwrap().status(),
        StatusCode::CREATED
    );
    for _ in 1..MAX_FAMILY_OPENINGS {
        let response = post("fast", Body::from(REQUEST)).await.unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
    }
    for token in ["unavailable", "fast"] {
        let response = post(token, Body::from(REQUEST)).await.unwrap();
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    }
    {
        let pending = post("pending", Body::from(REQUEST));
        tokio::pin!(pending);
        assert!(futures_util::poll!(pending.as_mut()).is_pending());
        tokio::time::advance(Duration::from_millis(500)).await;
    }

    let log = runtime.state.opening_log.lock().unwrap();
    assert_eq!(log.len(), 3, "{log:?}");
    assert!(log[0].contains("verify=429 verify_ms=0 capacity=-"));
    assert!(log[1].contains("verify=ok verify_ms=0 capacity=family_limit"));
    assert!(log[2].contains("verify=cancelled verify_ms=500"));
    drop(log);
    runtime.shutdown();
    let log = runtime.state.opening_log.lock().unwrap();
    assert_eq!(log.len(), MAX_FAMILY_OPENINGS + 3);
    assert!(log
        .iter()
        .any(|line| line.contains("verify=ok verify_ms=240")
            && line.contains("open=201 open_ms=270")));
    for line in log.iter() {
        for secret in [
            "account-bound-token",
            "account-1",
            "family-1",
            "api_range",
            "slow",
        ] {
            assert!(!line.contains(secret), "{line}");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn session_open_diagnostics_record_sse_handoff_and_first_resource_once() {
    let runtime = runtime_with(pushing_execution(), verifier(authority()));
    let app = runtime.router();
    let opening = opened(&app).await;
    let id = opening["session_id"].as_str().unwrap();
    tokio::time::advance(Duration::from_millis(20)).await;
    let ticket = subscription(&app, id).await;
    let mut frames = stream(&app, id, &ticket).await;
    tokio::time::advance(Duration::from_millis(40)).await;
    assert_eq!(next_event(&mut frames).await.0, "hello");
    assert_eq!(
        greeting_request(&app, id, Some(&ticket)).await.1["ok"],
        true
    );
    assert!(runtime.state.opening_log.lock().unwrap().is_empty());
    for _ in 0..2 {
        let (status, reply) = resource_json(&app, "GET", "/v1/health", id, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(reply["ok"], true);
    }
    runtime.shutdown();
    let log = runtime.state.opening_log.lock().unwrap();
    assert_eq!(log.len(), 1);
    let line = &log[0];
    for field in [
        "subscribe=201",
        "sse=200 sse_ms=40 sse_at_ms=20",
        "hello=ok",
        "method=ping",
        "frame=ok",
    ] {
        assert!(line.contains(field), "{line}");
    }
    assert!(!line.contains(id) && !line.contains(&ticket));
}

#[tokio::test(start_paused = true)]
async fn session_open_diagnostics_account_for_abandoned_and_cancelled_streams() {
    let runtime = runtime_with(pushing_execution(), verifier(authority()));
    let app = runtime.router();
    let first = opened(&app).await;
    let id = first["session_id"].as_str().unwrap();
    let ticket = subscription(&app, id).await;
    drop(events(&app, id, &ticket).await);
    let _abandoned = opened(&app).await;
    tokio::time::advance(Duration::from_secs(31)).await;
    runtime.state.reap_ended();
    assert_eq!(
        runtime.opening_count(),
        2,
        "diagnostics never close an opening"
    );
    let log = runtime.state.opening_log.lock().unwrap();
    assert_eq!(log.len(), 2, "{log:?}");
    assert!(log[0].contains("sse=cancelled"));
    assert!(log[1].contains("outcome=deadline") && log[1].contains("subscribe=-"));
}

#[tokio::test]
async fn session_open_diagnostics_reach_hello_while_app_state_is_held() {
    use crate::app::AppState;
    let dir = tempfile::tempdir().unwrap();
    let state =
        AppState::new_unrooted(dir.path().join("worktrees"), "main", true, "unused.sock").shared();
    let runtime = runtime_with(
        ExecutionService::new(AppState::handler(state.clone())),
        verifier(authority()),
    );
    let app = runtime.router();
    let (ready, held) = tokio::sync::oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let holder = tokio::task::spawn_blocking(move || {
        let _guard = state.lock().unwrap();
        ready.send(()).unwrap();
        wait.recv_timeout(Duration::from_secs(10))
    });
    held.await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(3), async {
        let opening = opened(&app).await;
        let id = opening["session_id"].as_str().unwrap();
        let ticket = subscription(&app, id).await;
        let mut frames = stream(&app, id, &ticket).await;
        assert_eq!(next_event(&mut frames).await.0, "hello");
        assert_eq!(
            greeting_request(&app, id, Some(&ticket)).await.1["ok"],
            true
        );
        assert_eq!(
            resource_json(&app, "GET", "/v1/health", id, None).await.1["ok"],
            true
        );
    })
    .await;
    release.send(()).unwrap();
    holder.await.unwrap().unwrap();
    result.expect("the opening path must not wait for application state");
    assert_eq!(runtime.state.opening_log.lock().unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn session_open_diagnostics_distinguish_expiry_from_an_sse_refusal() {
    let grant = authority_with(Arc::new(AtomicBool::new(true)), Duration::from_secs(1));
    let runtime = runtime_with(pushing_execution(), verifier(grant));
    let app = runtime.router();
    let first = opened(&app).await;
    let id = first["session_id"].as_str().unwrap();
    let _ticket = subscription(&app, id).await;
    let refused = events(&app, id, "not-the-issued-handle").await;
    assert_eq!(refused.status(), StatusCode::CONFLICT);
    let _expiring = opened(&app).await;
    tokio::time::advance(Duration::from_secs(2)).await;
    assert_eq!(runtime.state.reap_ended(), 2);
    let log = runtime.state.opening_log.lock().unwrap();
    assert_eq!(log.len(), 2);
    assert!(log[0].contains("sse=409") && !log[0].contains("not-the-issued-handle"));
    assert!(log[1].contains("outcome=expired") && log[1].contains("sse=-"));
}

fn first_hello_refused(code: &'static str) -> HttpRuntime {
    let first = AtomicBool::new(true);
    let handler = FrameHandler::new(FrameClock::new(), move |_, frame, _| {
        let id = &frame.payload["id"];
        if frame.payload["method"] == "session.hello" && first.swap(false, Ordering::SeqCst) {
            return json!({
                "id": id, "ok": false, "error": "private refusal text",
                "error_code": code, "retryable": true
            });
        }
        json!({"id": id, "ok": true, "result": {}})
    })
    .with_greeting_reads(|epoch| json!({"bridge_epoch": epoch}));
    runtime_with(ExecutionService::new(handler), verifier(authority()))
}

#[tokio::test]
async fn session_open_diagnostics_hello_retry_tracks_the_first_frame_on_the_same_opening() {
    let runtime = first_hello_refused("busy");
    let app = runtime.router();
    let opening = opened(&app).await;
    let id = opening["session_id"].as_str().unwrap();
    let ticket = subscription(&app, id).await;
    let mut frames = stream(&app, id, &ticket).await;
    assert_eq!(next_event(&mut frames).await.0, "hello");
    for expected in [false, true] {
        let (status, reply) = greeting_request(&app, id, Some(&ticket)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(reply["ok"], expected);
    }
    assert_eq!(
        resource_json(&app, "GET", "/v1/health", id, None).await.1["ok"],
        true
    );
    runtime.shutdown();
    let log = runtime.state.opening_log.lock().unwrap();
    assert_eq!(log.len(), 1);
    for field in [
        "outcome=complete",
        "hello=ok",
        "hello_attempts=2",
        "hello_first_failure=busy",
        "method=ping",
        "frame=ok",
    ] {
        assert!(log[0].contains(field), "{log:?}");
    }
    assert!(!log[0].contains("private refusal text"));
}

#[tokio::test]
async fn session_open_diagnostics_hello_refusal_survives_close_without_echoing_the_error() {
    let runtime = first_hello_refused("private-code");
    let app = runtime.router();
    let opening = opened(&app).await;
    let id = opening["session_id"].as_str().unwrap();
    let ticket = subscription(&app, id).await;
    let mut frames = stream(&app, id, &ticket).await;
    assert_eq!(next_event(&mut frames).await.0, "hello");
    assert_eq!(
        greeting_request(&app, id, Some(&ticket)).await.1["ok"],
        false
    );
    assert_eq!(
        app.oneshot(close_request(id)).await.unwrap().status(),
        StatusCode::NO_CONTENT
    );
    let log = runtime.state.opening_log.lock().unwrap();
    assert_eq!(log.len(), 1);
    for field in [
        "outcome=closed",
        "hello=rpc_error",
        "hello_attempts=1",
        "hello_first_failure=rpc_error",
        "frame=-",
    ] {
        assert!(log[0].contains(field), "{log:?}");
    }
    assert!(!log[0].contains("private"));
}
