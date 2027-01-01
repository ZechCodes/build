//! Renewal end to end: the production verifier, a hosted introspection
//! endpoint and the production TLS listener. Evidence here is fresh for
//! `WINDOW` instead of production's 30 s, with grant time advanced explicitly.
use super::*;
use crate::http::test_time::with_manual_time;
use std::time::Duration;
use tokio::time::{advance, Instant};
use wiremock::matchers::{body_partial_json, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

mod established_admission;
mod outage;

const WINDOW: Duration = Duration::from_secs(6);
const OPENING_BEARER: &str = "account-bound-token";
const OTHER_BEARER: &str = "other-family-token";
const INTROSPECT: &str = "/api/bridge-http/introspect";

fn active(family: &str) -> ResponseTemplate {
    active_for(family, 300)
}

fn active_for(family: &str, seconds: u64) -> ResponseTemplate {
    let exp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + seconds;
    ResponseTemplate::new(200).set_body_json(json!({
        "active": true, "issuer": "https://getbuild.ing", "account_id": "account-a",
        "device_id": "device-a", "origin": "https://bridge.example", "endpoint_epoch": "epoch-a",
        "authorization_epoch": 1, "family_id": family, "token_id": format!("{family}-token"),
        "scope": "bridge:read bridge:write", "exp": exp,
    }))
}

/// Hosted answers `bearer` with `answer`, `times` times or for good.
async fn hosted_answers(
    hosted: &MockServer,
    bearer: &str,
    answer: ResponseTemplate,
    times: Option<u64>,
) {
    let mock = Mock::given(method("POST"))
        .and(path(INTROSPECT))
        .and(body_partial_json(json!({ "token": bearer })))
        .respond_with(answer);
    match times {
        Some(times) => mock.up_to_n_times(times),
        None => mock,
    }
    .mount(hosted)
    .await;
}

/// A mounted opening streaming over TLS, verified by hosted once; hosted
/// answers its renewal with `renewal`.
struct HostedOpening {
    mounted: MountedTls,
    hosted: MockServer,
    opened_at: Instant,
    session_id: String,
    subscription: String,
    events: SocketEvents,
}

async fn hosted_opening(renewal: ResponseTemplate) -> HostedOpening {
    let opening = hosted_opening_on_ingress(renewal, MountedIngress::Personal).await;
    assert_eq!(
        Instant::now(),
        opening.opened_at,
        "I/O preserves the grant clock"
    );
    opening
}

async fn hosted_opening_on_ingress(
    renewal: ResponseTemplate,
    ingress: MountedIngress,
) -> HostedOpening {
    opening_with_window(renewal, ingress, WINDOW).await
}

async fn opening_with_window(
    renewal: ResponseTemplate,
    ingress: MountedIngress,
    window: Duration,
) -> HostedOpening {
    let hosted = MockServer::start().await;
    hosted_answers(&hosted, OPENING_BEARER, active("family-a"), Some(1)).await;
    hosted_answers(&hosted, OPENING_BEARER, renewal, None).await;
    let verifier = crate::http::auth::HttpAuthVerifier::hosted_for_tests(
        format!("{}{INTROSPECT}", hosted.uri()),
        window,
    );
    let runtime = crate::http::runtime::mount(pushing_execution(), verifier);
    let mounted = mounted_tls_on_ingress(runtime, ingress).await;
    let opened_at = Instant::now();
    let opening: serde_json::Value = mounted
        .request(reqwest::Method::POST, "/v1/sessions")
        .json(&json!({"api_range": ">=3 <4"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = opening["session_id"].as_str().unwrap().to_owned();
    let created: serde_json::Value = mounted
        .request(reqwest::Method::POST, "/v1/subscriptions")
        .header("X-Build-Session", &session_id)
        .json(&json!({"kind": "application"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mut events = SocketEvents {
        response: mounted
            .request(
                reqwest::Method::GET,
                created["events_path"].as_str().unwrap(),
            )
            .header("X-Build-Session", &session_id)
            .send()
            .await
            .unwrap(),
        buffered: String::new(),
    };
    assert_eq!(events.next().await.expect("hello").0, "hello");
    let opening = HostedOpening {
        mounted,
        hosted,
        opened_at,
        session_id,
        subscription: created["subscription_id"].as_str().unwrap().to_owned(),
        events,
    };
    assert_eq!(opening.introspections().await, 1, "one lookup, then cached");
    opening
}

impl HostedOpening {
    async fn introspections(&self) -> usize {
        self.hosted.received_requests().await.unwrap().len()
    }

    async fn renew_as(&self, bearer: &str) -> (StatusCode, serde_json::Value) {
        let response = self
            .mounted
            .client
            .patch(format!(
                "{}/v1/sessions/{}",
                self.mounted.base, self.session_id
            ))
            .header("origin", "https://app.example")
            .header("X-Build-Session", &self.session_id)
            .bearer_auth(bearer)
            .send()
            .await
            .unwrap();
        (response.status(), response.json().await.unwrap())
    }

    async fn push(&self) -> StatusCode {
        self.push_as(OPENING_BEARER).await
    }

    async fn push_as(&self, bearer: &str) -> StatusCode {
        self.mounted
            .client
            .post(format!("{}/v1/session-greetings", self.mounted.base))
            .header("origin", "https://app.example")
            .bearer_auth(bearer)
            .header("X-Build-Session", &self.session_id)
            .header("X-Build-Subscription", &self.subscription)
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status()
    }

    async fn assert_delivers(&mut self, why: &str) {
        self.assert_delivers_as(OPENING_BEARER, why).await;
    }

    async fn assert_delivers_as(&mut self, bearer: &str, why: &str) {
        assert_eq!(self.push_as(bearer).await, StatusCode::OK, "{why}");
        let (name, pushed) = self.events.next().await.unwrap_or_else(|| panic!("{why}"));
        assert_eq!(
            (name.as_str(), &pushed["type"]),
            ("event", &json!("probe.pushed"))
        );
    }

    /// The stream ends, and returns when it did.
    async fn ended_at(&mut self) -> Instant {
        assert!(
            self.events.next().await.is_none(),
            "no frame after authority ends"
        );
        Instant::now()
    }

    async fn advance_to_age(&self, age: Duration) {
        advance((self.opened_at + age).duration_since(Instant::now())).await;
    }

    async fn assert_ends_at_first_deadline(&mut self, why: &str) {
        let tick = Duration::from_millis(1);
        self.advance_to_age(WINDOW - tick).await;
        self.assert_delivers(why).await;
        self.advance_to_age(WINDOW + tick).await;
        self.ended_at().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_hosted_renewal_carries_the_tls_stream_past_its_first_grant() {
    with_manual_time(async {
        let mut opening = hosted_opening(active("family-a")).await;
        opening.advance_to_age(WINDOW * 2 / 3).await;

        let (status, renewed) = opening.renew_as(OPENING_BEARER).await;

        assert_eq!(status, StatusCode::OK, "{}", renewed["error_code"]);
        assert_eq!(
            opening.introspections().await,
            2,
            "renewal asks hosted afresh, never the cache"
        );
        opening
            .advance_to_age(WINDOW + Duration::from_secs(1))
            .await;
        opening
            .assert_delivers("the renewed stream outlives its first grant")
            .await;
        opening.mounted.shutdown().await;
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn hosted_inactive_at_renewal_ends_the_tls_stream_at_once() {
    with_manual_time(async {
        let mut opening = hosted_opening(ResponseTemplate::new(200).set_body_json(json!({
            "active": false
        })))
        .await;

        let (status, refused) = opening.renew_as(OPENING_BEARER).await;

        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "{}",
            refused["error_code"]
        );
        assert_eq!(refused["error_code"], "invalid_credential");
        // Let the idle stream observe the revoked grant on its next recheck.
        advance(crate::http::listener::AUTHORITY_RECHECK + Duration::from_millis(1)).await;
        let ended_at = opening.ended_at().await;
        assert!(
            ended_at < opening.opened_at + WINDOW,
            "revocation ended the stream before the grant deadline"
        );
        assert_eq!(opening.push().await, StatusCode::UNAUTHORIZED);
        opening.mounted.shutdown().await;
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn malformed_renewal_leaves_only_the_first_deadline() {
    with_manual_time(async {
        let mut opening =
            hosted_opening(ResponseTemplate::new(200).set_body_string("invalid")).await;
        opening.advance_to_age(WINDOW * 2 / 3).await;

        let (status, refused) = opening.renew_as(OPENING_BEARER).await;

        assert_eq!(
            status,
            StatusCode::SERVICE_UNAVAILABLE,
            "{}",
            refused["error_code"]
        );
        assert_eq!(refused["retryable"], true);
        assert_eq!(opening.introspections().await, 2);
        opening
            .assert_ends_at_first_deadline("open until the first grant's deadline")
            .await;
        opening.mounted.shutdown().await;
    })
    .await;
}

async fn renewal_status(app: &Router, session_id: &str, bearer: &str) -> StatusCode {
    let mut request = lifecycle(
        "PATCH",
        &format!("/v1/sessions/{session_id}"),
        session_id,
        None,
    );
    request
        .headers_mut()
        .insert(AUTHORIZATION, format!("Bearer {bearer}").parse().unwrap());
    app.clone().oneshot(request).await.unwrap().status()
}

#[tokio::test]
async fn opening_renewal_capacity_counts_detached_verification_jobs() {
    use std::task::Poll;

    let hosted = MockServer::start().await;
    hosted_answers(&hosted, OPENING_BEARER, active("family-a"), None).await;
    let verifier = crate::http::auth::HttpAuthVerifier::hosted_for_tests(
        format!("{}{INTROSPECT}", hosted.uri()),
        WINDOW,
    );
    let app = router_with(pushing_execution(), Arc::new(verifier));
    let first = opened(&app).await;
    let first_id = first["session_id"].as_str().unwrap();
    let second = opened(&app).await;
    let second_id = second["session_id"].as_str().unwrap();

    // Each poll queues a distinct verification job. On the current-thread
    // runtime neither job can finish while the test is polling the handlers.
    let mut first_attempt = Box::pin(renewal_status(&app, first_id, "pending-a"));
    let mut second_attempt = Box::pin(renewal_status(&app, first_id, "pending-b"));
    assert!(futures_util::poll!(&mut first_attempt).is_pending());
    assert!(futures_util::poll!(&mut second_attempt).is_pending());
    let mut duplicate = Box::pin(renewal_status(&app, first_id, "pending-a"));
    assert_eq!(
        futures_util::poll!(&mut duplicate),
        Poll::Ready(StatusCode::TOO_MANY_REQUESTS),
        "the per-opening cap applies even to coalesced waiters"
    );

    drop(first_attempt);
    drop(second_attempt);
    let mut excess = Box::pin(renewal_status(&app, first_id, OPENING_BEARER));
    assert_eq!(
        futures_util::poll!(&mut excess),
        Poll::Ready(StatusCode::TOO_MANY_REQUESTS),
        "cancelled clients leave their outstanding jobs under the per-opening cap"
    );
    assert_eq!(
        renewal_status(&app, second_id, OPENING_BEARER).await,
        StatusCode::OK,
        "a different opening retains its own renewal capacity"
    );
}

#[tokio::test(start_paused = true)]
async fn another_bindings_bearer_cannot_renew_the_tls_opening() {
    with_manual_time(async {
        let mut opening = hosted_opening(active("family-a")).await;
        hosted_answers(&opening.hosted, OTHER_BEARER, active("family-b"), None).await;
        opening.advance_to_age(WINDOW * 2 / 3).await;

        let (status, refused) = opening.renew_as(OTHER_BEARER).await;

        assert_eq!(status, StatusCode::NOT_FOUND, "{}", refused["error_code"]);
        assert_eq!(refused["error_code"], "not_found");
        opening
            .assert_ends_at_first_deadline("the 404 leaves the original stream untouched")
            .await;
        opening.mounted.shutdown().await;
    })
    .await;
}

#[tokio::test]
async fn only_a_live_opening_can_reserve_renewal_capacity_after_peer_throttling() {
    let opening = hosted_opening_on_ingress(active("family-a"), MountedIngress::Personal).await;
    let rotated = "rotated-family-token";
    let unknown = "unknown-test-bearer";
    hosted_answers(&opening.hosted, rotated, active("family-a"), None).await;
    hosted_answers(&opening.hosted, unknown, ResponseTemplate::new(401), None).await;

    // A personal listener uses the socket peer even if headers claim different clients.
    // Opening the fixture already spent one unknown admission for this peer.
    for index in 1..16 {
        let response = opening
            .mounted
            .client
            .patch(format!(
                "{}/v1/sessions/no-such-opening",
                opening.mounted.base
            ))
            .header("origin", "https://app.example")
            .header("cf-connecting-ip", format!("192.0.2.{index}"))
            .bearer_auth(unknown)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let response = opening
        .mounted
        .client
        .patch(format!(
            "{}/v1/sessions/no-such-opening",
            opening.mounted.base
        ))
        .header("origin", "https://app.example")
        .header("cf-connecting-ip", "192.0.2.200")
        .bearer_auth(unknown)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(opening.introspections().await, 16);
    assert_eq!(opening.push().await, StatusCode::OK);

    let (status, renewed) = opening.renew_as(rotated).await;
    assert_eq!(status, StatusCode::OK, "{renewed}");
    assert_eq!(renewed["session_id"], opening.session_id);
    assert_eq!(opening.introspections().await, 17);
    opening.mounted.shutdown().await;
}
