//! Voice beside the app and terminal channels: a third negotiated DataChannel
//! that carries the HTTPS voice protocol's messages unchanged.
//!
//! It is not a carrier. Nothing it receives reaches the intake, it keeps no
//! session alive, and closing it leaves the app and terminal channels as they
//! were. It stays idle until the client proves itself ([`admission`]), and is
//! idle again after each voice session.

mod admission;
mod wire;

use std::{
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    task::{ready, Context, Poll},
    time::Duration,
};

use futures_util::{sink, stream, Sink, SinkExt, Stream, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tokio::time::{sleep, Instant};
use tokio_tungstenite::tungstenite::{Error as SocketError, Message};
use webrtc::data_channel::{DataChannel, DataChannelEvent};

use super::binding::CLEAR_PROTOCOL;
use super::chunk;
use crate::carrier::voice_codec::VoiceCodec;
use crate::carrier::{CarrierHandle, FrameIntake, SessionSender};
use crate::voice::{VoiceDestination, VoicePermit, VoiceSelection, VoiceService};
use admission::{Admission, Admitted, ClientMessage, ServerMessage, Step};
use wire::{ClearPayloads, VoiceWire};

/// The channel's label and the id both ends agreed, after `app` and `term`.
pub(crate) const VOICE_CHANNEL: (&str, u16) = ("voice", 2);

/// A 16 KiB voice frame or a 12 KiB tool list, sealed, with room to spare.
const MESSAGE_BYTES: usize = 64 * 1024;

/// How much unsent voice may wait in the channel. Under a second of speech:
/// past it the path is too slow for a conversation, and the bytes belong to the
/// app and terminal channels sharing the association.
const BUFFERED_HIGH: usize = 64 * 1024;
const DRAIN_POLL: Duration = Duration::from_millis(10);

/// The most that may wait once replies queue behind a stalled session's voice.
/// Only a client that keeps asking and never reads gets there.
const BUFFERED_MOST: usize = BUFFERED_HIGH + 2 * MESSAGE_BYTES;

/// How a greeting tells the client this channel exists, what it speaks and how
/// else than sealed a session's messages may travel. Clients that predate the
/// list ignore it and stay sealed.
fn descriptor() -> Value {
    json!({
        "version": 1,
        "protocol": crate::voice::PROTOCOL,
        "payload_protocols": [CLEAR_PROTOCOL],
    })
}

/// Asked for every message: the opening this peer serves now.
type Sender = Arc<dyn Fn() -> Option<SessionSender> + Send + Sync>;
type Texts = Pin<Box<dyn Stream<Item = String> + Send>>;
type PartSend = Pin<Box<dyn Future<Output = bool> + Send>>;

struct Offer {
    legacy: Option<VoiceSelection>,
}

/// The voice service of one peer and the offer on its own app channel.
pub(super) struct PeerVoice {
    intake: Arc<FrameIntake>,
    app: CarrierHandle,
    service: Arc<VoiceService>,
    offer: Mutex<Option<Offer>>,
    serving: AtomicBool,
    retired: Notify,
}

impl PeerVoice {
    pub(super) fn new(
        intake: Arc<FrameIntake>,
        app: CarrierHandle,
        service: Arc<VoiceService>,
    ) -> Arc<Self> {
        Arc::new(Self {
            intake,
            app,
            service,
            offer: Mutex::default(),
            serving: AtomicBool::new(true),
            retired: Notify::new(),
        })
    }

    pub(super) fn retire(&self) {
        self.serving.store(false, Ordering::Release);
        self.retired.notify_waiters();
    }

    fn is_serving(&self) -> bool {
        self.serving.load(Ordering::Acquire)
    }

    async fn retired(&self) {
        let retired = self.retired.notified();
        if self.is_serving() {
            retired.await;
        }
    }

    fn app_sender(&self, sender: &SessionSender) -> Option<SessionSender> {
        self.intake
            .diagnostic_sender(sender, &self.app)
            .filter(SessionSender::read_is_live)
    }

    fn is_app_caller(&self, sender: &SessionSender) -> bool {
        self.is_serving()
            && sender.verified_device().is_some()
            && self
                .app_sender(sender)
                .is_some_and(|app| app.read_scope() == sender.read_scope())
    }

    pub(super) fn advertise(&self, sender: &SessionSender, greeting: &mut Value) {
        if self.is_app_caller(sender) {
            let legacy = self.service.advertise(greeting);
            *self.offer.lock().unwrap() = Some(Offer { legacy });
            greeting["voice_datachannel"] = descriptor();
        }
    }

    pub(super) fn registry(&self, sender: &SessionSender) -> Option<Arc<VoiceService>> {
        (self.is_app_caller(sender)
            && sender.opening().has_greeted()
            && self.offer.lock().unwrap().is_some())
        .then(|| self.service.clone())
    }

    fn grant(&self, sender: &SessionSender) -> Option<Granted> {
        let app = self.app_sender(sender)?;
        let codec = self.intake.voice_codec(&app)?;
        let legacy = self.offer.lock().unwrap().as_ref()?.legacy.clone();
        Some(Granted { app, codec, legacy })
    }
}

struct Granted {
    app: SessionSender,
    codec: VoiceCodec,
    legacy: Option<VoiceSelection>,
}

/// The bridge's end of one peer's voice channel, serving until it is dropped.
pub(super) struct VoiceChannel(tokio::task::JoinHandle<()>);

impl VoiceChannel {
    pub(super) fn serve(
        channel: Arc<dyn DataChannel>,
        voice: Arc<PeerVoice>,
        sender: Sender,
    ) -> Self {
        Self(tokio::spawn(async move {
            serve(channel.clone(), &voice, sender).await;
            voice.retire();
            let _ = channel.close().await;
        }))
    }
}

impl Drop for VoiceChannel {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Returns when the channel closed or carried something it never should.
async fn serve(channel: Arc<dyn DataChannel>, voice: &PeerVoice, sender: Sender) {
    let mut admission = Admission::new(crate::bridge_epoch::current());
    let wire = VoiceWire::default();
    let mut texts = channel_texts(channel.clone());
    while let Some(text) = next_text(voice, &mut texts).await {
        let Some(grant) = sender().and_then(|sender| voice.grant(&sender)) else {
            return;
        };
        let Some(message) = wire.read(&grant.codec, &text) else {
            return;
        };
        let line = Line::new(&channel, voice, &grant, &wire);
        let carries =
            match admission.step(message, &grant.codec, Instant::now(), grant.legacy.as_ref()) {
                Step::Nothing => true,
                Step::Challenge => match admission.challenge() {
                    Some(challenge) => line.reply(challenge).await,
                    None => false,
                },
                Step::Refuse { attempt } => line.end(&attempt, None).await,
                Step::Admit(admitted) => converse(&line, &mut texts, admitted).await,
                Step::Malformed => false,
            };
        if !carries {
            return;
        }
    }
}

async fn next_text(voice: &PeerVoice, texts: &mut Texts) -> Option<String> {
    tokio::select! {
        biased;
        _ = voice.retired() => None,
        text = texts.next() => text,
    }
}

/// The voice service this session asked for and its one place there, or the
/// code that refuses it.
fn reserved(
    voice: &VoiceService,
    destination: Option<&VoiceDestination>,
    legacy: Option<&VoiceSelection>,
) -> Result<(VoiceSelection, VoicePermit), &'static str> {
    let selection = voice
        .select(destination, legacy)
        .map_err(|error| error.code())?;
    match selection.while_current(|| voice.reserve()) {
        Ok(Some(permit)) => Ok((selection, permit)),
        Ok(None) => Err("busy"),
        Err(error) => Err(error.code()),
    }
}

/// One voice session, from its admitted proof to its end. False when the
/// channel is no longer fit for another.
async fn converse(
    line: &Line<'_>,
    texts: &mut Texts,
    Admitted {
        attempt,
        tools,
        destination,
        legacy,
        local_debug,
        payloads,
    }: Admitted,
) -> bool {
    let voice = &line.voice.service;
    if !line.accept(&attempt, payloads).await {
        return false;
    }
    if local_debug && !voice.supports_debug() {
        return line.end(&attempt, None).await;
    }
    voice.refresh().await;
    if !line.is_live() {
        return false;
    }
    let (selection, permit) = match reserved(voice, destination.as_ref(), legacy.as_ref()) {
        Ok(reserved) => reserved,
        Err(code) => return line.end(&attempt, Some(code)).await,
    };
    let mut link = VoiceLink::new(line, texts, &attempt, &selection);
    tokio::select! {
        biased;
        _ = line.voice.retired() => {}
        _ = line.codec.opening().closed() => {}
        _ = selection.invalidated() => {}
        _ = voice.run_selected_debug(&mut link, permit, tools, (selection.clone(), local_debug), || line.is_live()) => {}
    }
    let refused = link.refused;
    drop(link);
    let code = selection.ensure_current().err().map(|error| error.code());
    !refused && !line.is_torn() && line.end(&attempt, code).await
}

/// The channel's messages put back together, ending when it closes or sends one
/// that cannot be.
fn channel_texts(channel: Arc<dyn DataChannel>) -> Texts {
    let reassembler = chunk::Reassembler::with_limit(MESSAGE_BYTES);
    stream::unfold(
        (channel, reassembler),
        |(channel, mut reassembler)| async move {
            loop {
                match channel.poll().await? {
                    DataChannelEvent::OnMessage(message) => {
                        let text = std::str::from_utf8(&message.data).ok()?;
                        if let Some(text) = reassembler.accept(text).ok()? {
                            return Some((text, (channel, reassembler)));
                        }
                    }
                    DataChannelEvent::OnClose => return None,
                    _ => {}
                }
            }
        },
    )
    .fuse()
    .boxed()
}

/// The channel's outbound half under one opening's codec.
struct Line<'a> {
    channel: &'a Arc<dyn DataChannel>,
    voice: &'a PeerVoice,
    codec: &'a VoiceCodec,
    app: &'a SessionSender,
    wire: &'a VoiceWire,
    /// The part being handed to the channel. It outlives an abandoned send, and
    /// goes ahead of whatever is sent next: a plain message that was counted
    /// but never left would make the following one unreadable.
    sending: AsyncMutex<Option<PartSend>>,
    /// Set while a message is part sent: a send abandoned then has left the
    /// client a reassembly that cannot finish.
    torn: AtomicBool,
}

