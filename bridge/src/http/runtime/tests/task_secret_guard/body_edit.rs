use super::*;

fn bound_body() -> Fixture {
    use crate::secrets::{TaskStageContext, TaskStageTarget};
    use crate::store::secrets::{
        attach_task_secrets_in, TaskSecretClaim, TaskSecretCreator, TaskSecretOwner,
    };

    let fixture = Fixture::legacy();
    fixture.seed_task_metadata();
    let mut db = rusqlite::Connection::open(fixture.root.path().join("store/build.db")).unwrap();
    db.pragma_update(None, "synchronous", "FULL").unwrap();
    let tx = db.transaction().unwrap();
    attach_task_secrets_in(
        &tx,
        &[REFERENCE.into()],
        &TaskSecretClaim {
            device_id: "synthetic-device",
            creator: &TaskSecretCreator::DeviceUser {
                id: "device_user".into(),
            },
            operation_id: REQUEST,
            owner: TaskSecretOwner {
                project_id: &fixture.project,
                task_id: &fixture.task,
                comment_id: None,
            },
            stage: TaskStageContext::Task(TaskStageTarget::NewBody {
                project_id: fixture.project.clone(),
                draft_id: DRAFT.into(),
            }),
            first_ordinal: 0,
        },
        crate::store::sync::now_ms() / 1000,
    )
    .unwrap();
    tx.commit().unwrap();
    fixture
}

fn clear(fixture: &Fixture) -> WireCall {
    let mut clear = fixture.explicit_clear();
    clear.protected["body"] = json!("Should never land");
    clear.protected["expected_body_hash"] =
        json!("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    clear.protected["expected_secret_ids"] = json!([REFERENCE]);
    clear.protected["draft_id"] = json!(DRAFT);
    clear.protected["operation_id"] = json!(uuid::Uuid::new_v4().to_string());
    clear
}

fn binding(fixture: &Fixture) -> (String, Option<i64>, i64) {
    rusqlite::Connection::open(fixture.root.path().join("store/build.db"))
        .unwrap()
        .query_row(
            "SELECT b.secret_id,r.revoked_at,r.revision FROM secret_task_bindings b
             JOIN secret_records r ON r.id=b.secret_id WHERE b.task_id=?1",
            [&fixture.task],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap()
}

#[tokio::test]
async fn task_secret_body_guard_refuses_clear_of_bound_grant_on_authenticated_http() {
    let fixture = bound_body();
    let runtime = runtime_with(
        fixture.intake.execution(),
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
    let before = fixture.state();
    let prior = binding(&fixture);
    let clear = clear(&fixture);
    let id = "body-clear-http";
    assert_refusal(
        http(&router, &session, &clear, id, clear.protected.clone()).await,
        id,
    );
    fixture.assert_refusals_had_no_effect(before);
    assert_eq!(binding(&fixture), prior);
    runtime.shutdown();
}

#[tokio::test]
async fn task_secret_body_guard_refuses_clear_of_bound_grant_on_encrypted_web_rtc() {
    let fixture = bound_body();
    let mut wire = testing::ChannelWire::open();
    let key = transport::generate_session_key();
    let opening = "task-secret-gate-rtc";
    wire.open_session(
        &fixture.intake,
        opening,
        &testing::session_init(opening, fixture.intake.transport_public_key(), &key),
    )
    .unwrap();
    let before = fixture.state();
    let prior = binding(&fixture);
    let clear = clear(&fixture);
    let id = "body-clear-rtc";
    assert_refusal(
        web_rtc(
            &fixture.intake,
            &mut wire,
            &key,
            &clear,
            id,
            clear.protected.clone(),
        )
        .await,
        id,
    );
    fixture.assert_refusals_had_no_effect(before);
    assert_eq!(binding(&fixture), prior);
    wire.close(&fixture.intake);
}
