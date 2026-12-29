use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::debug_log::{Boundary, Decision, Mode};
use super::{announcement::Announcement, starting_map::StartingMap, tools::ToolResult};

pub(super) const FRAME_BYTES: usize = 16 * 1024;
pub(super) const BLOCK_SAMPLES: usize = 960;
pub(super) const BLOCK_BYTES: usize = 2 * BLOCK_SAMPLES;

#[derive(Debug, Clone, Copy)]
pub(super) struct Protocol;

#[derive(Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
enum ClientBody {
    #[serde(rename = "input_audio_buffer.append")]
    Input {
        start: u64,
        audio: String,
        at: Option<u64>,
    },
    // Build reports a conservative render prefix for the explicit local cut.
    #[serde(rename = "playback.cut_ack")]
    CutAck { turn: u64, samples: u64 },
    #[serde(rename = "build.input_gate")]
    InputGate { open: bool, at: Option<u64> },
    // What the page's clock shows. Every `at` is a time on that clock, in ms.
    #[serde(rename = "build.clock")]
    Clock { id: u64, at: u64 },
    #[serde(rename = "build.hold")]
    Hold {
        held: bool,
        turn: u64,
        samples: u64,
        generation: u64,
    },
    #[serde(rename = "playback.interrupt")]
    Interrupt { turn: u64, samples: u64 },
    // The Voice Opening has a separate application-level liveness lease.
    #[serde(rename = "heartbeat")]
    Heartbeat {},
    #[serde(rename = "conversation.item.create")]
    Item { item: ClientItem },
    #[serde(rename = "build.context")]
    StartingMap(StartingMap),
    // The page takes the notices: `build.speech_ignored`, `build.speech_resumed`
    // and `build.results_too_long`.
    #[serde(rename = "build.notices")]
    Notices {},
    #[serde(rename = "build.answer")]
    Answer { id: u64 },
    // The app stops the turn a call belongs to, instead of answering the call.
    #[serde(rename = "build.end_turn")]
    EndTurn { call_id: String },
    // Every call that waits for the user on the screen, each time that changes.
    #[serde(rename = "build.approvals")]
    Approvals { waiting: Vec<String> },
    #[serde(rename = "build.debug.client")]
    DebugClient { version: String, mode: Option<Mode> },
    #[serde(rename = "build.debug.permission")]
    DebugPermission { call_id: String, decision: Decision },
    #[serde(rename = "build.debug.stop")]
    DebugStop {},
    #[serde(rename = "build.debug.revoke")]
    DebugRevoke {},
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ClientItem {
    ToolResult(ToolResult),
    Announcement(Announcement),
}

impl ClientItem {
    fn validate(self) -> Result<ClientFrame, Protocol> {
        match self {
            Self::ToolResult(result) => result.validate().map(ClientFrame::ToolResult),
            Self::Announcement(line) => line.validate().map(ClientFrame::Announcement),
        }
    }
}

pub(super) enum ClientFrame {
    Input {
        start: u64,
        pcm: Vec<u8>,
        at: Option<u64>,
    },
    CutAck {
        turn: u64,
        samples: u64,
    },
    InputGate {
        open: bool,
        at: Option<u64>,
    },
    Clock {
        id: u64,
        at: u64,
    },
    Hold {
        held: bool,
        turn: u64,
        samples: u64,
        generation: u64,
    },
    Interrupt {
        turn: u64,
        samples: u64,
    },
    Heartbeat,
    ToolResult(ToolResult),
    Announcement(Announcement),
    StartingMap(StartingMap),
    Notices,
    Answer {
        id: u64,
    },
    EndTurn(String),
    Approvals(Vec<String>),
    DebugClient {
        version: String,
        mode: Option<Mode>,
    },
    DebugPermission {
        call_id: String,
        decision: Decision,
    },
    DebugEnd(Boundary),
}

#[derive(Serialize)]
#[serde(tag = "kind")]
pub(super) enum ServerFrame<'a> {
    #[serde(rename = "session.created")]
    Ready,
    #[serde(rename = "session.created")]
    BuildReady { features: Vec<&'static str> },
    #[serde(rename = "build.turn")]
    BuildTurn {
        turn: u64,
        input_at: Option<u64>,
        input_closed: bool,
        continues: bool,
    },
    #[serde(rename = "build.input_loss")]
    BuildInputLoss { at: Option<u64> },
    #[serde(rename = "response.output_audio.delta")]
    Output {
        block: u64,
        turn: u64,
        start: u64,
        delta: &'a str,
    },
    #[serde(rename = "output_audio_buffer.cleared")]
    Cut { turn: u64 },
    #[serde(rename = "response.function_call_arguments.done")]
    ToolCall {
        response_id: &'a str,
        call_id: &'a str,
        name: &'a str,
        arguments: &'a Map<String, Value>,
        remaining_ms: u64,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        unprompted: bool,
        /// Some of what the user said for it may be missing.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        incomplete: bool,
    },
    /// Sound of the user's was lost that may have been part of a request.
    #[serde(rename = "build.speech_missed")]
    SpeechMissed,
    #[serde(rename = "build.call_retired")]
    ToolRetired {
        call_id: &'a str,
        reason: &'static str,
    },
    /// The results of a turn did not fit the model together, so nothing answers it.
    #[serde(rename = "build.results_too_long")]
    ResultsTooLong,
    #[serde(rename = "build.resumed")]
    Resumed { generation: u64, turn: u64 },
    #[serde(rename = "build.speech_ignored")]
    SpeechIgnored { id: u64, spoken: bool },
    #[serde(rename = "build.speech_resumed")]
    SpeechResumed,
    /// Asks the page for its time.
    #[serde(rename = "build.clock")]
    Clock { id: u64 },
    #[serde(rename = "heartbeat")]
    Heartbeat,
    #[serde(rename = "error")]
    Error { code: &'static str },
}

#[derive(Serialize)]
struct Packet<'a> {
    v: u8,
    stream: &'a str,
    seq: u64,
    #[serde(flatten)]
    frame: ServerFrame<'a>,
}

pub(super) struct Wire {
    stream: String,
    incoming: u64,
    outgoing: u64,
}

impl Wire {
    pub(super) fn new(stream: Uuid) -> Self {
        Self {
            stream: stream.to_string(),
            incoming: 0,
            outgoing: 0,
        }
    }

