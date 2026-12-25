//! Private, bounded voice streams with no application dispatch or agent state.

mod announcement;
mod config;
mod controls;
mod dory;
mod edgeinstant;
mod endpoint;
mod handoff;
mod heard;
mod output;
mod passed_over;
mod plain_json;
mod screen;
mod short_text;
mod slot;
mod starting_map;
mod tools;
mod wire;

#[cfg(test)]
mod end_turn_tests;
#[cfg(test)]
mod handoff_tests;
#[cfg(test)]
mod ignored_speech;
#[cfg(test)]
mod result_budget_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod voicechat_contract;
#[cfg(test)]
pub(crate) use edgeinstant::tests::{
    send_ignored_speech, send_synthetic_call, send_synthetic_response, send_synthetic_speech,
    synthetic_provider, synthetic_provider_sequence,
};

use std::{future::Future, path::Path, sync::Arc, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde_json::{json, Value};
use tokio::time::{sleep_until, timeout, Instant};
use tokio_tungstenite::tungstenite::{Error as SocketError, Message};
use uuid::Uuid;

use announcement::Announcement;
use config::VoiceConfig;
use controls::Controls;
use dory::{Dory, NoReply, Reply};
use edgeinstant::{
    Briefing, Interruption, ProviderError, ProviderEvent, ProviderInput, ProviderOutput,
};
use handoff::{Due, Handoffs, Step};
use output::Output;
use passed_over::Ignored;
use screen::Screens;
pub use slot::VoicePermit;
use slot::VoiceSlot;
use starting_map::StartingMap;
pub use tools::ToolDefinitions;
pub(crate) use tools::TOOL_REQUEST_BYTES;
use tools::{PendingCalls, ToolCall, ToolResult, MAX_OPEN_CALLS, TOOL_WORK_BUDGET_MS};
use wire::{ClientFrame, Protocol, ServerFrame, Wire, BLOCK_SAMPLES};

/// The messages both the voice WebSocket and a peer's voice channel carry.
pub(crate) const PROTOCOL: &str = "build.voice.v1";
const LEASE: Duration = Duration::from_secs(6);
const IO_DEADLINE: Duration = Duration::from_secs(1);
/// Every result of a turn can come at once, and other messages with them.
const CONTROL_BURST: f64 = 2.0 * MAX_OPEN_CALLS as f64;

/// The wire under one voice session: a WebSocket, or a peer's voice channel
/// carrying the same messages.
pub trait VoiceSocket:
    Stream<Item = Result<Message, SocketError>> + Sink<Message, Error = SocketError> + Unpin + Send
{
}

impl<S> VoiceSocket for S where
    S: Stream<Item = Result<Message, SocketError>>
        + Sink<Message, Error = SocketError>
        + Unpin
        + Send
{
}

pub struct VoiceService {
    config: VoiceConfig,
    slot: VoiceSlot,
}

impl VoiceService {
    pub fn load(state_root: &Path) -> Option<Self> {
        Some(Self {
            config: VoiceConfig::load(state_root)?,
            slot: VoiceSlot::default(),
        })
    }

    #[cfg(test)]
    pub(crate) fn for_test(port: u16) -> Self {
        Self::for_trial(port, config::Trial::default())
    }

    #[cfg(test)]
    fn for_trial(port: u16, trial: config::Trial) -> Self {
        Self {
            config: VoiceConfig {
                model: "Synthetic EdgeIn".into(),
                endpoint: endpoint::Endpoint::Port(port),
                trial,
            },
            slot: VoiceSlot::default(),
        }
    }

    pub fn model(&self) -> &str {
        &self.config.model
    }

    /// Say in `greeting` that this bridge speaks. The connection the greeting
    /// answers on adds how its own voice channel is reached.
    pub(crate) fn advertise(&self, greeting: &mut Value) {
        if let Some(capabilities) = greeting["capabilities"].as_array_mut() {
            capabilities.push(json!("voice.duplex.v1"));
            capabilities.push(json!("voice.tools.v1"));
            capabilities.push(json!("voice.announcements.v1"));
            capabilities.push(json!("voice.context.v1"));
            capabilities.push(json!("voice.notices.v1"));
            if self.config.trial.screen {
                capabilities.push(json!("voice.screen.v1"));
            }
        }
        greeting["voice"] = json!({"adapter": "edgeinstant", "model": self.model(), "controls": 2});
    }

    pub fn reserve(&self) -> Option<VoicePermit> {
        self.slot.try_reserve()
    }

    pub async fn when_idle(&self) {
        self.slot.when_idle().await;
    }

    pub fn is_busy(&self) -> bool {
        self.slot.is_busy()
    }

    pub async fn run(
        &self,
        socket: &mut impl VoiceSocket,
        _permit: VoicePermit,
        tools: ToolDefinitions,
        is_live: impl Fn() -> bool + Send + Sync,
    ) {
        let mut peer = Peer {
            socket,
            wire: Wire::new(Uuid::new_v4()),
            is_live,
            takes_notices: false,
        };
        if let Err(error) = connect_and_run(&mut peer, &self.config, tools).await {
            if let Some(code) = error.notice() {
                let _ = peer.send(ServerFrame::Error { code }).await;
            }
        }
    }
}

#[derive(Debug)]
enum Failure {
    Protocol,
    Busy,
    ProviderUnavailable,
    ModelNotReady,
    SlowPeer,
    Closed,
}

impl Failure {
    fn notice(&self) -> Option<&'static str> {
        match self {
            Self::Busy => Some("busy"),
            Self::ProviderUnavailable => Some("provider_unavailable"),
            Self::ModelNotReady => Some("model_not_ready"),
            Self::SlowPeer => Some("slow_peer"),
            Self::Protocol => Some("protocol"),
            Self::Closed => None,
        }
    }
}

