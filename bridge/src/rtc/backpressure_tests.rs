use super::*;
use crate::carrier::testing::{
    client_request, closed_within_patience, on_each_wire, session_init, within_patience, Wire,
};
use crate::carrier::FrameHandler;
use crate::execution::sql::{SQL_BACKLOG, SQL_WORKERS};
use crate::rtc::binding::ClearCodec;
use crate::test_support::off_lock::OffLockGate;
use crate::timing::FrameClock;
use bytes::BytesMut;
use webrtc::data_channel::{RTCDataChannelId, RTCDataChannelMessage, RTCDataChannelState};
use webrtc::error::Result;

pub(super) struct TestChannel {
    closed: AtomicBool,
    block_writes: AtomicBool,
    events: mpsc::UnboundedSender<DataChannelEvent>,
    incoming: tokio::sync::Mutex<mpsc::UnboundedReceiver<DataChannelEvent>>,
}

impl TestChannel {
    pub(super) fn report(&self, event: DataChannelEvent) {
        self.events.send(event).unwrap();
    }

    pub(super) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub(super) fn new() -> Arc<Self> {
        let (events, incoming) = mpsc::unbounded_channel();
        Arc::new(Self {
            closed: AtomicBool::new(false),
            block_writes: AtomicBool::new(false),
            events,
            incoming: tokio::sync::Mutex::new(incoming),
        })
    }
}

#[async_trait]
impl DataChannel for TestChannel {
    async fn label(&self) -> Result<String> {
        Ok("app".into())
    }
    async fn ordered(&self) -> Result<bool> {
        Ok(true)
    }
    async fn max_packet_life_time(&self) -> Result<Option<u16>> {
        Ok(None)
    }
    async fn max_retransmits(&self) -> Result<Option<u16>> {
        Ok(None)
    }
    async fn protocol(&self) -> Result<String> {
        Ok(String::new())
    }
    async fn negotiated(&self) -> Result<bool> {
        Ok(true)
    }
    fn id(&self) -> RTCDataChannelId {
        0
    }
    async fn ready_state(&self) -> Result<RTCDataChannelState> {
        Ok(if self.closed.load(Ordering::SeqCst) {
            RTCDataChannelState::Closed
        } else {
            RTCDataChannelState::Open
        })
    }
    async fn buffered_amount_high_threshold(&self) -> Result<u32> {
        Ok(0)
    }
    async fn set_buffered_amount_high_threshold(&self, _: u32) -> Result<()> {
        Ok(())
    }
    async fn buffered_amount_low_threshold(&self) -> Result<u32> {
        Ok(0)
    }
    async fn set_buffered_amount_low_threshold(&self, _: u32) -> Result<()> {
        Ok(())
    }
    async fn send(&self, _: BytesMut) -> Result<()> {
        Ok(())
    }
    async fn send_text(&self, _: &str) -> Result<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(webrtc::error::Error::ErrDataChannelClosed);
        }
        if self.block_writes.load(Ordering::SeqCst) {
            std::future::pending().await
        } else {
            Ok(())
        }
    }
    async fn poll(&self) -> Option<DataChannelEvent> {
        self.incoming.lock().await.recv().await
    }
    async fn close(&self) -> Result<()> {
        self.closed.store(true, Ordering::SeqCst);
        self.events.send(DataChannelEvent::OnClose).unwrap();
        Ok(())
    }
}

struct SealedAppReader {
    channel: Arc<TestChannel>,
    task: tokio::task::JoinHandle<()>,
    outbound: mpsc::UnboundedReceiver<OutboundEnvelope>,
    key: String,
}

impl SealedAppReader {
    fn open(intake: Arc<FrameIntake>) -> Self {
        let (carrier, mut outbound) = CarrierHandle::open_app_channel(false);
        let key = crate::transport::generate_session_key();
        intake
            .open(
                "queued-app",
                &session_init("queued-app", intake.transport_public_key(), &key),
                &carrier,
            )
            .unwrap();
        outbound.try_recv().unwrap();
        let channel = TestChannel::new();
        let task = tokio::spawn(pump_channel_events(
            channel.clone(),
            Box::new(RidingChannel {
                intake,
                carrier: carrier.clone(),
            }),
            carrier,
            "queued-app".into(),
            "app",
            Arc::new(ChannelSend::default()),
        ));
        Self {
            channel,
            task,
            outbound,
            key,
        }
    }

