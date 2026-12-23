//! Private, bounded voice streams with no application dispatch or agent state.

mod config;
mod controls;
mod edgeinstant;
mod output;
mod slot;
mod tools;
mod wire;

#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use edgeinstant::tests::{
    send_synthetic_response, synthetic_provider, synthetic_provider_sequence,
};

use std::{path::Path, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::{sleep_until, timeout, Instant},
};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};
use uuid::Uuid;

use config::VoiceConfig;
use controls::Controls;
use edgeinstant::{Interruption, ProviderError, ProviderEvent, ProviderInput, ProviderOutput};
use output::Output;
pub use slot::VoicePermit;
use slot::VoiceSlot;
pub use tools::ToolDefinitions;
pub(crate) use tools::TOOL_REQUEST_BYTES;
use tools::{PendingCalls, ToolCall, CALL_TIMEOUT_MS};
use wire::{ClientFrame, Protocol, ServerFrame, Wire, BLOCK_BYTES, BLOCK_SAMPLES};

const LEASE: Duration = Duration::from_secs(6);
const IO_DEADLINE: Duration = Duration::from_secs(1);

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
        Self {
            config: VoiceConfig {
                model: "Synthetic EdgeIn".into(),
                port,
            },
            slot: VoiceSlot::default(),
        }
    }

    pub fn model(&self) -> &str {
        &self.config.model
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

    pub async fn run<S>(
        &self,
        socket: &mut WebSocketStream<S>,
        _permit: VoicePermit,
        tools: ToolDefinitions,
        is_live: impl Fn() -> bool + Send + Sync,
    ) where
        S: AsyncRead + AsyncWrite + Unpin + Send,
    {
        let mut peer = Peer {
            socket,
            wire: Wire::new(Uuid::new_v4()),
            is_live,
        };
        if let Err(error) = connect_and_run(&mut peer, self.config.port, tools).await {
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
    socket: &'a mut WebSocketStream<S>,
    wire: Wire,
    is_live: F,
}

impl<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool> Peer<'_, S, F> {
    fn check(&self) -> Result<(), Failure> {
        (self.is_live)().then_some(()).ok_or(Failure::Closed)
    }

    async fn send(&mut self, frame: ServerFrame<'_>) -> Result<(), Failure> {
        let bytes = self.wire.serialize(frame)?;
        self.send_message(Message::Binary(bytes)).await?;
        self.wire.sent()?;
        Ok(())
    }

    async fn send_message(&mut self, message: Message) -> Result<(), Failure> {
        self.check()?;
        timeout(IO_DEADLINE, self.socket.send(message))
            .await
            .map_err(|_| Failure::Closed)?
            .map_err(|_| Failure::Closed)
    }
}

async fn connect_and_run<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    port: u16,
    tools: ToolDefinitions,
) -> Result<(), Failure> {
    peer.check()?;
    let (mut input, mut output) = tokio::select! {
        biased;
        // A tab can Stop while the provider is still opening. Drop the
        // upstream handshake and free its permit as soon as the socket ends.
        _ = peer.socket.next() => return Err(Failure::Closed),
        result = edgeinstant::connect(port, tools) => result?,
    };
    peer.send(ServerFrame::Ready).await?;
    drive(peer, &mut input, &mut output).await
}

#[derive(Clone)]
struct Rate {
    tokens: f64,
    capacity: f64,
    per_second: f64,
    last: Instant,
}

impl Rate {
    fn new(per_second: f64, capacity: f64) -> Self {
        Self {
            tokens: capacity,
            capacity,
            per_second,
            last: Instant::now(),
        }
    }

    fn spend(&mut self) -> Result<(), Failure> {
        let now = Instant::now();
        self.tokens = (self.tokens + now.duration_since(self.last).as_secs_f64() * self.per_second)
            .min(self.capacity);
        self.last = now;
        if self.tokens < 1.0 {
            return Err(Failure::SlowPeer);
        }
        self.tokens -= 1.0;
        Ok(())
    }
}

struct PendingCut {
    interruption: Interruption,
    deadline: Instant,
}

struct Flow {
    input_next: u64,
    input_rate: Rate,
    control_rate: Rate,
    cut: Option<PendingCut>,
    heartbeat: Instant,
    output: Output,
    calls: PendingCalls,
    controls: Controls,
}

impl Flow {
    fn new() -> Self {
        Self {
            input_next: 0,
            input_rate: Rate::new(25.0, 3.0),
            control_rate: Rate::new(20.0, 8.0),
            cut: None,
            heartbeat: Instant::now(),
            output: Output::new(),
            calls: PendingCalls::default(),
            controls: Controls::new(),
        }
    }

