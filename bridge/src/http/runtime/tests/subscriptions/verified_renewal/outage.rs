//! The actual browser cadence, verifier, TLS ingress and SSE stream. Only
//! the approving issuer and the passage of time are simulated.
use super::*;

const ROTATED: &str = "successor";
const NORMAL: Duration = Duration::from_secs(30);

impl HostedOpening {
    async fn issuer(&self, bearer: &str, answer: ResponseTemplate) {
        self.hosted.reset().await;
        hosted_answers(&self.hosted, bearer, answer, None).await;
    }

    async fn renew_current(&self) {
        let (status, body) = self.renew_as(OPENING_BEARER).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["session_id"], self.session_id);
    }

    async fn check_during_outage(&mut self, answer: ResponseTemplate) {
        self.issuer(OPENING_BEARER, answer).await;
        self.renew_current().await;
        assert_eq!(self.introspections().await, 1);
        advance(Duration::from_secs(12)).await;
        self.assert_delivers("same REST and SSE after the previous deadline")
            .await;
        assert_eq!(self.introspections().await, 1, "no issuer per RPC");
        assert_eq!(
            self.new_session_status().await,
            StatusCode::SERVICE_UNAVAILABLE
        );
    }

    async fn check_recovery(&mut self, bearer: &str) {
        self.issuer(bearer, active("family-a")).await;
        let (status, body) = self.renew_as(bearer).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["session_id"], self.session_id);
        assert_eq!(self.introspections().await, 1);
        advance(Duration::from_secs(12)).await;
        self.assert_delivers_as(bearer, "recovered without reopening")
            .await;
    }

    async fn new_session_status(&self) -> StatusCode {
        self.mounted
            .request(reqwest::Method::POST, "/v1/sessions")
            .json(&json!({"api_range": ">=3 <4"}))
            .send()
            .await
            .unwrap()
            .status()
    }
}

async fn restart(ingress: MountedIngress, seconds: u64) {
    let mut opening = opening_with_window(ResponseTemplate::new(503), ingress, NORMAL).await;
    // The outage begins just before the first scheduled check.
    for elapsed in (0..seconds).step_by(20) {
        opening
            .advance_to_age(Duration::from_secs(20 + elapsed))
            .await;
        let code = if elapsed + 20 >= seconds { 404 } else { 503 };
        opening
            .check_during_outage(ResponseTemplate::new(code))
            .await;
    }
    let next_check = 20 + seconds.div_ceil(20) * 20;
    opening
        .advance_to_age(Duration::from_secs(next_check))
        .await;
    let bearer = if seconds > 300 {
        ROTATED
    } else {
        OPENING_BEARER
    };
    opening.check_recovery(bearer).await;
    opening.mounted.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn direct_and_tunnel_keep_one_opening_through_a_44_second_restart() {
    with_manual_time(async {
        for ingress in [MountedIngress::Personal, MountedIngress::Connector] {
            restart(ingress, 44).await;
        }
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn direct_and_tunnel_keep_working_past_bearer_expiry_until_rotation() {
    with_manual_time(async {
        for ingress in [MountedIngress::Personal, MountedIngress::Connector] {
            restart(ingress, 340).await;
        }
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn only_the_current_bearer_can_continue_and_a_missed_check_ends_access() {
    with_manual_time(async {
        let mut opening = hosted_opening(ResponseTemplate::new(503)).await;
        let unavailable = StatusCode::SERVICE_UNAVAILABLE;
        hosted_answers(
            &opening.hosted,
            OTHER_BEARER,
            ResponseTemplate::new(503),
            None,
        )
        .await;
        opening.advance_to_age(WINDOW * 2 / 3).await;
        assert_eq!(opening.renew_as(OTHER_BEARER).await.0, unavailable);
        opening.renew_current().await;
        assert_eq!(opening.new_session_status().await, unavailable);
        advance(WINDOW + Duration::from_millis(1)).await;
        opening.ended_at().await;
        assert_ne!(opening.renew_as(OPENING_BEARER).await.0, StatusCode::OK);
        assert_ne!(opening.push().await, StatusCode::OK);
        opening.mounted.shutdown().await;
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn refusal_after_an_outage_immediately_fences_the_original_stream() {
    with_manual_time(async {
        for refusal in [
            ResponseTemplate::new(200).set_body_json(json!({"active":false})),
            ResponseTemplate::new(401),
            ResponseTemplate::new(403),
        ] {
            let mut opening = hosted_opening(ResponseTemplate::new(404)).await;
            opening.advance_to_age(WINDOW * 2 / 3).await;
            opening.renew_current().await;
            advance(WINDOW * 2 / 3).await;
            opening.assert_delivers("still connected").await;
            opening.issuer(OPENING_BEARER, refusal).await;
            assert_eq!(
                opening.renew_as(OPENING_BEARER).await.0,
                StatusCode::UNAUTHORIZED
            );
            advance(crate::http::listener::AUTHORITY_RECHECK + Duration::from_millis(1)).await;
            opening.ended_at().await;
            assert_eq!(opening.push().await, StatusCode::UNAUTHORIZED);
            opening.mounted.shutdown().await;
        }
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn an_outage_cannot_restore_a_superseded_bearer_even_in_the_same_family() {
    with_manual_time(async {
        let opening = hosted_opening(ResponseTemplate::new(503)).await;
        hosted_answers(&opening.hosted, ROTATED, active("family-a"), Some(1)).await;
        hosted_answers(&opening.hosted, ROTATED, ResponseTemplate::new(503), None).await;
        advance(WINDOW / 3).await;
        assert_eq!(opening.renew_as(ROTATED).await.0, StatusCode::OK);
        advance(WINDOW / 3).await;
        assert_eq!(
            opening.renew_as(OPENING_BEARER).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(opening.renew_as(ROTATED).await.0, StatusCode::OK);
        opening.mounted.shutdown().await;
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_shorter_issuer_deadline_supersedes_the_outage_extension() {
    with_manual_time(async {
        let mut opening = hosted_opening(ResponseTemplate::new(503)).await;
        advance(WINDOW * 2 / 3).await;
        opening.renew_current().await;
        opening.issuer(ROTATED, active_for("family-a", 3)).await;
        assert_eq!(opening.renew_as(ROTATED).await.0, StatusCode::OK);
        opening
            .issuer(OPENING_BEARER, ResponseTemplate::new(404))
            .await;
        assert_eq!(
            opening.renew_as(OPENING_BEARER).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        advance(Duration::from_secs(4)).await;
        opening.ended_at().await;
        opening.mounted.shutdown().await;
    })
    .await;
}
