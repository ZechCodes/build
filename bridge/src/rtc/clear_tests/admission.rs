use super::*;
use crate::carrier::testing::{closed_within_patience, within_patience, PATIENCE};
use crate::execution::sql::{SQL_BACKLOG, SQL_WORKERS};
use crate::test_support::off_lock::{OffLockGate, OffLockGateHandle};
use bytes::BytesMut;
use webrtc::data_channel::RTCDataChannelMessage;

const FULL_SQL_LANE: usize = SQL_WORKERS + SQL_BACKLOG;

struct AppReader {
    channel: Arc<TestChannel>,
    task: tokio::task::JoinHandle<()>,
    outbound: mpsc::UnboundedReceiver<OutboundEnvelope>,
    /// Let go on close: a handle keeps `outbound` open.
    carrier: Option<CarrierHandle>,
    text: ChannelText,
    codec: ClearCodec,
}

impl AppReader {
    async fn open(page: &Page<'_>, key: &str) -> Self {
        let mut app = page.ride(ChannelRole::App);
        app.reader.opened().unwrap();
        let mut codec = app.bind(APP, key, &page.transcript, ChannelRole::App).await;
        let greeting = json!({"id":"hello","method":"session.hello","params":{"resource_protocol":"v2.request"}});
        say_app(&mut app, &mut codec, greeting).await.unwrap();
        let greeting = read_application_reply(&mut app, &mut codec, "hello").await;
        assert!(greeting["result"]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|name| name == "v2.request"));

        let channel = TestChannel::new();
        let carrier = app.carrier.clone();
        let task = tokio::spawn(pump_channel_events(
            channel.clone(),
            Box::new(app.reader),
            app.carrier,
            APP.into(),
            "app",
            Arc::new(ChannelSend::default()),
        ));
        Self {
            channel,
            task,
            outbound: app.outbound,
            carrier: Some(carrier),
            text: app.text,
            codec,
        }
    }

    fn send(&mut self, payload: Value) {
        let message = self.codec.encode_text("data", payload).unwrap();
        self.channel
            .report(DataChannelEvent::OnMessage(RTCDataChannelMessage {
                is_string: true,
                data: BytesMut::from(message.as_bytes()),
            }));
    }

    async fn read(&mut self) -> Value {
        let envelope = within_patience(self.outbound.recv()).await;
        let text = self.text.write(envelope).unwrap();
        self.codec
            .admit(serde_json::from_str(&text).unwrap())
            .unwrap()
            .payload
    }

    async fn request(&mut self, payload: Value) {
        let id = payload["id"].clone();
        self.send(payload);
        let receipt = self.read().await;
        assert_eq!(receipt["id"], id);
        assert_eq!(receipt["accepted"], true, "{receipt}");
    }

    async fn check_ping(&mut self) {
        self.send(json!({"id":"ping","method":"ping"}));
        let pong = self.read().await;
        assert_eq!(pong["id"], "ping");
        assert_eq!(pong["result"]["pong"], true);
    }

    async fn close(&mut self) {
        self.carrier = None;
        self.channel.close().await.unwrap();
        tokio::time::timeout(PATIENCE, &mut self.task)
            .await
            .unwrap()
            .unwrap();
    }
}

