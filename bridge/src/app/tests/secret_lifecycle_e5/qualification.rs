//! The public management routes and private release socket share one live store.
use super::*;
use crate::app::tests::conversations::secret_posts::{
    assert_git_excludes, assert_tree_excludes, incidental_artifact_with_marker,
};
use crate::carrier::FrameIntake;
use crate::changes::{Kind, Scope, SubscriptionSpec};
use crate::http::runtime::HttpQualification;
use crate::rtc::secret_management_tests::Channel;
use crate::transport;
use std::process::Command;

const MARKERS_PATH: &str = "BUILD_SECRET_QUALIFICATION_MARKERS_PATH";

enum Carrier {
    Http(HttpQualification),
    WebRtc(Channel),
}

struct Public {
    carrier: Carrier,
    replies: Vec<Value>,
}

impl Public {
    async fn call(&mut self, method: &str, params: Value) -> Value {
        let reply = match &mut self.carrier {
            Carrier::Http(client) => client.call(method, params).await,
            Carrier::WebRtc(client) => client.call(method, params).await.1,
        };
        self.replies.push(reply.clone());
        reply
    }

    async fn result(&mut self, method: &str, params: Value) -> Value {
        let reply = self.call(method, params).await;
        assert_eq!(reply["ok"], true, "{method}: {}", reply["error_code"]);
        reply["result"].clone()
    }
}

struct Flow {
    fixture: Fixture,
    task: String,
    grant: String,
    former: Session,
    recipient: Session,
    value: String,
}

impl Flow {
    fn new() -> Self {
        let fixture = Fixture::new();
        let opener = SealedUploadOpener::new(&BASE64.encode([7; 32])).unwrap();
        fixture
            .app
            .lock()
            .unwrap()
            .register_test_secret_edit(EditAdmission::new(Arc::new(opener)));
        let former = fixture.coordinator(&fixture.project);
        let recipient = fixture.worker(&former.caller.owner_id);
        let task = tracker::filed(
            &mut fixture.app.lock().unwrap(),
            &fixture.project,
            "Synthetic qualification task",
        );
        let task = task["id"].as_str().unwrap().to_owned();
        let grant = hooks::task_grant(&fixture, &task, None);
        Self {
            fixture,
            task,
            grant,
            former,
            recipient,
            value: format!("synthetic qualification {}", Uuid::new_v4()),
        }
    }

    async fn open(&self, http: bool) -> (Public, Value) {
        let handler = AppState::handler(self.fixture.app.clone());
        let (carrier, greeting) = if http {
            let (http, greeting) = HttpQualification::open(handler, DEVICE).await;
            (Carrier::Http(http), greeting)
        } else {
            handler.start_read_workers().unwrap();
            let intake = FrameIntake::new(handler, transport::generate_transport_keypair());
            let mut rtc = Channel::open(intake).await;
            let (_, greeting) = rtc
                .call(
                    "session.hello",
                    json!({"client":{"name":"spa","api_range":">=3.24.0 <4.0.0"}}),
                )
                .await;
            (Carrier::WebRtc(rtc), greeting["result"].clone())
        };
        (
            Public {
                carrier,
                replies: Vec::new(),
            },
            greeting,
        )
    }

    async fn project_inventory(&self, public: &mut Public) -> Value {
        public
            .result("secrets.inventory", json!({
                "mode":"project", "project_id":self.fixture.project, "include_task_attachments":true
            }))
            .await
    }

    fn edit_params(&self, row: &Value, destination: Value, value_mode: &str) -> Value {
        json!({
            "device_id":DEVICE, "actor":"device_user", "secret_id":self.grant,
            "source":{"scope":"task_attachments","project_id":self.fixture.project},
            "operation_id":Uuid::new_v4().to_string(), "expected_revision":row["revision"],
            "destination":destination, "value_mode":value_mode, "expiry":{"mode":"keep"}
        })
    }

    async fn rotate(&self, public: &mut Public, source: &Value) -> (Value, String) {
        let mut params = self.edit_params(source, json!({"mode":"keep"}), "replace");
        let sealed = seal(&params, self.value.as_bytes());
        params["mode"] = json!("apply");
        params["sealed_payload"] = json!(sealed);
        let mut changed = params.clone();
        changed["operation_id"] = json!(Uuid::new_v4().to_string());
        let refused = public.call("secrets.edit", changed).await;
        assert_eq!(
            refused["ok"], false,
            "the seal survived an operation change"
        );
        let accepted = public.result("secrets.edit", params.clone()).await;
        assert_eq!(accepted["status"], "accepted");
        assert!(accepted["successor"].is_null());
        let recovered = public
            .result(
                "secrets.edit",
                json!({
                    "mode":"edit_receipt", "source":params["source"], "secret_id":self.grant,
                    "operation_id":params["operation_id"], "expected_revision":source["revision"]
                }),
            )
            .await;
        assert_eq!(accepted, recovered);
        assert_eq!(self.former.get(&self.grant).unwrap(), self.value.as_bytes());
        (accepted, sealed)
    }

