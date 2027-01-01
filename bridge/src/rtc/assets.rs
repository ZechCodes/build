//! One optional byte lane beside a verified peer's app carrier.

mod budget;
mod transfer;
mod wire;

use std::{
    collections::BTreeMap,
    future::{poll_fn, Future},
    pin::pin,
    sync::{Arc, Mutex},
    task::Poll,
    time::Duration,
};

use bytes::BytesMut;
use serde_json::{json, Value};
use tokio::{sync::Notify, task::JoinSet, time};
use uuid::Uuid;
use webrtc::data_channel::{DataChannel, DataChannelEvent};

use super::ChannelSend;
use crate::carrier::{CarrierHandle, FrameIntake, SessionSender};
use budget::{room_for_bulk, BACKLOG_MAX};
use transfer::{Metadata, Part, Reader, Rejection, Transfer};
use wire::{Control, Open, Wire};

pub(super) const CHANNEL: (&str, u16) = ("assets", 3);
const OPENING_SLOTS: usize = 2;
const IDLE: Duration = Duration::from_secs(30);
const POLL: Duration = Duration::from_millis(4);

pub(super) struct PeerAssets {
    intake: Arc<FrameIntake>,
    app: CarrierHandle,
    binding: Uuid,
    state: Mutex<Offer>,
    stopped: Notify,
}

#[derive(Default)]
struct Offer {
    retired: bool,
    app: Option<SessionSender>,
}

impl PeerAssets {
    pub(super) fn new(intake: Arc<FrameIntake>, app: CarrierHandle) -> Arc<Self> {
        Arc::new(Self {
            intake,
            app,
            binding: Uuid::new_v4(),
            state: Mutex::default(),
            stopped: Notify::new(),
        })
    }

    pub(super) fn advertise(&self, sender: &SessionSender, greeting: &mut Value) {
        let Some(app) = self.intake.diagnostic_sender(sender, &self.app) else {
            return;
        };
        if sender.read_scope() != app.read_scope() || !app.read_is_live() {
            return;
        }
        let mut state = self.state.lock().unwrap();
        if !state.retired {
            state.app = Some(app);
            greeting["asset_datachannel"] = json!({
                "version": 1,
                "binding": self.binding.simple().to_string(),
                "payload_protocols": [wire::CLEAR_PROTOCOL],
            });
        }
    }

    pub(super) fn retire(&self) {
        self.state.lock().unwrap().retired = true;
        self.stopped.notify_waiters();
    }

    async fn retired(&self) {
        let wait = self.stopped.notified();
        if !self.state.lock().unwrap().retired {
            wait.await;
        }
    }

    fn grant(&self) -> Option<(SessionSender, Wire)> {
        let state = self.state.lock().unwrap();
        let app = state.app.as_ref().filter(|_| !state.retired)?;
        let authority = self.intake.authorize_asset_read(app, &self.app)?;
        let cipher = self.intake.asset_cipher(&authority)?;
        Some((
            authority.into_sender(),
            Wire::new(cipher, *self.binding.as_bytes()),
        ))
    }

    pub(super) fn serve(
        self: Arc<Self>,
        channel: Arc<dyn DataChannel>,
        app_channel: Arc<dyn DataChannel>,
        app_send: Arc<ChannelSend>,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = self.retired() => {},
                _ = serve(&self, &channel, app_channel, app_send) => {},
            }
            self.retire();
            let _ = channel.close().await;
        })
    }
}

async fn serve(
    peer: &PeerAssets,
    channel: &Arc<dyn DataChannel>,
    app_channel: Arc<dyn DataChannel>,
    app_send: Arc<ChannelSend>,
) -> Option<()> {
    let first = next_packet(channel.as_ref()).await?;
    let (app, mut wire) = peer.grant()?;
    let Some((0, Control::Bind { payload_protocol })) = wire.receive(&first) else {
        return None;
    };
    let accepted = Accepted::of(payload_protocol.as_deref())?;
    let mut line = Line {
        channel: channel.as_ref(),
        app_channel,
        app_send,
        peer,
        app,
        wire,
    };
    line.control(0, accepted.reply()).await?;
    if accepted == Accepted::Clear {
        line.wire.go_clear();
    }
    let opening = line.app.opening();
    let mut downloads = Downloads::default();
    tokio::select! {
        biased;
        _ = opening.closed() => None,
        answer = downloads.run(&mut line) => answer,
    }
}

/// What an authenticated bind asked its channel to carry afterwards.
#[derive(Clone, Copy, PartialEq)]
enum Accepted {
    Sealed,
    Clear,
}

impl Accepted {
    /// Nothing for a protocol this bridge never offered: that client is refused,
    /// not served sealed.
    fn of(payload_protocol: Option<&str>) -> Option<Self> {
        match payload_protocol {
            None => Some(Self::Sealed),
            Some(wire::CLEAR_PROTOCOL) => Some(Self::Clear),
            Some(_) => None,
        }
    }

