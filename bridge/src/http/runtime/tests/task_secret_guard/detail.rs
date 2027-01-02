use super::*;
use crate::store::secrets::{task_detail_testing::seed_bindings, TaskSecretOwner};

fn seed_comment(store: &crate::store::Store, task: &crate::tracker::Task, index: usize) -> String {
    let id = crate::tracker::new_comment_id();
    let comment = serde_json::from_value(json!({
        "id":id,"task_id":task.id,"author":{"kind":"user"},
        "body":format!("Comment {index}"),
        "attachments":[],"created_at":format!("2026-12-03T01:00:{index:02}Z")
    }))
    .unwrap();
    store
        .save_tracker_task_activity(task, &[comment], &[])
        .unwrap();
    id
}

#[tokio::test]
async fn v2_task_history_projects_secret_references_only_when_requested() {
    let f = Fixture::new();
    let store = crate::store::Store::new(f.root.path().join("store")).unwrap();
    let task = store.load_tracker_task(&f.task).unwrap().unwrap();
    let comment = seed_comment(&store, &task, 1);
    let mut db = rusqlite::Connection::open(f.root.path().join("store/build.db")).unwrap();
    let reference = seed_bindings(
        &mut db,
        TaskSecretOwner {
            project_id: &f.project,
            task_id: &f.task,
            comment_id: Some(&comment),
        },
        1,
    )
    .remove(0);
    let runtime = runtime_with(
        f.intake.execution(),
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
    let session = assert_opening(opened).await;
    for (fields, projected) in [("task", false), ("task,secret_refs", true)] {
        let target = format!(
            "/v2/tasks/{}/timeline?include={fields}&anchor={comment}",
            f.task
        );
        let mut request = Request::get(target.as_str())
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("X-Build-Session", session.as_str())
            .header("X-Build-Request-Id", "parity")
            .body(Body::empty())
            .unwrap();
        request
            .extensions_mut()
            .insert(crate::http::listener::OutputAuthority::default());
        let response = router.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        assert_eq!(status, StatusCode::OK);
        let rtc = crate::rtc::clear_tests::v2_resource_reply(
            f.intake.clone(),
            json!({"method":"GET","path":target,"headers":{"x-build-request-id":"parity"},"length":0}),
        ).await;
        let (metadata, rtc_body) = rtc.split_once('\n').unwrap();
        let metadata: Value = serde_json::from_str(metadata).unwrap();
        assert_eq!(metadata["status"], status.as_u16());
        assert_eq!(
            metadata["headers"]["x-build-request-id"],
            headers["x-build-request-id"].to_str().unwrap()
        );
        assert_eq!(body.as_ref(), rtc_body.as_bytes());
        let page: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(page["items"][0]["id"], comment);
        assert_eq!(rtc_body.contains(&reference), projected);
        if projected {
            assert_eq!(page["items"][0]["secrets"][0]["secret_id"], reference);
            assert!(page["items"][0]["secrets"][0].get("value").is_none());
        }
    }
    runtime.shutdown();
}

#[tokio::test]
async fn task_secret_detail_routes_keep_legacy_get_path_only_and_page_on_both_carriers() {
    let f = Fixture::new();
    let store = crate::store::Store::new(f.root.path().join("store")).unwrap();
    let task = store.load_tracker_task(&f.task).unwrap().unwrap();
    let comments: Vec<_> = (0..6).map(|i| seed_comment(&store, &task, i)).collect();
    let mut db = rusqlite::Connection::open(f.root.path().join("store/build.db")).unwrap();
    let bind = |db: &mut _, comment_id| {
        seed_bindings(
            db,
            TaskSecretOwner {
                project_id: &f.project,
                task_id: &f.task,
                comment_id,
            },
            1,
        )
        .remove(0)
    };
    let body_secret = bind(&mut db, None);
    let old_secret = bind(&mut db, Some(&comments[1]));
    let runtime = runtime_with(
        f.intake.execution(),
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
    let session = assert_opening(opened).await;
    let mut wire = testing::ChannelWire::open();
    let key = transport::generate_session_key();
    let opening = "task-secret-gate-rtc";
    wire.open_session(
        &f.intake,
        opening,
        &testing::session_init(opening, f.intake.transport_public_key(), &key),
    )
    .unwrap();

    let get = WireCall::new(
        "tasks.get",
        "GET",
        format!("/v1/tasks/{}", f.task),
        Value::Null,
        Value::Null,
    );
    let (status, legacy) = resource_json(&router, "GET", &get.path, &session, None).await;
    assert_eq!(status, StatusCode::OK, "{legacy}");
    assert_eq!(legacy["ok"], true, "{legacy}");
    assert_eq!(legacy["result"]["timeline"].as_array().unwrap().len(), 6);
    assert!(legacy["result"]["task"].get("secrets").is_none());
    assert!(!legacy.to_string().contains(&old_secret));

    let detail = WireCall::new(
        "tasks.secretDetail",
        "POST",
        format!("/v1/tasks/{}/secret-detail-queries", f.task),
        Value::Null,
        Value::Null,
    );
    let first = http(
        &router,
        &session,
        &detail,
        "first",
        json!({"task_id":f.task,"limit":2}),
    )
    .await;
    assert_eq!(first["ok"], true, "{first}");
    let page = &first["result"];
    let descriptor = &page["task"]["secrets"][0];
    assert_eq!(descriptor["secret_id"], body_secret);
    assert_eq!(descriptor["scope"], "project");
    assert_eq!(descriptor["ttl_seconds"], 60);
    assert!(descriptor["expires_at"].is_string());
    assert_eq!(descriptor.as_object().unwrap().len(), 5);
    assert_eq!(page["timeline"][0]["id"], comments[4]);
    assert_eq!(page["timeline"][0]["secrets"], json!([]));
    assert_eq!(page["has_more"], true);
    assert!(!page.to_string().contains(&old_secret));
    let before = json!({"task_id":f.task,"limit":2,"before":page["next_cursor"]});
    let older = http(&router, &session, &detail, "older", before.clone()).await;
    assert_eq!(older["result"]["timeline"][0]["id"], comments[2]);
    let anchor = json!({"task_id":f.task,"limit":2,"timeline_anchor":comments[1]});
    let anchored = http(&router, &session, &detail, "anchor", anchor.clone()).await;
    assert_eq!(anchored["result"]["timeline"][1]["id"], comments[1]);
    assert_eq!(
        anchored["result"]["timeline"][1]["secrets"][0]["secret_id"],
        old_secret
    );
    assert_carrier_match(
        &f,
        &mut wire,
        &key,
        &detail,
        [before, anchor],
        [older, anchored],
    )
    .await;
    assert_route_refusals(&router, &session, &get, &detail, &f.task).await;
    assert!(f.sql_reads.lock().unwrap().contains(&json!("first")));
    wire.close(&f.intake);
    runtime.shutdown();
}

pub(super) async fn assert_opening(response: Response) -> String {
    let bytes = axum::body::to_bytes(response.into_body(), 256 * 1024)
        .await
        .unwrap();
    let opening: Value = serde_json::from_slice(&bytes).unwrap();
    let greeting = &opening["greeting"];
    assert_eq!(greeting["api_version"], crate::api::API_VERSION);
    let capabilities = greeting["capabilities"].as_array().unwrap();
    assert!(capabilities.contains(&json!("tasks.secretDetail")));
    assert!(capabilities.contains(&json!("tasks.secretAttachments")));
    let operations = &opening["transport"]["operation_ids"];
    super::super::advertised::assert_advertised_operations(operations, true);
    assert!(operations
        .as_array()
        .unwrap()
        .contains(&json!("tasks_secretDetail")));
    opening["session_id"].as_str().unwrap().to_owned()
}

async fn assert_carrier_match(
    f: &Fixture,
    wire: &mut testing::ChannelWire,
    key: &str,
    call: &WireCall,
    selected: [Value; 2],
    expected: [Value; 2],
) {
    for (index, (params, answer)) in selected.into_iter().zip(expected).enumerate() {
        let rtc = web_rtc(&f.intake, wire, key, call, &format!("rtc-{index}"), params).await;
        assert_eq!(rtc["ok"], true, "{rtc}");
        assert_eq!(rtc["result"], answer["result"]);
    }
}

async fn assert_route_refusals(
    router: &Router,
    session: &str,
    get: &WireCall,
    detail: &WireCall,
    task: &str,
) {
    let (status, _) =
        resource_json(router, "GET", &get.path, session, Some(json!({"limit":2}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = resource_json(
        router,
        "POST",
        &detail.path,
        session,
        Some(json!({"task_id":"task-foreign"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = resource_json(
        router,
        "POST",
        &detail.path,
        session,
        Some(json!({"before":"x".repeat(8192)})),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    for params in [
        json!({"task_id":task,"limit":101}),
        json!({"task_id":task,"timeline_anchor":"tc-foreign"}),
        json!({"task_id":task,"before":"malformed"}),
        json!({"task_id":task,"before":"malformed","timeline_anchor":"tc-foreign"}),
    ] {
        let refused = http(router, session, detail, "refused", params).await;
        assert_eq!(refused["error_code"], "invalid_params", "{refused}");
        assert!(refused.get("result").is_none());
    }
}
