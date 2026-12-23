mod admission;
mod atomic;
mod registration;
mod rescope;

use super::*;
use crate::app::AppMutex;
use crate::execution::session::{DeliveryError, Opening, ReplySink, VerifiedCaller};
use crate::secrets::edit::{EditReply, ReceiptIntent};
use crate::secrets::upload::{EditContext, EditExpiry};
use crate::secrets::{
    EditAdmission, EditOpener, EditWriter, GrantScope, Replacement, SecretContext, SecretService,
    SecretValue, StageContext,
};
use crate::store::secrets::management::ManagementTarget;
use crate::store::Store;
use rusqlite::Transaction;
use serde_json::Value;
use std::sync::mpsc;
use std::time::Duration;

const METHOD: &str = "secrets.edit";
const SECRET_ID: &str = "sec_44444444-4444-4444-8444-444444444444";
// Durable fixture writes and dispatcher scheduling share the test host.
const RTC_EDIT_WATCHDOG: Duration = Duration::from_secs(30);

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

const DEVICE: &str = "device-1";
const PROJECT: &str = "fixture-project";
const OPERATION: &str = "33333333-3333-4333-8333-333333333333";
const SYNTHETIC: &[u8] = b"synthetic edit fixture";
const REPLACEMENT: &[u8] = b"synthetic replacement fixture";

#[derive(Default)]
struct Witness {
    opened: AtomicUsize,
    applied: Mutex<Vec<bool>>,
    recovered: Mutex<Vec<i64>>,
    during_open: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl EditOpener for Witness {
    fn open_edit(&self, sealed: &str, _: &EditContext) -> crate::secrets::Result<SecretValue> {
        assert_eq!(sealed, "synthetic-seal");
        self.opened.fetch_add(1, Ordering::SeqCst);
        let hook = self.during_open.lock().unwrap().take();
        if let Some(hook) = hook {
            hook();
        }
        SecretValue::new(REPLACEMENT.to_vec())
    }
}

impl EditWriter for Witness {
    fn replay_apply(
        &self,
        _: &Transaction<'_>,
        _: &EditContext,
        _: Option<&[u8; 32]>,
    ) -> crate::secrets::Result<Option<EditReply>> {
        Ok(None)
    }

    fn apply(
        &self,
        tx: &Transaction<'_>,
        context: &EditContext,
        source: &ManagementTarget,
        replacement: Option<Replacement>,
    ) -> crate::secrets::Result<EditReply> {
        assert_full_writer(tx);
        assert_eq!(source.current.revision, context.expected_revision);
        if let Some(replacement) = &replacement {
            use sha2::{Digest, Sha256};
            assert!(replacement.bytes.as_bytes() == REPLACEMENT);
            assert_eq!(
                replacement.sealed_digest,
                <[u8; 32]>::from(Sha256::digest(b"synthetic-seal"))
            );
        }
        self.applied.lock().unwrap().push(replacement.is_some());
        let expires_at = match context.expiry {
            EditExpiry::Keep {} => source.current.expires_at,
            EditExpiry::None {} => None,
            EditExpiry::Set { expires_at } => Some(expires_at),
        };
        Ok(EditReply::Accepted {
            revision: source.current.revision + 1,
            expires_at,
            successor: None,
        })
    }

    fn recover(
        &self,
        tx: &Transaction<'_>,
        intent: &ReceiptIntent,
        source: &ManagementTarget,
    ) -> crate::secrets::Result<EditReply> {
        assert_full_writer(tx);
        assert_eq!(intent.actor, "device_user");
        assert_eq!(intent.operation_id, OPERATION);
        assert_eq!(intent.secret_id, source.current.id);
        assert_eq!(intent.expected_revision, source.current.revision);
        self.recovered.lock().unwrap().push(source.current.revision);
        Ok(EditReply::Abandoned {
            revision: source.current.revision + 1,
        })
    }
}

fn assert_full_writer(tx: &Transaction<'_>) {
    assert!(!tx.is_autocommit());
    let synchronous: i64 = tx
        .pragma_query_value(None, "synchronous", |row| row.get(0))
        .unwrap();
    assert_eq!(synchronous, 2);
}

struct Fixture {
    _root: tempfile::TempDir,
    app: Arc<AppMutex>,
    store: Store,
    service: SecretService,
    witness: Arc<Witness>,
    handler: FrameHandler,
    execution: Arc<ExecutionService>,
    router: Router,
    http_id: String,
    rtc: SessionLease,
    http_live: Arc<AtomicBool>,
    revision: i64,
    admitted: Arc<Mutex<Vec<Value>>>,
    sql_reads: Arc<Mutex<Vec<Value>>>,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_management(true).await
    }

