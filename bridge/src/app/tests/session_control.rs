//! #1549: the reconnect verbs — `session.hello`, `changes.subscribe` and
//! `changes.unsubscribe` — answer over HTTP and over a shared WebRTC wire
//! while the app mutex is held and ordinary dispatch is saturated. A client
//! reconnecting to a busy bridge is greeted and re-subscribed at once, and
//! the work that waits for the app is the work that needs it.

use super::*;
use crate::app::AppMutex;
use crate::carrier::testing::{client_request, session_init, ChannelWire};
use crate::carrier::FrameIntake;
use crate::execution::session::{
    DeliveryError, EncodedEvent, EventBinding, EventSink, HttpIdentity, ReplySink, SessionLease,
    StreamClass, VerifiedCaller,
};
use crate::execution::{Call, ExecutionService, Invocation};
use std::collections::BTreeMap;

/// Far longer than the lane needs and far shorter than a held app mutex.
pub(in crate::app::tests) const PROMPT: Duration = Duration::from_secs(3);

struct Sink(tokio::sync::mpsc::UnboundedSender<EncodedEvent>);

impl EventSink for Sink {
    fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
        self.0.send(event).map_err(|_| DeliveryError::Closed)
    }
}
impl ReplySink for Sink {
    fn try_send(&self, event: EncodedEvent) -> Result<(), DeliveryError> {
        EventSink::try_send(self, event)
    }
}

fn sink() -> (
    Arc<Sink>,
    tokio::sync::mpsc::UnboundedReceiver<EncodedEvent>,
) {
    let (output, received) = tokio::sync::mpsc::unbounded_channel();
    (Arc::new(Sink(output)), received)
}

/// A freshly verified proof for the one HTTP identity every client here has.
pub(in crate::app::tests) fn http_caller() -> VerifiedCaller {
    VerifiedCaller::verified_http(
        HttpIdentity {
            issuer: "https://account.example".into(),
            account_id: "owner".into(),
            device_id: "device".into(),
            family_id: "family".into(),
            origin: "https://device.example".into(),
            endpoint_epoch: "endpoint-1".into(),
            authorization_epoch: 1,
        },
        tokio::time::Instant::now() + Duration::from_secs(600),
        Arc::new(|| true),
    )
}

/// A bridge with an update service, so admission is the real gate.
pub(in crate::app::tests) fn reconnect_state(root: &Path) -> Arc<AppMutex> {
    AppState::new_unrooted(root.join("worktrees"), "main", true, "unused.sock")
        .with_update_service(Arc::new(crate::update::UpdateService::disabled(
            "0.2.0".into(),
            "test".into(),
        )))
        .shared()
}

/// One HTTP opening with an application event stream bound.
pub(in crate::app::tests) struct HttpClient {
    pub(in crate::app::tests) service: Arc<ExecutionService>,
    pub(in crate::app::tests) session: SessionLease,
    pub(in crate::app::tests) events: EventBinding,
    pub(in crate::app::tests) pushed: tokio::sync::mpsc::UnboundedReceiver<EncodedEvent>,
}

impl HttpClient {
    pub(in crate::app::tests) fn open(service: &Arc<ExecutionService>) -> Self {
        let sessions = service.sessions();
        let session = sessions.open(http_caller()).unwrap();
        let (events, pushed) = sink();
        let events = sessions
            .bind_events(&session, StreamClass::Application, events)
            .unwrap();
        Self {
            service: Arc::clone(service),
            session,
            events,
            pushed,
        }
    }

    /// Submit one call; `None` when submission itself did not return in
    /// `within` — the ordinary queue was full and it waited for a slot.
    pub(in crate::app::tests) async fn send(
        &self,
        method: &str,
        params: Value,
        within: Duration,
    ) -> Option<(Call, tokio::sync::mpsc::UnboundedReceiver<EncodedEvent>)> {
        let (reply, received) = sink();
        let request = self
            .service
            .sessions()
            .request(&self.session, reply, Some(&self.events))
            .unwrap();
        let invocation = Invocation::decode(method, &params).unwrap();
        let call = tokio::time::timeout(within, self.service.submit(request, invocation))
            .await
            .ok()?
            .unwrap();
        Some((call, received))
    }

