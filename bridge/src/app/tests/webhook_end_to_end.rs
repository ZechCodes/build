//! The whole delivery path, as the daemon runs it: the device's own runner
//! service over a real `AppState`, a real pinned `#!/bin/sh` script, and a
//! fake hosted service on a loopback WebSocket. Each case sends one sealed
//! call (or leaves one behind from a previous process) and reads back the
//! exact redacted outcome frame the hosted history would record.

use crate::app::AppMutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use super::*;
use crate::app::webhooks::ServiceTuning;
use crate::store::webhook_hooks::NewWebhookHook;
use crate::store::webhook_inbox::*;
use crate::webhook_crypto::RecipientKeyStore;
use crate::webhook_crypto::{key_clock_ms, test_seal, EnvelopeHeader, Publication};
use crate::webhook_handler::{HandlerLimits, ScriptStore};
use crate::webhook_runner::ServiceTiming;
use crate::webhook_socket::{BackoffPolicy, WebhookSocket};

const ORIGIN: &str = "https://hosted.test";
const DEVICE: &str = "0b6f3c9e-2d4a-4e5b-8c7d-1e2f3a4b5c6d";
const EPOCH: u64 = 3;
const DELIVERY: &str = "dlv_1";
const SIGNATURE: &str = "sha256=0123abcd";
const BODY: &[u8] = b"{\"ok\":true}";
/// Outcomes go up every five seconds; a case waits for at most a few.
const WAIT: Duration = Duration::from_secs(30);
const QUIET: Duration = Duration::from_millis(400);
const FAST: BackoffPolicy = BackoffPolicy {
    initial: Duration::from_millis(20),
    max: Duration::from_millis(80),
};

/// Prints what the call carried, so the delivered turn proves the script
/// saw the opened request and the trusted receipt time.
const ECHO: &str = r#"body=$(cat)
printf 'delivery=%s at=%s sig=%s body=%s\n' "$BUILD_WEBHOOK_DELIVERY_ID" "$BUILD_WEBHOOK_RECEIVED_AT" "$BUILD_WEBHOOK_HEADER_X_HUB_SIGNATURE_256" "$body""#;

fn paired() -> crate::identity::StoredIdentity {
    let mut identity = crate::identity::generate("webhook end to end");
    identity.device_id = DEVICE.into();
    identity.approved = true;
    identity.approved_by = Some(ORIGIN.into());
    identity
}

/// A run in review, its device hook `hk_1` on the run's project, a
/// published recipient key and the script pinned for the hook.
struct Device {
    dir: tempfile::TempDir,
    app: Arc<AppMutex>,
    store: Store,
    webhooks: Option<crate::app::webhooks::DeviceWebhooks>,
    /// A second runner over the same store and script root, for the
    /// process that starts after this one dies (`Setup::TwoProcesses`).
    restarted: Option<crate::app::webhooks::DeviceWebhooks>,
    /// Opens the script root the runner runs from.
    scripts: fn(&std::path::Path) -> std::io::Result<ScriptStore>,
    project: String,
    run: String,
    agent: String,
    revision: String,
    key_version: u64,
    public: Vec<u8>,
}

/// How a case changes the device before its service starts.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Setup {
    Healthy,
    /// The hook's local row targets a run this device no longer has.
    RunGone,
    /// Healthy, with a second process's runner ready to start.
    TwoProcesses,
}