impl From<Protocol> for Failure {
    fn from(_: Protocol) -> Self {
        Self::Protocol
    }
}

impl From<NoReply> for Failure {
    fn from(_: NoReply) -> Self {
        Self::ProviderUnavailable
    }
}

impl From<ProviderError> for Failure {
    fn from(error: ProviderError) -> Self {
        match error {
            ProviderError::Busy => Self::Busy,
            ProviderError::NotReady => Self::ModelNotReady,
            ProviderError::Stalled => Self::SlowPeer,
            _ => Self::ProviderUnavailable,
        }
    }
}

struct Peer<'a, S, F> {
    socket: &'a mut S,
    wire: Wire,
    is_live: F,
    /// A page that has not said so ends voice when it gets a notice.
    takes_notices: bool,
}

impl<S: VoiceSocket, F: Fn() -> bool> Peer<'_, S, F> {
    fn check(&self) -> Result<(), Failure> {
        (self.is_live)().then_some(()).ok_or(Failure::Closed)
    }

    async fn send(&mut self, frame: ServerFrame<'_>) -> Result<(), Failure> {
        let bytes = self.wire.serialize(frame)?;
        self.send_message(Message::Binary(bytes)).await?;
        self.wire.sent()?;
        Ok(())
    }

    /// Send what only a page that takes notices understands.
    async fn notify(&mut self, notice: ServerFrame<'_>) -> Result<(), Failure> {
        if !self.takes_notices {
            return Ok(());
        }
        self.send(notice).await
    }

    async fn send_message(&mut self, message: Message) -> Result<(), Failure> {
        self.check()?;
        timeout(IO_DEADLINE, self.socket.send(message))
            .await
            .map_err(|_| Failure::Closed)?
            .map_err(|_| Failure::Closed)
    }
}

async fn connect_and_run<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    config: &VoiceConfig,
    tools: ToolDefinitions,
) -> Result<(), Failure> {
    peer.check()?;
    let (tools, handoffs) = match config.trial.dory {
        Some(dory) => (
            handoff::offer(&tools)?,
            Some(Handoffs::new(Dory::new(dory)?, tools)),
        ),
        None => (tools, None),
    };
    let briefing = Briefing {
        hands_on: handoffs.is_some(),
        screen: config.trial.screen,
    };
    let (mut input, mut output) = tokio::select! {
        biased;
        // A tab can Stop while the provider is still opening. Drop the
        // upstream handshake and free its permit as soon as the socket ends.
        _ = peer.socket.next() => return Err(Failure::Closed),
        result = edgeinstant::connect(&config.endpoint, tools, briefing) => result?,
    };
    peer.send(ServerFrame::Ready).await?;
    let screens = config.trial.screen.then(Screens::default);
    let flow = Flow::new(handoffs, screens);
    drive(flow, peer, &mut input, &mut output).await
}

