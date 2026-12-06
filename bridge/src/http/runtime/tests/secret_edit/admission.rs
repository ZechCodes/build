use super::*;

#[tokio::test]
async fn secret_edit_archived_source_refuses_apply_and_admits_only_exact_recovery() {
    let fixture = Fixture::new().await;
    fixture.archive();
    fixture
        .assert_refused(&fixture.apply(), "project_archived")
        .await;
    for (field, value) in [
        ("sealed_payload", json!("synthetic")),
        ("value_mode", json!("keep")),
        ("value", json!(null)),
        ("destination", json!({"mode": "keep"})),
        ("expiry", json!({"mode": "keep"})),
        ("device_id", json!(DEVICE)),
    ] {
        let mut receipt = fixture.receipt();
        receipt[field] = value;
        fixture.assert_refused(&receipt, "invalid_params").await;
    }

    let mut wrong = fixture.receipt();
    wrong["source"]["project_id"] = json!("other-project");
    fixture.assert_refused(&wrong, "unavailable").await;
    fixture.assert_no_delivery();
    let (_, http) = fixture.via_http(fixture.receipt()).await;
    let rtc = fixture.via_rtc(&fixture.receipt()).await;
    assert_eq!(
        http["result"],
        json!({"status": "abandoned", "revision": fixture.revision + 1})
    );
    assert_eq!(http["result"], rtc["result"]);
    assert_eq!(
        *fixture.witness.recovered.lock().unwrap(),
        [fixture.revision; 2]
    );
    assert_eq!(fixture.witness.opened.load(Ordering::SeqCst), 0);
    assert!(fixture.witness.applied.lock().unwrap().is_empty());
}

#[tokio::test]
async fn secret_edit_keep_only_and_replacement_have_typed_writer_inputs() {
    let fixture = Fixture::new().await;
    let mut replace = fixture.apply();
    let expires_at = time::OffsetDateTime::now_utc().unix_timestamp() + 120;
    replace["expiry"] = json!({"mode": "set", "expires_at": expires_at});
    let mut keep = replace.clone();
    keep["value_mode"] = json!("keep");
    keep.as_object_mut().unwrap().remove("sealed_payload");
    for body in [&replace, &keep] {
        let (_, http) = fixture.via_http(body.clone()).await;
        let rtc = fixture.via_rtc(body).await;
        assert_eq!(
            http["result"],
            json!({"status":"accepted","revision":fixture.revision+1,"expires_at":expires_at})
        );
        assert_eq!(http["result"], rtc["result"]);
    }
    assert_eq!(fixture.witness.opened.load(Ordering::SeqCst), 2);
    assert_eq!(
        *fixture.witness.applied.lock().unwrap(),
        [true, true, false, false]
    );
}

#[tokio::test]
async fn secret_edit_carriers_refuse_invalid_stale_and_foreign_inputs_before_opening() {
    let fixture = Fixture::new().await;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    for (field, value, code) in [
        ("actor", json!("fixture-agent"), "unavailable"),
        ("device_id", json!("different-device"), "unavailable"),
        (
            "source",
            json!({"scope":"project","project_id":"other-project"}),
            "unavailable",
        ),
        (
            "source",
            json!({"scope":"task_attachments","project_id":PROJECT}),
            "unavailable",
        ),
        ("expected_revision", json!(0), "invalid_params"),
        ("expected_revision", json!(fixture.revision + 1), "conflict"),
        ("operation_id", json!("invalid"), "invalid_params"),
        (
            "expiry",
            json!({"mode":"set","expires_at":now+5}),
            "invalid_params",
        ),
        (
            "expiry",
            json!({"mode":"set","expires_at":now+2_592_001+60}),
            "invalid_params",
        ),
        (
            "expiry",
            json!({"mode":"set","expires_at":i64::MAX}),
            "invalid_params",
        ),
        (
            "destination",
            json!({"mode":"set","grant":{"scope":"task_attachments","project_id":PROJECT}}),
            "invalid_params",
        ),
        (
            "destination",
            json!({"mode":"set","grant":{"scope":"project","project_id":"other-project"}}),
            "unavailable",
        ),
        (
            "destination",
            json!({"mode":"set","grant":{"scope":"agent","project_id":PROJECT,"owner_id":"forged-owner","agent_id":"agent","conversation_id":"conversation","generation":"old"}}),
            "unavailable",
        ),
        ("value_mode", json!("keep"), "invalid_params"),
        ("sealed_payload", json!(null), "invalid_params"),
        ("unknown", json!("synthetic"), "invalid_params"),
    ] {
        let mut apply = fixture.apply();
        apply[field] = value;
        fixture.assert_refused(&apply, code).await;
    }
    let mut noop = fixture.apply();
    noop["value_mode"] = json!("keep");
    noop.as_object_mut().unwrap().remove("sealed_payload");
    fixture.assert_refused(&noop, "invalid_params").await;
    fixture.assert_no_delivery();
}

