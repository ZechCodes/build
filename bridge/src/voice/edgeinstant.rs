//! Narrow bridge-side client for the EdgeInstant duplex loopback protocol.

use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::time::Duration;
use tokio::time::{timeout, Instant};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::protocol::WebSocketConfig,
    tungstenite::{http::StatusCode, Error as SocketError, Message},
    WebSocketStream,
};

use super::abilities::Abilities;
use super::announcement::{Announcement, Prompting};
use super::endpoint::{Endpoint, ProviderStream};
use super::heard::Heard;
use super::missed::Missed;
use super::passed_over::{Ignored, PassedOver};
use super::plain_json::plain_json;
use super::starting_map::StartingMap;
use super::tools::{
    call_id, ToolCall, ToolDefinitions, ToolResult, ARGUMENT_BYTES, EDGEIN_RESULT_TIMEOUT_SECS,
    EDGEIN_RESULT_TOKENS, MAX_OPEN_CALLS,
};
use super::{uplink::Rate, LONGEST_STALL};
use instructions::instructions;

mod instructions;

const RATE: u32 = 24_000;
const MAX_INPUT_BYTES: usize = RATE as usize * 2 * 40 / 1000;
const MAX_OUTPUT_SAMPLES: u64 = RATE as u64 / 2;
const MAX_MESSAGE_BYTES: usize = 256 * 1024;
/// The socket refuses a message longer than this. The longest carries every
/// tool, or the instructions with a map.
const MAX_WRITE_BYTES: usize = 32 * 1024;
const PROVIDER_EVENTS_PER_SECOND: f64 = 128.0;
const MAX_SAFE_COUNTER: u64 = (1 << 53) - 1;
const SETUP_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(1);

type Socket = WebSocketStream<Box<dyn ProviderStream>>;

#[derive(Debug, PartialEq, Eq)]
pub enum ProviderError {
    Unavailable,
    Unsafe,
    NotReady,
    Busy,
    Protocol,
    Stalled,
    SlowConnection,
    Closed,
}

#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub enum ProviderEvent {
    Audio {
        turn: u64,
        start: u64,
        pcm: Vec<u8>,
    },
    Interrupt(Interruption),
    Finished {
        turn: u64,
        cancelled: bool,
    },
    Tool(ToolCall),
    ToolsCancelled {
        turn: u64,
        response_id: String,
        call_ids: Vec<String>,
    },
    Ignored(Ignored),
    /// The user is speaking again, so an earlier offer to answer is over.
    SpeechResumed,
    /// The results of a turn did not fit the model together, so it dropped
    /// that turn. It takes the next one as usual.
    ResultsTooLong,
}

#[derive(Clone)]
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub struct Interruption {
    pub turn: u64,
    emitted_samples: u64,
    item_id: String,
}

impl Interruption {
    pub fn has_audio(&self) -> bool {
        self.emitted_samples > 0
    }
}

pub struct ProviderInput {
    socket: SplitSink<Socket, Message>,
    /// Tools are offered, and nothing has been sent for the model to act on.
    takes_map: bool,
    sent_samples: u64,
    /// How much had been sent when the microphone last gave anything.
    heard_samples: u64,
    abilities: Abilities,
}

pub struct ProviderOutput {
    socket: SplitStream<Socket>,
    turn: Option<Turn>,
    last_turn: u64,
    last_finished: Option<Interruption>,
    events: Rate,
    tools: ToolDefinitions,
    tool_items: HashMap<String, FunctionItem>,
    prompting: Prompting,
    passed_over: PassedOver,
    heard: Heard,
    pub(super) missed: Missed,
    /// The results of the last turn did not fit, and its error is still to come.
    overflowed: bool,
}

/// No proxy, DNS selection, credentials, redirects or provider-supplied URL.
/// The caller owns the slot and both socket halves for the same lifetime.
#[cfg(test)]
pub(super) async fn connect(
    endpoint: &Endpoint,
    tools: ToolDefinitions,
) -> Result<(ProviderInput, ProviderOutput), ProviderError> {
    connect_bound(endpoint, tools, || true).await
}