    async fn with_management(enabled: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let base = root.path();
        let harness =
            crate::harness::HarnessContext::resolved(base.join("mcp.sock"), base.into()).unwrap();
        let app = crate::app::AppState::new_unrooted_configured(
            base.join("worktrees"),
            "main",
            true,
            harness,
        )
        .with_task_store(base.join("store"))
        .unwrap()
        .with_secret_vault(base, DEVICE)
        .unwrap();
        let store = app.attached_store_for_test().unwrap();
        let service = app.secret_service().unwrap();
        let app = Arc::new(AppMutex::new(app));
        let witness = Arc::new(Witness::default());
        {
            let mut app = app.lock().unwrap();
            app.set_secret_management_for_test(enabled);
            app.register_test_secret_edit(EditAdmission {
                opener: witness.clone(),
                writer: Some(witness.clone()),
            });
        }
        let handler = crate::app::AppState::handler(app.clone());
        let admitted = Arc::new(Mutex::new(Vec::new()));
        let observed = admitted.clone();
        handler
            .clock
            .observe_requests(Arc::new(move |frame, phase, _| {
                if phase == "dispatch_start" {
                    observed.lock().unwrap().push(frame.payload["id"].clone());
                }
            }));
        let sql_reads = Arc::new(Mutex::new(Vec::new()));
        let observed = sql_reads.clone();
        let handler = handler.observe_sql(move |frame, _, _| {
            observed.lock().unwrap().push(frame.payload["id"].clone());
        });
        // Startup reconciles the registry from configuration. Seed the committed
        // fixture after startup so that it is the authority seen by both calls.
        seed_project(&store, PROJECT);
        seed_project(&store, "other-project");
        let revision = seed_grant(&service);
        assert_fixture_source(&store, revision);
        let execution = ExecutionService::new(handler.clone());
        let http_live = Arc::new(AtomicBool::new(true));
        let runtime = runtime_with(
            execution.clone(),
            Arc::new(WitnessVerifier {
                calls: Arc::new(AtomicUsize::new(0)),
                authority: Some(authority_with(http_live.clone(), Duration::from_secs(60))),
            }),
        );
        let router = runtime.router();
        let http_id = open_edit_session(&router).await;
        let rtc = execution
            .sessions()
            .open(VerifiedCaller::verified_relay(DEVICE, Opening::new()))
            .unwrap();
        Self {
            _root: root,
            app,
            store,
            service,
            witness,
            handler,
            execution,
            router,
            http_id,
            rtc,
            http_live,
            revision,
            admitted,
            sql_reads,
        }
    }

    fn receipt(&self) -> Value {
        json!({
            "mode": "edit_receipt",
            "source": {"scope": "project", "project_id": PROJECT},
            "secret_id": SECRET_ID,
            "operation_id": OPERATION,
            "expected_revision": self.revision
        })
    }

    fn apply(&self) -> Value {
        let mut request = self.receipt();
        request["mode"] = json!("apply");
        request["device_id"] = json!(DEVICE);
        request["actor"] = json!("device_user");
        request["destination"] = json!({"mode": "keep"});
        request["expiry"] = json!({"mode": "keep"});
        request["value_mode"] = json!("replace");
        request["sealed_payload"] = json!("synthetic-seal");
        request
    }

    fn archive(&self) {
        self.store
            .writer_for_test()
            .execute(
                "UPDATE secret_project_membership SET archived=1 WHERE project_id=?1",
                [PROJECT],
            )
            .unwrap();
    }