#[tokio::test]
async fn secret_edit_caps_both_carriers_and_reserves_permit_before_opening() {
    use crate::secrets::upload::MAX_EDIT_REQUEST_BYTES;

    let fixture = Fixture::new().await;
    let mut oversize = fixture.apply();
    oversize["sealed_payload"] = json!("x".repeat(MAX_EDIT_REQUEST_BYTES));
    let (status, http) = fixture.via_http(oversize.clone()).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(http["error_code"], "request_too_large");
    assert_eq!(
        fixture.via_rtc(&oversize).await["error_code"],
        "invalid_params"
    );

    // Raw HTTP padding is part of the route budget although JSON normalizes it away.
    let mut padded = fixture.receipt();
    padded.as_object_mut().unwrap().remove("secret_id");
    let mut body = padded.to_string();
    body.push_str(&" ".repeat(MAX_EDIT_REQUEST_BYTES + 1 - body.len()));
    let response = edit_request(&fixture.router, &fixture.http_id, Body::from(body)).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let permits = fixture.service.hold_edit_jobs_for_test();
    fixture.assert_refused(&fixture.apply(), "busy").await;
    fixture.assert_no_delivery();
    assert_eq!(
        fixture.via_rtc(&fixture.receipt()).await["result"]["status"],
        "abandoned"
    );
    drop(permits);
    assert_eq!(fixture.via_rtc(&fixture.apply()).await["ok"], true);
}