pub(super) async fn connect_bound(
    endpoint: &Endpoint,
    tools: ToolDefinitions,
    is_live: impl Fn() -> bool,
) -> Result<(ProviderInput, ProviderOutput), ProviderError> {
    let setup = async {
        require_live(&is_live)?;
        endpoint.readiness().await.require_ready()?;
        require_live(&is_live)?;
        configure(endpoint, tools, is_live).await
    };
    timeout(SETUP_TIMEOUT, setup)
        .await
        .map_err(|_| ProviderError::Unavailable)?
}

fn require_live(is_live: impl Fn() -> bool) -> Result<(), ProviderError> {
    is_live().then_some(()).ok_or(ProviderError::Closed)
}

async fn configure(
    endpoint: &Endpoint,
    tools: ToolDefinitions,
    is_live: impl Fn() -> bool,
) -> Result<(ProviderInput, ProviderOutput), ProviderError> {
    let stream = endpoint.open().await?;
    require_live(&is_live)?;
    let config = WebSocketConfig {
        write_buffer_size: 0,
        max_write_buffer_size: MAX_WRITE_BYTES,
        max_message_size: Some(MAX_MESSAGE_BYTES),
        max_frame_size: Some(MAX_MESSAGE_BYTES),
        accept_unmasked_frames: false,
        ..WebSocketConfig::default()
    };
    // The stream is already open on a loopback port or a private Unix socket, so this never leaves the machine.
    // nosemgrep: javascript.lang.security.detect-insecure-websocket.detect-insecure-websocket
    let url = format!("ws://{}/v1/realtime", endpoint.authority());
    let (socket, _) = client_async_with_config(url, stream, Some(config))
        .await
        .map_err(upgrade_error)?;
    let (sink, stream) = socket.split();
    let schema = tools.provider_schema();
    let mut input = ProviderInput {
        socket: sink,
        takes_map: !schema.is_empty(),
        sent_samples: 0,
        heard_samples: 0,
        abilities: Abilities::default(),
    };
    let mut output = ProviderOutput {
        socket: stream,
        turn: None,
        last_turn: 0,
        last_finished: None,
        // What came during the longest stall is read at once after it.
        events: Rate::new(
            PROVIDER_EVENTS_PER_SECOND,
            PROVIDER_EVENTS_PER_SECOND * LONGEST_STALL.as_secs_f64(),
            Instant::now(),
        ),
        tools,
        tool_items: HashMap::new(),
        prompting: Prompting::default(),
        passed_over: PassedOver::default(),
        missed: Missed::default(),
        heard: Heard::new(None),
        overflowed: false,
    };
    let created = verify_created(&output.next_text().await?)?;
    output.heard = Heard::new(created.frame_ms);
    input.abilities = created.abilities;
    require_live(&is_live)?;
    input
        .send(provider_setup(&schema, created.abilities)?)
        .await?;
    verify_configured(&output.next_text().await?, &schema)?;
    Ok((input, output))
}

fn provider_setup(schema: &[Value], abilities: Abilities) -> Result<Value, ProviderError> {
    let mut setup = json!({
        "type":"session.update",
        "session":{
            "type":"realtime", "tools":schema, "tool_choice":tool_choice(schema),
            "audio":{"input":{"format":{"type":"audio/pcm","rate":RATE}}}
        }
    });
    if !schema.is_empty() {
        setup["session"]["tool_timeout_seconds"] = json!(EDGEIN_RESULT_TIMEOUT_SECS);
        setup["session"]["max_tool_result_tokens"] = json!(EDGEIN_RESULT_TOKENS);
        setup["session"]["instructions"] = json!(instructions(None)?);
    }
    if abilities.any() {
        setup["session"]["build"] = json!(abilities);
    }
    Ok(setup)
}

fn tool_choice(schema: &[Value]) -> &'static str {
    if schema.is_empty() {
        "none"
    } else {
        "auto"
    }
}