impl<'a> Line<'a> {
    fn new(
        channel: &'a Arc<dyn DataChannel>,
        voice: &'a PeerVoice,
        grant: &'a Granted,
        wire: &'a VoiceWire,
    ) -> Self {
        Self {
            channel,
            voice,
            codec: &grant.codec,
            app: &grant.app,
            wire,
            sending: AsyncMutex::default(),
            torn: AtomicBool::new(false),
        }
    }

    fn is_live(&self) -> bool {
        self.voice.is_serving() && self.app.read_is_live()
    }

    fn is_torn(&self) -> bool {
        self.torn.load(Ordering::Relaxed)
    }

    /// Tell a client that asked for plain frames that they start now. True at
    /// once for one that did not.
    async fn accept(&self, attempt: &str, payloads: Option<ClearPayloads>) -> bool {
        let Some(payload_protocol) = payloads else {
            return true;
        };
        self.reply(ServerMessage::Accepted {
            attempt,
            payload_protocol,
        })
        .await
    }

    async fn end(&self, attempt: &str, code: Option<&'static str>) -> bool {
        self.reply(ServerMessage::End { attempt, code }).await
    }

    /// Queue one of admission's few short messages without waiting for room. A
    /// network that stalled a session delivers its end when it returns, and the
    /// channel serves the next.
    async fn reply(&self, message: ServerMessage<'_>) -> bool {
        let has_room = self.waiting().await.is_some_and(|it| it <= BUFFERED_MOST);
        has_room && self.queue(message, None).await.is_some()
    }