fn device(script: &str, setup: Setup) -> Device {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task, run) = planned_run_in_review(&mut state, "webhook end to end");
    let agent = state.resolve_agent(&run, None).unwrap().id;
    let project = state.projects.project_id_of(&run).unwrap().to_owned();
    let store = state.require_store().unwrap().clone();
    let identity = paired();
    let (state, webhooks) = state.with_device_webhooks(Some(&identity), ORIGIN, dir.path());
    let webhooks = webhooks.expect("a paired device has a runner");
    let (state, restarted) = match setup {
        Setup::TwoProcesses => state.with_device_webhooks(Some(&identity), ORIGIN, dir.path()),
        Setup::Healthy | Setup::RunGone => (state, None),
    };
    let (key_version, public) = publish_key(webhooks.keys());
    let revision = pin(dir.path(), script);
    let hooked_run = match setup {
        Setup::Healthy | Setup::TwoProcesses => run.clone(),
        Setup::RunGone => "run-gone".to_owned(),
    };
    store
        .webhook_hook_reserve(&NewWebhookHook {
            registration_key: "reg-1".into(),
            device_id: DEVICE.into(),
            device_epoch: EPOCH,
            project_id: project.clone(),
            target: WebhookTarget {
                entity_id: hooked_run,
                agent_id: agent.clone(),
            },
            handler_revision: revision.clone(),
            label: "CI".into(),
            reserved_at_ms: 10,
        })
        .unwrap();
    store.webhook_hook_activate("reg-1", "hk_1", 20).unwrap();
    Device {
        dir,
        app: state.shared(),
        store,
        webhooks: Some(webhooks),
        restarted,
        scripts: ScriptStore::open,
        project,
        run,
        agent,
        revision,
        key_version,
        public,
    }
}

fn publish_key(keys: &RecipientKeyStore) -> (u64, Vec<u8>) {
    let now = key_clock_ms();
    let Publication::Pending(key) = keys.begin_publication(EPOCH, now).unwrap() else {
        panic!("a new keyring publishes a key");
    };
    keys.confirm_publication(key.key_version, now).unwrap();
    let public = URL_SAFE_NO_PAD.decode(&key.public_key_b64url).unwrap();
    (key.key_version, public)
}

/// Pin `body` into the device's own script store, as hook registration does.
fn pin(state_root: &std::path::Path, body: &str) -> String {
    let source = state_root.join("handler.sh");
    std::fs::write(&source, format!("#!/bin/sh\n{body}\n")).unwrap();
    ScriptStore::open(&scripts_root(state_root))
        .unwrap()
        .pin(&source)
        .unwrap()
        .to_string()
}

fn scripts_root(state_root: &std::path::Path) -> std::path::PathBuf {
    state_root.join("webhooks").join("scripts")
}

impl Device {
    fn call_id(&self) -> WebhookCallId {
        WebhookCallId {
            device_id: DEVICE.into(),
            device_epoch: EPOCH,
            delivery_id: DELIVERY.into(),
        }
    }

    fn operation_id(&self) -> String {
        webhook_operation_id(&self.call_id())
    }

    /// The envelope the hosted ingress seals to `public` for this call.
    fn seal_to(&self, public: &[u8], received_at_ms: u64) -> Vec<u8> {
        self.seal_request(public, received_at_ms, SIGNATURE, BODY)
    }

    /// [`Self::seal_to`], carrying `signature` and `body`.
    fn seal_request(
        &self,
        public: &[u8],
        received_at_ms: u64,
        signature: &str,
        body: &[u8],
    ) -> Vec<u8> {
        let header = EnvelopeHeader {
            device_id: DEVICE.into(),
            hook_id: "hk_1".into(),
            delivery_id: DELIVERY.into(),
            handler_revision: self.revision.clone(),
            device_epoch: EPOCH,
            key_version: self.key_version,
            received_at_ms,
        };
        let plaintext = test_seal::plaintext(&[("x-hub-signature-256", signature)], body);
        test_seal::seal(public, &header, &plaintext)
    }

    fn hook_frame(&self) -> Value {
        json!({"hook_id": "hk_1", "project_id": self.project,
               "target_agent_id": self.agent, "handler_revision": self.revision})
    }

    fn call_frame(&self, sealed: &[u8], received_at_ms: u64) -> Value {
        json!({
            "type": "call", "delivery_id": DELIVERY, "hook_id": "hk_1",
            "project_id": self.project, "target_agent_id": self.agent,
            "handler_revision": self.revision, "device_epoch": EPOCH,
            "key_version": self.key_version, "received_at_ms": received_at_ms,
            "envelope": URL_SAFE_NO_PAD.encode(sealed),
        })
    }

