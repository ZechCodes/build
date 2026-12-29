//! The Build voice service v1 client.

pub(super) mod flow;
mod http;
mod json;
mod media;
mod options;

#[cfg(test)]
mod tests;

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::time::{timeout, timeout_at, Instant};
use tokio_tungstenite::tungstenite::{
    error::ProtocolError,
    protocol::{frame::coding::CloseCode, CloseFrame},
    Error as SocketError, Message,
};

use super::{
    edgeinstant::ProviderError,
    endpoint::Endpoint,
    tools::{ToolCall, ToolDefinitions},
    uplink::Rate,
    wire::{BLOCK_BYTES, BLOCK_SAMPLES},
};

pub(super) use http::{bounded_json_body, is_json, v1_unavailable};
pub(super) use json::{decode, offers};
pub(super) use options::Features;
use options::{Proposal, RoundEvent};

use http::{upgrade, Socket};
use media::{Input, Turns};
use std::time::Duration;

const VERSION: u64 = 1;
const FORMAT: &str = "pcm_s16le_24000_mono";
const MAX_COUNTER: u64 = (1 << 53) - 1;
const MAX_MESSAGE_BYTES: usize = 32 * 1024;
const SETUP_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_DEADLINE: Duration = Duration::from_secs(1);

#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(super) enum Event {
    Created { turn: u64 },
    Audio { turn: u64, start: u64, pcm: Vec<u8> },
    Finished { turn: u64, cancelled: bool },
    Interrupt { turn: u64 },
    Tool(ToolCall),
    InvalidArguments { turn: u64, call_id: String },
    Withdrawal { turn: u64, ids: Vec<String> },
    Overflow { turn: u64 },
}

pub(super) struct Session {
    socket: Socket,
    /// Separate control-frame budget so protocol pings cannot consume the data bucket.
    controls: Rate,
    data: Rate,
    input: Input,
    turns: Turns,
    features: Features,
    tools: ToolDefinitions,
    closing: Closing,
    pong_deadline: Option<Instant>,
}

pub(super) async fn connect(
    endpoint: &Endpoint,
    is_live: impl Fn() -> bool,
    deadline: Instant,
    offered: Features,
    tools: ToolDefinitions,
    debug_id: Option<uuid::Uuid>,
) -> Result<Session, ProviderError> {
    require_live(&is_live)?;
    let socket = timeout_at(deadline, upgrade(endpoint, &is_live))
        .await
        .map_err(|_| ProviderError::Unavailable)??;
    let now = Instant::now();
    let mut session = Session {
        socket,
        controls: Rate::new(128.0, 1024.0, now),
        data: Rate::new(128.0, 1024.0, now),
        input: Input::default(),
        turns: Turns::default(),
        features: offered.select(&tools),
        tools,
        closing: Closing::Open,
        pong_deadline: None,
    };
    // Keep ownership of the upgraded socket through failure cleanup. A
    // timeout during the offer or echo needs a WebSocket Close too.
    let negotiated = timeout_at(deadline, session.negotiate(is_live, debug_id))
        .await
        .unwrap_or(Err(Fault::Provider(ProviderError::Unavailable)));
    if let Err(fault) = negotiated {
        let error = session.fail(fault);
        session.close().await;
        return Err(error);
    }
    Ok(session)
}

impl Session {
    async fn negotiate(
        &mut self,
        is_live: impl Fn() -> bool,
        debug_id: Option<uuid::Uuid>,
    ) -> Result<(), Fault> {
        let offer = self.event().await?;
        if offer["type"] != "session.created"
            || offer["version"].as_u64() != Some(VERSION)
            || offer["format"] != FORMAT
            || !offers(&offer["features"])
        {
            return Err(Fault::Protocol);
        }
        let offered = Features::offered(&offer["features"]);
        if !self.features.is_offered_by(offered) {
            return Err(Fault::Protocol);
        }
        let debug_id = debug_id.filter(|_| self.features.local_debug && offered.local_debug);
        self.features.local_debug = debug_id.is_some();
        let features = self.features.names();
        let tools = if self.features.tools {
            self.tools.provider_schema()
        } else {
            Vec::new()
        };
        require_live(&is_live).map_err(Fault::Provider)?;
        let mut update =
            json!({"type":"session.update", "version":VERSION, "features":features, "tools":tools});
        if let Some(id) = debug_id {
            update["debug_id"] = json!(id.to_string());
        }
        self.send(update.clone()).await.map_err(Fault::Provider)?;
        let echo = self.event().await?;
        if echo["type"] != "session.updated"
            || echo["version"].as_u64() != Some(VERSION)
            || echo["features"] != json!(features)
            || echo["tools"] != json!(tools)
            || echo.get("debug_id") != update.get("debug_id")
        {
            return Err(Fault::Protocol);
        }
        require_live(is_live).map_err(Fault::Provider)
    }

    pub(super) fn features(&self) -> Features {
        self.features
    }

    pub(super) fn has_app_options(&self) -> bool {
        self.tools.supplied()
    }

