use super::*;
use crate::app::AppMutex;
use crate::carrier::{testing, FrameIntake, OutboundEnvelope, SessionSender};
use crate::secrets::upload::{UploadContext, UploadOpener};
use crate::secrets::SecretValue;
use crate::transport;
use serde_json::Value;

mod body_edit;

const DRAFT: &str = "22222222-2222-4222-8222-222222222222";
const REQUEST: &str = "33333333-3333-4333-8333-333333333333";
const REFERENCE: &str = "sec_44444444-4444-4444-8444-444444444444";

struct CountOpen(Arc<AtomicUsize>);
impl UploadOpener for CountOpen {
    fn open(&self, _: &str, _: &UploadContext) -> crate::secrets::Result<SecretValue> {
        self.0.fetch_add(1, Ordering::SeqCst);
        SecretValue::new(b"synthetic carrier fixture".to_vec())
    }
}

struct Fixture {
    root: tempfile::TempDir,
    project: String,
    task: String,
    intake: Arc<FrameIntake>,
    admitted: Arc<Mutex<Vec<Value>>>,
    sql_reads: Arc<Mutex<Vec<Value>>>,
    opened: Arc<AtomicUsize>,
}

impl Fixture {
    fn new() -> Self {
        Self::with_legacy_admission(false)
    }

    fn legacy() -> Self {
        Self::with_legacy_admission(true)
    }