#[derive(Clone)]
struct Rate {
    tokens: f64,
    capacity: f64,
    per_second: f64,
    last: Instant,
}

impl Rate {
    fn new(per_second: f64, capacity: f64, now: Instant) -> Self {
        Self {
            tokens: capacity,
            capacity,
            per_second,
            last: now,
        }
    }

    fn spend(&mut self, now: Instant) -> Result<(), Failure> {
        self.take(now).then_some(()).ok_or(Failure::SlowPeer)
    }

    fn take(&mut self, now: Instant) -> bool {
        self.tokens = (self.tokens + now.duration_since(self.last).as_secs_f64() * self.per_second)
            .min(self.capacity);
        self.last = now;
        if self.tokens < 1.0 {
            return false;
        }
        self.tokens -= 1.0;
        true
    }
}

struct Uplink {
    next_sample: u64,
    arrival: Rate,
    forwarding: Rate,
}

impl Uplink {
    fn new(now: Instant) -> Self {
        Self {
            next_sample: 0,
            // Allow a delayed 300 ms batch of 40 ms blocks with headroom for
            // scheduling jitter, and cap untrusted sustained arrivals.
            arrival: Rate::new(26.0, 12.0, now),
            // Cap accumulated provider credit at 120 ms. Both rates leave
            // headroom above 25 blocks/sec for device drift.
            forwarding: Rate::new(25.25, 3.0, now),
        }
    }

    fn accept(&mut self, start: u64, now: Instant) -> Result<bool, Failure> {
        if start != self.next_sample {
            return Err(Failure::Protocol);
        }
        self.arrival.spend(now)?;
        // Keep validating positions across discarded blocks without queuing
        // the excess audio for the provider.
        self.next_sample = start
            .checked_add(BLOCK_SAMPLES as u64)
            .ok_or(Failure::Protocol)?;
        Ok(self.forwarding.take(now))
    }
}

struct PendingCut {
    interruption: Interruption,
    deadline: Instant,
}

struct Flow {
    uplink: Uplink,
    control_rate: Rate,
    cut: Option<PendingCut>,
    heartbeat: Instant,
    output: Output,
    calls: PendingCalls,
    controls: Controls,
    /// With these, Dory makes the calls and the voice model hands requests on.
    handoffs: Option<Handoffs>,
    /// What the page has open, if voice was offered to know.
    screens: Option<Screens>,
}

impl Flow {
    fn new(handoffs: Option<Handoffs>, screens: Option<Screens>) -> Self {
        let now = Instant::now();
        Self {
            uplink: Uplink::new(now),
            control_rate: Rate::new(20.0, CONTROL_BURST, now),
            cut: None,
            heartbeat: now,
            output: Output::new(),
            calls: PendingCalls::default(),
            controls: Controls::new(),
            handoffs,
            screens,
        }
    }

