//! Private, bounded voice streams with no application dispatch or agent state.

mod config;
mod edgeinstant;
mod output;
mod slot;
mod tools;
mod wire;

#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use edgeinstant::tests::{send_synthetic_response, synthetic_provider};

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
use edgeinstant::{Interruption, ProviderError, ProviderEvent, ProviderInput, ProviderOutput};
use output::Output;
pub use slot::VoicePermit;
use slot::VoiceSlot;
pub use tools::ToolDefinitions;
pub(crate) use tools::TOOL_REQUEST_BYTES;
use tools::{PendingCalls, ToolCall, CALL_TIMEOUT_MS};
use wire::{ClientFrame, Protocol, ServerFrame, Wire, BLOCK_SAMPLES};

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
        self.check()?;
        let bytes = self.wire.serialize(frame)?;
        timeout(IO_DEADLINE, self.socket.send(Message::Binary(bytes)))
            .await
            .map_err(|_| Failure::Closed)?
            .map_err(|_| Failure::Closed)?;
        self.wire.sent()?;
        Ok(())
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
        }
    }

    async fn inbound<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        message: Message,
    ) -> Result<(), Failure> {
        peer.check()?;
        match message {
            Message::Binary(bytes) => self.client(peer, input, &bytes).await,
            Message::Ping(_) | Message::Pong(_) => self.control_rate.spend(),
            Message::Close(_) => Err(Failure::Closed),
            _ => Err(Failure::Protocol),
        }
    }

    async fn client<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        input: &mut ProviderInput,
        bytes: &[u8],
    ) -> Result<(), Failure> {
        match peer.wire.receive(bytes)? {
            ClientFrame::Input { start, pcm } => {
                self.input_rate.spend()?;
                if start != self.input_next {
                    return Err(Failure::Protocol);
                }
                peer.check()?;
                input.send_audio(&pcm).await?;
                self.input_next += BLOCK_SAMPLES as u64;
                Ok(())
            }
            ClientFrame::CutAck { turn, samples } => {
                self.control_rate.spend()?;
                let cut = self.cut.take().ok_or(Failure::Protocol)?;
                if turn != cut.interruption.turn || samples > self.output.sent_prefix(turn) {
                    return Err(Failure::Protocol);
                }
                peer.check()?;
                input.truncate(&cut.interruption, samples).await?;
                Ok(())
            }
            ClientFrame::ToolResult(result) => {
                self.control_rate.spend()?;
                self.calls.accept_result(&result, Instant::now())?;
                peer.check()?;
                input.tool_result(result).await?;
                Ok(())
            }
            ClientFrame::Heartbeat => {
                self.control_rate.spend()?;
                self.heartbeat = Instant::now();
                peer.send(ServerFrame::Heartbeat).await
            }
        }
    }

    async fn provider<S: AsyncRead + AsyncWrite + Unpin, F: Fn() -> bool>(
        &mut self,
        peer: &mut Peer<'_, S, F>,
        event: ProviderEvent,
    ) -> Result<(), Failure> {
        match event {
            ProviderEvent::Audio { turn, start, pcm } => self.output.enqueue(turn, start, pcm),
            ProviderEvent::Interrupt(interruption) => {
                if self.cut.is_some() {
                    return Err(Failure::Protocol);
                }
                self.output.cut();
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
                flow.inbound(peer, input, message).await?;
            }
            event = output.recv() => flow.provider(peer, event?).await?,
            () = at(flow.output.next_at()), if flow.cut.is_none() => flow.play(peer).await?,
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