    fn reply(self) -> Value {
        match self {
            Self::Sealed => json!({"type": "bound"}),
            Self::Clear => json!({"type": "bound", "payload_protocol": wire::CLEAR_PROTOCOL}),
        }
    }
}

async fn next_packet(channel: &dyn DataChannel) -> Option<BytesMut> {
    loop {
        match channel.poll().await? {
            DataChannelEvent::OnMessage(message) if !message.is_string => {
                return Some(message.data)
            }
            DataChannelEvent::OnMessage(_)
            | DataChannelEvent::OnClose
            | DataChannelEvent::OnClosing => return None,
            _ => (),
        }
    }
}

struct Line<'a> {
    channel: &'a dyn DataChannel,
    app_channel: Arc<dyn DataChannel>,
    app_send: Arc<ChannelSend>,
    peer: &'a PeerAssets,
    app: SessionSender,
    wire: Wire,
}

impl Line<'_> {
    async fn bulk_room(&self) -> bool {
        let Ok(outstanding) = self.channel.outstanding_bytes().await else {
            return false;
        };
        let app_active = self
            .app_send
            .writing
            .load(std::sync::atomic::Ordering::Acquire)
            || self
                .app_channel
                .outstanding_bytes()
                .await
                .unwrap_or(usize::MAX)
                > 0;
        room_for_bulk(outstanding, app_active)
    }

    async fn control(&mut self, id: u32, value: Value) -> Option<()> {
        let frame = self.wire.control(id, value)?;
        self.write(frame).await
    }

    async fn data(&mut self, id: u32, part: &Part) -> Option<()> {
        let frame = self.wire.data(id, part.offset, &part.bytes)?;
        self.write(frame).await
    }

    async fn write(&self, frame: BytesMut) -> Option<()> {
        if self.channel.outstanding_bytes().await.ok()? + frame.len() > BACKLOG_MAX {
            return None;
        }
        let mut send = pin!(self.channel.try_send(frame));
        // Polling can park on the native core lock. Check authority on each
        // poll, including the one that actually enqueues the frame.
        poll_fn(|cx| {
            let state = self.peer.state.lock().unwrap();
            if state.retired {
                return Poll::Ready(None);
            }
            self.app
                .while_read_live(|| send.as_mut().poll(cx).map(|result| result.ok()))
                .unwrap_or(Poll::Ready(None))
        })
        .await
    }

    async fn refused(&mut self, id: u32, error: Rejection) -> Option<()> {
        self.control(
            id,
            json!({"type": "error", "code": error.code, "retryable": error.retryable}),
        )
        .await
    }
}

enum Work {
    Opened(u32, Result<(Reader, Metadata), Rejection>),
    Read(u32, Result<Part, Rejection>),
}

#[derive(Default)]
struct Downloads {
    transfers: BTreeMap<u32, Transfer>,
    jobs: JoinSet<Work>,
    reading: bool,
    part: Option<(u32, Part)>,
    highest: u32,
    last_read: u32,
}

