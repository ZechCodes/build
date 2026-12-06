use super::*;
use serde_json::Value;

const SECRET_ID: &str = "sec_44444444-4444-4444-8444-444444444444";

async fn edit_request(router: &Router, session: &str, body: Body) -> Response {
    let mut request = Request::post(format!("/v1/secrets/{SECRET_ID}/edits"))
        .header(AUTHORIZATION, "Bearer account-bound-token")
        .header("X-Build-Session", session)
        .header("X-Build-Request-Id", "edit")
        .header(CONTENT_TYPE, "application/json")
        .body(body)
        .unwrap();
    request
        .extensions_mut()
        .insert(super::super::super::listener::OutputAuthority::default());
    router.clone().oneshot(request).await.unwrap()
}

#[tokio::test]
async fn secret_edit_http_rejects_recovery_with_replacement_fields() {
    let runtime = runtime_with(
        execution(),
        Arc::new(WitnessVerifier {
            calls: Arc::new(AtomicUsize::new(0)),
            authority: Some(authority()),
        }),
    );
    let router = runtime.router();
    let opened = router
        .clone()
        .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
        .await
        .unwrap();
    assert_eq!(opened.status(), StatusCode::CREATED);
    let session = opening_id(opened).await;
    let body = json!({
        "mode": "edit_receipt",
        "source": {"scope": "project", "project_id": "fixture-project"},
        "operation_id": "33333333-3333-4333-8333-333333333333",
        "expected_revision": 2,
        "sealed_payload": "synthetic"
    });
    let response = edit_request(&router, &session, Body::from(body.to_string())).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let bytes = axum::body::to_bytes(response.into_body(), 4096)
        .await
        .unwrap();
    let reply: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(reply["error_code"], "invalid_params");
}