fn upgrade_error(error: SocketError) -> ProviderError {
    match error {
        SocketError::Http(response) if response.status() == StatusCode::SERVICE_UNAVAILABLE => {
            ProviderError::Busy
        }
        SocketError::Protocol(_) => ProviderError::Protocol,
        _ => ProviderError::Unavailable,
    }
}

impl ProviderInput {
    pub(super) fn abilities(&self) -> Abilities {
        self.abilities
    }

    /// What the microphone gave.
    pub async fn send_audio(&mut self, pcm: &[u8]) -> Result<(), ProviderError> {
        self.append(pcm).await?;
        self.heard_samples = self.sent_samples;
        Ok(())
    }

    /// Time goes on for the model while the microphone is closed.
    pub(super) async fn send_silence(&mut self) -> Result<(), ProviderError> {
        self.append(&[0; MAX_INPUT_BYTES]).await
    }

    /// Tells a program that wants to know that the user opened or closed the
    /// microphone. Silence alone could also be a phone's filter.
    pub(super) async fn gate(&mut self, open: bool) -> Result<(), ProviderError> {
        if !self.abilities.input_gate {
            return Ok(());
        }
        self.send(json!({"type":"edgeinstant.input.gate", "open":open}))
            .await
    }

    /// Tells a program that wants to know which calls wait for the user on the
    /// screen. It changes nothing: the app still answers every call.
    pub(super) async fn approvals(&mut self, waiting: &[String]) -> Result<(), ProviderError> {
        if !self.abilities.approvals {
            return Ok(());
        }
        self.send(json!({"type":"edgeinstant.approvals", "waiting":waiting}))
            .await
    }

    async fn append(&mut self, pcm: &[u8]) -> Result<(), ProviderError> {
        require(!pcm.is_empty() && pcm.len().is_multiple_of(2) && pcm.len() <= MAX_INPUT_BYTES)?;
        self.takes_map = false;
        self.sent_samples += pcm.len() as u64 / 2;
        self.send(json!({"type":"input_audio_buffer.append","audio":STANDARD.encode(pcm)}))
            .await
    }

    /// Where the last of what the microphone gave ends, in the audio sent.
    pub(super) fn heard_ms(&self) -> u64 {
        self.heard_samples.div_ceil(u64::from(RATE) / 1000)
    }

    /// Where the audio sent so far ends.
    pub(super) fn sent_ms(&self) -> u64 {
        self.sent_samples / (u64::from(RATE) / 1000)
    }

    pub(super) fn takes_map(&self) -> bool {
        self.takes_map
    }

    pub(super) async fn describe(&mut self, map: &StartingMap) -> Result<(), ProviderError> {
        self.takes_map = false;
        self.send(json!({
            "type":"session.update",
            "session":{"type":"realtime", "instructions":instructions(Some(map))?}
        }))
        .await
    }

    pub async fn truncate(
        &mut self,
        interruption: &Interruption,
        played_samples: u64,
    ) -> Result<(), ProviderError> {
        let played = played_samples.min(interruption.emitted_samples);
        let audio_end_ms = played / (u64::from(RATE) / 1000);
        self.send(json!({
            "type":"conversation.item.truncate", "item_id":interruption.item_id,
            "content_index":0, "audio_end_ms":audio_end_ms
        }))
        .await
    }

    pub(super) async fn tool_result(&mut self, result: ToolResult) -> Result<(), ProviderError> {
        self.send(json!({
            "type":"conversation.item.create",
            "item": {"type":"function_call_output", "call_id":result.call_id, "output":plain_json(&result.output)}
        }))
        .await
    }

    pub(super) async fn announce(&mut self, line: &Announcement) -> Result<(), ProviderError> {
        self.takes_map = false;
        self.send(json!({"type":"conversation.item.create", "item":line.provider_item()}))
            .await?;
        self.request_reply().await
    }

    pub(super) async fn request_reply(&mut self) -> Result<(), ProviderError> {
        self.send(json!({"type":"response.create"})).await
    }

    /// Drop the reply in progress, or the wait for its function results.
    pub(super) async fn cancel_reply(&mut self) -> Result<(), ProviderError> {
        self.send(json!({"type":"response.cancel"})).await
    }

