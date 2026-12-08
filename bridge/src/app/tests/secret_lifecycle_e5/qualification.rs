//! The public management routes and private release socket share one live store.
use super::*;
use crate::app::tests::conversations::secret_posts::{assert_git_excludes, assert_tree_excludes};
use crate::carrier::FrameIntake;
use crate::changes::{Kind, Scope, SubscriptionSpec};
use crate::http::runtime::HttpQualification;
use crate::rtc::secret_management_tests::Channel;
use crate::transport;

enum Public {
    Http(HttpQualification),
    WebRtc(Channel),
}

impl Public {
    async fn call(&mut self, method: &str, params: Value) -> Value {
        match self {
            Self::Http(client) => client.call(method, params).await,
            Self::WebRtc(client) => client.call(method, params).await.1,
        }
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
        if http {
            let (http, greeting) = HttpQualification::open(handler, DEVICE).await;
            (Public::Http(http), greeting)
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
            (Public::WebRtc(rtc), greeting["result"].clone())
        }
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

    async fn audit_and_revoke(&self, public: &mut Public, successor: &Value) -> [Value; 3] {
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
        [before, after, revoked]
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
    assert_eq!(greeting["api_version"], "3.49.0");
    let features = greeting["capabilities"].as_array().unwrap();
    for feature in ["secrets.management", "secrets.inventory", "secrets.edit"] {
        assert!(features.contains(&json!(feature)), "{feature}");
    }
}

fn assert_no_markers(data: &[u8], markers: &[&[u8]]) {
    for marker in markers {
        assert!(
            !contains(data, marker),
            "synthetic marker of {} bytes escaped",
            marker.len()
        );
    }
}

fn contains(data: &[u8], marker: &[u8]) -> bool {
    data.windows(marker.len()).any(|part| part == marker)
}

fn assert_clean(flow: &Flow, sealed: &str, replies: Value) {
    let markers = [flow.value.as_bytes(), sealed.as_bytes()];
    let json = serde_json::to_vec(&replies).unwrap();
    for marker in markers {
        let contaminated = [json.as_slice(), marker].concat();
        assert!(contains(&contaminated, marker), "contamination control");
    }
    assert_no_markers(&json, &markers);
    // Read before stopping the fixture so the WAL is still available.
    let state = flow.fixture.root.path();
    assert!(state.join("store/build.db-wal").is_file());
    let repo = flow
        .fixture
        .app
        .lock()
        .unwrap()
        .project(&flow.fixture.project)
        .unwrap()
        .repo_path
        .clone();
    for marker in markers {
        assert_tree_excludes(state, marker);
        assert_tree_excludes(flow.fixture.repo.path(), marker);
        assert_git_excludes(&repo, marker);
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

fn qualify(http: bool) {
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
        let audit = flow.audit_and_revoke(&mut public, activated).await;
        assert!(effective_ids(&mut public, &flow.recipient).await.is_empty());
        assert_clean(
            &flow,
            &sealed,
            json!([legacy, page, edited, moved, after_move, audit, pushes()]),
        );
    });
}

#[test]
fn shipping_management_http_task_grant_to_private_agent() {
    qualify(true);
}

#[test]
fn shipping_management_webrtc_task_grant_to_private_agent() {
    qualify(false);
}