    fn assert_no_delivery(&self) {
        assert_eq!(self.witness.opened.load(Ordering::SeqCst), 0);
        assert!(self.witness.applied.lock().unwrap().is_empty());
        assert!(self.witness.recovered.lock().unwrap().is_empty());
    }

    async fn via_http(&self, mut params: Value) -> (StatusCode, Value) {
        params.as_object_mut().unwrap().remove("secret_id");
        reply_body(edit_request(&self.router, &self.http_id, Body::from(params.to_string())).await)
            .await
    }

    async fn via_rtc(&self, params: &Value) -> Value {
        let invocation = match Invocation::decode(METHOD, params) {
            Ok(invocation) => invocation,
            Err(error) => return error.into_reply(json!("rtc-edit")),
        };
        let (sink, received) = reply_sink();
        let request = self
            .execution
            .sessions()
            .request(&self.rtc, sink, None)
            .unwrap();
        let mut call = self.execution.submit(request, invocation).await.unwrap();
        tokio::time::timeout(RTC_EDIT_WATCHDOG, call.reply())
            .await
            .expect("RTC secret edit exceeded the test watchdog")
            .expect("RTC secret edit closed before delivering a reply");
        serde_json::from_slice(
            received
                .recv_timeout(RTC_EDIT_WATCHDOG)
                .expect("RTC secret edit completed without a reply in the sink")
                .bytes(),
        )
        .unwrap()
    }

    async fn assert_refused(&self, params: &Value, code: &str) {
        let (_, http) = self.via_http(params.clone()).await;
        let rtc = self.via_rtc(params).await;
        assert_eq!(http["error_code"], code, "HTTP reply {http}");
        assert_eq!(rtc["error_code"], code, "WebRTC reply {rtc}");
    }
}

fn seed_project(store: &Store, project: &str) {
    store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids(path,project_id) VALUES (?1,?2)",
            rusqlite::params![format!("/fixture/{project}"), project],
        )
        .unwrap();
    crate::store::secrets::seed_current_project_for_test(store, project);
}

fn seed_grant(service: &SecretService) -> i64 {
    service
        .stage(
            SecretContext {
                id: SECRET_ID.into(),
                device_id: DEVICE.into(),
                creator: "device_user".into(),
                name: "SYNTHETIC_EDIT".into(),
                ttl_seconds: None,
                grant: GrantScope::Project {
                    project_id: PROJECT.into(),
                },
                stage: StageContext {
                    owner_id: PROJECT.into(),
                    conversation_id: "fixture-agent".into(),
                    generation: "fixture-generation".into(),
                    draft_id: None,
                },
            },
            SecretValue::new(SYNTHETIC.to_vec()).unwrap(),
            uuid::Uuid::new_v4().to_string(),
            "ab".repeat(32),
        )
        .unwrap();
    service
        .attach(&[SECRET_ID.into()], &uuid::Uuid::new_v4().to_string())
        .unwrap()[0]
        .revision
}

fn assert_fixture_source(store: &Store, revision: i64) {
    use crate::store::secrets::inventory::InventoryQuery;

    let page = store
        .writer()
        .secret_inventory_page(
            DEVICE,
            &InventoryQuery::Project {
                project_id: PROJECT.into(),
                include_task_attachments: false,
                secret_ids: Some(vec![SECRET_ID.into()]),
                limit: 1,
                after: None,
            },
        )
        .unwrap();
    assert_eq!(page.secrets.len(), 1);
    assert_eq!(page.secrets[0].revision, revision);
}

struct Sink(mpsc::Sender<EncodedEvent>);
impl ReplySink for Sink {
    fn try_send(&self, reply: EncodedEvent) -> Result<(), DeliveryError> {
        self.0.send(reply).map_err(|_| DeliveryError::Closed)
    }
}
fn reply_sink() -> (Arc<Sink>, mpsc::Receiver<EncodedEvent>) {
    let (sender, receiver) = mpsc::channel();
    (Arc::new(Sink(sender)), receiver)
}

async fn open_edit_session(router: &Router) -> String {
    let opened = router
        .clone()
        .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
        .await
        .unwrap();
    assert_eq!(opened.status(), StatusCode::CREATED);
    opening_id(opened).await
}

async fn reply_body(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 16 * 1024)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}