    async fn send(&mut self, message: Value) -> Result<(), ProviderError> {
        timeout(
            WRITE_TIMEOUT,
            self.socket.send(Message::Text(message.to_string())),
        )
        .await
        .map_err(|_| ProviderError::Stalled)?
        .map_err(|_| ProviderError::Closed)
    }
}

impl ProviderOutput {
    pub(super) fn announced(&mut self) {
        self.prompting.announced();
        self.passed_over.announced();
    }

    /// The microphone opened, after giving what ends at `heard_ms`.
    pub(super) fn input_opened(&mut self, heard_ms: u64) {
        self.heard.input_opened(heard_ms);
        self.passed_over.input_opened();
    }

    /// The audio sent so far ends at `sent_ms`.
    pub(super) fn sent(&mut self, sent_ms: u64) {
        self.heard.sent(sent_ms);
    }

    pub(super) fn ask_for_answer(&mut self, id: u64) {
        self.passed_over.ask(id);
    }

    pub(super) fn withdraw_answer(&mut self) {
        self.passed_over.withdraw();
    }

    pub(super) fn answer_is_asked(&self) -> bool {
        self.passed_over.is_asked()
    }

    /// An answer asked for now would be lost, or taken for the announcement.
    pub(super) fn announcement_is_due(&self) -> bool {
        self.prompting.announcement_is_due()
    }

    /// The user asked for this answer, so it is theirs unless they have been
    /// told something since they spoke. Returns how many requests the model must
    /// be sent.
    pub(super) fn answering(&mut self) -> usize {
        self.prompting
            .answering(!self.passed_over.precedes_update());
        self.passed_over.answered()
    }

    /// The model called functions and has not begun to answer their results. The
    /// app may have ended that turn already.
    pub(super) fn awaits_results_after(&self, ended_turn: u64) -> bool {
        self.passed_over.awaits_results() && self.last_turn > ended_turn
    }

    /// It is waiting for those results and said nothing before it called.
    pub(super) fn waits_silently(&self) -> bool {
        self.passed_over.awaits_results()
            && self
                .last_finished
                .as_ref()
                .is_some_and(|last| !last.has_audio())
    }

    pub(super) fn user_is_speaking(&self) -> bool {
        self.prompting.user_is_speaking()
    }

    pub fn current_interruption(&self) -> Option<Interruption> {
        self.turn.as_ref().map(Turn::interruption)
    }

    pub fn interruption_for(&self, turn: u64) -> Option<Interruption> {
        self.current_interruption()
            .filter(|current| current.turn == turn)
            .or_else(|| {
                self.last_finished
                    .as_ref()
                    .filter(|last| last.turn == turn)
                    .cloned()
            })
    }

    pub async fn recv(&mut self) -> Result<ProviderEvent, ProviderError> {
        loop {
            let text = self.next_text().await?;
            if let Some(event) = self.translate(&text)? {
                return Ok(event);
            }
        }
    }

    async fn next_text(&mut self) -> Result<String, ProviderError> {
        loop {
            let message = self.socket.next().await.ok_or(ProviderError::Closed)?;
            require(self.events.take(Instant::now()))?;
            match message {
                Ok(Message::Text(text)) => return Ok(text),
                Ok(Message::Ping(_) | Message::Pong(_)) => continue,
                Ok(Message::Close(_)) | Err(SocketError::ConnectionClosed | SocketError::Io(_)) => {
                    return Err(ProviderError::Closed)
                }
                _ => return Err(ProviderError::Protocol),
            }
        }
    }

