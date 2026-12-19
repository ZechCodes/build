//! Product lifecycle and private runtime tests using isolated, encrypted grants.
use super::{environment_deletion::call, project_agent, req, tracker, AppState};
use crate::app::AppMutex;
use crate::carrier::SessionSender;
use crate::execution::session::{
    ClientSessions, DeliveryError, EncodedEvent, Opening, ReplySink, RequestContext, VerifiedCaller,
};
use crate::execution::CallContext;
use crate::secrets::upload::{EditSelector, SealedUploadOpener, PADDED_BYTES};
use crate::secrets::{
    EditAdmission, EditReply, EditRequest, GrantScope, SecretCaller, SecretContext, SecretError,
    SecretService, SecretValue, StageContext,
};
use crate::store::Store;
use base64::{engine::general_purpose::STANDARD_NO_PAD as BASE64, Engine};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use uuid::Uuid;

mod hooks;
mod qualification;
mod runtime;

const DEVICE: &str = crate::carrier::testing::DEVICE_ID;
const ORIGINAL: &[u8] = b"synthetic e5 original";
const EDITED: &[u8] = b" \tsynthetic e5 edited\n\x01end ";
const WAIT: Duration = Duration::from_secs(8);

struct Fixture {
    runtime: tokio::runtime::Runtime,
    app: Arc<AppMutex>,
    project: String,
    root: TempDir,
    repo: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracker::tracked(root.path());
        app.config_path = Some(root.path().join("config.json"));
        app.persist();
        Self::start(root, repo, app, project)
    }

    fn start(root: TempDir, repo: TempDir, app: AppState, project: String) -> Self {
        let app = app.with_secret_vault(root.path(), DEVICE).unwrap();
        let app = Arc::new(AppMutex::new(app));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let control = root.path().join("mcp.sock");
        {
            let _runtime = runtime.enter();
            AppState::spawn_secret_release_socket(app.clone(), control.to_str().unwrap().into());
        }
        let start = Instant::now();
        while !root.path().join("mcp.sock.secrets").exists()
            || !root.path().join("mcp.sock.stage").exists()
        {
            assert!(start.elapsed() < WAIT, "private socket startup");
            std::thread::sleep(Duration::from_millis(5));
        }
        Self {
            runtime,
            app,
            project,
            root,
            repo,
        }
    }

    fn restart(self, offline: impl FnOnce(&Path)) -> Self {
        let Self {
            runtime,
            app,
            project,
            root,
            repo,
        } = self;
        drop(runtime);
        drop(app);
        for socket in ["mcp.sock.secrets", "mcp.sock.stage"] {
            std::fs::remove_file(root.path().join(socket)).unwrap();
        }
        offline(root.path());
        let app = project_agent::rooted(root.path())
            .with_config(root.path().join("config.json"))
            .unwrap()
            .with_task_store(root.path().join("store"))
            .unwrap();
        Self::start(root, repo, app, project)
    }

    fn store(&self) -> Store {
        self.app.lock().unwrap().store.as_ref().unwrap().clone()
    }

    fn service(&self) -> SecretService {
        self.app.lock().unwrap().secret_service().unwrap()
    }

    fn call(&self, method: &str, params: Value) -> Value {
        call(&mut self.app.lock().unwrap(), method, params)
    }

    fn issue(&self, project: &str, owner: &str, agent: &str) -> Session {
        let mut app = self.app.lock().unwrap();
        let issuer = app.live_mcp_issuer(owner, agent).unwrap();
        let launch = app.mint_secret_launch(&issuer, project).unwrap();
        let spec = crate::harness::secret_launch::apply(
            crate::pty::HarnessSpec::new("synthetic"),
            Some(launch),
        );
        let env: HashMap<String, String> = spec.env.into_iter().collect();
        let caller = app
            .secret_release_authority()
            .authenticate(agent, &env["BRIDGE_SECRET_TOKEN"])
            .expect("issued session must match the saved recipient");
        Session { env, caller }
    }

    fn coordinator(&self, project: &str) -> Session {
        let (owner, agent) = project_agent::project_agent(&mut self.app.lock().unwrap(), project);
        self.issue(project, &owner, &agent)
    }

    fn sibling(&self) -> Session {
        let project = self
            .app
            .lock()
            .unwrap()
            .add_environment_sibling_for_test(&self.project);
        self.coordinator(&project)
    }

    fn worker(&self, owner: &str) -> Session {
        let reply = self.call("agent.add", json!({"entity_id":owner}));
        self.issue(&self.project, owner, reply["agent"]["id"].as_str().unwrap())
    }

    fn stage(&self, session: &Session, grant: GrantScope, value: &[u8]) -> String {
        let caller = &session.caller;
        let id = format!("sec_{}", Uuid::new_v4());
        self.service()
            .stage(
                SecretContext {
                    id: id.clone(),
                    device_id: DEVICE.into(),
                    creator: "device_user".into(),
                    name: format!("SYNTHETIC_E5_{}", Uuid::new_v4().simple()),
                    ttl_seconds: None,
                    grant,
                    stage: StageContext {
                        owner_id: caller.owner_id.clone(),
                        conversation_id: caller.conversation_id.clone(),
                        generation: caller.generation.clone(),
                        draft_id: None,
                    },
                },
                SecretValue::new(value.to_vec()).unwrap(),
                Uuid::new_v4().to_string(),
                "a".repeat(64),
            )
            .unwrap();
        id
    }

    fn attach(&self, session: &Session, grant: GrantScope) -> String {
        let id = self.stage(session, grant, ORIGINAL);
        self.service()
            .attach(std::slice::from_ref(&id), &Uuid::new_v4().to_string())
            .unwrap();
        id
    }

    fn post(&self, session: &Session, id: &str) -> String {
        let caller = &session.caller;
        let operation = Uuid::new_v4().to_string();
        self.app
            .lock()
            .unwrap()
            .thread_post_authenticated(
                &json!({
                    "entity_id":caller.owner_id,"agent_id":caller.agent_id,
                    "conversation_id":caller.conversation_id,"thread_id":caller.thread_id,
                    "operation_id":operation,"body":"Synthetic delivery","secret_ids":[id]
                }),
                &SessionSender::detached("synthetic-user"),
            )
            .unwrap();
        operation
    }

    fn edit(
        &self,
        id: &str,
        source: &EditSelector,
        destination: Option<&EditSelector>,
        replacement: Option<&[u8]>,
    ) -> crate::secrets::Result<EditReply> {
        let revision = self
            .store()
            .writer_for_test()
            .query_row(
                "SELECT revision FROM secret_records WHERE id=?1",
                [id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap();
        let mut request = json!({
            "device_id":DEVICE, "actor":"device_user", "secret_id":id, "source":source,
            "operation_id":Uuid::new_v4().to_string(), "expected_revision":revision,
            "destination":destination.map_or(json!({"mode":"keep"}), |grant| json!({"mode":"set","grant":grant})),
            "value_mode":if replacement.is_some() {"replace"} else {"keep"},
            "expiry":{"mode":"keep"}
        });
        if let Some(value) = replacement {
            request["sealed_payload"] = json!(seal(&request, value));
        }
        request["mode"] = json!("apply");
        let user = device_user();
        self.service().admit_edit(
            &CallContext::from_request(&user),
            EditRequest::decode(&request).unwrap(),
            &EditAdmission::new(Arc::new(
                SealedUploadOpener::new(&BASE64.encode([7; 32])).unwrap(),
            )),
        )
    }

    fn rotate(&self, id: &str, scope: &EditSelector) {
        assert!(matches!(
            self.edit(id, scope, None, Some(EDITED)).unwrap(),
            EditReply::Accepted {
                successor: None,
                ..
            }
        ));
        self.audit_edit(id, "edited");
    }

    fn move_grant(&self, id: &str, source: &EditSelector, destination: &EditSelector) -> String {
        let EditReply::Accepted {
            successor: Some(successor),
            ..
        } = self
            .edit(id, source, Some(destination), Some(EDITED))
            .unwrap()
        else {
            panic!("edit must issue a successor");
        };
        self.audit_edit(id, "move_retired");
        self.audit_edit(&successor.secret_id, "move_activated");
        successor.secret_id
    }

    fn audit_edit(&self, id: &str, outcome: &str) {
        self.audit(id, outcome);
        let (actor, device, operation, value_changed): (String, String, String, bool) = self.store()
            .writer_for_test().query_row(
                "SELECT actor_id,edit_device_id,edit_operation_id,edit_value_changed FROM secret_audit
                 WHERE secret_id=?1 AND outcome=?2 AND actor_kind='device_user'",
                [id, outcome], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            ).unwrap();
        assert_eq!(actor, "device_user");
        assert_eq!(device, DEVICE);
        assert!(Uuid::parse_str(&operation).is_ok());
        assert!(value_changed);
    }

    fn audit(&self, id: &str, outcome: &str) {
        let path = self.root.path().join("store/build.db");
        let conn =
            rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT count(*) FROM secret_audit WHERE secret_id=?1 AND outcome=?2",
                [id, outcome],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 1, "durable {outcome} audit for {id}");
    }

    fn project_scope(&self) -> (GrantScope, EditSelector) {
        let project_id = self.project.clone();
        (
            GrantScope::Project {
                project_id: project_id.clone(),
            },
            EditSelector::Project { project_id },
        )
    }

    fn environment_scope(&self) -> (GrantScope, EditSelector) {
        let app = self.app.lock().unwrap();
        let environment_id = app.project(&self.project).unwrap().environment_id.clone();
        (
            GrantScope::Environment {
                environment_id: environment_id.clone(),
            },
            EditSelector::Environment { environment_id },
        )
    }
}