    async fn move_to_recipient(&self, public: &mut Public, edited: &Value) -> Value {
        let mut params = self.edit_params(
            edited,
            json!({"mode":"set", "grant":self.recipient.scope().1}),
            "keep",
        );
        params["mode"] = json!("apply");
        let moved = public.result("secrets.edit", params).await;
        assert_eq!(moved["status"], "accepted");
        let successor = &moved["successor"];
        let new_id = successor["secret_id"].as_str().unwrap();
        assert_ne!(new_id, self.grant);
        self.former.denied(&self.grant, "secret_revoked");
        assert!(
            self.former.get(new_id).is_err(),
            "former audience released the successor"
        );
        assert_eq!(self.recipient.get(new_id).unwrap(), self.value.as_bytes());
        moved
    }

    async fn audit_and_revoke(&self, public: &mut Public, successor: &Value) {
        let source = json!({"kind":"task", "project_id":self.fixture.project});
        let before = public
            .result(
                "secrets.audit",
                json!({"scope":source, "secret_id":self.grant}),
            )
            .await;
        assert_audit(&before, "move_retired");
        let new_id = successor["secret_id"].as_str().unwrap();
        let scope = &successor["source"];
        let foreign = public
            .call("secrets.audit", json!({"scope":source, "secret_id":new_id}))
            .await;
        assert_eq!(foreign["error_code"], "unavailable");
        let after = public
            .result("secrets.audit", json!({"scope":scope, "secret_id":new_id}))
            .await;
        assert_audit(&after, "move_activated");
        let revoked = public
            .result(
                "secrets.revoke",
                json!({
                    "scope":scope, "secret_id":new_id, "operation_id":Uuid::new_v4().to_string()
                }),
            )
            .await;
        assert_eq!(revoked["secret"]["status"], "revoked");
        self.recipient.denied(new_id, "secret_revoked");
    }
}