    /// Send a session's own message once the channel has room for it.
    async fn speak(&self, message: ServerMessage<'_>, selection: &VoiceSelection) -> Option<()> {
        while self.waiting().await? > BUFFERED_HIGH {
            sleep(DRAIN_POLL).await;
        }
        self.queue(message, Some(selection)).await
    }

    async fn waiting(&self) -> Option<usize> {
        self.channel.outstanding_bytes().await.ok()
    }

    async fn queue(
        &self,
        message: ServerMessage<'_>,
        selection: Option<&VoiceSelection>,
    ) -> Option<()> {
        let mut sending = self.sending.lock().await;
        finish(&mut sending).await?;
        self.can_send(selection)?;
        let text = self.wire.write(self.codec, &message)?;
        let parts = chunk::split(&text);
        self.torn.store(parts.len() > 1, Ordering::Relaxed);
        for (index, part) in parts.into_iter().enumerate() {
            if index > 0 {
                self.can_send(selection)?;
            }
            *sending = Some(part_send(self.channel.clone(), part));
            finish(&mut sending).await?;
        }
        self.torn.store(false, Ordering::Relaxed);
        Some(())
    }

    fn can_send(&self, selection: Option<&VoiceSelection>) -> Option<()> {
        (self.is_live() && selection.is_none_or(|selection| selection.ensure_current().is_ok()))
            .then_some(())
    }
}

