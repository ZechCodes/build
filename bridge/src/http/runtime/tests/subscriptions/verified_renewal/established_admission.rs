use super::*;

const ROTATED: &str = "rotated-opening-bearer";
const UNKNOWN: &str = "unknown-opening-bearer";

#[tokio::test]
async fn expired_evidence_can_be_reverified_for_a_live_exact_binding() {
    let opening = hosted_opening_on_ingress(active("family-a"), MountedIngress::Connector).await;
    hosted_answers(&opening.hosted, ROTATED, active("family-a"), None).await;
    hosted_answers(&opening.hosted, OTHER_BEARER, active("family-b"), None).await;
    hosted_answers(&opening.hosted, UNKNOWN, ResponseTemplate::new(401), None).await;
    assert_eq!(
        post_opening(&opening, OTHER_BEARER, json!({})).await,
        StatusCode::BAD_REQUEST,
        "the other family was previously verified but never opened a session"
    );

    advance_clock(WINDOW / 2).await;
    assert_eq!(opening.renew_as(ROTATED).await.0, StatusCode::OK);
    advance_clock(WINDOW / 2 + Duration::from_millis(100)).await;
    for _ in 0..16 {
        post_opening(&opening, UNKNOWN, json!({})).await;
    }
    assert_eq!(
        post_opening(&opening, UNKNOWN, json!({})).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    let before = opening.introspections().await;
    assert_eq!(
        post_opening(&opening, OTHER_BEARER, json!({"api_range": ">=3 <4"})).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(opening.introspections().await, before);
    assert_eq!(
        post_opening(&opening, OPENING_BEARER, json!({"api_range": ">=3 <4"})).await,
        StatusCode::CREATED
    );
    assert_eq!(
        opening.introspections().await,
        before + 1,
        "expired evidence only prioritizes a fresh hosted lookup"
    );
    opening.mounted.shutdown().await;
}

#[tokio::test]
async fn ordinary_bearer_hints_require_live_binding_and_an_exact_fresh_result() {
    let opening = hosted_opening_on_ingress(active("family-a"), MountedIngress::Connector).await;
    let changed = "changed-binding-bearer";
    let matching = "anchor-family-bearer";
    let closed = "closed-family-bearer";
    hosted_answers(&opening.hosted, ROTATED, active("family-a"), None).await;
    hosted_answers(&opening.hosted, UNKNOWN, ResponseTemplate::new(401), None).await;
    hosted_answers(&opening.hosted, changed, active("family-a"), Some(1)).await;
    hosted_answers(&opening.hosted, changed, active("family-b"), None).await;
    for bearer in [matching, closed] {
        hosted_answers(&opening.hosted, bearer, active("family-a"), None).await;
    }
    for bearer in [changed, matching, closed] {
        assert_eq!(
            post_opening(&opening, bearer, json!({})).await,
            StatusCode::BAD_REQUEST,
            "an ordinary request verifies the bearer without opening a session"
        );
    }

    advance_clock(WINDOW / 2).await;
    assert_eq!(opening.renew_as(ROTATED).await.0, StatusCode::OK);
    advance_clock(WINDOW / 2 + Duration::from_millis(100)).await;
    for _ in 0..17 {
        post_opening(&opening, UNKNOWN, json!({})).await;
    }
    assert_eq!(
        post_opening(&opening, UNKNOWN, json!({})).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    let before = opening.introspections().await;
    assert_eq!(
        post_opening(&opening, matching, json!({})).await,
        StatusCode::BAD_REQUEST,
        "a valid same-family bearer can reverify when its cached proof expires"
    );
    assert_eq!(
        post_opening(&opening, changed, json!({"api_range": ">=3 <4"})).await,
        StatusCode::UNAUTHORIZED,
        "a fresh result for a different binding cannot use the old hint"
    );
    assert_eq!(
        post_opening(&opening, changed, json!({})).await,
        StatusCode::TOO_MANY_REQUESTS,
        "a binding mismatch removes the admission hint"
    );
    assert_eq!(opening.introspections().await, before + 2);

    let response = opening
        .mounted
        .client
        .delete(format!(
            "{}/v1/sessions/{}",
            opening.mounted.base, opening.session_id
        ))
        .header("Origin", "https://app.example")
        .bearer_auth(ROTATED)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        post_opening(&opening, closed, json!({})).await,
        StatusCode::TOO_MANY_REQUESTS,
        "an expired bearer with no live Opening must use the unknown lane"
    );
    assert_eq!(opening.introspections().await, before + 2);
    opening.mounted.shutdown().await;
}

async fn advance_clock(duration: Duration) {
    tokio::time::pause();
    tokio::time::advance(duration).await;
    tokio::time::resume();
}

async fn post_opening(
    opening: &HostedOpening,
    bearer: &str,
    body: serde_json::Value,
) -> StatusCode {
    opening
        .mounted
        .client
        .post(format!("{}/v1/sessions", opening.mounted.base))
        .header("Origin", "https://app.example")
        .bearer_auth(bearer)
        .json(&body)
        .send()
        .await
        .unwrap()
        .status()
}
