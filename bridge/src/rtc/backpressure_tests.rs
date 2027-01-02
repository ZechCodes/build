use super::*;
use crate::carrier::testing::{client_request, on_each_wire, session_init, Wire};
use crate::carrier::FrameHandler;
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