    /// The reply to `method`, or a panic naming what kept it.
    pub(in crate::app::tests) async fn answer(
        &self,
        method: &str,
        params: Value,
        within: Duration,
    ) -> Value {
        let started = std::time::Instant::now();
        let Some((mut call, mut received)) = self.send(method, params, within).await else {
            panic!("{method} waited {within:?} for an ordinary dispatch slot");
        };
        let left = within.saturating_sub(started.elapsed());
        tokio::time::timeout(left, call.reply())
            .await
            .unwrap_or_else(|_| panic!("{method} was not answered within {within:?}"))
            .unwrap();
        received.recv().await.unwrap().payload().clone()
    }
}

/// Occupy every ordinary worker and queue slot with a mutation that waits
/// for the app mutex. The calls and their reply sinks are returned so they
/// outlive the test body and each held call still has an open sink to answer.
pub(in crate::app::tests) async fn saturate(
    client: &HttpClient,
) -> Vec<(Call, tokio::sync::mpsc::UnboundedReceiver<EncodedEvent>)> {
    let mut held = Vec::new();
    while let Some(call) = client
        .send(
            "entity.mute",
            json!({"entity_id":"unknown-busy", "muted":true}),
            Duration::from_millis(300),
        )
        .await
    {
        held.push(call);
        assert!(held.len() < 16, "the ordinary queue never filled");
    }
    held
}

/// The app mutex, held on a thread of its own until dropped — the way a
/// long app-lock holder would, and without a guard across an await.
pub(in crate::app::tests) struct HeldApp {
    release: Option<std::sync::mpsc::Sender<()>>,
    holder: Option<std::thread::JoinHandle<()>>,
}

impl HeldApp {
    pub(in crate::app::tests) fn hold(state: &Arc<AppMutex>) -> Self {
        let (held, taken) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let state = Arc::clone(state);
        let holder = std::thread::spawn(move || {
            let _app = state.lock().unwrap();
            held.send(()).unwrap();
            let _ = released.recv();
        });
        taken.recv().unwrap();
        Self {
            release: Some(release),
            holder: Some(holder),
        }
    }
}

impl Drop for HeldApp {
    fn drop(&mut self) {
        drop(self.release.take());
        if let Some(holder) = self.holder.take() {
            let _ = holder.join();
        }
    }
}