    fn translate(&mut self, text: &str) -> Result<Option<ProviderEvent>, ProviderError> {
        match kind(text)? {
            "response.output_item.added" => self.begin_item(decode(text)?),
            "response.output_audio.delta" => self.delta(decode(text)?).map(Some),
            "response.output_audio.done" => self.seal_audio(decode(text)?),
            "edgeinstant.playback.stop_requested" => self.interrupt(decode(text)?).map(Some),
            "response.done" => self.finish(decode(text)?).map(Some),
            // A replacement reply can already be playing after a zero cut.
            // Keep receiving its media on the newly opened turn.
            "error" => self.excuse(decode(text)?),
            "response.function_call_arguments.done" => self.tool_call(decode(text)?),
            "edgeinstant.function_calls.cancelled" => self.cancel_tools(decode(text)?).map(Some),
            "edgeinstant.decision" => Ok(self.decided(&decode(text)?)),
            "input_audio_buffer.speech_started" => {
                let speech: SpeechStarted = decode(text)?;
                self.prompting.speech_started();
                self.missed.speech_started(speech.audio_start_ms);
                let since_opening = self.heard.is_since_opening(speech.audio_start_ms);
                let resumed = self.passed_over.speech_started(since_opening);
                Ok(resumed.then_some(ProviderEvent::SpeechResumed))
            }
            "input_audio_buffer.speech_stopped" => {
                self.prompting.speech_stopped();
                Ok(None)
            }
            "edgeinstant.session.ignored_fields" => Err(ProviderError::Protocol),
            // Transcript text and standalone provider backchannels
            // are outside the proof's identified assistant reply stream.
            _ => Ok(None),
        }
    }

    fn begin_item(&mut self, event: ItemAdded<'_>) -> Result<Option<ProviderEvent>, ProviderError> {
        if event.item.kind != "function_call" {
            return self.begin(event);
        }
        let turn = self.active_turn(event.turn, event.response_id)?;
        turn.called_functions = true;
        if turn.interrupted {
            return Ok(None);
        }
        let id = event.item.call_id.ok_or(ProviderError::Protocol)?;
        let name = event.item.name.ok_or(ProviderError::Protocol)?;
        require(call_id(id) && valid_id(event.item.id) && self.tools.offered(name))?;
        require((1..=32).contains(&event.output_index) && self.tool_items.len() < MAX_OPEN_CALLS)?;
        require(!self.tool_items.contains_key(id))?;
        self.tool_items.insert(
            id.into(),
            FunctionItem {
                id: event.item.id.into(),
                name: name.into(),
                index: event.output_index,
            },
        );
        Ok(None)
    }

    fn tool_call(
        &mut self,
        event: FunctionArguments<'_>,
    ) -> Result<Option<ProviderEvent>, ProviderError> {
        let turn = self.active_turn(event.turn, event.response_id)?;
        if turn.interrupted {
            return Ok(None);
        }
        let item = self
            .tool_items
            .remove(event.call_id)
            .ok_or(ProviderError::Protocol)?;
        require(
            item.id == event.item_id && item.name == event.name && item.index == event.output_index,
        )?;
        require(event.arguments.len() <= ARGUMENT_BYTES)?;
        let args: Map<String, Value> =
            serde_json::from_str(&event.arguments).map_err(|_| ProviderError::Protocol)?;
        Ok(Some(ProviderEvent::Tool(ToolCall {
            turn: event.turn,
            response_id: event.response_id.into(),
            call_id: event.call_id.into(),
            name: event.name.into(),
            arguments: args,
            unprompted: self.prompting.is_unprompted(event.turn),
        })))
    }

    // Tool rounds finish their response before EdgeIn receives the results.
    // If the provider drops those calls later, it cancels the IDs separately.
    fn cancel_tools(&mut self, event: CancelledTools<'_>) -> Result<ProviderEvent, ProviderError> {
        require(
            (1..=self.last_turn).contains(&event.turn)
                && valid_id(event.response_id)
                && (1..=MAX_OPEN_CALLS).contains(&event.call_ids.len())
                && event.call_ids.iter().all(|id| call_id(id)),
        )?;
        self.passed_over.functions_cancelled();
        if event.reason == Some("tool_result_too_large") {
            self.overflowed = true;
            return Ok(ProviderEvent::ResultsTooLong);
        }
        Ok(ProviderEvent::ToolsCancelled {
            turn: event.turn,
            response_id: event.response_id.into(),
            call_ids: event.call_ids.into_iter().map(str::to_owned).collect(),
        })
    }