impl Drop for AppReader {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn resource(id: &str, project: &str) -> Value {
    let request = json!({"method":"GET","path":format!("/v2/projects/{project}/tasks"),
        "headers":{"x-build-request-id":format!("http-{id}")},"length":0});
    json!({"id":id,"type":"v2.request","request":request.to_string()})
}

struct SqlPressure {
    intake: Arc<FrameIntake>,
    project: String,
    held: OffLockGateHandle,
    backlog: mpsc::UnboundedReceiver<Value>,
    _root: tempfile::TempDir,
}

impl SqlPressure {
    fn new(admission_depth: usize) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let repo = crate::git_fixture::init_repo_named(&root, "repo");
        let context =
            crate::harness::HarnessContext::resolved(root.join("unused.sock"), root.clone())
                .unwrap();
        let mut state = crate::app::AppState::new_unrooted_configured(
            root.join("worktrees"),
            "main",
            true,
            context,
        )
        .with_task_store(root.join("store"))
        .unwrap();
        let project = state.add_project(repo, "main".into());
        let pool = state.attached_store_for_test().unwrap().read_pool();
        let (gate, held) = OffLockGate::new();
        let handler = crate::app::AppState::handler(state.shared()).with_sql_reads(
            Some(pool),
            move |_, frame, _, _| {
                gate.arrive();
                json!({"id":frame.payload["id"],"ok":true})
            },
        );
        let (admitted, backlog) = mpsc::unbounded_channel();
        handler
            .clock
            .observe_requests(Arc::new(move |frame, phase, _| {
                if phase == "admitted" {
                    let _ = admitted.send(frame.payload["id"].clone());
                }
            }));
        let intake = FrameIntake::with_pool_and_admission(
            handler,
            transport::generate_transport_keypair(),
            1,
            1,
            admission_depth,
        );
        Self {
            intake,
            project,
            held,
            backlog,
            _root: dir,
        }
    }

    async fn fill(&mut self, app: &mut AppReader) {
        for id in 0..FULL_SQL_LANE {
            app.request(
                json!({"id":id,"method":"tasks.get","params":{"task_id":format!("held-{id}")}}),
            )
            .await;
            assert_eq!(within_patience(self.backlog.recv()).await, id);
            if id < SQL_WORKERS {
                self.held.wait_for_arrival();
            }
        }
    }
}

fn resource_response(reply: &Value) -> (u64, Value) {
    let (head, body) = reply["resource"]
        .as_str()
        .unwrap()
        .split_once('\n')
        .unwrap();
    let meta: Value = serde_json::from_str(head).unwrap();
    assert_eq!(meta["length"], body.len(), "{reply}");
    (
        meta["status"].as_u64().unwrap(),
        serde_json::from_str(body).unwrap(),
    )
}