struct NoReply;
impl ReplySink for NoReply {
    fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
        panic!("the direct edit admission does not send replies")
    }
}
fn device_user() -> RequestContext {
    let sessions = ClientSessions::new("synthetic-e5");
    let user = sessions
        .open(VerifiedCaller::verified_relay(DEVICE, Opening::new()))
        .unwrap();
    sessions.request(&user, Arc::new(NoReply), None).unwrap()
}

fn seal(context: &Value, value: &[u8]) -> String {
    use dryoc::classic::{crypto_box::crypto_box_seal, crypto_core::crypto_scalarmult_base};
    let mut public = [0; 32];
    crypto_scalarmult_base(&mut public, &[7; 32]);
    let encoded = serde_json::to_vec(&json!({
        "domain":"build.secrets.edit", "version":1, "kind":"replace",
        "context":context, "value_b64":BASE64.encode(value)
    }))
    .unwrap();
    let mut frame = vec![0; PADDED_BYTES];
    frame[..4].copy_from_slice(&(encoded.len() as u32).to_be_bytes());
    frame[4..4 + encoded.len()].copy_from_slice(&encoded);
    let mut ciphertext = vec![0; frame.len() + 48];
    crypto_box_seal(&mut ciphertext, &frame, &public).unwrap();
    BASE64.encode(ciphertext)
}