    /// Any decision but `yield` settles speech heard during a wait for function
    /// results. Otherwise only `ignore` does, and the rest is judged again.
    ///
    /// The model judges what it heard in a pause, unless a reply is playing. The
    /// server can report that speech again afterwards, and never that it ended.
    fn decided(&mut self, decision: &Decision<'_>) -> Option<ProviderEvent> {
        self.heard.judged(decision.frame);
        if decision.waiting || !decision.playback {
            self.prompting.speech_stopped();
        }
        let settled = decision.action == "ignore" || decision.waiting && decision.action != "yield";
        if !settled {
            return None;
        }
        self.missed.ignored();
        self.passed_over.ignored().map(ProviderEvent::Ignored)
    }

    fn begin(&mut self, event: ItemAdded<'_>) -> Result<Option<ProviderEvent>, ProviderError> {
        require(
            self.turn.is_none() && event.turn > self.last_turn && event.turn <= MAX_SAFE_COUNTER,
        )?;
        require(
            event.output_index == 0
                && event.item.kind == "message"
                && event.item.role == Some("assistant"),
        )?;
        require(valid_id(event.item.id) && valid_id(event.response_id))?;
        self.last_turn = event.turn;
        self.heard.reply_began();
        if !self.passed_over.awaits_results() {
            self.missed.reply_began(!self.passed_over.is_requested());
        }
        self.passed_over
            .turn_began(self.prompting.announcement_is_due());
        self.prompting.turn_began(event.turn);
        self.overflowed = false;
        self.turn = Some(Turn {
            number: event.turn,
            item_id: event.item.id.to_owned(),
            response_id: event.response_id.to_owned(),
            next_sample: 0,
            sealed: false,
            interrupted: false,
            called_functions: false,
        });
        Ok(None)
    }

    fn delta(&mut self, event: AudioDelta<'_>) -> Result<ProviderEvent, ProviderError> {
        let turn = self.media_turn(&event.stream())?;
        require(!turn.sealed && !turn.interrupted && event.rate == RATE)?;
        let count = event
            .sample_end
            .checked_sub(event.sample_start)
            .ok_or(ProviderError::Protocol)?;
        require(event.sample_start == turn.next_sample && event.sample_end <= MAX_SAFE_COUNTER)?;
        require((1..=MAX_OUTPUT_SAMPLES).contains(&count))?;
        let bytes = count as usize * 2;
        require(base64::encoded_len(bytes, true) == Some(event.delta.len()))?;
        let pcm = STANDARD
            .decode(event.delta)
            .map_err(|_| ProviderError::Protocol)?;
        require(pcm.len() == bytes)?;
        turn.next_sample = event.sample_end;
        Ok(ProviderEvent::Audio {
            turn: turn.number,
            start: event.sample_start,
            pcm,
        })
    }

    fn seal_audio(
        &mut self,
        stream: MediaStream<'_>,
    ) -> Result<Option<ProviderEvent>, ProviderError> {
        let turn = self.media_turn(&stream)?;
        require(!turn.sealed)?;
        turn.sealed = true;
        Ok(None)
    }

    /// The errors that leave the session as it was. An overflow is followed by
    /// one, and its code alone could mean any other bad request.
    fn excuse(&mut self, event: ErrorEvent<'_>) -> Result<Option<ProviderEvent>, ProviderError> {
        let excused = match event.error.code {
            "conversation_already_has_active_response" => {
                self.prompting.server_was_busy();
                true
            }
            "invalid_input" => std::mem::take(&mut self.overflowed),
            _ => false,
        };
        require(excused && event.error.kind == "invalid_request_error")?;
        Ok(None)
    }

    fn interrupt(&mut self, event: StopRequested<'_>) -> Result<ProviderEvent, ProviderError> {
        // A reply that waits for a call has finished, but may still be playing.
        if let Some(finished) = self
            .last_finished
            .as_ref()
            .filter(|last| last.turn == event.turn)
        {
            require(
                event.emitted_samples == finished.emitted_samples
                    && event.played_samples <= finished.emitted_samples,
            )?;
            return Ok(ProviderEvent::Interrupt(finished.clone()));
        }
        let turn = self.active_turn(event.turn, event.response_id)?;
        require(
            !turn.interrupted
                && event.emitted_samples == turn.next_sample
                && event.played_samples <= turn.next_sample,
        )?;
        turn.interrupted = true;
        Ok(ProviderEvent::Interrupt(turn.interruption()))
    }