    pub(super) async fn context(
        &mut self,
        map: crate::voice::StartingMap,
    ) -> Result<(), ProviderError> {
        let json = map.json().map_err(|_| ProviderError::Protocol)?;
        // Keep the contract's escaped name payload on the wire.
        let text = format!(
            r#"{{"type":"session.context",{}}}"#,
            &json[1..json.len() - 1]
        );
        self.send_message(Message::Text(text)).await
    }

    pub(super) async fn announce(&mut self, text: &str) -> Result<(), ProviderError> {
        self.send(json!({"type":"announcement", "text":text})).await
    }

    pub(super) async fn result(
        &mut self,
        result: crate::voice::ToolResult,
    ) -> Result<(), ProviderError> {
        let output = crate::voice::plain_json::plain_json(&result.output);
        self.send(json!({"type":"conversation.item.create", "item":{
            "type":"function_call_output", "call_id":result.call_id, "output":output
        }}))
        .await
    }

    pub(super) fn seal(&mut self, turn: u64) {
        self.turns.seal_if_current(turn);
    }

    pub(super) async fn gate(&mut self, open: bool) -> Result<(), ProviderError> {
        self.input.gate(open)?;
        self.send(json!({"type": "input.gate", "open": open})).await
    }

    pub(super) async fn send_input(&mut self, pcm: &[u8]) -> Result<(), ProviderError> {
        if pcm.len() != BLOCK_BYTES {
            return Err(ProviderError::Protocol);
        }
        let start = self.input.append()?;
        self.send(json!({
            "type": "input_audio_buffer.append",
            "start": start,
            "audio": STANDARD.encode(pcm),
        }))
        .await?;
        self.turns.delivered_input();
        Ok(())
    }

    pub(super) async fn gap(&mut self) -> Result<(), ProviderError> {
        let at = self.input.gap()?;
        self.send(json!({"type": "input.gap", "at": at})).await
    }

    pub(super) async fn hold(&mut self, held: bool) -> Result<(), ProviderError> {
        self.turns.hold(held)?;
        self.send(json!({"type": "session.hold", "held": held}))
            .await
    }

    pub(super) async fn cancel(&mut self, turn: u64) -> Result<(), ProviderError> {
        self.turns.cancel(turn)?;
        self.send(json!({"type": "response.cancel", "turn": turn}))
            .await
    }

    pub(super) async fn truncate(
        &mut self,
        turn: u64,
        played_samples: u64,
    ) -> Result<(), ProviderError> {
        self.turns.truncate(turn, played_samples)?;
        self.send(json!({"type": "conversation.item.truncate", "turn": turn, "played_samples": played_samples})).await
    }

    pub(super) async fn recv(&mut self) -> Result<Event, ProviderError> {
        match self.next_media().await {
            Ok(event) => Ok(event),
            Err(fault) => Err(self.fail(fault)),
        }
    }

    async fn next_media(&mut self) -> Result<Event, Fault> {
        loop {
            let event = self.event().await?;
            if let Some(event) = self.media_event(&event)? {
                return Ok(event);
            }
        }
    }

    fn media_event(&mut self, event: &Value) -> Result<Option<Event>, Fault> {
        let kind = event["type"].as_str().ok_or(Fault::Protocol)?;
        match kind {
            "response.created" => self.turns.created(field_turn(event)?),
            "response.output_audio.delta" => self.turns.delta(event),
            "response.done" => self.turns.done(event),
            "playback.stop" => self.turns.stop(field_turn(event)?),
            "input_audio_buffer.speech_started" => {
                self.input.speech_started(counter(event, "start")?)
            }
            "input_audio_buffer.speech_stopped" => {
                self.input.speech_stopped(counter(event, "end")?)
            }
            _ => self.round_event(event),
        }
    }

    fn round_event(&mut self, event: &Value) -> Result<Option<Event>, Fault> {
        if !self.features.tools {
            return Err(Fault::Protocol);
        }
        let event = match RoundEvent::parse(event)? {
            RoundEvent::Proposal(proposal) => self.proposal(proposal)?,
            RoundEvent::Withdrawal { turn, ids } => Event::Withdrawal { turn, ids },
            RoundEvent::Overflow { turn } => Event::Overflow { turn },
        };
        Ok(Some(event))
    }

    fn proposal(&mut self, proposal: Proposal) -> Result<Event, Fault> {
        self.turns.require_open(proposal.turn)?;
        if !self
            .tools
            .valid_arguments(&proposal.name, &proposal.arguments)
        {
            return self
                .tools
                .offered(&proposal.name)
                .then_some(Event::InvalidArguments {
                    turn: proposal.turn,
                    call_id: proposal.id,
                })
                .ok_or(Fault::Protocol);
        }
        Ok(Event::Tool(ToolCall {
            turn: proposal.turn,
            response_id: format!("v1-{}", proposal.turn),
            call_id: proposal.id,
            name: proposal.name,
            arguments: proposal.arguments,
            unprompted: false,
        }))
    }