    fn send(&self, id: usize, method: &str, params: Value) {
        let request = client_request(
            &self.key,
            "queued-app",
            "data",
            json!({"id":id, "method":method, "params":params}),
        );
        self.channel
            .report(DataChannelEvent::OnMessage(RTCDataChannelMessage {
                is_string: true,
                data: BytesMut::from(serde_json::to_string(&request).unwrap().as_bytes()),
            }));
    }

    async fn read(&mut self) -> Value {
        SessionSender::decrypt_push(&self.key, &within_patience(self.outbound.recv()).await)
    }

    async fn request(&mut self, id: usize, method: &str, params: Value) {
        self.send(id, method, params);
        let receipt = self.read().await;
        assert_eq!(receipt["id"], id);
        assert_eq!(receipt["accepted"], true, "{receipt}");
    }

    async fn check_ok(&mut self, id: usize) {
        let reply = self.read().await;
        assert_eq!(reply["id"], id);
        assert_eq!(reply["ok"], true, "{reply}");
    }

    async fn check_ping(&mut self, id: usize) {
        self.send(id, "ping", json!({}));
        let pong = self.read().await;
        assert_eq!(pong["id"], id);
        assert_eq!(pong["result"]["pong"], true);
    }
}

impl Drop for SealedAppReader {
    fn drop(&mut self) {
        self.task.abort();
    }
}

const FULL_SQL_LANE: usize = SQL_WORKERS + SQL_BACKLOG;

async fn fill_app_sql_lane(
    intake: Arc<FrameIntake>,
    held: &crate::test_support::off_lock::OffLockGateHandle,
    admission: &mut mpsc::UnboundedReceiver<(u64, Instant)>,
) -> SealedAppReader {
    let mut app = SealedAppReader::open(intake);
    for id in 0..FULL_SQL_LANE {
        app.request(id, "tasks.get", json!({"id":id,"hold":true}))
            .await;
        assert_eq!(within_patience(admission.recv()).await.0, id as u64);
        if id < SQL_WORKERS {
            held.wait_for_arrival();
        }
    }
    app
}