impl Downloads {
    async fn run(&mut self, line: &mut Line<'_>) -> Option<()> {
        let mut tick = time::interval(POLL);
        tick.set_missed_tick_behavior(time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                packet = next_packet(line.channel) => {
                    let (id, control) = line.wire.receive(&packet?)?;
                    self.control(line, id, control).await?;
                }
                result = self.jobs.join_next(), if !self.jobs.is_empty() => {
                    self.settle(line, result?.ok()?).await?;
                }
                _ = tick.tick(), if !self.transfers.is_empty() => self.expire(line).await?,
            }
            self.pump(line).await?;
        }
    }

    async fn control(&mut self, line: &mut Line<'_>, id: u32, control: Control) -> Option<()> {
        match control {
            Control::Open(request) if id > self.highest => self.open(line, id, request).await,
            Control::Credit { count } if id > 0 && id <= self.highest => self
                .transfers
                .get_mut(&id)
                .map_or(Some(()), |transfer| transfer.add_credit(count)),
            Control::Cancel if id > 0 && id <= self.highest => {
                self.remove(id);
                Some(())
            }
            _ => None,
        }
    }

    async fn open(&mut self, line: &mut Line<'_>, id: u32, request: Open) -> Option<()> {
        self.highest = id;
        let transfer = Transfer::new(request.credit)?;
        let execution = line.peer.intake.execution();
        if self.transfers.len() >= OPENING_SLOTS || self.jobs.len() >= OPENING_SLOTS {
            return line.refused(id, Rejection::busy()).await;
        }
        let Some(permit) = execution.try_asset_read() else {
            return line.refused(id, Rejection::busy()).await;
        };
        let app = line.app.clone();
        self.transfers.insert(id, transfer);
        self.jobs.spawn_blocking(move || {
            Work::Opened(id, Reader::open(&execution, &app, request, permit))
        });
        Some(())
    }

    async fn settle(&mut self, line: &mut Line<'_>, result: Work) -> Option<()> {
        match result {
            Work::Opened(id, opened) if self.transfers.contains_key(&id) => match opened {
                Ok((reader, metadata)) => {
                    line.control(id, json!({"type": "opened", "asset": metadata}))
                        .await?;
                    self.ready_or_finish(line, id, reader).await
                }
                Err(error) => self.fail(line, id, error).await,
            },
            Work::Opened(..) => Some(()),
            Work::Read(id, part) => {
                self.reading = false;
                if !self.transfers.contains_key(&id) {
                    return Some(());
                }
                match part {
                    Ok(part) => {
                        self.part = Some((id, part));
                        Some(())
                    }
                    Err(error) => self.fail(line, id, error).await,
                }
            }
        }
    }

    async fn ready_or_finish(
        &mut self,
        line: &mut Line<'_>,
        id: u32,
        reader: Reader,
    ) -> Option<()> {
        if reader.complete() {
            line.control(id, json!({"type": "finished"})).await?;
            self.remove(id);
        } else {
            self.transfers.get_mut(&id)?.ready(Box::new(reader));
        }
        Some(())
    }

    async fn pump(&mut self, line: &mut Line<'_>) -> Option<()> {
        if !line.app.read_is_live() {
            return None;
        }
        if self.reading
            || (self.part.is_none() && self.next_reader().is_none())
            || !line.bulk_room().await
        {
            return Some(());
        }
        if let Some((id, part)) = self.part.take() {
            line.data(id, &part).await?;
            self.ready_or_finish(line, id, part.reader).await?;
            tokio::task::yield_now().await;
        }
        if let Some(id) = self
            .next_reader()
            .filter(|_| self.jobs.len() < OPENING_SLOTS)
        {
            if line.bulk_room().await {
                let reader = self.transfers.get_mut(&id)?.take_reader()?;
                let app = line.app.clone();
                self.last_read = id;
                self.reading = true;
                self.jobs
                    .spawn_blocking(move || Work::Read(id, reader.read(&app)));
            }
        }
        Some(())
    }

    fn next_reader(&self) -> Option<u32> {
        self.transfers
            .iter()
            .filter(|(_, transfer)| transfer.can_read())
            .min_by_key(|(id, _)| (**id <= self.last_read, **id))
            .map(|(id, _)| *id)
    }

    async fn expire(&mut self, line: &mut Line<'_>) -> Option<()> {
        let expired = self
            .transfers
            .iter()
            .filter(|(_, transfer)| transfer.activity.elapsed() >= IDLE)
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        for id in expired {
            self.fail(line, id, Rejection::new("timeout")).await?;
        }
        Some(())
    }

    async fn fail(&mut self, line: &mut Line<'_>, id: u32, error: Rejection) -> Option<()> {
        self.remove(id);
        line.refused(id, error).await
    }

    fn remove(&mut self, id: u32) {
        self.transfers.remove(&id);
        if self.part.as_ref().is_some_and(|(held, _)| *held == id) {
            self.part = None;
        }
    }
}

#[cfg(test)]
#[tokio::test]
async fn turn_renewal_refusal_retires_the_asset_lane_before_peer_cleanup() {
    use super::{recording::RecordingPeerFactory, superseded_tests::webrtc_peer, SessionPeers};

    let peers = SessionPeers::with_factory(RecordingPeerFactory::new());
    let target = Uuid::new_v4();
    let register = |name: &'static str, id| {
        let sender = SessionSender::detached(name);
        sender.opening().bind_rtc_session(Some(id)).unwrap();
        let peer = Arc::new(webrtc_peer(name));
        let (app, _outgoing) = CarrierHandle::open_channel();
        let lane = PeerAssets::new(peer.intake.clone(), app);
        *peer.peer_assets.lock().unwrap() = Some(lane.clone());
        peers.peers.lock().unwrap().live.insert(
            name.into(),
            (sender.opening(), peer, peers.authority.holding_peer()),
        );
        (sender, lane)
    };
    let (sender, lane) = register("downloading", target);
    let (other, sibling) = register("independent", Uuid::new_v4());
    // The same wait as serve(), including a transfer with no credit.
    let stopped = lane.retired();
    tokio::pin!(stopped);
    assert!(futures_util::poll!(&mut stopped).is_pending());
    peers.close_matching(Some(target));
    // No yield here. The spawned peer.close() cannot have run yet.
    assert!(futures_util::poll!(&mut stopped).is_ready());
    assert!(lane.state.lock().unwrap().retired);
    assert!(!sender.opening().is_open());
    assert!(!sibling.state.lock().unwrap().retired);
    assert!(other.opening().is_open());
}