fn assert_audit(audit: &Value, outcome: &str) {
    assert!(audit["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|event| event["outcome"] == outcome && event["actor_kind"] == "device_user"));
}

async fn effective_ids(public: &mut Public, session: &Session) -> Vec<String> {
    let caller = &session.caller;
    let page = public
        .result(
            "secrets.inventory",
            json!({
                "mode":"agent", "project_id":caller.project_id,
                "owner_id":caller.canonical_owner_id, "agent_id":caller.agent_id,
                "conversation_id":caller.conversation_id, "generation":caller.generation,
                "include_task_attachments":true, "include_environment":true
            }),
        )
        .await;
    page["secrets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["secret_id"].as_str().unwrap().to_owned())
        .collect()
}

fn assert_management_greeting(greeting: &Value) {
    assert_eq!(greeting["api_version"], crate::api::API_VERSION);
    let features = greeting["capabilities"].as_array().unwrap();
    for feature in ["secrets.management", "secrets.inventory", "secrets.edit"] {
        assert!(features.contains(&json!(feature)), "{feature}");
    }
}

fn assert_no_markers(sink: &str, data: &[u8], [plaintext, sealed_fragment]: [&str; 2]) {
    for (kind, marker) in [
        ("plaintext", plaintext),
        ("sealed fragment", sealed_fragment),
    ] {
        assert!(
            !data
                .windows(marker.len())
                .any(|part| part == marker.as_bytes()),
            "{sink} contained the synthetic {kind}"
        );
    }
}

fn assert_clean(fixture: &Fixture, markers: [&str; 2], replies_and_hints: Value) {
    let json = serde_json::to_vec(&replies_and_hints).unwrap();
    assert_no_markers("public replies and change hints", &json, markers);
    // Read before stopping the fixture so the WAL is still available.
    let state = fixture.root.path();
    assert!(state.join("store/build.db-wal").is_file());
    let repo = fixture
        .app
        .lock()
        .unwrap()
        .project(&fixture.project)
        .unwrap()
        .repo_path
        .clone();
    for marker in markers.map(str::as_bytes) {
        assert_tree_excludes(state, marker);
        assert_tree_excludes(fixture.repo.path(), marker);
        assert_git_excludes(&repo, marker);
    }
}

fn assert_sqlite_contamination_detected(
    fixture: &Fixture,
    plaintext: &str,
    sealed: &str,
    sealed_marker: &[u8],
) {
    let store = fixture.store();
    let writer = store.writer_for_test();
    writer
        .execute_batch("CREATE TABLE qualification_leak_control (body TEXT NOT NULL)")
        .unwrap();
    let state = fixture.root.path().join("store");
    for (kind, value, marker) in [
        ("plaintext", plaintext, plaintext.as_bytes()),
        ("sealed envelope", sealed, sealed_marker),
    ] {
        writer
            .execute(
                "INSERT INTO qualification_leak_control VALUES (?1)",
                [value],
            )
            .unwrap();
        let artifact = incidental_artifact_with_marker(&state, marker)
            .unwrap_or_else(|| panic!("the SQLite sweep missed the injected {kind}"));
        assert!(artifact.ends_with("build.db") || artifact.ends_with("build.db-wal"));
    }
}

fn watch_secret_hints(fixture: &Fixture) -> impl FnOnce() -> Vec<Value> {
    let changes = fixture.app.lock().unwrap().changes();
    let (sender, mut replies, key) = SessionSender::observable("qualify-secret-hints");
    changes.subscribe(
        &sender,
        SubscriptionSpec {
            id: "qualify-secret-hints".into(),
            scope: Scope::All,
            kinds: [Kind::SecretsChanged].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    move || {
        changes.flush();
        let mut pushes = Vec::new();
        while let Ok(reply) = replies.try_recv() {
            pushes.push(SessionSender::decrypt_push(&key, &reply));
        }
        assert!(!pushes.is_empty());
        pushes
    }
}

fn inventory_row<'a>(page: &'a Value, id: &Value) -> &'a Value {
    page["secrets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["secret_id"] == *id)
        .expect("the project inventory contains the logical grant")
}

fn qualify(http: bool) -> [String; 2] {
    let flow = Flow::new();
    let pushes = watch_secret_hints(&flow.fixture);
    flow.fixture.runtime.block_on(async {
        let (mut public, greeting) = flow.open(http).await;
        let legacy = public
            .result(
                "secrets.list",
                json!({"scope":{"project_id":flow.fixture.project}}),
            )
            .await;
        assert_eq!(legacy["secrets"], json!([]));
        let page = flow.project_inventory(&mut public).await;
        assert_management_greeting(&greeting);
        let source = &page["secrets"][0];
        assert_eq!(source["secret_id"], flow.grant);
        assert_eq!(source["origin"]["kind"], "task_body");
        assert_eq!(source["origin"]["task_id"], flow.task);
        let (edited, sealed) = flow.rotate(&mut public, source).await;
        assert_eq!(
            effective_ids(&mut public, &flow.former).await.as_slice(),
            std::slice::from_ref(&flow.grant)
        );
        let moved = flow.move_to_recipient(&mut public, &edited).await;
        let successor = &moved["successor"];
        assert!(effective_ids(&mut public, &flow.former).await.is_empty());
        assert_eq!(
            effective_ids(&mut public, &flow.recipient).await,
            [successor["secret_id"].as_str().unwrap()]
        );
        let after_move = flow.project_inventory(&mut public).await;
        let retired = inventory_row(&after_move, &json!(flow.grant));
        assert_eq!(retired["status"], "revoked");
        assert_eq!(retired["origin"]["task_id"], flow.task);
        let activated = inventory_row(&after_move, &successor["secret_id"]);
        assert_eq!(activated["origin"]["kind"], "scope_move");
        assert_eq!(
            activated["recipient"]["agent_id"],
            flow.recipient.caller.agent_id
        );
        flow.audit_and_revoke(&mut public, activated).await;
        assert!(effective_ids(&mut public, &flow.recipient).await.is_empty());
        // A full envelope spans SQLite overflow pages. A short run of its
        // base64 bytes can still be found in the raw store or WAL.
        let middle = sealed.len() / 2;
        let sealed_fragment = &sealed[middle..middle + 48];
        let markers = [flow.value.as_str(), sealed_fragment];
        assert_clean(&flow.fixture, markers, json!([public.replies, pushes()]));
        assert_sqlite_contamination_detected(
            &flow.fixture,
            &flow.value,
            &sealed,
            sealed_fragment.as_bytes(),
        );
        markers.map(str::to_owned)
    })
}

fn qualify_with_log_capture(http: bool, name: &str) {
    if let Some(markers_path) = std::env::var_os(MARKERS_PATH) {
        let markers = qualify(http);
        std::fs::write(markers_path, serde_json::to_vec(&markers).unwrap()).unwrap();
        return;
    }

    // Re-run this one test in a child to capture bridge process output without
    // redirecting descriptors for other tests. Keep markers out of that output.
    let capture = tempfile::tempdir().unwrap();
    let markers_path = capture.path().join("markers.json");
    let (_, module) = module_path!().split_once("::").unwrap();
    let test_name = format!("{module}::{name}");
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &test_name, "--nocapture"])
        .env(MARKERS_PATH, &markers_path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{name} child failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let markers: [String; 2] =
        serde_json::from_slice(&std::fs::read(markers_path).unwrap()).unwrap();
    let markers = markers.each_ref().map(String::as_str);
    assert_no_markers("bridge stdout", &output.stdout, markers);
    assert_no_markers("bridge stderr", &output.stderr, markers);
}

#[test]
fn shipping_management_http_task_grant_to_private_agent() {
    qualify_with_log_capture(true, "shipping_management_http_task_grant_to_private_agent");
}

#[test]
fn shipping_management_webrtc_task_grant_to_private_agent() {
    qualify_with_log_capture(
        false,
        "shipping_management_webrtc_task_grant_to_private_agent",
    );
}