    async fn inbound<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &ProviderOutput,
        message: Message,
    ) -> Result<(), Failure> {
        peer.check()?;
        match message {
            Message::Binary(bytes) => self.client(peer, input, provider, &bytes).await,
            Message::Pong(data) if data.is_empty() && self.controls.ping_at().is_some() => {
                self.heartbeat = Instant::now();
                self.control_rate.spend()
            }
            Message::Ping(_) | Message::Pong(_) => self.control_rate.spend(),
            Message::Close(_) => Err(Failure::Closed),
            _ => Err(Failure::Protocol),
        }
    }

    async fn client<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        provider: &ProviderOutput,
        bytes: &[u8],
    ) -> Result<(), Failure> {
        let frame = peer.wire.receive(bytes)?;
        if !matches!(frame, ClientFrame::Input { .. }) {
            self.control_rate.spend()?;
        }
        match frame {
            ClientFrame::Input { start, pcm } => self.add_input(peer, input, start, &pcm).await,
            ClientFrame::CutAck { turn, samples } => {
                let cut = self.cut.take().ok_or(Failure::Protocol)?;
                if turn != cut.interruption.turn || samples > self.output.sent_prefix(turn) {
                    return Err(Failure::Protocol);
                }
                truncate(peer, input, &cut.interruption, samples).await
            }
            ClientFrame::InputGate { open } => {
                if self.controls.set_input_gate(open) {
                    self.heartbeat = Instant::now();
                }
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
                self.controls.next_hold(generation)?;
                if held {
                    self.local_cut(peer, input, provider, turn, samples).await?;
                    self.retire_through(peer, u64::MAX).await?;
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
            ClientFrame::ToolResult(result) => {
                self.control_rate.spend()?;
                if self.controls.held || self.calls.accept_result(&result, Instant::now()).is_err()
                {
                    return Ok(());
                }
                peer.check()?;
                input.tool_result(result).await?;
                Ok(())
            }
            ClientFrame::Heartbeat => {
                self.heartbeat = Instant::now();
                peer.send(ServerFrame::Heartbeat).await
            }
        }
    }

    async fn add_input<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        start: u64,
        pcm: &[u8],
    ) -> Result<(), Failure> {
        self.input_rate.spend()?;
        if start != self.input_next || !self.controls.can_send_mic() {
            return Err(Failure::Protocol);
        }
        peer.check()?;
        input.send_audio(pcm).await?;
        self.input_next += BLOCK_SAMPLES as u64;
        self.controls.input_sent();
        Ok(())
    }

    async fn silence<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
    ) -> Result<(), Failure> {
        peer.check()?;
        input.send_audio(&[0; BLOCK_BYTES]).await?;
        self.controls.input_sent();
        Ok(())
    }

    async fn ping<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
    ) -> Result<(), Failure> {
        // Chromium replies to the protocol ping independently of JS timers.
        peer.send_message(Message::Ping(Vec::new())).await?;
        peer.send(ServerFrame::Heartbeat).await?;
        self.controls.ping_sent();
        Ok(())
    }

    async fn local_cut<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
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

    async fn retire<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        active: Interruption,
        samples: u64,
    ) -> Result<(), Failure> {
        if active.turn <= self.controls.retired_turn {
            return Ok(());
        }
        self.controls.retired_turn = active.turn;
        self.output.discard_through(active.turn);
        self.retire_through(peer, active.turn).await?;
        truncate(peer, input, &active, samples).await
    }

    async fn provider<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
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
                self.controls.retired_turn = interruption.turn;
                self.output.discard_through(interruption.turn);
                self.retire_through(peer, interruption.turn).await?;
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
            ProviderEvent::Tool(call) => self.tool(peer, call).await,
            ProviderEvent::Finished {
                turn,
                cancelled: true,
            } => self.retire_through(peer, turn).await,
            ProviderEvent::Finished {
                cancelled: false, ..
            } => Ok(()),
        }
    }

    async fn tool<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        call: ToolCall,
    ) -> Result<(), Failure> {
        if self.controls.held || call.turn <= self.controls.retired_turn {
            return Ok(());
        }
        self.calls.open(&call, Instant::now())?;
        peer.send(ServerFrame::ToolCall {
            response_id: &call.response_id,
            call_id: &call.call_id,
            name: &call.name,
            arguments: &call.arguments,
            remaining_ms: CALL_TIMEOUT_MS,
        })
        .await
    }

    async fn retire_through<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        turn: u64,
    ) -> Result<(), Failure> {
        send_retirements(peer, self.calls.retire_through(turn), "cancelled").await
    }

    async fn play<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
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

async fn truncate<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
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

async fn drive<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
    peer: &mut Peer<'_, S, F>,
    input: &mut ProviderInput,
    output: &mut ProviderOutput,
) -> Result<(), Failure> {
    let mut flow = Flow::new();
    loop {
        peer.check()?;
        tokio::select! {
            () = sleep_until(flow.heartbeat + LEASE) => return Err(Failure::Closed),
            () = at(flow.cut.as_ref().map(|cut| cut.deadline)) => return Err(Failure::SlowPeer),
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
    }
}

async fn at(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

async fn send_retirements<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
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