    async fn inbound<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &mut ProviderOutput,
        message: Message,
    ) -> Result<(), Failure> {
        peer.check()?;
        match message {
            Message::Binary(bytes) => self.client(peer, input, provider, &bytes).await,
            Message::Pong(data) if data.is_empty() && self.controls.ping_at().is_some() => {
                self.heartbeat = Instant::now();
                self.control_rate.spend(self.heartbeat)
            }
            Message::Ping(_) | Message::Pong(_) => self.control_rate.spend(Instant::now()),
            Message::Close(_) => Err(Failure::Closed),
            _ => Err(Failure::Protocol),
        }
    }

    async fn client<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &mut ProviderOutput,
        bytes: &[u8],
    ) -> Result<(), Failure> {
        let frame = peer.wire.receive(bytes)?;
        if !matches!(frame, ClientFrame::Input { .. }) {
            self.control_rate.spend(Instant::now())?;
        }
        match frame {
            ClientFrame::Input { start, pcm } => self.add_input(peer, input, start, &pcm).await,
            ClientFrame::CutAck { turn, samples } => {
                self.cut_heard(peer, input, turn, samples).await
            }
            ClientFrame::InputGate { open } => {
                self.gate(input, provider, open);
                Ok(())
            }
            ClientFrame::Interrupt { turn, samples } => {
                self.local_cut(peer, input, provider, turn, samples).await
            }
            ClientFrame::Hold {
                held,
                turn,
                samples,
                generation,
            } => {
                self.hold(peer, input, provider, held, (turn, samples), generation)
                    .await
            }
            ClientFrame::ToolResult(result) => self.tool_result(peer, input, result).await,
            ClientFrame::Announcement(line) => self.announce(peer, input, provider, &line).await,
            ClientFrame::StartingMap(map) => self.describe(peer, input, &map).await,
            ClientFrame::Screen(screen) => self.show_screen(peer, input, screen).await,
            ClientFrame::Notices => {
                peer.takes_notices = true;
                Ok(())
            }
            ClientFrame::Answer { id } => {
                self.ask_for_answer(provider, id);
                Ok(())
            }
            ClientFrame::EndTurn(call) => self.end_turn(peer, input, provider, &call).await,
            ClientFrame::Heartbeat => {
                self.heartbeat = Instant::now();
                peer.send(ServerFrame::Heartbeat).await
            }
        }
    }

    fn gate(&mut self, input: &ProviderInput, provider: &mut ProviderOutput, open: bool) {
        if self.controls.set_input_gate(open) {
            self.heartbeat = Instant::now();
        }
        if open {
            provider.input_opened(input.heard_ms());
        }
    }

    /// The page says how much of the reply was heard before the cut.
    async fn cut_heard<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        turn: u64,
        samples: u64,
    ) -> Result<(), Failure> {
        let cut = self.cut.take().ok_or(Failure::Protocol)?;
        if turn != cut.interruption.turn || samples > self.output.sent_prefix(turn) {
            return Err(Failure::Protocol);
        }
        truncate(peer, input, &cut.interruption, samples).await
    }

    /// The model reads the map before it hears anything, so it is taken once and
    /// only while nothing else has been sent.
    async fn describe<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        map: &StartingMap,
    ) -> Result<(), Failure> {
        if !input.takes_map() {
            return Err(Failure::Protocol);
        }
        peer.check()?;
        input.describe(map).await?;
        if let Some(handoffs) = &mut self.handoffs {
            handoffs.describe(map)?;
        }
        Ok(())
    }

    async fn show_screen<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        screen: Option<Arc<str>>,
    ) -> Result<(), Failure> {
        let screens = self.screens.as_mut().ok_or(Failure::Protocol)?;
        let id = screens.show(screen.clone());
        peer.check()?;
        input.show_screen(id, screen.as_deref()).await?;
        Ok(())
    }

    /// Holding to talk takes the place of an answer asked for with the button.
    fn ask_for_answer(&self, provider: &mut ProviderOutput, id: u64) {
        if !self.controls.held {
            provider.ask_for_answer(id);
        }
    }

    async fn hold<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &mut ProviderOutput,
        held: bool,
        (turn, samples): (u64, u64),
        generation: u64,
    ) -> Result<(), Failure> {
        self.controls.next_hold(generation)?;
        if held {
            self.local_cut(peer, input, provider, turn, samples).await?;
            self.retire_through(peer, u64::MAX).await?;
            provider.withdraw_answer();
            end_wait(input, provider).await?;
        } else if turn != 0 || samples != 0 {
            return Err(Failure::Protocol);
        }
        self.controls.held = held;
        let active = provider
            .current_interruption()
            .or_else(|| provider.interruption_for(self.output.latest_turn()));
        if let Some(active) = active {
            self.retire(peer, input, active, 0).await?;
        }
        if !held {
            peer.send(ServerFrame::Resumed {
                generation,
                turn: self.controls.retired_turn,
            })
            .await?;
        }
        Ok(())
    }

    async fn tool_result<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        result: ToolResult,
    ) -> Result<(), Failure> {
        if self.controls.held || self.calls.accept_result(&result, Instant::now()).is_err() {
            return Ok(());
        }
        if let Some(handoffs) = &mut self.handoffs {
            handoffs.result(result);
            return Ok(());
        }
        peer.check()?;
        input.tool_result(result).await?;
        Ok(())
    }

    /// The browser waits for quiet before it announces. Speech, a reply or a
    /// Hold that began meanwhile wins, and the line is dropped, not queued.
    async fn announce<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &mut ProviderOutput,
        line: &Announcement,
    ) -> Result<(), Failure> {
        if provider.answer_is_asked() || !self.can_ask_for_reply(provider) {
            return Ok(());
        }
        peer.check()?;
        provider.announced();
        input.announce(line).await?;
        Ok(())
    }

    /// Have the model answer the speech it passed over, once it can take the
    /// request: a request sent during a reply would be lost. An announcement
    /// that has still to be spoken goes first.
    async fn answer<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &mut ProviderOutput,
    ) -> Result<(), Failure> {
        if !provider.answer_is_asked()
            || provider.announcement_is_due()
            || !self.can_ask_for_reply(provider)
        {
            return Ok(());
        }
        peer.check()?;
        for _ in 0..provider.answering() {
            input.request_reply().await?;
        }
        Ok(())
    }

    fn can_ask_for_reply(&self, provider: &ProviderOutput) -> bool {
        !self.controls.held && !provider.user_is_speaking() && !self.is_replying(provider)
    }

    fn is_replying(&self, provider: &ProviderOutput) -> bool {
        provider
            .current_interruption()
            .is_some_and(|reply| reply.turn != self.controls.ended_turn)
            || provider.awaits_results_after(self.controls.ended_turn)
            || self.output.next_at().is_some()
            || self.cut.is_some()
            || self.calls.next_deadline().is_some()
    }

    async fn add_input<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        start: u64,
        pcm: &[u8],
    ) -> Result<(), Failure> {
        if !self.controls.can_send_mic() {
            return Err(Failure::Protocol);
        }
        if self.uplink.accept(start, Instant::now())? {
            peer.check()?;
            input.send_audio(pcm).await?;
            self.controls.input_sent();
        }
        Ok(())
    }

    async fn silence<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
    ) -> Result<(), Failure> {
        peer.check()?;
        input.send_silence().await?;
        self.controls.input_sent();
        Ok(())
    }

    async fn ping<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
    ) -> Result<(), Failure> {
        // Chromium replies to the protocol ping independently of JS timers.
        peer.send_message(Message::Ping(Vec::new())).await?;
        peer.send(ServerFrame::Heartbeat).await?;
        self.controls.ping_sent();
        Ok(())
    }

    async fn local_cut<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &ProviderOutput,
        turn: u64,
        samples: u64,
    ) -> Result<(), Failure> {
        let sent = self.output.sent_turn();
        if turn < sent {
            return Ok(());
        }
        if turn > sent || samples > self.output.sent_prefix(turn) {
            return Err(Failure::Protocol);
        }
        if let Some(active) = provider.interruption_for(turn) {
            self.retire(peer, input, active, samples).await?;
        }
        Ok(())
    }

    async fn retire<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        active: Interruption,
        samples: u64,
    ) -> Result<(), Failure> {
        if active.turn <= self.controls.retired_turn {
            return Ok(());
        }
        self.silence_turn(peer, active.turn).await?;
        truncate(peer, input, &active, samples).await
    }

    /// Pass on nothing more of a turn: no sound, and no calls.
    async fn silence_turn<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        turn: u64,
    ) -> Result<(), Failure> {
        self.controls.retired_turn = turn;
        self.output.discard_through(turn);
        self.retire_through(peer, turn).await
    }

    /// Stop the turn a call belongs to. A model carries on from any answer, and
    /// waits minutes for a missing one, so it is told to stop even when it has
    /// made no sound. A call that is no longer open has no turn left to end.
    async fn end_turn<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &ProviderOutput,
        call_id: &str,
    ) -> Result<(), Failure> {
        let turn = self.calls.turn_of(call_id);
        let Some(active) = turn.and_then(|turn| provider.interruption_for(turn)) else {
            return Ok(());
        };
        let samples = self.output.sent_prefix(active.turn);
        self.silence_turn(peer, active.turn).await?;
        self.controls.ended_turn = active.turn;
        peer.check()?;
        input.truncate(&active, samples).await?;
        Ok(())
    }

    async fn provider<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &ProviderOutput,
        event: ProviderEvent,
    ) -> Result<(), Failure> {
        match event {
            ProviderEvent::Audio { turn, start, pcm } => {
                if self.controls.held {
                    if let Some(active) = provider.interruption_for(turn) {
                        self.retire(peer, input, active, 0).await?;
                    }
                    return Ok(());
                }
                if turn <= self.controls.retired_turn {
                    return Ok(());
                }
                self.output.enqueue(turn, start, pcm)
            }
            ProviderEvent::Interrupt(interruption) => {
                if interruption.turn <= self.controls.retired_turn {
                    return Ok(());
                }
                if self.cut.is_some() {
                    return Err(Failure::Protocol);
                }
                self.silence_turn(peer, interruption.turn).await?;
                peer.send(ServerFrame::Cut {
                    turn: interruption.turn,
                })
                .await?;
                self.cut = Some(PendingCut {
                    interruption,
                    deadline: Instant::now() + IO_DEADLINE,
                });
                Ok(())
            }
            ProviderEvent::Tool(call) => self.tool(peer, input, provider, call).await,
            ProviderEvent::ToolsCancelled {
                turn,
                response_id,
                call_ids,
            } => self.cancel_calls(peer, turn, &response_id, &call_ids).await,
            ProviderEvent::ResultsTooLong => peer.notify(ServerFrame::ResultsTooLong).await,
            ProviderEvent::Finished {
                turn,
                cancelled: true,
            } => self.retire_through(peer, turn).await,
            ProviderEvent::Ignored(Ignored { id, spoken }) => {
                peer.notify(ServerFrame::SpeechIgnored { id, spoken }).await
            }
            ProviderEvent::SpeechResumed => peer.notify(ServerFrame::SpeechResumed).await,
            ProviderEvent::Finished {
                cancelled: false, ..
            } if self.controls.held => end_wait(input, provider).await,
            ProviderEvent::Finished {
                cancelled: false, ..
            } => Ok(()),
        }
    }

    async fn tool<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &ProviderOutput,
        call: ToolCall,
    ) -> Result<(), Failure> {
        if self.controls.held || call.turn <= self.controls.retired_turn {
            return Ok(());
        }
        let Some(handoffs) = &mut self.handoffs else {
            return self.call_page(peer, &call).await;
        };
        let screens = self.screens.as_ref();
        let screen = screens.and_then(|screens| screens.read(provider.screen_used()));
        let step = handoffs.take(call, screen, Instant::now())?;
        self.carry_on(peer, input, step).await
    }

    /// Borrows nothing while it waits, so the rest of a step can go on.
    fn next_timer(&self) -> impl Future<Output = Timer> {
        let calls_late = at(self.calls.next_deadline());
        let silence = at(self.controls.silence_at());
        let ping = at(self.controls.ping_at());
        async move {
            tokio::select! {
                () = calls_late => Timer::CallsLate,
                () = silence => Timer::Silence,
                () = ping => Timer::Ping,
            }
        }
    }

    async fn timer<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        timer: Timer,
    ) -> Result<(), Failure> {
        match timer {
            Timer::CallsLate => {
                let late = self.calls.retire_expired(Instant::now());
                send_retirements(peer, late, "expired").await
            }
            Timer::Silence => self.silence(peer, input).await,
            Timer::Ping => self.ping(peer).await,
        }
    }

    async fn handoff<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        due: Due,
    ) -> Result<(), Failure> {
        match due {
            Due::Reply(reply) => self.dory(peer, input, reply).await,
            Due::Late => self.expire_handoffs(peer, input).await,
        }
    }

    /// Dory replied, or failed to.
    async fn dory<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        reply: Result<Reply, NoReply>,
    ) -> Result<(), Failure> {
        let Some(handoffs) = &mut self.handoffs else {
            return Ok(());
        };
        let step = handoffs.replied(reply);
        self.carry_on(peer, input, step).await
    }

    async fn carry_on<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        step: Step,
    ) -> Result<(), Failure> {
        for call in &step.calls {
            self.call_page(peer, call).await?;
        }
        if let Some(answer) = step.answer {
            peer.check()?;
            input.tool_result(answer).await?;
        }
        Ok(())
    }

    /// Answer the requests that have taken too long. The page drops their calls
    /// before the model can say they did not finish.
    async fn expire_handoffs<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
    ) -> Result<(), Failure> {
        let Some(handoffs) = &mut self.handoffs else {
            return Ok(());
        };
        let answers = handoffs.expire(Instant::now());
        send_retirements(peer, self.calls.retire_through(u64::MAX), "expired").await?;
        for answer in answers {
            input.tool_result(answer).await?;
        }
        Ok(())
    }

    async fn call_page<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        call: &ToolCall,
    ) -> Result<(), Failure> {
        self.calls.open(call, Instant::now())?;
        peer.send(ServerFrame::ToolCall {
            response_id: &call.response_id,
            call_id: &call.call_id,
            name: &call.name,
            arguments: &call.arguments,
            remaining_ms: TOOL_WORK_BUDGET_MS,
            unprompted: call.unprompted,
        })
        .await
    }

    /// The model no longer waits for these. The page never had the ones that
    /// were handed on, only the calls made for them.
    async fn cancel_calls<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        turn: u64,
        response_id: &str,
        call_ids: &[String],
    ) -> Result<(), Failure> {
        if self.handoffs.is_some() {
            return self.retire_through(peer, turn).await;
        }
        let ids = self.calls.retire_cancelled(turn, response_id, call_ids);
        send_retirements(peer, ids, "cancelled").await
    }

    async fn retire_through<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        turn: u64,
    ) -> Result<(), Failure> {
        if let Some(handoffs) = &mut self.handoffs {
            handoffs.drop_through(turn);
        }
        send_retirements(peer, self.calls.retire_through(turn), "cancelled").await
    }

    async fn play<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
    ) -> Result<(), Failure> {
        let Some((id, block)) = self.output.take() else {
            return Ok(());
        };
        let pcm = STANDARD.encode(&block.pcm);
        peer.send(ServerFrame::Output {
            block: id,
            start: block.start,
            turn: block.turn,
            delta: &pcm,
        })
        .await?;
        self.output.sent(block);
        Ok(())
    }
}