    /// Leave the call running at its last attempt, as a process that died
    /// three times mid-script would.
    fn interrupted_three_times(&self) {
        let received_at_ms = key_clock_ms();
        self.store
            .webhook_accept(&SealedWebhookCall {
                id: self.call_id(),
                binding: WebhookBinding {
                    hook_id: "hk_1".into(),
                    handler_revision: self.revision.clone(),
                    key_version: self.key_version,
                    target: WebhookTarget {
                        entity_id: self.project.clone(),
                        agent_id: self.agent.clone(),
                    },
                },
                received_at_ms,
                sealed: self.seal_to(&self.public, received_at_ms),
            })
            .unwrap();
        for attempt in 1..=MAX_ATTEMPTS {
            let claimed = self.store.webhook_claim_next(1_000, 60_000).unwrap();
            assert_eq!(claimed.unwrap().attempt, attempt);
            if attempt < MAX_ATTEMPTS {
                self.store.webhook_recover_after_restart(1_000).unwrap();
            }
        }
    }

    /// The messages in the agent's conversation that a script wrote.
    fn turns(&self) -> Vec<String> {
        self.store
            .thread_page(&self.agent, None, 1000)
            .unwrap()
            .into_iter()
            .filter_map(|item| match item {
                crate::thread::ThreadItem::Message(message)
                    if message.body.contains("delivery=") =>
                {
                    Some(message.body)
                }
                _ => None,
            })
            .collect()
    }

    fn attempts(&self) -> u32 {
        self.store
            .writer_for_test()
            .query_row(
                "SELECT attempt FROM webhook_inbox WHERE delivery_id=?1",
                [DELIVERY],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn unreported(&self) -> usize {
        self.store.webhook_unreported_outcomes(10).unwrap().len()
    }

    fn has_queued_message(&self) -> bool {
        !self
            .store
            .webhook_pending_messages(i64::MAX as u64, 1)
            .unwrap()
            .is_empty()
    }
}

/// The fake hosted service: one WebSocket listener on a loopback port.
struct Hosted {
    listener: TcpListener,
    url: String,
}

impl Hosted {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/socket", listener.local_addr().unwrap()); // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket
        Self { listener, url }
    }

    async fn accept(&self) -> Conn {
        let (stream, _) = tokio::time::timeout(WAIT, self.listener.accept())
            .await
            .expect("the device dials the hosted service")
            .unwrap();
        Conn {
            ws: tokio_tungstenite::accept_async(stream).await.unwrap(),
        }
    }
}

struct Conn {
    ws: WebSocketStream<TcpStream>,
}

impl Conn {
    async fn send(&mut self, frame: Value) {
        self.ws
            .send(Message::Text(frame.to_string()))
            .await
            .unwrap();
    }

    async fn recv(&mut self, wait: Duration) -> Option<Value> {
        loop {
            let next = tokio::time::timeout(wait, self.ws.next()).await.ok()??;
            match next {
                Ok(Message::Text(text)) => return Some(serde_json::from_str(&text).unwrap()),
                Ok(Message::Close(_)) | Err(_) => return None,
                Ok(_) => {}
            }
        }
    }

    async fn expect(&mut self) -> Value {
        self.recv(WAIT).await.expect("a frame from the device")
    }

    /// Challenge, read the device's proof, and send the hook list.
    async fn open(&mut self, hooks: Value) {
        let nonce = URL_SAFE_NO_PAD.encode(uuid::Uuid::new_v4().as_bytes().repeat(2));
        self.send(json!({"type": "challenge", "nonce": nonce, "issuer": ORIGIN}))
            .await;
        let auth = self.expect().await;
        assert_eq!(auth["type"], "auth", "{auth}");
        self.send(json!({"type": "welcome", "device_epoch": EPOCH, "hooks": [hooks]}))
            .await;
    }
}

/// The device's service, running.
struct Service {
    stop: crate::webhook_runner::ServiceStop,
    task: tokio::task::JoinHandle<()>,
}

fn timing() -> ServiceTiming {
    ServiceTiming {
        recovery_first: Duration::from_millis(20),
        recovery_cap: Duration::from_millis(100),
        idle: Duration::from_millis(20),
        prune_every: Duration::from_secs(3_600),
    }
}

impl Device {
    fn start(&mut self, hosted: &Hosted, limits: HandlerLimits, clock: Arc<AtomicU64>) -> Service {
        let webhooks = self.webhooks.take().expect("one service per device");
        self.serve(webhooks, hosted, limits, clock)
    }