fn gated_app_intake(
    gate: OffLockGate,
    admission_depth: usize,
) -> (Arc<FrameIntake>, mpsc::UnboundedReceiver<(u64, Instant)>) {
    let clock = FrameClock::new();
    let (admitted, admission) = mpsc::unbounded_channel();
    clock.observe_requests(Arc::new(move |frame, phase, at| {
        if phase == "admitted" {
            let _ = admitted.send((frame.payload["id"].as_u64().unwrap(), at));
        }
    }));
    let handler = FrameHandler::new(clock, move |_, frame, _| {
        if frame.payload["params"]["hold"] == true {
            gate.arrive();
        }
        json!({"id":frame.payload["id"],"ok":true})
    })
    .with_snapshot_reads(|frame| json!({"id":frame.payload["id"],"ok":true,"result":{"rows":[]}}));
    let intake = FrameIntake::with_pool_and_admission(
        handler,
        crate::transport::generate_transport_keypair(),
        1,
        1,
        admission_depth,
    );
    (intake, admission)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn app_reader_answers_controls_while_a_sql_read_waits_for_capacity() {
    let (gate, held) = OffLockGate::new();
    let (intake, mut admission) = gated_app_intake(gate, 1);
    let mut app = fill_app_sql_lane(intake, &held, &mut admission).await;
    let waiting = FULL_SQL_LANE;
    app.request(waiting, "tasks.get", json!({"id":waiting}))
        .await;
    app.check_ping(waiting + 1).await;
    app.request(waiting + 2, "board.list", json!({})).await;
    assert_eq!(app.read().await["result"]["rows"], json!([]));
    app.request(waiting + 3, "fixture.write", json!({})).await;
    app.check_ok(waiting + 3).await;
    assert_eq!(
        within_patience(admission.recv()).await.0,
        (waiting + 3) as u64
    );
    assert!(admission.try_recv().is_err());

    let released = Instant::now();
    for _ in 0..waiting {
        held.release();
    }
    let (id, admitted_at) = within_patience(admission.recv()).await;
    assert_eq!(id, waiting as u64);
    assert!(admitted_at >= released);
    let mut completed = std::collections::HashSet::new();
    for _ in 0..=waiting {
        let reply = app.read().await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert!(completed.insert(reply["id"].as_u64().unwrap()));
    }
    assert_eq!(
        completed,
        (0..=waiting as u64).collect::<std::collections::HashSet<_>>()
    );
    assert!(app.outbound.try_recv().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn closing_a_full_app_read_lane_drops_parked_work_before_reopen() {
    let (gate, held) = OffLockGate::new();
    let (intake, mut admission) = gated_app_intake(gate, 1);
    let mut old = fill_app_sql_lane(intake.clone(), &held, &mut admission).await;
    old.request(FULL_SQL_LANE, "tasks.get", json!({"hold":true}))
        .await;
    old.check_ping(FULL_SQL_LANE + 1).await;
    assert!(admission.try_recv().is_err());

    old.channel.close().await.unwrap();
    tokio::time::timeout(crate::carrier::testing::PATIENCE, &mut old.task)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(intake.retained_admitters(), 0);
    let mut reopened = SealedAppReader::open(intake);
    reopened
        .request(FULL_SQL_LANE, "tasks.get", json!({}))
        .await;
    for _ in 0..SQL_WORKERS {
        held.release();
    }
    reopened.check_ok(FULL_SQL_LANE).await;
    assert_eq!(
        within_patience(admission.recv()).await.0,
        FULL_SQL_LANE as u64
    );
    assert!(admission.try_recv().is_err());
    assert!(closed_within_patience(old.outbound.recv()).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_full_ordinary_app_admitter_leaves_room_for_a_sql_read() {
    let (gate, held) = OffLockGate::new();
    let (intake, mut admission) = gated_app_intake(gate, 1);
    let mut app = SealedAppReader::open(intake);
    app.request(1, "fixture.write", json!({"hold":true})).await;
    held.wait_for_arrival();
    assert_eq!(within_patience(admission.recv()).await.0, 1);
    for id in 2..=3 {
        app.request(id, "fixture.write", json!({})).await;
        assert_eq!(within_patience(admission.recv()).await.0, id as u64);
    }
    app.request(4, "fixture.write", json!({})).await;
    app.request(5, "fixture.write", json!({})).await;
    let busy = app.read().await;
    assert_eq!(busy["id"], 5);
    assert_eq!(busy["error_code"], "busy");

    app.request(6, "tasks.get", json!({})).await;
    app.check_ok(6).await;
    assert_eq!(within_patience(admission.recv()).await.0, 6);
    held.release();
    for id in 1..=4 {
        app.check_ok(id).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn app_read_bytes_allow_refusal_below_the_entry_cap_and_recover_on_handoff() {
    let (gate, held) = OffLockGate::new();
    let (intake, mut admission) = gated_app_intake(gate, 16);
    let mut app = fill_app_sql_lane(intake.clone(), &held, &mut admission).await;
    const BODY_BYTES: u32 = 3 * 1024 * 1024;
    let (budget, ceiling) = intake.sql_admission_budget();
    let payload = json!({"padding":"x".repeat(BODY_BYTES as usize)});
    let first = FULL_SQL_LANE;
    let refused = first + 5;
    for id in first..=refused {
        app.request(id, "tasks.get", payload.clone()).await;
    }
    let busy = app.read().await;
    assert_eq!(busy["id"], refused);
    assert_eq!(busy["error_code"], "busy", "{busy}");
    assert_eq!(busy["retryable"], true);
    assert!(budget.available_permits() < BODY_BYTES as usize);
    app.request(refused + 1, "fixture.write", json!({})).await;
    app.check_ok(refused + 1).await;
    assert_eq!(
        within_patience(admission.recv()).await.0,
        (refused + 1) as u64
    );

    held.release();
    let completed = app.read().await;
    assert!(completed["id"].as_u64().unwrap() < SQL_WORKERS as u64);
    assert_eq!(completed["ok"], true);
    assert_eq!(within_patience(admission.recv()).await.0, first as u64);
    // Wait for the admitted head to release its bytes. The other four
    // large requests are still parked, so the lane has only partially drained.
    let reused = tokio::time::timeout(
        crate::carrier::testing::PATIENCE,
        budget.acquire_many(BODY_BYTES),
    )
    .await
    .unwrap()
    .unwrap();
    drop(reused);
    app.request(refused, "tasks.get", payload).await;
    app.check_ping(refused + 2).await;
    assert!(budget.available_permits() < BODY_BYTES as usize);

    app.channel.close().await.unwrap();
    tokio::time::timeout(crate::carrier::testing::PATIENCE, &mut app.task)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(intake.retained_admitters(), 0);
    let _returned = tokio::time::timeout(
        crate::carrier::testing::PATIENCE,
        budget.acquire_many(ceiling),
    )
    .await
    .unwrap()
    .unwrap();
    for _ in 0..SQL_WORKERS {
        held.release();
    }
    assert!(closed_within_patience(app.outbound.recv()).await);
    assert!(admission.try_recv().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn app_read_after_a_final_write_reply_sees_the_committed_comment() {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let repo = crate::git_fixture::init_repo_named(&root, "repo");
    let context =
        crate::harness::HarnessContext::resolved(root.join("unused.sock"), root.clone()).unwrap();
    let mut state = crate::app::AppState::new_unrooted_configured(
        root.join("worktrees"),
        "main",
        true,
        context,
    )
    .with_task_store(root.join("store"))
    .unwrap();
    let project = state.add_project(repo, "main".into());
    let (reads, read_held) = OffLockGate::new();
    let handler = crate::app::AppState::handler(state.shared()).observe_sql(move |frame, _, _| {
        if frame.payload["params"]["hold"] == true {
            reads.arrive();
        }
    });
    let (gate, held) = OffLockGate::new();
    let (sql_admitted, mut admitted) = mpsc::unbounded_channel();
    handler
        .clock
        .observe_requests(Arc::new(move |frame, phase, _| {
            if phase == "worker_start" && frame.payload["method"] == "tasks.comment" {
                gate.arrive();
            }
            if phase == "admitted" && frame.payload["method"] == "tasks.get" {
                let _ = sql_admitted.send(frame.payload["id"].as_u64().unwrap());
            }
        }));
    let intake = FrameIntake::with_pool_and_admission(
        handler,
        crate::transport::generate_transport_keypair(),
        1,
        1,
        1,
    );
    let mut app = SealedAppReader::open(intake);
    app.request(
        1,
        "tasks.create",
        json!({"project_id":project,"title":"Ordered read"}),
    )
    .await;
    let created = app.read().await;
    assert_eq!(created["ok"], true, "{created}");
    let task = &created["result"]["task"]["id"];
    for offset in 0..FULL_SQL_LANE {
        let id = 100 + offset;
        app.request(
            id,
            "tasks.get",
            json!({"task_id":format!("missing-{id}"),"hold":true}),
        )
        .await;
        assert_eq!(within_patience(admitted.recv()).await, id as u64);
        if offset < SQL_WORKERS {
            read_held.wait_for_arrival();
        }
    }
    app.request(
        2,
        "tasks.comment",
        json!({"task_id":task,"body":"After commit"}),
    )
    .await;
    held.wait_for_arrival();
    app.check_ping(4).await;
    held.release();
    let written = app.read().await;
    assert_eq!(written["id"], 2);
    assert_eq!(written["ok"], true, "{written}");
    let comment = &written["result"]["comment"]["id"];
    assert!(comment.is_string(), "{written}");

    app.request(3, "tasks.get", json!({"task_id":task})).await;
    app.check_ping(5).await;
    assert!(admitted.try_recv().is_err());
    for _ in 0..FULL_SQL_LANE {
        read_held.release();
    }
    assert_eq!(within_patience(admitted.recv()).await, 3);
    let read = loop {
        let reply = app.read().await;
        if reply["id"] == 3 {
            break reply;
        }
    };
    assert_eq!(read["ok"], true, "{read}");
    assert!(
        read["result"]["timeline"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == *comment && entry["body"] == "After commit"),
        "{read}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn channel_close_releases_an_intake_parked_behind_sql_backlog() {
    let (gate, held) = OffLockGate::new();
    let handler = FrameHandler::new(FrameClock::new(), move |_, frame, _| {
        if frame.payload["params"]["hold"] == true {
            gate.arrive();
        }
        json!({"id":frame.payload["id"],"ok":true})
    });
    let transport = crate::transport::generate_transport_keypair();
    let intake = FrameIntake::new(handler, transport.clone());
    let (carrier, mut outbound) = CarrierHandle::open_channel();
    let key = crate::transport::generate_session_key();
    intake
        .open(
            "blocked",
            &session_init("blocked", &transport.public_key_b64, &key),
            &carrier,
        )
        .unwrap();
    outbound.try_recv().unwrap();
    for id in 0..24 {
        let request = client_request(
            &key,
            "blocked",
            "data",
            json!({"id":id,"method":"tasks.get","params":{"id":id,"hold":true}}),
        );
        intake.accept(request, &carrier).await.unwrap();
        if id < 8 {
            held.wait_for_arrival();
        }
        outbound.recv().await.unwrap(); // admission receipt
    }
    let channel = TestChannel::new();
    let extra = client_request(
        &key,
        "blocked",
        "data",
        json!({"id":25,"method":"tasks.list"}),
    );
    channel
        .events
        .send(DataChannelEvent::OnMessage(RTCDataChannelMessage {
            is_string: true,
            data: BytesMut::from(serde_json::to_string(&extra).unwrap().as_bytes()),
        }))
        .unwrap();
    let mut reader = tokio::spawn(pump_channel_events(
        channel.clone(),
        Box::new(RidingChannel {
            intake: intake.clone(),
            carrier: carrier.clone(),
        }),
        carrier.clone(),
        "blocked".into(),
        "app",
        Arc::new(ChannelSend::default()),
    ));
    let receipt = tokio::time::timeout(Duration::from_secs(2), outbound.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(SessionSender::decrypt_push(&key, &receipt)["id"], 25);
    channel.close().await.unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(1), &mut reader).await;
    reader.abort();
    assert!(
        ended.is_ok(),
        "closed channel must release even while its ordered intake is parked"
    );
    assert!(matches!(
        intake.accept(extra, &carrier).await,
        Err(crate::carrier::CarrierError::UnknownSession(_))
    ));
}

#[tokio::test]
async fn turn_renewal_fences_queued_output_and_terminal_input_before_close() {
    let key = crate::transport::generate_session_key();
    let transport = crate::transport::generate_transport_keypair();
    let (handler, _) = crate::carrier::testing::reporting_handler();
    let mut peer = super::superseded_tests::webrtc_peer("app");
    peer.intake = FrameIntake::new(handler, transport.clone());
    let peer = Arc::new(peer);
    let peers = SessionPeers::with_factory(recording::RecordingPeerFactory::new());
    let sender = SessionSender::detached("app");
    let target = uuid::Uuid::new_v4();
    sender.opening().bind_rtc_session(Some(target)).unwrap();
    peers.peers.lock().unwrap().live.insert(
        "app".into(),
        (
            sender.opening(),
            peer.clone(),
            peers.authority.holding_peer(),
        ),
    );
    let _busy = peer.negotiation.lock().await;
    let channels = ["app", "term"].map(|label| {
        let ride = DataChannelCarrier::ride(
            TestChannel::new(),
            peer.intake.clone(),
            "app".into(),
            label,
            None,
        );
        peer.signaling
            .diagnostic_channel(peer.intake.clone(), ride.handle.clone());
        // Queue the acceptance before either writer is first polled.
        peer.intake
            .open(
                label,
                &session_init(label, &transport.public_key_b64, &key),
                &ride.handle,
            )
            .unwrap();
        ride
    });
    peers.close_matching(Some(target));
    let input = client_request(&key, "term", "data", json!({"id":1,"method":"tasks.list"}));
    let rejected = peer
        .intake
        .accept(input, &channels[1].handle)
        .await
        .is_err();
    tokio::task::yield_now().await;
    assert_eq!(channels.each_ref().map(|c| c.send.handed()), [0, 0]);
    assert!(rejected);
    assert!(channels
        .iter()
        .all(|c| c.writer.is_finished() && c.reader.is_finished()));
}

async fn parked_writer(
    fail: bool,
) -> (CarrierHandle, Arc<ChannelSend>, tokio::task::JoinHandle<()>) {
    let transport = crate::transport::generate_transport_keypair();
    let (handler, _) = crate::carrier::testing::reporting_handler();
    let intake = FrameIntake::new(handler, transport.clone());
    let (carrier, outbound) = CarrierHandle::open_app_channel(false);
    let key = crate::transport::generate_session_key();
    intake
        .open(
            "app",
            &session_init("app", &transport.public_key_b64, &key),
            &carrier,
        )
        .unwrap();
    let channel = TestChannel::new();
    channel.closed.store(fail, Ordering::SeqCst);
    channel.block_writes.store(!fail, Ordering::SeqCst);
    let send = Arc::new(ChannelSend::default());
    let writer = tokio::spawn(write_envelopes(
        channel,
        outbound,
        carrier.clone(),
        "app".into(),
        "app",
        send.clone(),
        ChannelText::of(false),
    ));
    if !fail {
        tokio::time::timeout(Duration::from_secs(2), async {
            while !send.writing.load(Ordering::Acquire) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }
    (carrier, send, writer)
}

#[tokio::test]
async fn failed_writer_retires_app_before_a_close_event_and_releases_asset_budget() {
    // There is no reader in this fixture to process a close event.
    let (carrier, send, writer) = parked_writer(true).await;
    writer.await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), carrier.retired())
        .await
        .unwrap();
    assert!(!send.writing.load(Ordering::Acquire));
}

#[tokio::test]
async fn retired_writer_releases_asset_budget() {
    let (carrier, send, writer) = parked_writer(false).await;
    carrier.retire();
    writer.await.unwrap();
    assert!(!send.writing.load(Ordering::Acquire));
}

#[tokio::test]
async fn aborted_writer_releases_asset_budget() {
    let (_carrier, send, writer) = parked_writer(false).await;
    writer.abort();
    assert!(writer.await.unwrap_err().is_cancelled());
    assert!(!send.writing.load(Ordering::Acquire));
}

on_each_wire!([] async [stalled_terminal_writer_holds_unsent_bytes_through_abort]);

async fn stalled_terminal_writer_holds_unsent_bytes_through_abort(open: fn(&str) -> Wire) {
    let (sender, mut pushes, _) = open("term");
    let budget = Arc::new(crate::execution::terminal_queue::TerminalQueue::new(
        chunk::MAX_REASSEMBLED_BYTES,
    ));
    sender
        .push_terminal_output(
            json!({"type":"term.output", "term_id":"busy", "cursor":1, "data":"eA=="}),
            &budget,
        )
        .unwrap();
    let frame = pushes.try_recv().unwrap();
    let text = match &frame {
        OutboundEnvelope::Clear { binding_id, .. } => {
            ChannelText::Clear(Some(ClearCodec::new(binding_id).unwrap()))
        }
        _ => ChannelText::Sealed,
    };
    let (out, outbound) = mpsc::unbounded_channel();
    out.send(frame).unwrap();
    let remaining = budget.available();
    assert!(remaining < chunk::MAX_REASSEMBLED_BYTES);
    let channel = TestChannel::new();
    channel.block_writes.store(true, Ordering::SeqCst);
    let send = Arc::new(ChannelSend::default());
    let (carrier, _) = CarrierHandle::open_channel();
    let writer = tokio::spawn(write_envelopes(
        channel,
        outbound,
        carrier,
        "term".into(),
        "term",
        send.clone(),
        text,
    ));
    tokio::time::timeout(Duration::from_secs(2), async {
        while !send.writing.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(budget.available(), remaining);
    writer.abort();
    assert!(writer.await.unwrap_err().is_cancelled());
    assert_eq!(budget.available(), chunk::MAX_REASSEMBLED_BYTES);
}