    pub(super) fn receive(&mut self, bytes: &[u8]) -> Result<ClientFrame, Protocol> {
        if bytes.len() > FRAME_BYTES {
            return Err(Protocol);
        }
        let mut object: Map<String, Value> = serde_json::from_slice(bytes).map_err(|_| Protocol)?;
        self.check_header(&mut object)?;
        let body = serde_json::from_value(Value::Object(object)).map_err(|_| Protocol)?;
        let frame = match body {
            ClientBody::Input { start, audio, at } => ClientFrame::Input {
                start,
                pcm: decode(&audio)?,
                at,
            },
            ClientBody::CutAck { turn, samples } => ClientFrame::CutAck { turn, samples },
            ClientBody::InputGate { open, at } => ClientFrame::InputGate { open, at },
            ClientBody::Clock { id, at } => ClientFrame::Clock { id, at },
            ClientBody::Hold {
                held,
                turn,
                samples,
                generation,
            } => ClientFrame::Hold {
                held,
                turn,
                samples,
                generation,
            },
            ClientBody::Interrupt { turn, samples } => ClientFrame::Interrupt { turn, samples },
            ClientBody::Heartbeat {} => ClientFrame::Heartbeat,
            ClientBody::Item { item } => item.validate()?,
            ClientBody::StartingMap(map) => ClientFrame::StartingMap(map.validate()?),
            ClientBody::Notices {} => ClientFrame::Notices,
            ClientBody::Answer { id } => ClientFrame::Answer { id },
            ClientBody::EndTurn { call_id } if super::tools::call_id(&call_id) => {
                ClientFrame::EndTurn(call_id)
            }
            ClientBody::Approvals { waiting } if super::tools::open_calls(&waiting) => {
                ClientFrame::Approvals(waiting)
            }
            ClientBody::EndTurn { .. } | ClientBody::Approvals { .. } => return Err(Protocol),
            ClientBody::DebugClient { version, mode } if version.len() <= 64 => {
                ClientFrame::DebugClient { version, mode }
            }
            ClientBody::DebugPermission { call_id, decision }
                if super::tools::call_id(&call_id) =>
            {
                ClientFrame::DebugPermission { call_id, decision }
            }
            ClientBody::DebugClient { .. } | ClientBody::DebugPermission { .. } => {
                return Err(Protocol)
            }
            ClientBody::DebugStop {} => ClientFrame::DebugEnd(Boundary::Stopped),
            ClientBody::DebugRevoke {} => ClientFrame::DebugEnd(Boundary::Revoked),
        };
        self.incoming = self.incoming.checked_add(1).ok_or(Protocol)?;
        Ok(frame)
    }

    fn check_header(&self, object: &mut Map<String, Value>) -> Result<(), Protocol> {
        let version = object.remove("v").ok_or(Protocol)?;
        let sequence = object.remove("seq").ok_or(Protocol)?;
        let stream = object.remove("stream").ok_or(Protocol)?;
        if version.as_u64() != Some(1)
            || sequence.as_u64() != Some(self.incoming)
            || stream.as_str() != Some(self.stream.as_str())
        {
            return Err(Protocol);
        }
        Ok(())
    }

    pub(super) fn serialize(&self, frame: ServerFrame<'_>) -> Result<Vec<u8>, Protocol> {
        let bytes = serde_json::to_vec(&Packet {
            v: 1,
            stream: &self.stream,
            seq: self.outgoing,
            frame,
        })
        .map_err(|_| Protocol)?;
        if bytes.len() > FRAME_BYTES {
            return Err(Protocol);
        }
        Ok(bytes)
    }

    pub(super) fn sent(&mut self) -> Result<(), Protocol> {
        self.outgoing = self.outgoing.checked_add(1).ok_or(Protocol)?;
        Ok(())
    }
}

fn decode(pcm: &str) -> Result<Vec<u8>, Protocol> {
    if pcm.len() != BLOCK_BYTES.div_ceil(3) * 4 {
        return Err(Protocol);
    }
    let bytes = STANDARD.decode(pcm).map_err(|_| Protocol)?;
    if bytes.len() != BLOCK_BYTES {
        return Err(Protocol);
    }
    Ok(bytes)
}