struct Session {
    env: HashMap<String, String>,
    caller: SecretCaller,
}

impl Session {
    fn scope(&self) -> (GrantScope, EditSelector) {
        let c = &self.caller;
        (
            GrantScope::Agent {
                agent_id: c.agent_id.clone(),
                conversation_id: c.conversation_id.clone(),
                generation: c.generation.clone(),
            },
            EditSelector::Agent {
                project_id: c.project_id.clone(),
                owner_id: c.canonical_owner_id.clone(),
                agent_id: c.agent_id.clone(),
                conversation_id: c.conversation_id.clone(),
                generation: c.generation.clone(),
            },
        )
    }

    fn begin_get(&self, id: &str) -> BufReader<UnixStream> {
        let mut stream = UnixStream::connect(&self.env["BRIDGE_SECRET_SOCKET"]).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        stream.set_write_timeout(Some(WAIT)).unwrap();
        writeln!(stream, "{}", self.get_request(id)).unwrap();
        BufReader::new(stream)
    }

    fn get_request(&self, id: &str) -> Value {
        json!({
            "agent_id":self.caller.agent_id, "capability":self.env["BRIDGE_SECRET_TOKEN"],
            "secret_id":id, "request_id":Uuid::new_v4().to_string()
        })
    }

    fn get(&self, id: &str) -> Result<Vec<u8>, String> {
        let mut stream = self.begin_get(id);
        let mut line = String::new();
        stream.read_line(&mut line).unwrap();
        let header: Value = serde_json::from_str(&line).unwrap();
        let mut value = Vec::new();
        stream.read_to_end(&mut value).unwrap();
        if header["ok"] == true {
            assert_eq!(header["length"], value.len());
            Ok(value)
        } else {
            assert!(value.is_empty(), "failed release returned value bytes");
            Err(header["error"].as_str().unwrap().into())
        }
    }

    fn denied(&self, id: &str, reason: &str) {
        assert_eq!(self.get(id), Err(reason.into()));
    }
}