#[tokio::test]
async fn secret_edit_rejects_retired_openings_and_internal_or_agent_ingress() {
    let fixture = Fixture::new().await;
    let params = fixture.apply();
    for label in ["device_user", "fixture-coding-agent"] {
        let caller = crate::execution::CallContext::detached(label);
        let frame = Invocation::decode_test_edit(&params)
            .unwrap()
            .into_frame(label, 1);
        let reply = fixture.handler.call(caller, frame);
        assert_eq!(reply["error_code"], "unavailable");
        assert_eq!(reply["error"], "unauthorized");
    }
    let caller = VerifiedCaller::verified_relay("other-device", Opening::new());
    let wrong = fixture.execution.sessions().open(caller).unwrap();
    let reply = call_with_session(&fixture, &wrong, &params);
    assert_eq!(reply["error"], "unauthorized");

    fixture.http_live.store(false, Ordering::SeqCst);
    let (status, http) = fixture.via_http(params.clone()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(http["error_code"], "invalid_credential");
    fixture.rtc.opening().invalidate();
    let (sink, _) = reply_sink();
    assert!(fixture
        .execution
        .sessions()
        .request(&fixture.rtc, sink, None)
        .is_err());
    fixture.assert_no_delivery();
}

fn call_with_session(fixture: &Fixture, session: &SessionLease, body: &Value) -> Value {
    let (sink, _received) = reply_sink();
    let request = fixture
        .execution
        .sessions()
        .request(session, sink, None)
        .unwrap();
    let caller = crate::execution::CallContext::from_request(&request);
    let frame = Invocation::decode_test_edit(body)
        .unwrap()
        .into_frame(session.id(), 1);
    fixture.handler.call(caller, frame)
}

#[tokio::test]
async fn secret_edit_off_lock_opening_rechecks_authority_on_both_contexts() {
    let fixture = Fixture::new().await;
    let http_live = fixture.http_live.clone();
    let http_proof = authority_with(http_live.clone(), Duration::from_secs(60));
    let http_session = fixture
        .execution
        .sessions()
        .open(http_proof.caller())
        .unwrap();
    let rtc_opening = fixture.rtc.opening().clone();
    for (session, retire) in [
        (
            &http_session,
            Box::new(move || http_live.store(false, Ordering::SeqCst)) as Box<dyn FnOnce() + Send>,
        ),
        (
            &fixture.rtc,
            Box::new(move || {
                rtc_opening.invalidate();
            }) as Box<dyn FnOnce() + Send>,
        ),
    ] {
        let state = fixture.app.clone();
        *fixture.witness.during_open.lock().unwrap() = Some(Box::new(move || {
            assert!(state.try_lock().is_ok(), "seal opening held the app lock");
            retire();
        }));
        let outcome = call_with_session(&fixture, session, &fixture.apply());
        assert_eq!(outcome["error"], "unauthorized");
    }
    assert_eq!(fixture.witness.opened.load(Ordering::SeqCst), 2);
    assert!(fixture.witness.applied.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn secret_edit_paused_opening_leaves_fast_reads_and_source_changes_free() {
    let fixture = Arc::new(Fixture::new().await);
    let (gate, release) = crate::test_support::off_lock::OffLockGate::new();
    *fixture.witness.during_open.lock().unwrap() = Some(Box::new(move || gate.arrive()));
    let worker = {
        let fixture = fixture.clone();
        tokio::spawn(async move { fixture.via_rtc(&fixture.apply()).await })
    };
    let release = tokio::task::spawn_blocking(move || {
        release.wait_for_arrival();
        release
    })
    .await
    .unwrap();
    let read = tokio::time::timeout(Duration::from_millis(100), async {
        let (sink, received) = reply_sink();
        let request = fixture
            .execution
            .sessions()
            .request(&fixture.rtc, sink, None)
            .unwrap();
        let mut call = fixture
            .execution
            .submit(
                request,
                Invocation::decode("project.list", &json!({})).unwrap(),
            )
            .await
            .unwrap();
        call.reply().await.unwrap();
        let reply: Value = serde_json::from_slice(received.try_recv().unwrap().bytes()).unwrap();
        assert_eq!(reply["ok"], true);
    })
    .await;
    let archive = {
        let fixture = fixture.clone();
        tokio::task::spawn_blocking(move || fixture.archive())
    };
    let archived = tokio::time::timeout(Duration::from_secs(3), archive).await;
    release.release();
    assert!(read.is_ok(), "a fast snapshot read stalled behind the edit");
    archived
        .expect("the source writer must run during seal opening")
        .unwrap();
    assert_eq!(worker.await.unwrap()["error_code"], "project_archived");
    assert!(fixture.witness.applied.lock().unwrap().is_empty());
}

#[tokio::test]
async fn secret_edit_test_registration_is_excluded_from_public_catalogues() {
    let fixture = Fixture::new().await;
    let normal = runtime_with(
        fixture.execution.clone(),
        Arc::new(WitnessVerifier {
            calls: Arc::new(AtomicUsize::new(0)),
            authority: Some(authority()),
        }),
    );
    let router = normal.router();
    let session = open_edit_session(&router).await;
    let response = edit_request(&router, &session, Body::from("{}")).await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        Invocation::decode(METHOD, &fixture.receipt())
            .unwrap_err()
            .code(),
        "unknown_method"
    );
    assert!(!crate::api::v1::methods()
        .iter()
        .any(|(method, _)| *method == METHOD));
    fixture.assert_no_delivery();
}

#[tokio::test]
async fn secret_edit_destination_requires_the_current_agent_owner_and_generation() {
    let fixture = Fixture::new().await;
    let agent = crate::agent::Agent::new(
        "fixture-agent",
        "fixture-owner",
        crate::models::ModelChoice::default(),
        0,
        "2026-01-01T00:00:00Z",
    );
    {
        let conn = fixture.store.writer_for_test();
        conn.execute(
            "INSERT INTO device_owner_projects(owner_id,project_path)
             SELECT ?1,path FROM device_project_ids WHERE project_id=?2",
            rusqlite::params![agent.owner_id, PROJECT],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agents(id,owner_id,ordinal,record) VALUES (?1,?2,0,?3)",
            rusqlite::params![
                agent.id,
                agent.owner_id,
                serde_json::to_string(&agent).unwrap()
            ],
        )
        .unwrap();
    }
    let mut apply = fixture.apply();
    apply["destination"] = json!({"mode":"set", "grant": {
        "scope":"agent","project_id":PROJECT,"owner_id":agent.owner_id,
        "agent_id":agent.id,"conversation_id":agent.conversation_id(),"generation":agent.thread.id,
    }});
    for field in ["owner_id", "generation", "conversation_id"] {
        let mut wrong = apply.clone();
        wrong["destination"]["grant"][field] = json!("forged");
        fixture.assert_refused(&wrong, "unavailable").await;
    }
    fixture.assert_no_delivery();
    let (_, http) = fixture.via_http(apply.clone()).await;
    let rtc = fixture.via_rtc(&apply).await;
    assert_eq!(http["ok"], true, "{http}");
    assert_eq!(rtc["result"], http["result"]);
    assert_eq!(fixture.witness.opened.load(Ordering::SeqCst), 2);
}