    fn finish(&mut self, event: ResponseDone<'_>) -> Result<ProviderEvent, ProviderError> {
        let called_functions = self
            .active_turn(event.turn, event.response.id)?
            .called_functions;
        require(matches!(event.response.status, "completed" | "cancelled"))?;
        if called_functions && event.response.status == "completed" {
            self.passed_over.functions_called();
        }
        self.last_finished = self.current_interruption();
        self.turn = None;
        self.tool_items.clear();
        Ok(ProviderEvent::Finished {
            turn: event.turn,
            cancelled: event.response.status == "cancelled",
        })
    }

    fn media_turn(&mut self, stream: &MediaStream<'_>) -> Result<&mut Turn, ProviderError> {
        let turn = self.active_turn(stream.turn, stream.response_id)?;
        require(
            stream.output_index == 0 && stream.content_index == 0 && stream.item_id == turn.item_id,
        )?;
        Ok(turn)
    }

    fn active_turn(&mut self, turn: u64, response_id: &str) -> Result<&mut Turn, ProviderError> {
        self.turn
            .as_mut()
            .filter(|active| active.number == turn && active.response_id == response_id)
            .ok_or(ProviderError::Protocol)
    }
}

struct Turn {
    number: u64,
    item_id: String,
    response_id: String,
    next_sample: u64,
    sealed: bool,
    interrupted: bool,
    called_functions: bool,
}

impl Turn {
    fn interruption(&self) -> Interruption {
        Interruption {
            turn: self.number,
            emitted_samples: self.next_sample,
            item_id: self.item_id.clone(),
        }
    }
}

/// What the server says of itself before anything is asked of it.
struct Created {
    /// How long its frames are, if it says so.
    frame_ms: Option<u64>,
    abilities: Abilities,
}

fn verify_created(text: &str) -> Result<Created, ProviderError> {
    require(kind(text)? == "session.created")?;
    let event: Setup<'_> = decode(text)?;
    verify_formats(&event.session)?;
    Ok(Created {
        frame_ms: event
            .session
            .edgeinstant
            .map(Frames::length_ms)
            .transpose()?,
        abilities: event.session.build,
    })
}

fn verify_configured(text: &str, schema: &[Value]) -> Result<(), ProviderError> {
    require(kind(text)? == "session.updated")?;
    let event: Setup<'_> = decode(text)?;
    verify_formats(&event.session)?;
    require(
        event.session.tool_choice == Some(tool_choice(schema))
            && event.session.tools.as_deref() == Some(schema)
            && (schema.is_empty()
                || event.session.tool_timeout_seconds == Some(EDGEIN_RESULT_TIMEOUT_SECS as f64)
                    && event.session.max_tool_result_tokens == Some(EDGEIN_RESULT_TOKENS)),
    )
}

fn verify_formats(session: &Session<'_>) -> Result<(), ProviderError> {
    require(
        session.kind == "realtime"
            && [&session.audio.input, &session.audio.output]
                .iter()
                .all(|channel| channel.format.kind == "audio/pcm" && channel.format.rate == RATE),
    )
}

fn kind(text: &str) -> Result<&str, ProviderError> {
    #[derive(Deserialize)]
    struct Kind<'a> {
        #[serde(rename = "type")]
        value: &'a str,
    }
    Ok(decode::<Kind<'_>>(text)?.value)
}

fn decode<'a, T: Deserialize<'a>>(text: &'a str) -> Result<T, ProviderError> {
    serde_json::from_str(text).map_err(|_| ProviderError::Protocol)
}

fn require(condition: bool) -> Result<(), ProviderError> {
    condition.then_some(()).ok_or(ProviderError::Protocol)
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

#[derive(Deserialize)]
struct ErrorEvent<'a> {
    #[serde(borrow)]
    error: ErrorDetail<'a>,
}