fn part_send(channel: Arc<dyn DataChannel>, part: String) -> PartSend {
    Box::pin(async move { channel.send_text(&part).await.is_ok() })
}

/// See an already started part into the channel.
async fn finish(sending: &mut Option<PartSend>) -> Option<()> {
    let Some(part) = sending.as_mut() else {
        return Some(());
    };
    let sent = part.await;
    *sending = None;
    sent.then_some(())
}

/// One voice session's messages over the channel, as the socket the voice
/// service talks to.
struct VoiceLink<'a> {
    line: &'a Line<'a>,
    texts: &'a mut Texts,
    attempt: &'a str,
    outbound: Pin<Box<dyn Sink<Message, Error = SocketError> + Send + 'a>>,
    ended: bool,
    refused: bool,
}

enum Heard {
    Message(Message),
    Late,
    End,
    Refused,
}

impl<'a> VoiceLink<'a> {
    fn new(
        line: &'a Line<'a>,
        texts: &'a mut Texts,
        attempt: &'a str,
        selection: &'a VoiceSelection,
    ) -> Self {
        let outbound = sink::unfold((), move |(), message: Message| async move {
            send_voice(line, attempt, selection, message)
                .await
                .ok_or(SocketError::ConnectionClosed)
        });
        Self {
            line,
            texts,
            attempt,
            outbound: Box::pin(outbound),
            ended: false,
            refused: false,
        }
    }

    fn hear(&self, text: &str) -> Heard {
        match self.line.wire.read(self.line.codec, text) {
            Some(ClientMessage::Frame { attempt, frame }) if attempt == self.attempt => {
                #[cfg(test)]
                crate::voice::soak_trace::received(&frame);
                Heard::Message(Message::Binary(frame.into_bytes()))
            }
            Some(ClientMessage::Pong { attempt }) if attempt == self.attempt => {
                Heard::Message(Message::Pong(Vec::new()))
            }
            Some(ClientMessage::End { attempt }) if attempt == self.attempt => Heard::End,
            Some(
                ClientMessage::Frame { .. }
                | ClientMessage::Pong { .. }
                | ClientMessage::End { .. },
            ) => Heard::Late,
            Some(ClientMessage::Begin { .. } | ClientMessage::Proof(_)) | None => Heard::Refused,
        }
    }
}

/// A DataChannel has no ping of its own, so the voice service's travels as a
/// message like the rest.
async fn send_voice(
    line: &Line<'_>,
    attempt: &str,
    selection: &VoiceSelection,
    message: Message,
) -> Option<()> {
    match message {
        Message::Binary(frame) => {
            let frame = std::str::from_utf8(&frame).ok()?;
            line.speak(ServerMessage::Frame { attempt, frame }, selection)
                .await
        }
        Message::Ping(_) => line.speak(ServerMessage::Ping { attempt }, selection).await,
        _ => None,
    }
}

impl Stream for VoiceLink<'_> {
    type Item = Result<Message, SocketError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        while !self.ended {
            let Some(text) = ready!(self.texts.poll_next_unpin(cx)) else {
                self.ended = true;
                break;
            };
            match self.hear(&text) {
                Heard::Message(message) => return Poll::Ready(Some(Ok(message))),
                Heard::Late => {}
                Heard::End => self.ended = true,
                Heard::Refused => (self.ended, self.refused) = (true, true),
            }
        }
        Poll::Ready(None)
    }
}

impl Sink<Message> for VoiceLink<'_> {
    type Error = SocketError;

    fn poll_ready(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), SocketError>> {
        self.outbound.poll_ready_unpin(cx)
    }

    fn start_send(mut self: Pin<&mut Self>, message: Message) -> Result<(), SocketError> {
        self.outbound.start_send_unpin(message)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), SocketError>> {
        self.outbound.poll_flush_unpin(cx)
    }

    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), SocketError>> {
        self.outbound.poll_close_unpin(cx)
    }
}

#[cfg(test)]
mod forwarding_turn;
#[cfg(test)]
mod tests;