    fn with_legacy_admission(legacy: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let path = std::fs::canonicalize(root.path()).unwrap();
        let repo = crate::git_fixture::init_repo_named(&path, "repo");
        let context =
            crate::harness::HarnessContext::resolved(path.join("mcp.sock"), path.clone()).unwrap();
        let mut app = crate::app::AppState::new_unrooted_configured(
            path.join("worktrees"),
            "main",
            true,
            context,
        )
        .with_task_store(path.join("store"))
        .unwrap();
        let project = app.add_project(repo, "main".into());
        let opened = Arc::new(AtomicUsize::new(0));
        let mut app = app
            .with_secret_vault(&path, "synthetic-device")
            .unwrap()
            .with_sealed_upload_opener(release::opener())
            .with_secret_upload_opener(Arc::new(CountOpen(opened.clone())));
        if legacy {
            app.set_secret_management_for_test(false);
        }
        let store = app.attached_store_for_test().unwrap();
        let key = store
            .writer_for_test()
            .query_row(
                "SELECT path FROM device_project_ids WHERE project_id=?1",
                [&project],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        let task = store
            .create_tracker_task(
                crate::tracker::Task::drafted(
                    &key,
                    "Before",
                    crate::tracker::Actor::User,
                    "2026-12-03T00:00:00Z",
                ),
                &[],
            )
            .unwrap()
            .id;
        let handler = crate::app::AppState::handler(Arc::new(AppMutex::new(app)));
        let admitted = Arc::new(Mutex::new(Vec::new()));
        let observed = admitted.clone();
        handler
            .clock
            .observe_requests(Arc::new(move |frame, phase, _| {
                if phase == "admitted" {
                    observed.lock().unwrap().push(frame.payload["id"].clone());
                }
            }));
        let sql_reads = Arc::new(Mutex::new(Vec::new()));
        let observed = sql_reads.clone();
        let handler = handler.observe_sql(move |frame, _, _| {
            observed.lock().unwrap().push(frame.payload["id"].clone());
        });
        let handler = if legacy {
            handler.with_legacy_task_secret_admission(legacy_protected_request)
        } else {
            handler
        };
        let intake = FrameIntake::new(handler, transport::generate_transport_keypair());
        Self {
            root,
            project,
            task,
            intake,
            admitted,
            sql_reads,
            opened,
        }
    }

    fn state(&self) -> (Vec<i64>, String, usize) {
        let db = rusqlite::Connection::open(self.root.path().join("store/build.db")).unwrap();
        let counts = [
            "tracker_tasks",
            "tracker_comments",
            "tracker_events",
            "tracker_delivery_intents",
            "tracker_delivery_notices",
            "task_secret_receipts",
            "secret_records",
            "secret_audit",
            "secret_task_bindings",
        ]
        .map(|table| {
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
        });
        let task = db
            .query_row(
                "SELECT record FROM tracker_tasks WHERE id=?1",
                [&self.task],
                |row| row.get(0),
            )
            .unwrap();
        let blobs = std::fs::read_dir(self.root.path().join("secrets"))
            .unwrap()
            .filter(|entry| {
                entry
                    .as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with("sec_")
            })
            .count();
        (counts.into(), task, blobs)
    }

    fn uploads(&self) -> (Value, Value) {
        let thread = json!({
            "request_id":REQUEST, "device_id":"synthetic-device", "creator":"device_user",
            "scope":{"owner_id":self.project,"conversation_id":"draft","generation":"draft","draft_id":DRAFT},
            "grant":{"scope":"project","project_id":self.project},
            "name":"SYNTHETIC_GATE_TEST","sealed_payload":"synthetic-envelope"
        });
        let mut task = thread.clone();
        task["scope"] =
            json!({"kind":"task","target":"new_body","project_id":self.project,"draft_id":DRAFT});
        (thread, task)
    }

    fn writes(&self) -> [WireCall; 4] {
        let (thread, upload) = self.uploads();
        [
            WireCall::new(
                "secrets.create",
                "POST",
                "/v1/secrets".into(),
                thread,
                upload,
            ),
            self.protected_create(),
            WireCall::with_fields(
                "tasks.update",
                "PATCH",
                format!("/v1/tasks/{}", self.task),
                json!({"task_id":self.task,"body":"Ordinary edit"}),
                json!([REFERENCE]),
            ),
            WireCall::with_fields(
                "tasks.comment",
                "POST",
                format!("/v1/tasks/{}/comments", self.task),
                json!({"task_id":self.task,"body":"Ordinary comment"}),
                json!([REFERENCE]),
            ),
        ]
    }

    fn protected_create(&self) -> WireCall {
        let mut call = WireCall::with_fields(
            "tasks.create",
            "POST",
            format!("/v1/projects/{}/tasks", self.project),
            json!({"project_id":self.project,"title":"Ordinary create"}),
            json!([REFERENCE]),
        );
        call.protected["assignee"] = json!({"kind":"new_workspace"});
        call
    }

    fn seed_task_metadata(&self) {
        use crate::secrets::{
            GrantScope, SecretContext, SecretRecord, TaskStageContext, TaskStageTarget,
        };
        use crate::store::secrets::{stage_task_secret_in, TaskSecretCreator, TaskSecretRecord};

        let mut db = rusqlite::Connection::open(self.root.path().join("store/build.db")).unwrap();
        db.pragma_update(None, "synchronous", "FULL").unwrap();
        let tx = db.transaction().unwrap();
        stage_task_secret_in(
            &tx,
            &TaskSecretRecord {
                creator: TaskSecretCreator::DeviceUser {
                    id: "device_user".into(),
                },
                record: SecretRecord {
                    context: SecretContext {
                        id: REFERENCE.into(),
                        device_id: "synthetic-device".into(),
                        creator: "device_user".into(),
                        name: "SYNTHETIC_METADATA_FIXTURE".into(),
                        ttl_seconds: None,
                        grant: GrantScope::Project {
                            project_id: self.project.clone(),
                        },
                        stage: TaskStageContext::Task(TaskStageTarget::NewBody {
                            project_id: self.project.clone(),
                            draft_id: DRAFT.into(),
                        }),
                    },
                    created_at: crate::store::sync::now_ms() / 1000,
                    attached_at: None,
                    expires_at: None,
                    revoked_at: None,
                    revocation_reason: None,
                    message_operation_id: None,
                    revision: 1,
                    upload_request_id: REQUEST.into(),
                    upload_digest: Some("ab".repeat(32)),
                    blob_present: true,
                },
            },
        )
        .unwrap();
        tx.commit().unwrap();
    }

    fn assert_metadata_untouched(&self) {
        let db = rusqlite::Connection::open(self.root.path().join("store/build.db")).unwrap();
        let (revoked_at, revision, receipts): (Option<i64>, i64, i64) = db
            .query_row(
                "SELECT revoked_at,revision,(SELECT count(*) FROM secret_revocations)
             FROM secret_records WHERE id=?1",
                [REFERENCE],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!((revoked_at, revision, receipts), (None, 1, 0));
        assert!(self.sql_reads.lock().unwrap().is_empty());
    }

    fn metadata_calls(&self) -> [WireCall; 3] {
        let scope = json!({"project_id":self.project});
        [
            (
                "secrets.list",
                "/v1/secret-queries".into(),
                json!({"scope":scope}),
            ),
            (
                "secrets.audit",
                format!("/v1/secrets/{REFERENCE}/audit-queries"),
                json!({"scope":scope,"secret_id":REFERENCE}),
            ),
            (
                "secrets.revoke",
                format!("/v1/secrets/{REFERENCE}/revocations"),
                json!({"scope":scope,"secret_id":REFERENCE,"operation_id":REQUEST}),
            ),
        ]
        .map(|(method, path, ordinary)| {
            let mut protected = ordinary.clone();
            protected["scope"]["task_attachments"] = json!(true);
            WireCall::new(method, "POST", path, ordinary, protected)
        })
    }

    fn management_calls(&self) -> [WireCall; 2] {
        let [_, audit, revoke] = self.metadata_calls();
        [audit, revoke].map(|mut call| {
            call.protected = call.ordinary.clone();
            call.protected["scope"]["kind"] = json!("task");
            call
        })
    }

    fn explicit_clear(&self) -> WireCall {
        let params = json!({"task_id":self.task,"secret_ids":[]});
        WireCall::new(
            "tasks.update",
            "PATCH",
            format!("/v1/tasks/{}", self.task),
            Value::Null,
            params,
        )
    }

    fn assert_refusals_had_no_effect(&self, before: (Vec<i64>, String, usize)) {
        assert!(
            self.admitted.lock().unwrap().is_empty(),
            "protected work entered a worker"
        );
        assert_eq!(self.opened.load(Ordering::SeqCst), 0);
        assert_eq!(self.state(), before);
    }

    fn assert_ordinary_writes_ran(&self) {
        assert_eq!(self.admitted.lock().unwrap().len(), 4);
        assert_eq!(self.opened.load(Ordering::SeqCst), 1);
        let (counts, task, blobs) = self.state();
        assert_eq!(counts[0], 2);
        assert_eq!(counts[1], 1);
        assert_eq!(counts[3..], [0, 0, 0, 1, 1, 0]);
        assert!(task.contains("Ordinary edit"));
        assert_eq!(blobs, 1);
    }
}

fn legacy_protected_request(method: &str, params: &Value) -> bool {
    match method {
        "secrets.create" => params["scope"]["kind"] == "task",
        "secrets.list" | "secrets.audit" | "secrets.revoke" => {
            params["scope"]["task_attachments"] == true
        }
        "tasks.create" | "tasks.update" | "tasks.comment" => {
            crate::execution::dispatch::has_task_secret_write_fields(params)
        }
        _ => false,
    }
}

struct WireCall {
    method: &'static str,
    verb: &'static str,
    path: String,
    ordinary: Value,
    protected: Value,
}

impl WireCall {
    fn new(
        method: &'static str,
        verb: &'static str,
        path: String,
        ordinary: Value,
        protected: Value,
    ) -> Self {
        Self {
            method,
            verb,
            path,
            ordinary,
            protected,
        }
    }

    fn with_fields(
        method: &'static str,
        verb: &'static str,
        path: String,
        ordinary: Value,
        ids: Value,
    ) -> Self {
        let mut protected = ordinary.clone();
        protected["secret_ids"] = ids;
        protected["draft_id"] = json!(DRAFT);
        protected["operation_id"] = json!(REQUEST);
        if method == "tasks.update" {
            protected["expected_secret_ids"] = json!([]);
            protected["expected_body_hash"] =
                json!("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        }
        Self::new(method, verb, path, ordinary, protected)
    }
}

#[track_caller]
fn assert_refusal(mut reply: Value, id: &str) {
    let epoch = reply.as_object_mut().unwrap().remove("bridge_epoch");
    assert_eq!(epoch, Some(json!(crate::bridge_epoch::current())));
    assert_eq!(
        reply,
        json!({"id":id,"ok":false,"error":"Task secret writes are not supported",
            "error_code":"unsupported_feature","retryable":false})
    );
}

async fn http(
    router: &Router,
    session: &str,
    call: &WireCall,
    id: &str,
    mut params: Value,
) -> Value {
    if call.method.starts_with("tasks.") {
        let body = params.as_object_mut().unwrap();
        body.remove("project_id");
        body.remove("task_id");
    }
    if call.method == "secrets.audit" || call.method == "secrets.revoke" {
        params.as_object_mut().unwrap().remove("secret_id");
    }
    let mut request = Request::builder()
        .method(call.verb)
        .uri(&call.path)
        .header(AUTHORIZATION, "Bearer account-bound-token")
        .header("X-Build-Session", session)
        .header("X-Build-Request-Id", id)
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(params.to_string()))
        .unwrap();
    request
        .extensions_mut()
        .insert(super::super::super::listener::OutputAuthority::default());
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
        .await
        .unwrap();
    let reply: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(status, StatusCode::OK, "{reply}");
    reply
}

async fn web_rtc(
    intake: &FrameIntake,
    wire: &mut testing::ChannelWire,
    key: &str,
    call: &WireCall,
    id: &str,
    params: Value,
) -> Value {
    wire.accept(
        intake,
        testing::client_request(
            key,
            "task-secret-gate-rtc",
            "data",
            json!({"method":call.method,"id":id,"params":params}),
        ),
    )
    .await
    .unwrap();
    tokio::time::timeout(testing::PATIENCE, async {
        loop {
            let next = wire.outbound.recv().await.unwrap();
            if matches!(next, OutboundEnvelope::SessionAccept { .. }) {
                continue;
            }
            let reply = SessionSender::decrypt_push(key, &next);
            if reply.get("ok").is_some() {
                return reply;
            }
        }
    })
    .await
    .expect("the WebRTC request gets a final reply")
}

#[tokio::test]
async fn task_secret_guard_refuses_http_before_side_effects() {
    let fixture = Fixture::legacy();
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
    let calls = fixture.writes();
    for (i, call) in calls.iter().enumerate() {
        let id = format!("http-protected-{i}");
        assert_refusal(
            http(&router, &session, call, &id, call.protected.clone()).await,
            &id,
        );
    }
    let clear = fixture.explicit_clear();
    let reply = http(
        &router,
        &session,
        &clear,
        "http-explicit-clear",
        clear.protected.clone(),
    )
    .await;
    assert_refusal(reply, "http-explicit-clear");
    fixture.assert_refusals_had_no_effect(before);
    for (i, call) in calls.iter().enumerate() {
        let id = format!("http-ordinary-{i}");
        let reply = http(&router, &session, call, &id, call.ordinary.clone()).await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["id"], id);
    }
    fixture.assert_ordinary_writes_ran();
    runtime.shutdown();
}

#[tokio::test]
async fn task_secret_guard_refuses_web_rtc_before_side_effects() {
    let fixture = Fixture::legacy();
    let mut wire = testing::ChannelWire::open();
    let key = transport::generate_session_key();
    let id = "task-secret-gate-rtc";
    wire.open_session(
        &fixture.intake,
        id,
        &testing::session_init(id, fixture.intake.transport_public_key(), &key),
    )
    .unwrap();
    let before = fixture.state();
    let calls = fixture.writes();
    for (i, call) in calls.iter().enumerate() {
        let id = format!("rtc-protected-{i}");
        assert_refusal(
            web_rtc(
                &fixture.intake,
                &mut wire,
                &key,
                call,
                &id,
                call.protected.clone(),
            )
            .await,
            &id,
        );
    }
    let clear = fixture.explicit_clear();
    let mut params = clear.protected.clone();
    params["task_secret_writes_enabled"] = json!(true);
    let reply = web_rtc(
        &fixture.intake,
        &mut wire,
        &key,
        &clear,
        "rtc-explicit-clear",
        params,
    )
    .await;
    assert_refusal(reply, "rtc-explicit-clear");
    fixture.assert_refusals_had_no_effect(before);
    for (i, call) in calls.iter().enumerate() {
        let id = format!("rtc-ordinary-{i}");
        let reply = web_rtc(
            &fixture.intake,
            &mut wire,
            &key,
            call,
            &id,
            call.ordinary.clone(),
        )
        .await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["id"], id);
    }
    fixture.assert_ordinary_writes_ran();
    wire.close(&fixture.intake);
}

#[test]
fn task_secret_guard_keeps_individual_markers_in_http_normalization() {
    for (method, ordinary) in [
        (
            "tasks.create",
            json!({"project_id":"proj-1","title":"Synthetic"}),
        ),
        (
            "tasks.update",
            json!({"task_id":"task-00000000000000000000000001"}),
        ),
        (
            "tasks.comment",
            json!({"task_id":"task-00000000000000000000000001","body":"Synthetic"}),
        ),
    ] {
        for (field, value) in [
            ("secret_ids", json!([])),
            ("draft_id", json!(DRAFT)),
            ("operation_id", json!(REQUEST)),
        ] {
            let mut protected = ordinary.clone();
            protected[field] = value.clone();
            let decoded = Invocation::decode(method, &protected).unwrap();
            assert_eq!(decoded.params()[field], value);
            protected[field] = Value::Null;
            assert!(
                Invocation::decode(method, &protected).is_err(),
                "{method} {field}"
            );
        }
    }
    let decoded = Invocation::decode(
        "tasks.update",
        &json!({"task_id":"task-00000000000000000000000001","expected_secret_ids":[]}),
    )
    .unwrap();
    assert_eq!(decoded.params()["expected_secret_ids"], json!([]));
}

#[tokio::test]
async fn task_secret_guard_refuses_metadata_on_authenticated_http() {
    let fixture = Fixture::legacy();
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
    let session = opening_id(opened).await;
    fixture.seed_task_metadata();
    let before = fixture.state();
    let calls = fixture.metadata_calls();
    for call in &calls {
        assert_refusal(
            http(&router, &session, call, call.method, call.protected.clone()).await,
            call.method,
        );
    }
    for call in fixture.management_calls() {
        let reply = http(
            &router,
            &session,
            &call,
            "management",
            call.protected.clone(),
        )
        .await;
        assert_eq!(reply["error_code"], "unsupported_feature", "{reply}");
        assert_eq!(reply["error"], "Secret management is not supported");
    }
    fixture.assert_refusals_had_no_effect(before);
    fixture.assert_metadata_untouched();
    let legacy = http(
        &router,
        &session,
        &calls[0],
        "legacy-list",
        calls[0].ordinary.clone(),
    )
    .await;
    assert_eq!(legacy["ok"], true, "{legacy}");
    assert_eq!(*fixture.sql_reads.lock().unwrap(), [json!("legacy-list")]);
    runtime.shutdown();
}

#[tokio::test]
async fn task_secret_guard_refuses_metadata_on_encrypted_web_rtc() {
    let fixture = Fixture::legacy();
    let mut wire = testing::ChannelWire::open();
    let key = transport::generate_session_key();
    let id = "task-secret-gate-rtc";
    wire.open_session(
        &fixture.intake,
        id,
        &testing::session_init(id, fixture.intake.transport_public_key(), &key),
    )
    .unwrap();
    fixture.seed_task_metadata();
    let before = fixture.state();
    let calls = fixture.metadata_calls();
    for call in &calls {
        assert_refusal(
            web_rtc(
                &fixture.intake,
                &mut wire,
                &key,
                call,
                call.method,
                call.protected.clone(),
            )
            .await,
            call.method,
        );
    }
    for call in fixture.management_calls() {
        let reply = web_rtc(
            &fixture.intake,
            &mut wire,
            &key,
            &call,
            "management",
            call.protected.clone(),
        )
        .await;
        assert_eq!(reply["error_code"], "unsupported_feature", "{reply}");
        assert_eq!(reply["error"], "Secret management is not supported");
    }
    fixture.assert_refusals_had_no_effect(before);
    fixture.assert_metadata_untouched();
    let legacy = web_rtc(
        &fixture.intake,
        &mut wire,
        &key,
        &calls[0],
        "legacy-list",
        calls[0].ordinary.clone(),
    )
    .await;
    assert_eq!(legacy["ok"], true, "{legacy}");
    assert_eq!(*fixture.sql_reads.lock().unwrap(), [json!("legacy-list")]);
    wire.close(&fixture.intake);
}

#[tokio::test]
async fn task_secret_guard_refuses_each_lone_write_marker_on_http() {
    let fixture = Fixture::legacy();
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
    let session = opening_id(opened).await;
    let before = fixture.state();
    for call in &fixture.writes()[1..] {
        assert_lone_markers_http(&router, &session, call).await;
    }
    fixture.assert_refusals_had_no_effect(before);
    runtime.shutdown();
}

async fn assert_lone_markers_http(router: &Router, session: &str, call: &WireCall) {
    for field in [
        "secret_ids",
        "draft_id",
        "operation_id",
        "expected_secret_ids",
    ] {
        let value = &call.protected[field];
        if value.is_null() {
            continue;
        }
        let mut params = call.ordinary.clone();
        params[field] = value.clone();
        let id = format!("{}-{field}", call.method);
        assert_refusal(http(router, session, call, &id, params).await, &id);
    }
}

mod detail;

mod release;