async fn expect_outer_read_overflow(app: &mut AppReader, project: &str) {
    for id in ["extra-a", "extra-b"] {
        app.send(resource(id, project));
    }
    app.send(json!({"id":"overflow-fence","method":"ping"}));
    let mut refused = 0;
    loop {
        let frame = app.read().await;
        if frame["id"] == "overflow-fence" {
            assert_eq!(frame["result"]["pong"], true);
            break;
        }
        let id = frame["id"].as_str().unwrap();
        assert!(matches!(id, "extra-a" | "extra-b"), "{frame}");
        if frame["accepted"] != true {
            let (status, error) = resource_response(&frame);
            assert_eq!(status, 503);
            assert_eq!(error["code"], "busy");
            assert_eq!(error["request_id"], format!("http-{id}"));
            assert_eq!(error["retryable"], true);
            refused += 1;
        }
    }
    assert!(refused > 0, "the outside queue holds only one waiting read");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn negotiated_sql_wait_keeps_the_serial_app_reader_live() {
    let mut pressure = SqlPressure::new(2);
    let intake = pressure.intake.clone();
    let (page, key) = page_with(&intake);
    let mut app = AppReader::open(&page, &key).await;
    pressure.fill(&mut app).await;

    app.request(resource("parked", &pressure.project)).await;
    app.check_ping().await;
    app.request(json!({"id":FULL_SQL_LANE,"method":"tasks.get","params":{"task_id":"later"}}))
        .await;
    app.request(json!({"id":"snapshot","method":"board.list"}))
        .await;
    let snapshot = app.read().await;
    assert_eq!(snapshot["id"], "snapshot");
    assert_eq!(snapshot["ok"], true, "{snapshot}");

    for _ in 0..=FULL_SQL_LANE {
        pressure.held.release();
    }
    assert_eq!(
        within_patience(pressure.backlog.recv()).await,
        "http-parked"
    );
    assert_eq!(
        within_patience(pressure.backlog.recv()).await,
        FULL_SQL_LANE
    );
    let mut ids = std::collections::HashSet::new();
    for _ in 0..FULL_SQL_LANE + 2 {
        let frame = app.read().await;
        assert!(ids.insert(frame["id"].to_string()), "{frame}");
        if frame["id"] == "parked" {
            assert_eq!(resource_response(&frame).0, 200, "{frame}");
        } else {
            assert_eq!(frame["ok"], true, "{frame}");
        }
    }
    assert!(ids.contains("\"parked\""));
    assert!(app.outbound.try_recv().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_full_negotiated_sql_lane_drops_parked_reads_when_the_app_closes() {
    let mut pressure = SqlPressure::new(1);
    let intake = pressure.intake.clone();
    let (page, key) = page_with(&intake);
    let mut app = AppReader::open(&page, &key).await;
    pressure.fill(&mut app).await;

    app.request(resource("parked", &pressure.project)).await;
    app.check_ping().await;
    expect_outer_read_overflow(&mut app, &pressure.project).await;
    app.close().await;
    assert_eq!(intake.retained_admitters(), 0);
    let opening = intake.sender_of(APP).opening();
    assert!(opening.is_open());
    for _ in 0..SQL_WORKERS {
        pressure.held.release();
    }
    let mut reopened = AppReader::open(&page, &key).await;
    assert!(closed_within_patience(app.outbound.recv()).await);
    assert!(pressure.backlog.try_recv().is_err());
    assert!(opening.is(&intake.sender_of(APP).opening()));

    reopened
        .request(resource("parked", &pressure.project))
        .await;
    let final_reply = reopened.read().await;
    assert_eq!(final_reply["id"], "parked");
    assert_eq!(resource_response(&final_reply).0, 200, "{final_reply}");
    assert_eq!(
        within_patience(pressure.backlog.recv()).await,
        "http-parked"
    );
    reopened.check_ping().await;
    assert!(pressure.backlog.try_recv().is_err());
    assert!(reopened.outbound.try_recv().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn parked_app_reads_end_with_their_binding_while_the_session_and_channel_live() {
    let mut pressure = SqlPressure::new(2);
    let intake = pressure.intake.clone();
    let (page, key) = page_with(&intake);
    let mut app = AppReader::open(&page, &key).await;
    pressure.fill(&mut app).await;
    app.request(resource("parked", &pressure.project)).await;
    app.request(json!({"id":"parked-v1","method":"tasks.get","params":{"task_id":"later"}}))
        .await;
    app.check_ping().await;
    let (budget, ceiling) = intake.sql_admission_budget();
    assert!(budget.available_permits() < ceiling as usize);

    // The relay still carries the session. Only this channel's right to read
    // is withdrawn, with every SQL worker still held.
    let opening = intake.sender_of(APP).opening();
    intake.close_session(APP, app.carrier.as_ref().unwrap());
    let _returned = tokio::time::timeout(PATIENCE, budget.acquire_many(ceiling))
        .await
        .expect("parked reads return their bytes before any worker frees up")
        .unwrap();
    assert!(opening.is_open());
    assert!(opening.is(&intake.sender_of(APP).opening()));
    assert!(!app.task.is_finished());

    for _ in 0..SQL_WORKERS {
        pressure.held.release();
    }
    let mut reopened = AppReader::open(&page, &key).await;
    reopened.request(resource("fresh", &pressure.project)).await;
    let reply = reopened.read().await;
    assert_eq!(reply["id"], "fresh");
    assert_eq!(resource_response(&reply).0, 200, "{reply}");
    assert_eq!(within_patience(pressure.backlog.recv()).await, "http-fresh");
    assert!(pressure.backlog.try_recv().is_err());
    assert!(app.outbound.try_recv().is_err());
}