#[derive(Deserialize)]
struct ErrorDetail<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    code: &'a str,
}

#[derive(Deserialize)]
struct Setup<'a> {
    #[serde(borrow)]
    session: Session<'a>,
}

#[derive(Deserialize)]
struct Session<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(borrow)]
    audio: AudioFormat<'a>,
    tool_choice: Option<&'a str>,
    tools: Option<Vec<Value>>,
    tool_timeout_seconds: Option<f64>,
    max_tool_result_tokens: Option<u64>,
    edgeinstant: Option<Frames>,
    #[serde(default)]
    build: Abilities,
}

#[derive(Deserialize)]
struct Frames {
    frame_samples: u64,
    input_rate: u64,
}

impl Frames {
    fn length_ms(self) -> Result<u64, ProviderError> {
        self.frame_samples
            .checked_mul(1000)
            .and_then(|samples| samples.checked_div(self.input_rate))
            .filter(|length| (1..=1000).contains(length))
            .ok_or(ProviderError::Protocol)
    }
}

#[derive(Deserialize)]
struct AudioFormat<'a> {
    #[serde(borrow)]
    input: Channel<'a>,
    #[serde(borrow)]
    output: Channel<'a>,
}

#[derive(Deserialize)]
struct Channel<'a> {
    #[serde(borrow)]
    format: Format<'a>,
}

#[derive(Deserialize)]
struct Format<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    rate: u32,
}

#[derive(Deserialize)]
struct ItemAdded<'a> {
    turn: u64,
    response_id: &'a str,
    output_index: u8,
    #[serde(borrow)]
    item: Item<'a>,
}

#[derive(Deserialize)]
struct Item<'a> {
    id: &'a str,
    #[serde(rename = "type")]
    kind: &'a str,
    role: Option<&'a str>,
    call_id: Option<&'a str>,
    name: Option<&'a str>,
}

struct FunctionItem {
    id: String,
    name: String,
    index: u8,
}

#[derive(Deserialize)]
struct FunctionArguments<'a> {
    turn: u64,
    response_id: &'a str,
    output_index: u8,
    item_id: &'a str,
    call_id: &'a str,
    name: &'a str,
    arguments: String,
}

#[derive(Deserialize)]
struct CancelledTools<'a> {
    turn: u64,
    response_id: &'a str,
    #[serde(borrow)]
    call_ids: Vec<&'a str>,
    #[serde(default)]
    reason: Option<&'a str>,
}

#[derive(Deserialize)]
struct AudioDelta<'a> {
    turn: u64,
    response_id: &'a str,
    item_id: &'a str,
    output_index: u8,
    content_index: u8,
    rate: u32,
    sample_start: u64,
    sample_end: u64,
    delta: &'a str,
}

impl AudioDelta<'_> {
    fn stream(&self) -> MediaStream<'_> {
        MediaStream {
            turn: self.turn,
            response_id: self.response_id,
            item_id: self.item_id,
            output_index: self.output_index,
            content_index: self.content_index,
        }
    }
}

#[derive(Deserialize)]
struct MediaStream<'a> {
    turn: u64,
    response_id: &'a str,
    item_id: &'a str,
    output_index: u8,
    content_index: u8,
}

#[derive(Deserialize)]
struct StopRequested<'a> {
    turn: u64,
    response_id: &'a str,
    emitted_samples: u64,
    played_samples: u64,
}

#[derive(Deserialize)]
struct Decision<'a> {
    action: &'a str,
    #[serde(default)]
    frame: u64,
    #[serde(default)]
    playback: bool,
    #[serde(default)]
    waiting: bool,
}

#[derive(Deserialize)]
struct SpeechStarted {
    /// 0 if the server no longer knows it.
    #[serde(default)]
    audio_start_ms: u64,
}

#[derive(Deserialize)]
struct ResponseDone<'a> {
    turn: u64,
    #[serde(borrow)]
    response: Response<'a>,
}

#[derive(Deserialize)]
struct Response<'a> {
    id: &'a str,
    status: &'a str,
}

#[cfg(test)]
pub(super) mod tests;