    /// Start the second process's service, after the first one died.
    fn start_again(&mut self, hosted: &Hosted) -> Service {
        let webhooks = self.restarted.take().expect("a second process");
        self.serve(webhooks, hosted, HandlerLimits::default(), real_clock())
    }

    fn serve(
        &self,
        webhooks: crate::app::webhooks::DeviceWebhooks,
        hosted: &Hosted,
        limits: HandlerLimits,
        clock: Arc<AtomicU64>,
    ) -> Service {
        let url = hosted.url.clone();
        let tuning = ServiceTuning {
            timing: timing(),
            limits,
            clock: Arc::new(move || clock.load(Ordering::SeqCst)),
            socket: Box::new(move |socket: WebhookSocket| socket.dialing(&url, FAST)),
            scripts: self.scripts,
        };
        let (serve, stop) = webhooks
            .tuned_service(self.app.clone(), tuning)
            .expect("a service");
        Service {
            stop,
            task: tokio::spawn(serve),
        }
    }
}

impl Service {
    async fn stop(self) {
        self.stop.stop();
        tokio::time::timeout(WAIT, self.task)
            .await
            .expect("the service stops")
            .unwrap();
    }

    /// End the service as a dying process would: no stop signal, the
    /// connection dropped wherever it was. A script it started is not
    /// killed here; see the crash case.
    async fn crash(self) {
        self.task.abort();
        let _ = self.task.await;
    }
}

fn real_clock() -> Arc<AtomicU64> {
    Arc::new(AtomicU64::new(key_clock_ms()))
}

/// Read frames until the outcome for this delivery, acknowledge it, and
/// return it exactly as the device sent it.
async fn outcome(conn: &mut Conn, device: &Device) -> Value {
    let outcome = conn.expect().await;
    assert_eq!(outcome["type"], "outcome", "{outcome}");
    conn.send(json!({"type": "outcome_ack", "delivery_id": DELIVERY, "result": "applied"}))
        .await;
    eventually("the acknowledged outcome is recorded as reported", || {
        device.unreported() == 0
    })
    .await;
    outcome
}

async fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !done() {
        assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn redacted(status: &str, code: Option<&str>) -> Value {
    json!({"type": "outcome", "delivery_id": DELIVERY, "status": status, "code": code})
}

/// One call from the hosted service through to its reported outcome.
struct Case {
    script: &'static str,
    setup: Setup,
    limits: HandlerLimits,
    /// Changes the device after setup, before the service starts.
    before: fn(&Device),
    /// Seal to a key the device never published.
    wrong_key: bool,
    /// What the call carries.
    signature: &'static str,
    body: &'static [u8],
    /// Opens the script root the runner runs from.
    scripts: fn(&std::path::Path) -> std::io::Result<ScriptStore>,
}

impl Default for Case {
    fn default() -> Self {
        Self {
            script: ECHO,
            setup: Setup::Healthy,
            limits: HandlerLimits::default(),
            before: |_| {},
            wrong_key: false,
            signature: SIGNATURE,
            body: BODY,
            scripts: ScriptStore::open,
        }
    }
}

impl Case {
    /// Run the case and return the device and the outcome frame.
    async fn run(self) -> (Device, Value) {
        let mut device = device(self.script, self.setup);
        device.scripts = self.scripts;
        (self.before)(&device);
        let hosted = Hosted::start().await;
        let service = device.start(&hosted, self.limits, real_clock());
        let mut conn = hosted.accept().await;
        conn.open(device.hook_frame()).await;
        let received_at_ms = key_clock_ms();
        let public = if self.wrong_key {
            stranger_key(&device)
        } else {
            device.public.clone()
        };
        let sealed = device.seal_request(&public, received_at_ms, self.signature, self.body);
        conn.send(device.call_frame(&sealed, received_at_ms)).await;
        assert_eq!(
            conn.expect().await,
            json!({"type": "stored", "delivery_id": DELIVERY})
        );
        let frame = outcome(&mut conn, &device).await;
        assert!(conn.recv(QUIET).await.is_none(), "nothing after the ack");
        service.stop().await;
        (device, frame)
    }
}

/// A recipient key published by some other keyring.
fn stranger_key(device: &Device) -> Vec<u8> {
    let keys = RecipientKeyStore::new(device.dir.path().join("stranger.json"), DEVICE);
    publish_key(&keys).1
}

async fn refused_without_a_turn(case: Case, status: &str, code: &str) {
    let (device, frame) = case.run().await;
    assert_eq!(frame, redacted(status, Some(code)));
    assert!(device.turns().is_empty(), "no turn for a {code} call");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_verified_call_runs_its_pinned_script_and_reaches_the_agent_once() {
    let (device, frame) = Case::default().run().await;

    assert_eq!(frame, redacted("delivered", None));
    let turns = device.turns();
    assert_eq!(turns.len(), 1, "exactly one agent message");
    let turn = &turns[0];
    assert!(turn.contains(&format!("delivery={DELIVERY}")), "{turn}");
    assert!(turn.contains(&format!("sig={SIGNATURE}")), "{turn}");
    assert!(turn.contains("body={\"ok\":true}"), "{turn}");
    assert!(turn.contains(" at=20"), "the trusted receipt time: {turn}");
    let app = device.app.lock().unwrap();
    assert!(app
        .operation_receipt(&device.operation_id())
        .unwrap()
        .is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_sealed_to_another_key_is_refused_decrypt_failed() {
    let case = Case {
        wrong_key: true,
        ..Case::default()
    };
    refused_without_a_turn(case, "refused", "decrypt_failed").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_hook_revoked_on_this_device_is_refused_hook_revoked() {
    let case = Case {
        before: |device| {
            device
                .store
                .webhook_hook_set_state(
                    "hk_1",
                    crate::store::webhook_hooks::WebhookHookState::Revoked,
                )
                .unwrap();
        },
        ..Case::default()
    };
    refused_without_a_turn(case, "refused", "hook_revoked").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_merged_run_is_refused_target_closed() {
    let case = Case {
        before: |device| {
            let mut app = device.app.lock().unwrap();
            app.runs.get_mut(&device.run).unwrap().run.state = crate::run::RunState::Merged;
        },
        ..Case::default()
    };
    refused_without_a_turn(case, "refused", "target_closed").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_hook_whose_run_is_gone_is_refused_target_missing() {
    let case = Case {
        setup: Setup::RunGone,
        ..Case::default()
    };
    refused_without_a_turn(case, "refused", "target_missing").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_run_moved_to_another_project_is_refused_target_mismatch() {
    let case = Case {
        before: |device| {
            let mut app = device.app.lock().unwrap();
            app.projects
                .bind_entity(device.run.clone(), "proj-other".to_owned());
        },
        ..Case::default()
    };
    refused_without_a_turn(case, "refused", "target_mismatch").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_script_that_exits_non_zero_fails_script_exit_nonzero() {
    let case = Case {
        script: "cat >/dev/null\necho 'secret detail' >&2\nexit 3",
        ..Case::default()
    };
    refused_without_a_turn(case, "script_failed", "script_exit_nonzero").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_script_with_no_output_fails_script_output_invalid() {
    let case = Case {
        script: "cat >/dev/null",
        ..Case::default()
    };
    refused_without_a_turn(case, "script_failed", "script_output_invalid").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_script_past_its_deadline_fails_script_timeout() {
    let case = Case {
        script: "cat >/dev/null\nsleep 10\necho late",
        limits: HandlerLimits::new(Duration::from_millis(300), 4_096).unwrap(),
        ..Case::default()
    };
    refused_without_a_turn(case, "script_failed", "script_timeout").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pinned_script_missing_from_the_store_fails_script_setup_failed() {
    let case = Case {
        before: |device| {
            let hex = device.revision.trim_start_matches("sha256:");
            let pinned = scripts_root(device.dir.path()).join("revisions").join(hex);
            std::fs::remove_file(pinned).unwrap();
        },
        ..Case::default()
    };
    refused_without_a_turn(case, "script_failed", "script_setup_failed").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_left_running_by_three_dead_processes_is_reported_script_interrupted() {
    let mut device = device(ECHO, Setup::Healthy);
    device.interrupted_three_times();
    let hosted = Hosted::start().await;
    let service = device.start(&hosted, HandlerLimits::default(), real_clock());
    let mut conn = hosted.accept().await;
    conn.open(device.hook_frame()).await;

    let frame = outcome(&mut conn, &device).await;

    assert_eq!(frame, redacted("script_failed", Some("script_interrupted")));
    assert!(device.turns().is_empty());
    assert_eq!(
        device.attempts(),
        MAX_ATTEMPTS,
        "the script never ran again"
    );
    service.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn posts_that_keep_failing_are_refused_delivery_failed_without_a_rerun() {
    let mut device = device(ECHO, Setup::Healthy);
    let run = device.run.clone();
    device.app.lock().unwrap().hold_run_recovery_for_test(&run);
    let clock = real_clock();
    let hosted = Hosted::start().await;
    let service = device.start(&hosted, HandlerLimits::default(), clock.clone());
    let mut conn = hosted.accept().await;
    conn.open(device.hook_frame()).await;
    let received_at_ms = key_clock_ms();
    let sealed = device.seal_to(&device.public, received_at_ms);
    conn.send(device.call_frame(&sealed, received_at_ms)).await;
    assert_eq!(
        conn.expect().await,
        json!({"type": "stored", "delivery_id": DELIVERY})
    );

    // Each failed post waits out its backoff on the runner's clock: move it
    // past the longest backoff whenever the message is waiting.
    eventually("the post is given up", || {
        if device.has_queued_message() {
            clock.fetch_add(MAX_POST_RETRY_MS + 1, Ordering::SeqCst);
        }
        device.unreported() == 1
    })
    .await;
    let frame = outcome(&mut conn, &device).await;

    assert_eq!(frame, redacted("refused", Some("delivery_failed")));
    assert!(device.turns().is_empty());
    assert_eq!(device.attempts(), 1, "the script ran once");
    service.stop().await;
}

/// Each run appends a line to `runs`. The first records its process group
/// in `first.pid` and blocks, as the run a dying bridge leaves behind; any
/// later run answers like [`ECHO`].
fn counting_script(dir: &std::path::Path) -> String {
    let runs = dir.join("runs");
    let pid = dir.join("first.pid");
    format!(
        r#"body=$(cat)
echo run >> '{runs}'
if [ "$(wc -l < '{runs}')" -eq 1 ]; then
  echo $$ > '{pid}.tmp' && mv '{pid}.tmp' '{pid}'
  exec sleep 600
fi
printf 'delivery=%s body=%s\n' "$BUILD_WEBHOOK_DELIVERY_ID" "$body""#,
        runs = runs.display(),
        pid = pid.display(),
    )
}

/// The inbox row's state, read straight from the store.
fn call_state(device: &Device) -> String {
    device
        .store
        .writer_for_test()
        .query_row(
            "SELECT state FROM webhook_inbox WHERE delivery_id=?1",
            [DELIVERY],
            |row| row.get(0),
        )
        .unwrap()
}

/// A bridge that dies mid-script: the next process recovers the call, runs
/// the script again (the documented re-run) and posts its answer once.
///
/// In-process the dead bridge's blocking thread outlives the "crash" and so
/// does its script: a real bridge's script dies with it (parent-death
/// `SIGKILL`). The test delivers that kill itself, after the second process
/// delivered, so the first run then returns and tries to settle its old
/// attempt; that settlement must be refused and change nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bridge_that_dies_mid_script_reruns_it_once_and_posts_one_message() {
    let marks = tempfile::tempdir().unwrap();
    let mut device = device(&counting_script(marks.path()), Setup::TwoProcesses);
    let hosted = Hosted::start().await;
    let first = device.start(&hosted, HandlerLimits::default(), real_clock());
    let mut conn = hosted.accept().await;
    conn.open(device.hook_frame()).await;
    let received_at_ms = key_clock_ms();
    let sealed = device.seal_to(&device.public, received_at_ms);
    conn.send(device.call_frame(&sealed, received_at_ms)).await;
    assert_eq!(
        conn.expect().await,
        json!({"type": "stored", "delivery_id": DELIVERY})
    );
    let pid_file = marks.path().join("first.pid");
    eventually("the first run is under way", || pid_file.exists()).await;
    let script: libc::pid_t = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();

    first.crash().await;
    assert!(
        conn.recv(QUIET).await.is_none(),
        "the dead bridge's connection is gone"
    );
    let second = device.start_again(&hosted);
    let mut conn = hosted.accept().await;
    conn.open(device.hook_frame()).await;
    let frame = outcome(&mut conn, &device).await;
    assert_eq!(frame, redacted("delivered", None));

    // SAFETY: signalling the script's own process group, still unreaped.
    assert_eq!(unsafe { libc::kill(-script, libc::SIGKILL) }, 0);
    // SAFETY: probing a pid; the first run reaps it before it settles.
    eventually("the first run is reaped", || unsafe {
        libc::kill(script, 0) != 0
    })
    .await;
    tokio::time::sleep(QUIET).await;

    assert_eq!(call_state(&device), "delivered", "the late settlement lost");
    assert_eq!(device.unreported(), 0, "no second outcome to report");
    assert!(
        conn.recv(Duration::from_secs(6)).await.is_none(),
        "exactly one outcome frame"
    );
    let turns = device.turns();
    assert_eq!(turns.len(), 1, "exactly one agent message: {turns:?}");
    assert!(turns[0].contains("body={\"ok\":true}"), "{}", turns[0]);
    let runs = std::fs::read_to_string(marks.path().join("runs")).unwrap();
    assert_eq!(runs.lines().count(), 2, "the crash re-ran the script once");
    assert_eq!(device.attempts(), 2);
    second.stop().await;
}

/// Markers the payload log case sends and the scripts print. None may reach
/// the bridge's log.
const BODY_MARK: &str = "payloadmark-body-4e1d";
const LOG_BODY: &[u8] = b"{\"note\":\"payloadmark-body-4e1d\"}";
const LOG_SIGNATURE: &str = "sha256=feedface5c1e0042";
const SIGNATURE_MARK: &str = "feedface5c1e0042";
const STDOUT_MARK: &str = "payloadmark-stdout-9b37";
const STDERR_MARK: &str = "payloadmark-stderr-62a8";
/// Written through the bridge's own log line first, so the capture is
/// known to hold what the bridge logs.
const LOG_SENTINEL: &str = "webhook-log-capture-sentinel";
const LOG_CHILD: &str = "app::tests::webhook_end_to_end::payload_log_child";
const LOG_CHILD_ENV: &str = "BUILD_WEBHOOK_LOG_CAPTURE";

/// Echoes the body and signature, then fails with its own markers on both
/// streams.
const FAILING_ECHO: &str = r#"body=$(cat)
printf '%s %s payloadmark-stdout-9b37\n' "$body" "$BUILD_WEBHOOK_HEADER_X_HUB_SIGNATURE_256"
printf '%s %s payloadmark-stderr-62a8\n' "$body" "$BUILD_WEBHOOK_HEADER_X_HUB_SIGNATURE_256" >&2
exit 3"#;

/// The bridge logs to the process's stderr (`logline::say`, `eprintln!`)
/// with no in-process hook, so this runs a delivered call and a failing
/// call in a child test process whose stdout and stderr are a file, and
/// reads that file back.
#[test]
fn bridge_logs_carry_no_webhook_payload() {
    let files = tempfile::tempdir().unwrap();
    let log = files.path().join("log");
    let mut child = std::process::Command::new(std::env::current_exe().unwrap());
    child
        .args(["--exact", LOG_CHILD, "--nocapture", "--test-threads=1"])
        .env(LOG_CHILD_ENV, &log)
        .current_dir(files.path());
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("BRIDGE_") {
            child.env_remove(key);
        }
    }
    let status = child.status().unwrap();
    let logged = std::fs::read_to_string(&log).unwrap_or_default();
    assert!(status.success(), "the log child failed:\n{logged}");
    assert!(logged.contains(LOG_SENTINEL), "nothing captured:\n{logged}");
    assert!(
        logged.contains("test result: ok. 1 passed"),
        "the child ran its calls:\n{logged}"
    );
    for mark in [BODY_MARK, SIGNATURE_MARK, STDOUT_MARK, STDERR_MARK] {
        assert!(!logged.contains(mark), "{mark} reached the log:\n{logged}");
    }
}

/// The child half of [`bridge_logs_carry_no_webhook_payload`]; does
/// nothing unless that test started it.
#[test]
fn payload_log_child() {
    use std::os::fd::AsRawFd;
    let Some(path) = std::env::var_os(LOG_CHILD_ENV) else {
        return;
    };
    let file = std::fs::File::create_new(path).unwrap();
    for fd in [libc::STDOUT_FILENO, libc::STDERR_FILENO] {
        // SAFETY: this child process owns both descriptors.
        assert_eq!(unsafe { libc::dup2(file.as_raw_fd(), fd) }, fd);
    }
    crate::logline::say(LOG_SENTINEL);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let delivered = Case {
            signature: LOG_SIGNATURE,
            body: LOG_BODY,
            ..Case::default()
        };
        let (device, frame) = delivered.run().await;
        assert_eq!(frame, redacted("delivered", None));
        let turns = device.turns();
        assert!(
            turns[0].contains(BODY_MARK),
            "the payload reached the agent"
        );
        assert!(turns[0].contains(SIGNATURE_MARK));
        let failing = Case {
            script: FAILING_ECHO,
            signature: LOG_SIGNATURE,
            body: LOG_BODY,
            ..Case::default()
        };
        refused_without_a_turn(failing, "script_failed", "script_exit_nonzero").await;
    });
}

/// Writes `marker` if it ever runs.
fn marking_script(marker: &std::path::Path) -> &'static str {
    let script = format!("cat >/dev/null\ntouch '{}'\necho ran", marker.display());
    Box::leak(script.into_boxed_str())
}

/// A call stored on a device whose runner cannot confine scripts settles
/// `script_setup_failed` with no message, and its script never starts.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_on_an_unsupported_runner_fails_script_setup_failed_without_a_process() {
    let marks = tempfile::tempdir().unwrap();
    let marker = marks.path().join("ran");
    let case = Case {
        script: marking_script(&marker),
        scripts: ScriptStore::open_unsupported_for_tests,
        ..Case::default()
    };
    refused_without_a_turn(case, "script_failed", "script_setup_failed").await;
    assert!(
        !marker.exists(),
        "the unsupported runner started the script"
    );
}

/// The daemon's drain over the real app lock. With nothing queued it never
/// takes the lock, so an idle device's ticks hold no exclusive Device scope
/// and wait on no store writer while holding it.
#[test]
fn an_idle_drain_holds_no_app_lock() {
    use crate::webhook_runner::{PinnedScripts, RunnerParts, WebhookRunner, DRAIN_BATCH};
    let device = device(ECHO, Setup::Healthy);
    let webhooks = device.webhooks.as_ref().expect("a runner");
    let scripts = ScriptStore::open(&scripts_root(device.dir.path())).unwrap();
    let runner = WebhookRunner::new(RunnerParts {
        store: device.store.clone(),
        keys: webhooks.keys().clone(),
        gate: crate::webhook_socket::RevocationGate::new(),
        handler: Arc::new(PinnedScripts::new(scripts, HandlerLimits::default())),
        agents: device.app.clone(),
        clock: Arc::new(key_clock_ms),
    });
    let lines = crate::timing::capture_raw_holds_for_test(|| {
        let report = runner.drain(DRAIN_BATCH).unwrap();
        assert_eq!(report, crate::webhook_inbox::DrainReport::default());
    });
    assert!(
        lines
            .iter()
            .all(|line| !line.contains("webhook_delivery.rs")),
        "an idle drain held the app lock: {lines:?}"
    );
}