    async fn event(&mut self) -> Result<Value, Fault> {
        loop {
            if self.pong_deadline.is_some() {
                self.flush().await.map_err(Fault::Provider)?;
            }
            let message = self
                .socket
                .next()
                .await
                .ok_or(Fault::Closed)?
                .map_err(Fault::from)?;
            match message {
                Message::Text(text) => {
                    self.data
                        .spend(Instant::now())
                        .map_err(|_| Fault::Protocol)?;
                    let event = decode(&text).map_err(|_| Fault::Protocol)?;
                    if event["type"] == "error" && event["code"] != "results_too_long" {
                        return Err(terminal_error(&event));
                    }
                    return Ok(event);
                }
                Message::Ping(_) | Message::Pong(_) => {
                    self.controls
                        .spend(Instant::now())
                        .map_err(|_| Fault::Protocol)?;
                    // tungstenite queues Pong automatically as it reads Ping.
                    if message.is_ping() {
                        self.pong_deadline = Some(Instant::now() + WRITE_DEADLINE);
                    }
                }
                Message::Close(_) => return Err(Fault::PeerClosed),
                _ => return Err(Fault::Unsupported),
            }
        }
    }

    async fn send(&mut self, event: Value) -> Result<(), ProviderError> {
        self.send_message(Message::Text(event.to_string())).await
    }

    async fn send_message(&mut self, message: Message) -> Result<(), ProviderError> {
        if self.pong_deadline.is_some() {
            self.flush().await?;
        }
        timeout(WRITE_DEADLINE, self.socket.send(message))
            .await
            .map_err(|_| ProviderError::Stalled)?
            .map_err(|_| ProviderError::Closed)
    }

    async fn flush(&mut self) -> Result<(), ProviderError> {
        let deadline = self
            .pong_deadline
            .unwrap_or_else(|| Instant::now() + WRITE_DEADLINE);
        timeout_at(deadline, self.socket.flush())
            .await
            .map_err(|_| ProviderError::Stalled)?
            .map_err(|_| ProviderError::Closed)?;
        self.pong_deadline = None;
        Ok(())
    }

    /// Save the Close action without awaiting a write here. The caller may
    /// poll recv alongside the app; a consumed fault must end that select.
    fn fail(&mut self, fault: Fault) -> ProviderError {
        self.closing = fault.closing();
        fault.provider_error()
    }

    pub(super) async fn close(&mut self) {
        self.pong_deadline = None;
        match self.closing {
            Closing::Abort => {}
            Closing::Reply => {
                let _ = self.flush().await;
            }
            Closing::Open | Closing::Send(_) => {
                let reason = match self.closing {
                    Closing::Send(code) => Some(CloseFrame {
                        code,
                        reason: "".into(),
                    }),
                    _ => None,
                };
                let _ = self.send_message(Message::Close(reason)).await;
            }
        }
        self.closing = Closing::Abort;
    }
}

#[derive(Clone, Copy)]
enum Closing {
    Open,
    Reply,
    Send(CloseCode),
    Abort,
}

fn require_live(is_live: impl Fn() -> bool) -> Result<(), ProviderError> {
    is_live().then_some(()).ok_or(ProviderError::Closed)
}

fn counter(event: &Value, field: &str) -> Result<u64, Fault> {
    event[field]
        .as_u64()
        .filter(|value| *value <= MAX_COUNTER)
        .ok_or(Fault::Protocol)
}

fn field_turn(event: &Value) -> Result<u64, Fault> {
    let turn = counter(event, "turn")?;
    (turn != 0).then_some(turn).ok_or(Fault::Protocol)
}

fn terminal_error(event: &Value) -> Fault {
    if event.get("turn").is_some() {
        return Fault::Protocol;
    }
    match event["code"].as_str() {
        Some("backend_unavailable") => Fault::Provider(ProviderError::Unavailable),
        Some("slow_connection") => Fault::Provider(ProviderError::SlowConnection),
        _ => Fault::Protocol,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Fault {
    Protocol,
    Unsupported,
    Utf8,
    Size,
    Closed,
    PeerClosed,
    Provider(ProviderError),
}

impl Fault {
    fn closing(&self) -> Closing {
        Closing::Send(match self {
            Self::Protocol => CloseCode::Protocol,
            Self::Unsupported => CloseCode::Unsupported,
            Self::Utf8 => CloseCode::Invalid,
            Self::Size => CloseCode::Size,
            Self::PeerClosed => return Closing::Reply,
            Self::Closed | Self::Provider(ProviderError::Closed) => return Closing::Abort,
            Self::Provider(_) => CloseCode::Error,
        })
    }

    fn provider_error(self) -> ProviderError {
        match self {
            Self::Closed | Self::PeerClosed => ProviderError::Closed,
            Self::Provider(error) => error,
            _ => ProviderError::Protocol,
        }
    }
}

impl From<SocketError> for Fault {
    fn from(error: SocketError) -> Self {
        match error {
            SocketError::Utf8 => Self::Utf8,
            SocketError::Capacity(_) => Self::Size,
            SocketError::ConnectionClosed
            | SocketError::AlreadyClosed
            | SocketError::Io(_)
            | SocketError::Protocol(ProtocolError::ResetWithoutClosingHandshake) => Self::Closed,
            _ => Self::Protocol,
        }
    }
}
