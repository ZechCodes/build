use super::*;

fn authenticated_resource(
    method: &str,
    path: &str,
    session: &str,
    id: &str,
    body: Body,
) -> Request<Body> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(AUTHORIZATION, "Bearer account-bound-token")
        .header("X-Build-Session", session)
        .header("X-Build-Request-Id", id)
        .header(CONTENT_TYPE, "application/json")
        .body(body)
        .unwrap();
    request
        .extensions_mut()
        .insert(crate::http::listener::OutputAuthority::default());
    request
}

async fn inventory_request(router: &Router, session: &str) -> (StatusCode, Value) {
    let body = json!({"mode": "project", "project_id": PROJECT});
    let request = authenticated_resource(
        "POST",
        "/v1/secrets/inventory-queries",
        session,
        "inventory",
        Body::from(body.to_string()),
    );
    reply_body(router.clone().oneshot(request).await.unwrap()).await
}

#[tokio::test]
async fn secret_management_inventory_is_mounted_but_closed_on_authenticated_http() {
    let fixture = Fixture::with_management(false).await;
    let (_, result) = inventory_request(&fixture.router, &fixture.http_id).await;
    assert_eq!(result["error_code"], "unsupported_feature", "{result}");
    assert!(fixture.sql_reads.lock().unwrap().is_empty());
    assert!(fixture.admitted.lock().unwrap().is_empty());

    let ping = authenticated_resource(
        "GET",
        "/v1/health",
        &fixture.http_id,
        "baseline",
        Body::empty(),
    );
    let (status, result) = reply_body(fixture.router.clone().oneshot(ping).await.unwrap()).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["result"]["pong"], true, "{result}");
}

#[tokio::test]
async fn secret_management_receipt_is_mounted_but_closed_on_authenticated_http() {
    let fixture = Fixture::with_management(false).await;
    for params in [fixture.receipt(), fixture.apply()] {
        let (_, result) = fixture.via_http(params).await;
        assert_eq!(result["error_code"], "unsupported_feature", "{result}");
    }
    assert!(fixture.admitted.lock().unwrap().is_empty());
    assert!(fixture.sql_reads.lock().unwrap().is_empty());
    fixture.assert_no_delivery();
    assert_fixture_source(&fixture.store, fixture.revision);
}

#[tokio::test]
async fn secret_management_inventory_uses_the_sql_reader_on_authenticated_http() {
    let fixture = Fixture::new().await;
    let (status, result) = inventory_request(&fixture.router, &fixture.http_id).await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["result"]["secrets"][0]["secret_id"], SECRET_ID);
    assert_eq!(result["result"]["secrets"][0]["revision"], fixture.revision);
    assert_eq!(*fixture.sql_reads.lock().unwrap(), [json!("inventory")]);
    assert!(fixture.admitted.lock().unwrap().is_empty());
    fixture.assert_no_delivery();
}

#[tokio::test]
async fn secret_management_receipt_reaches_routed_admission_on_authenticated_http() {
    let fixture = Fixture::new().await;
    fixture.archive();
    let (_, result) = fixture.via_http(fixture.receipt()).await;
    assert_eq!(result["result"]["status"], "abandoned", "{result}");
    assert_eq!(*fixture.admitted.lock().unwrap(), [json!("edit")]);
    assert_eq!(
        *fixture.witness.recovered.lock().unwrap(),
        [fixture.revision]
    );
    assert!(fixture.sql_reads.lock().unwrap().is_empty());
}

#[tokio::test]
async fn secret_management_http_requires_write_scope_for_receipt_recovery() {
    let fixture = Fixture::new().await;
    let mut read_only = authority();
    read_only.scopes = vec!["bridge:read".into()].into();
    let runtime = runtime_with(
        fixture.execution.clone(),
        Arc::new(WitnessVerifier {
            calls: Arc::new(AtomicUsize::new(0)),
            authority: Some(read_only),
        }),
    );
    let router = runtime.router();
    let session = open_edit_session(&router).await;
    let (status, inventory) = inventory_request(&router, &session).await;
    assert_eq!(status, StatusCode::OK, "{inventory}");
    let body = Body::from(fixture.receipt().to_string());
    let (status, receipt) = reply_body(edit_request(&router, &session, body).await).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{receipt}");
    assert_eq!(receipt["error_code"], "forbidden_scope");
    assert!(fixture.admitted.lock().unwrap().is_empty());
    fixture.assert_no_delivery();
}