pub(in crate::app::tests) fn all_state(id: &str) -> Value {
    json!({
        "subscription_id": id,
        "scope": {"kind": "all"},
        "kinds": ["state"],
        "mode": "realtime",
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn http_reconnect_verbs_answer_while_the_app_is_held_and_dispatch_is_full() {
    let temp = tempfile::tempdir().unwrap();
    let state = reconnect_state(temp.path());
    let service = ExecutionService::with_capacity(AppState::handler(state.clone()), 1, 1);
    let busy = HttpClient::open(&service);
    let client = HttpClient::open(&service);

    let app = HeldApp::hold(&state);
    let _held = saturate(&busy).await;

    let hello = client.answer("session.hello", json!({}), PROMPT).await;
    assert_eq!(hello["ok"], true, "{hello}");
    assert_eq!(hello["result"]["push_events"], true, "{hello}");
    assert_eq!(
        hello["result"]["bridge_epoch"],
        crate::bridge_epoch::current()
    );
    let subscribed = client
        .answer("changes.subscribe", all_state("s-held"), PROMPT)
        .await;
    assert_eq!(subscribed["ok"], true, "{subscribed}");
    assert_eq!(subscribed["result"]["subscription_id"], "s-held");
    let unsubscribed = client
        .answer(
            "changes.unsubscribe",
            json!({"subscription_id": "s-held"}),
            PROMPT,
        )
        .await;
    assert_eq!(
        unsubscribed["result"],
        json!({"ok": true}),
        "{unsubscribed}"
    );
    drop(app);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn webrtc_reconnect_verbs_answer_while_the_app_is_held_and_dispatch_is_full() {
    let temp = tempfile::tempdir().unwrap();
    let state = reconnect_state(temp.path());
    let keys = crate::transport::generate_transport_keypair();
    let intake = FrameIntake::with_pool(AppState::handler(state.clone()), keys.clone(), 1, 1);
    let busy = HttpClient::open(&intake.execution());

    let mut wire = ChannelWire::open();
    let key = crate::transport::generate_session_key();
    let init = session_init("reconnecting", &keys.public_key_b64, &key);
    wire.open_session(&intake, "reconnecting", &init).unwrap();
    tokio::time::timeout(PROMPT, wire.outbound.recv())
        .await
        .unwrap()
        .unwrap();

    let app = HeldApp::hold(&state);
    let _held = saturate(&busy).await;

    let requests = [
        json!({"id": "hello", "method": "session.hello", "params": {}}),
        json!({"id": "present", "method": "user.present", "params": {}}),
        json!({"id": "invalid", "method": "user.present", "params": {"unexpected":true}}),
        json!({"id": "sub", "method": "changes.subscribe", "params": all_state("s-held")}),
        json!({"id": "unsub", "method": "changes.unsubscribe", "params": {"subscription_id": "s-held"}}),
    ];
    let expected = requests.len();
    for request in requests {
        let frame = client_request(&key, "reconnecting", "data", request);
        tokio::time::timeout(PROMPT, wire.accept(&intake, frame))
            .await
            .expect("intake must not wait for the app")
            .unwrap();
    }
    let mut answers = BTreeMap::new();
    let deadline = tokio::time::Instant::now() + PROMPT;
    while answers.len() < expected {
        let encrypted = tokio::time::timeout_at(deadline, wire.outbound.recv())
            .await
            .unwrap_or_else(|_| panic!("reconnect verbs unanswered: {answers:?}"))
            .unwrap();
        let payload = crate::carrier::SessionSender::decrypt_push(&key, &encrypted);
        if payload.get("ok").is_some() {
            answers.insert(payload["id"].as_str().unwrap().to_string(), payload);
        }
    }
    assert_eq!(answers["hello"]["ok"], true, "{answers:?}");
    assert_eq!(answers["hello"]["result"]["push_events"], true);
    assert!(
        answers["present"]["result"]["user_session"]["last_activity_ms"].is_i64(),
        "{answers:?}"
    );
    assert_eq!(
        answers["invalid"]["error_code"], "invalid_params",
        "{answers:?}"
    );
    assert_eq!(answers["sub"]["ok"], true, "{answers:?}");
    assert_eq!(answers["sub"]["result"]["subscription_id"], "s-held");
    assert_eq!(answers["unsub"]["result"], json!({"ok": true}));
    drop(app);
}

/// A subscribe naming a source the committed facts do not list needs the
/// app. While the app is held it is refused `busy` at once, so a queue of
/// them never delays the greeting of a client behind them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unlisted_sources_are_refused_at_once_and_never_delay_a_greeting() {
    let temp = tempfile::tempdir().unwrap();
    let state = reconnect_state(temp.path());
    let service = ExecutionService::with_capacity(AppState::handler(state.clone()), 1, 1);
    let busy = HttpClient::open(&service);
    let sources = HttpClient::open(&service);
    let client = HttpClient::open(&service);

    let app = HeldApp::hold(&state);
    let _held = saturate(&busy).await;
    let mut unlisted = Vec::new();
    for index in 0..32 {
        let params = json!({
            "subscription_id": format!("s-source-{index}"),
            "scope": {
                "kind": "project_source",
                "project_id": "p-unlisted",
                "source_id": format!("src-{index}"),
                "source_path": "/nowhere",
            },
            "kinds": ["git"],
            "mode": "realtime",
        });
        let sent = sources.send("changes.subscribe", params, PROMPT).await;
        unlisted.push(sent.expect("a lane request never waits for a slot"));
    }

    let started = std::time::Instant::now();
    let hello = client.answer("session.hello", json!({}), PROMPT).await;
    assert_eq!(hello["ok"], true, "{hello}");
    assert!(started.elapsed() < PROMPT, "{:?}", started.elapsed());
    for (mut call, mut received) in unlisted {
        tokio::time::timeout(PROMPT, call.reply())
            .await
            .expect("an unlisted source is answered while the app is held")
            .unwrap();
        let refused = received.recv().await.unwrap().payload().clone();
        assert_eq!(refused["ok"], false, "{refused}");
        assert_eq!(refused["error_code"], "busy", "{refused}");
        assert_eq!(refused["retryable"], true, "{refused}");
    }
    drop(app);
    let bus = state.lock().unwrap().changes();
    assert!(
        bus.list(sources.session.id()).is_empty(),
        "a refusal subscribes nothing"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resumed_client_records_presence_despite_saturated_writers() {
    let temp = tempfile::tempdir().unwrap();
    let state = reconnect_state(temp.path());
    let service = ExecutionService::with_capacity(AppState::handler(state.clone()), 1, 1);
    let busy = HttpClient::open(&service);
    let presence = state.lock().unwrap().user_session.clone();
    let app = HeldApp::hold(&state);
    let _held = saturate(&busy).await;
    let client = HttpClient::open(&service);
    let renewed = service
        .sessions()
        .resume(http_caller(), client.session.id())
        .unwrap();
    assert_eq!(renewed.id(), client.session.id());
    let greeting = client.answer("session.hello", json!({}), PROMPT).await;
    assert_eq!(greeting["ok"], true, "{greeting}");
    let reply = client.answer("user.present", json!({}), PROMPT).await;
    assert_eq!(reply["ok"], true, "{reply}");
    let arrival = reply["result"]["user_session"]["last_activity_ms"]
        .as_i64()
        .unwrap();
    assert_eq!(presence.snapshot().last_activity_ms, Some(arrival));
    drop(app);
}

/// Reproduce a producer capturing task metadata before arrival and installing
/// it after the reply. Its old image must never roll the session back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delayed_read_context_install_preserves_resumed_presence() {
    let temp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracker::tracked(temp.path());
    app.user_session.restore(Default::default());
    let store = app.store.clone().unwrap();
    let state = Arc::new(AppMutex::new(app));
    let service = ExecutionService::new(AppState::handler(state.clone()));
    let client = HttpClient::open(&service);
    let context = state.lock().unwrap().read_context.clone();
    let delayed = context.load_full();
    let reply = client.answer("user.present", json!({}), PROMPT).await;
    assert_eq!(reply["ok"], true, "{reply}");
    let arrival = reply["result"]["user_session"]["last_activity_ms"]
        .as_i64()
        .unwrap();
    context.store(delayed);
    let list = client
        .answer("tasks.list", json!({"project_id":project}), PROMPT)
        .await;
    assert_eq!(list["ok"], true, "{list}");
    assert_eq!(list["result"]["user_session"]["last_activity_ms"], arrival);
    assert_eq!(
        store.load_user_session().unwrap().unwrap().last_activity_ms,
        Some(arrival)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn presence_persistence_cannot_block_greetings_or_hold_app_state() {
    let temp = tempfile::tempdir().unwrap();
    let (_home, mut app, _) = tracker::tracked(temp.path());
    app.user_session.restore(Default::default());
    let store = app.store.clone().unwrap();
    let state = Arc::new(AppMutex::new(app));
    let service = ExecutionService::new(AppState::handler(state.clone()));
    let client = HttpClient::open(&service);
    let (release, released) = std::sync::mpsc::channel::<()>();
    let (held, taken) = tokio::sync::oneshot::channel();
    let writer = std::thread::spawn(move || {
        let _lock = store.writer_for_test();
        held.send(()).unwrap();
        let _ = released.recv();
    });
    taken.await.unwrap();
    let (mut call, mut reply) = client
        .send("user.present", json!({}), PROMPT)
        .await
        .unwrap();
    tokio::time::timeout(PROMPT, async {
        loop {
            if state
                .try_lock()
                .is_ok_and(|app| app.user_session().last_activity_ms.is_some())
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("presence must be visible before SQLite resumes");
    let hello = client.answer("session.hello", json!({}), PROMPT).await;
    assert_eq!(hello["ok"], true, "{hello}");
    assert!(
        reply.try_recv().is_err(),
        "the reply must wait for the attempted save"
    );
    drop(release);
    writer.join().unwrap();
    tokio::time::timeout(PROMPT, call.reply())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(reply.recv().await.unwrap().payload()["ok"], true);
}

#[tokio::test]
async fn deletion_refuses_presence_without_waiting_on_the_app() {
    let temp = tempfile::tempdir().unwrap();
    let state = reconnect_state(temp.path());
    let service = ExecutionService::new(AppState::handler(state.clone()));
    let client = HttpClient::open(&service);
    {
        let mut app = state.lock().unwrap();
        app.project_deletion_in_progress = true;
        app.publish_read_metadata_only();
    }
    let held = HeldApp::hold(&state);
    let reply = client.answer("user.present", json!({}), PROMPT).await;
    drop(held);
    assert_eq!(reply["error_code"], "unavailable", "{reply}");
    assert_eq!(state.lock().unwrap().user_session().last_activity_ms, None);
}