/// Hold drops the calls in progress, so the results the model waits for will
/// never come, and it can answer nothing else until it stops waiting.
async fn end_wait(input: &mut ProviderInput, provider: &ProviderOutput) -> Result<(), Failure> {
    if provider.waits_silently() {
        input.cancel_reply().await?;
    }
    Ok(())
}

async fn truncate<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    input: &mut ProviderInput,
    interruption: &Interruption,
    samples: u64,
) -> Result<(), Failure> {
    if interruption.has_audio() {
        peer.check()?;
        input.truncate(interruption, samples).await?;
    }
    Ok(())
}

async fn drive<S: VoiceSocket, F: Fn() -> bool>(
    mut flow: Flow,
    peer: &mut Peer<'_, S, F>,
    input: &mut ProviderInput,
    output: &mut ProviderOutput,
) -> Result<(), Failure> {
    loop {
        peer.check()?;
        flow.answer(peer, input, output).await?;
        step(&mut flow, peer, input, output).await?;
    }
}

/// Wait for the next thing to happen, from either side or a timer, and act on it.
async fn step<S: VoiceSocket, F: Fn() -> bool>(
    flow: &mut Flow,
    peer: &mut Peer<'_, S, F>,
    input: &mut ProviderInput,
    output: &mut ProviderOutput,
) -> Result<(), Failure> {
    output.sent(input.sent_ms());
    let next_timer = flow.next_timer();
    tokio::select! {
        failure = given_up(flow.heartbeat + LEASE, flow.cut.as_ref().map(|cut| cut.deadline)) => Err(failure),
        incoming = peer.socket.next() => {
            let message = incoming.ok_or(Failure::Closed)?.map_err(|_| Failure::Closed)?;
            flow.inbound(peer, input, output, message).await
        }
        due = next_handoff(&mut flow.handoffs) => flow.handoff(peer, input, due).await,
        event = output.recv() => flow.provider(peer, input, output, event?).await,
        timer = next_timer => flow.timer(peer, input, timer).await,
        () = at(flow.output.next_at()), if flow.cut.is_none() && !flow.controls.held => flow.play(peer).await,
    }
}

/// Ends when the page has been silent too long, or has not answered a cut.
async fn given_up(silent: Instant, cut: Option<Instant>) -> Failure {
    tokio::select! {
        () = sleep_until(silent) => Failure::Closed,
        () = at(cut) => Failure::SlowPeer,
    }
}

enum Timer {
    CallsLate,
    Silence,
    Ping,
}

async fn next_handoff(handoffs: &mut Option<Handoffs>) -> Due {
    match handoffs {
        Some(handoffs) => handoffs.next().await,
        None => std::future::pending().await,
    }
}

async fn at(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

async fn send_retirements<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    ids: Vec<String>,
    reason: &'static str,
) -> Result<(), Failure> {
    for call_id in &ids {
        peer.send(ServerFrame::ToolRetired { call_id, reason })
            .await?;
    }
    Ok(())
}
