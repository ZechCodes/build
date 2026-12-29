//! Private, bounded voice streams with no application dispatch or agent state.

mod abilities;
mod announcement;
mod config;
mod controls;
mod debug_log;
mod edgeinstant;
mod endpoint;
mod heard;
mod missed;
mod output;
mod page_clock;
mod passed_over;
mod pending_calls;
mod plain_json;
mod registry;
mod service_v1;
mod slot;
mod starting_map;
mod tools;
mod uplink;
mod wire;

#[cfg(test)]
mod end_turn_tests;
#[cfg(test)]
mod ignored_speech;
#[cfg(test)]
mod missed_speech;
#[cfg(test)]
mod own_calls_tests;
#[cfg(test)]
mod reply_head_start_tests;
#[cfg(test)]
mod result_budget_tests;
#[cfg(test)]
mod stalled_replies;
#[cfg(test)]
mod stalls;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod voicechat_contract;
#[cfg(test)]
pub(crate) use edgeinstant::tests::{
    send_ignored_speech, send_synthetic_call, send_synthetic_response, send_synthetic_speech,
    synthetic_provider, synthetic_provider_sequence, synthetic_provider_sequence_with,
};

use std::{path::Path, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde_json::Value;

use crate::api::v1::voice_services::{ListResult, ServiceState};
use tokio::time::{sleep_until, timeout, Instant};
use tokio_tungstenite::tungstenite::{Error as SocketError, Message};
use uuid::Uuid;

use abilities::Abilities;
use announcement::Announcement;
use controls::Controls;
use debug_log::{DebugLog, Writer as DebugWriter};
use edgeinstant::{Interruption, ProviderError, ProviderEvent, ProviderInput, ProviderOutput};
use output::Output;
use page_clock::PageClock;
use passed_over::Ignored;
use pending_calls::{PendingCalls, Withdrawn};
use registry::Registry;
pub use registry::{InvalidVoiceDestination, VoiceDestination, VoiceRefusal, VoiceSelection};
pub use slot::VoicePermit;
use slot::VoiceSlot;
use starting_map::StartingMap;
pub use tools::ToolDefinitions;
pub(crate) use tools::TOOL_REQUEST_BYTES;
use tools::{ToolCall, ToolResult, MAX_OPEN_CALLS, TOOL_WORK_BUDGET_MS};
use uplink::{Arrival, Rate, Uplink};
use wire::{ClientFrame, Protocol, ServerFrame, Wire, BLOCK_SAMPLES};

/// The messages both the voice WebSocket and a peer's voice channel carry.
pub(crate) const PROTOCOL: &str = "build.voice.v1";
const LEASE: Duration = Duration::from_secs(6);
/// A page with a clock is waited for this long. It greets the bridge every 2 s, and
/// the last of that may have come just before the longest stall.
const LEASE_WITH_CLOCK: Duration = LONGEST_STALL.saturating_add(Duration::from_secs(2));
const BLOCK_PERIOD: Duration = Duration::from_millis(40);
/// How long a page without a clock may hold the bridge up.
const IO_DEADLINE: Duration = Duration::from_secs(1);
/// How long a page with a clock may. A connection that was held up tries again
/// less and less often: after 3 s without a network, sound can stay away for 7 s
/// over WebRTC and for 6.5 s over a WebSocket.
pub(crate) const LONGEST_STALL: Duration = Duration::from_secs(8);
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

/// One registry and one model conversation slot for this bridge.
pub struct VoiceService {
    registry: Registry,
    slot: VoiceSlot,
    debug_writer: Option<DebugWriter>,
}

impl VoiceService {
    pub fn load(state_root: &Path) -> Self {
        let registry = Registry::load(state_root);
        let debug_writer = registry
            .debug_log_path()
            .map(|_| DebugWriter::new(state_root));
        Self {
            registry,
            slot: VoiceSlot::default(),
            debug_writer,
        }
    }

    #[cfg(test)]
    pub(crate) fn for_test(port: u16) -> Self {
        Self {
            registry: Registry::for_test(port),
            slot: VoiceSlot::default(),
            debug_writer: None,
        }
    }

    pub fn legacy_model(&self) -> Option<String> {
        self.registry.legacy().map(|(model, _)| model)
    }

    /// Offer only capabilities appropriate to the already authorized carrier.
    /// Return the legacy offer to pin for unbound requests from this greeting.
    pub(crate) fn advertise(&self, greeting: &mut Value) -> Option<VoiceSelection> {
        self.registry.advertise(greeting)
    }

    pub async fn refresh(&self) {
        self.registry.refresh().await;
    }

    pub async fn list(&self, epoch: &str, check: bool) -> ListResult {
        self.registry.list(epoch, check).await
    }

    /// Resolve against the most recently validated snapshot. Start callers
    /// refresh outside their admission locks before resolving a destination.
    pub fn select(
        &self,
        request: Option<&VoiceDestination>,
        legacy: Option<&VoiceSelection>,
    ) -> Result<VoiceSelection, VoiceRefusal> {
        self.registry.select(request, legacy)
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

    pub(crate) fn supports_debug(&self) -> bool {
        self.debug_writer.is_some()
    }

    #[cfg(test)]
    pub async fn run(
        &self,
        socket: &mut impl VoiceSocket,
        permit: VoicePermit,
        tools: ToolDefinitions,
        is_live: impl Fn() -> bool + Send + Sync,
    ) {
        let (_, selection) = self.registry.legacy().expect("test has a legacy service");
        self.run_selected(socket, permit, tools, selection, is_live)
            .await;
    }

    #[cfg(test)]
    pub async fn run_selected(
        &self,
        socket: &mut impl VoiceSocket,
        permit: VoicePermit,
        tools: ToolDefinitions,
        selection: VoiceSelection,
        is_live: impl Fn() -> bool + Send + Sync,
    ) {
        self.run_selected_debug(socket, permit, tools, (selection, false), is_live)
            .await;
    }

    pub(crate) async fn run_selected_debug(
        &self,
        socket: &mut impl VoiceSocket,
        _permit: VoicePermit,
        tools: ToolDefinitions,
        (selection, consent): (VoiceSelection, bool),
        is_live: impl Fn() -> bool + Send + Sync,
    ) {
        self.refresh().await;
        let mut peer = Peer {
            socket,
            wire: Wire::new(Uuid::new_v4()),
            is_live,
            selection: Some(&selection),
            takes_notices: false,
            patience: IO_DEADLINE,
            debug: None,
        };
        if consent && selection.explicit && peer.check().is_ok() {
            if let Some(writer) = &self.debug_writer {
                let generation = selection.clone();
                peer.debug = Some(DebugLog::start(
                    writer,
                    selection.adapter,
                    self.registry.debug_model(&selection).as_deref(),
                    move || generation.ensure_current().is_ok(),
                ));
            }
        }
        let code = tokio::select! {
            biased;
            invalidated = selection.invalidated() => selection.explicit.then_some(invalidated.code()),
            result = connect_and_run(&mut peer, &self.registry, &selection, tools) => {
                result.err().and_then(|error| error.notice())
            }
        };
        if let Some(code) = code {
            if let Some(debug) = peer.debug.take().filter(|_| peer.check().is_ok()) {
                debug.error(code);
            }
            // Registry revocation can finish with a fixed error on the still
            // authorized carrier. No further provider data crosses it.
            peer.selection = None;
            let _ = peer.send(ServerFrame::Error { code }).await;
        }
    }
}

#[derive(Debug)]
enum Failure {
    Protocol,
    Busy,
    ProviderUnavailable,
    ModelNotReady,
    ServiceIncompatible,
    SlowPeer,
    SlowConnection,
    Closed,
}

impl Failure {
    fn notice(&self) -> Option<&'static str> {
        match self {
            Self::Busy => Some("busy"),
            Self::ProviderUnavailable => Some("provider_unavailable"),
            Self::ModelNotReady => Some("model_not_ready"),
            Self::ServiceIncompatible => Some("service_incompatible"),
            Self::SlowPeer => Some("slow_peer"),
            Self::SlowConnection => Some("slow_connection"),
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

impl From<ProviderError> for Failure {
    fn from(error: ProviderError) -> Self {
        match error {
            ProviderError::Busy => Self::Busy,
            ProviderError::NotReady => Self::ModelNotReady,
            ProviderError::Stalled => Self::SlowPeer,
            ProviderError::SlowConnection => Self::SlowConnection,
            _ => Self::ProviderUnavailable,
        }
    }
}

struct Peer<'a, S, F> {
    socket: &'a mut S,
    wire: Wire,
    is_live: F,
    selection: Option<&'a VoiceSelection>,
    /// A page that has not said so ends voice when it gets a notice.
    takes_notices: bool,
    /// How long it may take to take a message, or to answer one.
    patience: Duration,
    debug: Option<DebugLog<'a>>,
}

impl<'a, S: VoiceSocket, F: Fn() -> bool> Peer<'a, S, F> {
    fn check(&self) -> Result<(), Failure> {
        ((self.is_live)() && self.selection.is_none_or(|it| it.ensure_current().is_ok()))
            .then_some(())
            .ok_or(Failure::Closed)
    }

    fn debug(&mut self) -> Option<&mut DebugLog<'a>> {
        if self.check().is_err() {
            return None;
        }
        self.debug.as_mut()
    }

    fn debug_frame(&mut self, frame: &ClientFrame) -> Result<(), Failure> {
        match frame {
            ClientFrame::DebugClient { version, mode } => {
                if let Some(debug) = self.debug() {
                    debug.client(version, *mode);
                }
            }
            ClientFrame::DebugPermission { call_id, decision } => {
                if let Some(debug) = self.debug() {
                    debug.permission(call_id, *decision);
                }
            }
            ClientFrame::DebugEnd(boundary) => {
                if let Some(debug) = self.debug.take().filter(|_| self.check().is_ok()) {
                    debug.end(*boundary);
                    return Err(Failure::Closed);
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn debug_cut(&mut self, origin: &'static str) {
        if let Some(debug) = self.debug() {
            debug.cut(origin);
        }
    }

    fn exclude_map(&mut self, map: &StartingMap) -> Result<(), Failure> {
        if let Some(debug) = self.debug() {
            debug.exclude_json(&map.json()?);
        }
        Ok(())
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
        timeout(self.patience, self.socket.send(message))
            .await
            .map_err(|_| Failure::Closed)?
            .map_err(|_| Failure::Closed)
    }
}

async fn connect_and_run<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    registry: &Registry,
    selection: &VoiceSelection,
    tools: ToolDefinitions,
) -> Result<(), Failure> {
    peer.check()?;
    if selection.adapter == config::Adapter::Build {
        if let Some(debug) = peer.debug() {
            debug.exclude(&Value::Array(tools.provider_schema()));
        }
        return service_v1::flow::run(peer, registry, selection, tools).await;
    }
    let started = std::time::Instant::now();
    let is_live = &peer.is_live;
    let provider = tokio::select! {
        biased;
        // A tab can Stop while the provider is still opening. Drop the
        // upstream handshake and free its permit as soon as the socket ends.
        _ = peer.socket.next() => return Err(Failure::Closed),
        result = edgeinstant::connect_bound(&selection.endpoint, tools, || {
            is_live() && selection.ensure_current().is_ok()
        }) => result,
    };
    let (mut input, mut output) = match provider {
        Ok(pair) => {
            registry.record_start(selection, ServiceState::Ready, started);
            pair
        }
        Err(error) => {
            peer.check()?;
            let (state, failure) = setup_failure(error, selection.explicit);
            registry.record_start(selection, state, started);
            return Err(failure);
        }
    };
    let ready = page_clock::now_ms();
    peer.send(ServerFrame::Ready).await?;
    drive(peer, &mut input, &mut output, ready).await
}

fn setup_failure(error: ProviderError, explicit: bool) -> (ServiceState, Failure) {
    match error {
        ProviderError::Protocol if explicit => {
            (ServiceState::Incompatible, Failure::ServiceIncompatible)
        }
        ProviderError::Protocol => (ServiceState::Incompatible, Failure::ProviderUnavailable),
        ProviderError::Unsafe => (ServiceState::Unsafe, Failure::ProviderUnavailable),
        ProviderError::NotReady => (ServiceState::Starting, Failure::ModelNotReady),
        ProviderError::Busy => (ServiceState::Busy, Failure::Busy),
        error => (ServiceState::NotRunning, error.into()),
    }
}

/// Passes on which calls wait for the user on the screen.
async fn waiting_calls<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    input: &mut ProviderInput,
    waiting: &[String],
) -> Result<(), Failure> {
    peer.check()?;
    Ok(input.approvals(waiting).await?)
}

/// The model reads the map before it hears anything, so it is taken once and
/// only while nothing else has been sent.
async fn describe<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    input: &mut ProviderInput,
    map: &StartingMap,
) -> Result<(), Failure> {
    if !input.takes_map() {
        return Err(Failure::Protocol);
    }
    peer.check()?;
    peer.exclude_map(map)?;
    input.describe(map).await?;
    Ok(())
}

struct PendingCut {
    interruption: Interruption,
    deadline: Instant,
}

struct Flow {
    /// When the page was told that voice is ready.
    ready: i64,
    uplink: Uplink,
    control_rate: Rate,
    cut: Option<PendingCut>,
    heartbeat: Instant,
    output: Output,
    calls: PendingCalls,
    controls: Controls,
}

impl Flow {
    fn new(ready: i64, abilities: Abilities) -> Self {
        let now = Instant::now();
        Self {
            ready,
            uplink: Uplink::new(now),
            control_rate: Rate::new(20.0, CONTROL_BURST, now),
            cut: None,
            heartbeat: now,
            output: Output::new(),
            calls: PendingCalls::new(abilities.owns_calls),
            controls: Controls::new(),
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
            ClientFrame::Input { start, pcm, at } => {
                self.add_input(peer, input, provider, start, at, &pcm)
                    .await?;
                self.release_calls(peer, provider).await
            }
            ClientFrame::CutAck { turn, samples } => {
                self.finish_cut(peer, input, turn, samples).await
            }
            ClientFrame::InputGate { open, at } => {
                self.input_gate(peer, input, provider, open, at).await
            }
            ClientFrame::Clock { id, at } => self.page_time(peer, id, at),
            ClientFrame::Interrupt { turn, samples } => {
                peer.debug_cut("app");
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
            ClientFrame::StartingMap(map) => describe(peer, input, &map).await,
            ClientFrame::Notices => {
                peer.takes_notices = true;
                Ok(())
            }
            ClientFrame::Answer { id } => {
                self.ask_for_answer(provider, id);
                Ok(())
            }
            ClientFrame::EndTurn(call) => self.end_turn(peer, input, provider, &call).await,
            ClientFrame::Approvals(waiting) => waiting_calls(peer, input, &waiting).await,
            ClientFrame::Heartbeat => {
                self.heartbeat = Instant::now();
                peer.send(ServerFrame::Heartbeat).await
            }
            debug @ (ClientFrame::DebugClient { .. }
            | ClientFrame::DebugPermission { .. }
            | ClientFrame::DebugEnd(_)) => peer.debug_frame(&debug),
        }
    }

    /// The page has stopped its sound and says how much of the reply was played.
    async fn finish_cut<S: VoiceSocket, F: Fn() -> bool>(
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
        self.output.page_is_empty();
        let said = self.output.said(turn, samples);
        truncate(peer, input, &cut.interruption, said).await
    }

    async fn input_gate<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &mut ProviderOutput,
        open: bool,
        at: Option<u64>,
    ) -> Result<(), Failure> {
        let missed_ms = self.uplink.gate(open, at, Instant::now())?;
        provider.missed.lost(input.sent_ms(), missed_ms);
        let before = self.controls.set_input_gate(open);
        if before.is_none() {
            self.heartbeat = Instant::now();
        }
        if before != Some(open) {
            peer.check()?;
            if let Some(debug) = peer.debug() {
                debug.gate(open);
            }
            input.gate(open).await?;
        }
        if open {
            provider.input_opened(input.heard_ms());
            // The page may have been slow to answer while it started.
            self.ask_time(peer).await?;
        }
        self.release_calls(peer, provider).await
    }

    /// The page's first time says that it has a clock, and comes before its sound.
    fn page_time<S, F>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        id: u64,
        at: u64,
    ) -> Result<(), Failure> {
        let now = page_clock::now_ms();
        match self.uplink.page_clock() {
            Some(clock) => clock.answered(id, at, now),
            None if id == 0 => {
                let clock = PageClock::new(self.ready, at, now);
                self.uplink.follow(clock, Instant::now())?;
                peer.patience = LONGEST_STALL;
            }
            None => return Err(Failure::Protocol),
        }
        Ok(())
    }

    async fn ask_time<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
    ) -> Result<(), Failure> {
        let Some(clock) = self.uplink.page_clock() else {
            return Ok(());
        };
        let id = clock.ask(page_clock::now_ms());
        peer.send(ServerFrame::Clock { id }).await
    }

    fn lease(&self) -> Duration {
        if self.uplink.has_clock() {
            LEASE_WITH_CLOCK
        } else {
            LEASE
        }
    }

    /// Voice ends when the open microphone has been behind for too long.
    fn gives_up_at(&self) -> Option<Instant> {
        self.uplink
            .gives_up_at()
            .filter(|_| self.controls.mic_is_open())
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
            send_retirements(peer, self.calls.drop_all(), "cancelled").await?;
            provider.withdraw_answer();
            end_wait(input, provider).await?;
        } else if turn != 0 || samples != 0 {
            return Err(Failure::Protocol);
        }
        self.controls.held = held;
        if let Some(debug) = peer.debug() {
            debug.hold(held);
        }
        let active = provider
            .current_interruption()
            .or_else(|| provider.interruption_for(self.output.latest_turn()));
        if let Some(active) = active {
            let turn = active.turn;
            self.retire(peer, input, active, 0).await?;
            self.end_calls(peer, input, turn).await?;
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
        peer.check()?;
        if let Some(debug) = peer.debug() {
            debug.result(&result);
        }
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
        if let Some(debug) = peer.debug() {
            debug.exclude(&Value::String(line.text().into()));
        }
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
        provider: &mut ProviderOutput,
        start: u64,
        at: Option<u64>,
        pcm: &[u8],
    ) -> Result<(), Failure> {
        if !self.controls.can_send_mic() {
            return Err(Failure::Protocol);
        }
        let arrival = Arrival {
            at,
            now: Instant::now(),
            now_ms: page_clock::now_ms(),
        };
        let taken = self.uplink.accept(start, arrival)?;
        provider.missed.lost(input.sent_ms(), taken.missed_ms);
        if taken.passes {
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
        self.ask_time(peer).await?;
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
        self.output.page_is_empty();
        if let Some(active) = provider.interruption_for(turn) {
            let said = self.output.said(turn, samples);
            self.retire(peer, input, active, said).await?;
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
        self.silence_turn(peer, input, active.turn).await?;
        truncate(peer, input, &active, samples).await
    }

    /// Pass on nothing more of what a turn says. Its calls end with it, unless
    /// the program looks after them itself.
    async fn silence_turn<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        turn: u64,
    ) -> Result<(), Failure> {
        self.controls.retired_turn = turn;
        self.output.discard_through(turn);
        withdraw(peer, input, self.calls.silence_through(turn)).await
    }

    /// End the calls of the turns up to this one, whoever looks after them.
    async fn end_calls<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        turn: u64,
    ) -> Result<(), Failure> {
        withdraw(peer, input, self.calls.end_through(turn)).await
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
        let sent = self.output.sent_prefix(active.turn);
        let said = self.output.said(active.turn, sent);
        self.silence_turn(peer, input, active.turn).await?;
        self.end_calls(peer, input, active.turn).await?;
        self.controls.ended_turn = active.turn;
        peer.check()?;
        input.truncate(&active, said).await?;
        Ok(())
    }

    async fn provider<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &mut ProviderOutput,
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
                self.output.enqueue(turn, start, &pcm);
                Ok(())
            }
            ProviderEvent::Interrupt(interruption) => {
                if interruption.turn <= self.controls.retired_turn {
                    return Ok(());
                }
                if self.cut.is_some() {
                    // The page still has to answer for an earlier turn, and has
                    // been sent nothing since.
                    return self.retire(peer, input, interruption, 0).await;
                }
                self.silence_turn(peer, input, interruption.turn).await?;
                peer.debug_cut("provider");
                peer.send(ServerFrame::Cut {
                    turn: interruption.turn,
                })
                .await?;
                self.cut = Some(PendingCut {
                    interruption,
                    deadline: Instant::now() + peer.patience,
                });
                Ok(())
            }
            ProviderEvent::Tool(call) => self.model_calls(peer, provider, call).await,
            ProviderEvent::ToolsCancelled {
                turn,
                response_id,
                call_ids,
            } => {
                let withdrawn = self.calls.retire_cancelled(turn, &response_id, &call_ids);
                withdraw(peer, input, withdrawn).await
            }
            ProviderEvent::ResultsTooLong => peer.notify(ServerFrame::ResultsTooLong).await,
            ProviderEvent::Finished {
                turn,
                cancelled: true,
            } => withdraw(peer, input, self.calls.silence_through(turn)).await,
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

    async fn model_calls<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        provider: &mut ProviderOutput,
        call: ToolCall,
    ) -> Result<(), Failure> {
        // Sound that is on its way or lost may belong to the request.
        if self.uplink.has_clock() && self.controls.mic_is_open() && !self.controls.held {
            return Ok(self.calls.hold_back(call)?);
        }
        self.tool(peer, provider, call).await
    }

    /// The microphone's sound has come up to here, and what is missing is known.
    async fn release_calls<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        provider: &mut ProviderOutput,
    ) -> Result<(), Failure> {
        for call in self.calls.held_back() {
            self.tool(peer, provider, call).await?;
        }
        Ok(())
    }

    async fn tool<S: VoiceSocket, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        provider: &mut ProviderOutput,
        call: ToolCall,
    ) -> Result<(), Failure> {
        if self.controls.held || !self.calls.takes(&call) {
            return Ok(());
        }
        self.calls.open(&call, Instant::now())?;
        // EdgeInstant cannot tie a proposal to a Build-verified input generation.
        if let Some(debug) = peer.debug() {
            debug.call(&call, false);
        }
        peer.send(ServerFrame::ToolCall {
            response_id: &call.response_id,
            call_id: &call.call_id,
            name: &call.name,
            arguments: &call.arguments,
            remaining_ms: TOOL_WORK_BUDGET_MS,
            unprompted: call.unprompted,
            incomplete: provider.missed.mark_call(),
        })
        .await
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
            start: self.output.sent_prefix(block.turn),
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
    peer: &mut Peer<'_, S, F>,
    input: &mut ProviderInput,
    output: &mut ProviderOutput,
    ready: i64,
) -> Result<(), Failure> {
    let mut flow = Flow::new(ready, input.abilities());
    loop {
        peer.check()?;
        if output.missed.must_tell() {
            peer.notify(ServerFrame::SpeechMissed).await?;
        }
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
    tokio::select! {
        () = sleep_until(flow.heartbeat + flow.lease()) => return Err(Failure::Closed),
        () = at(flow.cut.as_ref().map(|cut| cut.deadline)) => return Err(Failure::SlowPeer),
        () = at(flow.gives_up_at()) => return Err(Failure::SlowConnection),
        () = at(flow.calls.next_deadline()) => {
            send_retirements(peer, flow.calls.retire_expired(Instant::now()), "expired").await?;
        }
        incoming = peer.socket.next() => {
            let message = incoming.ok_or(Failure::Closed)?.map_err(|_| Failure::Closed)?;
            flow.inbound(peer, input, output, message).await?;
        }
        event = output.recv() => flow.provider(peer, input, output, event?).await?,
        () = at(flow.controls.silence_at()) => flow.silence(peer, input).await?,
        () = at(flow.controls.ping_at()) => flow.ping(peer).await?,
        () = at(flow.output.next_at()), if flow.cut.is_none() && !flow.controls.held => flow.play(peer).await?,
    }
    Ok(())
}

async fn at(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// Have the page drop these calls. It still says how each one ended, which a
/// program that looks after its calls is told.
async fn withdraw<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    input: &mut ProviderInput,
    withdrawn: Withdrawn,
) -> Result<(), Failure> {
    send_retirements(peer, withdrawn.shown, "cancelled").await?;
    for call_id in withdrawn.unseen {
        input.tool_result(ToolResult::interrupted(call_id)).await?;
    }
    Ok(())
}

async fn send_retirements<S: VoiceSocket, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    ids: Vec<String>,
    reason: &'static str,
) -> Result<(), Failure> {
    for call_id in &ids {
        if let Some(debug) = peer.debug() {
            debug.settle(call_id, reason);
        }
        peer.send(ServerFrame::ToolRetired { call_id, reason })
            .await?;
    }
    Ok(())
}
