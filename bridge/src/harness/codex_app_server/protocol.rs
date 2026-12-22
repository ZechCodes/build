use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::harness::TurnContext;

pub type RequestId = u64;

/// The `clientInfo.name` this bridge sends in `initialize` and requires back in `userAgent`.
pub const CLIENT_NAME: &str = "build_bridge";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PendingOperation {
    Initialize,
    StartThread {
        cwd: String,
        model: Option<String>,
    },
    ResumeThread {
        thread_id: String,
        cwd: String,
        model: Option<String>,
    },
    StartTurn {
        thread_id: String,
        input: String,
        audio: Vec<PathBuf>,
        model: Option<String>,
        effort: Option<String>,
    },
    SteerTurn {
        thread_id: String,
        turn_id: String,
        input: String,
        audio: Vec<PathBuf>,
    },
    InterruptTurn {
        thread_id: String,
        turn_id: String,
    },
    ReadThread {
        thread_id: String,
    },
    /// `/compact`: Codex summarizes the thread in a turn of its own, which is
    /// announced and completed like any other.
    CompactThread {
        thread_id: String,
    },
    ReadGoal {
        thread_id: String,
        generation: u64,
        revision: u64,
        attempt: u8,
    },
}

impl PendingOperation {
    pub fn method(&self) -> &'static str {
        match self {
            PendingOperation::Initialize => "initialize",
            PendingOperation::StartThread { .. } => "thread/start",
            PendingOperation::ResumeThread { .. } => "thread/resume",
            PendingOperation::StartTurn { .. } => "turn/start",
            PendingOperation::SteerTurn { .. } => "turn/steer",
            PendingOperation::InterruptTurn { .. } => "turn/interrupt",
            PendingOperation::ReadThread { .. } => "thread/read",
            PendingOperation::ReadGoal { .. } => "thread/goal/get",
            PendingOperation::CompactThread { .. } => "thread/compact/start",
        }
    }

    #[cfg(test)]
    pub fn serialize_request(
        &self,
        id: RequestId,
        writer: &mut dyn Write,
    ) -> Result<(), serde_json::Error> {
        self.serialize_request_with_config(id, writer, None)
    }

    pub fn serialize_request_with_config(
        &self,
        id: RequestId,
        writer: &mut dyn Write,
        thread_config: Option<&Value>,
    ) -> Result<(), serde_json::Error> {
        match self {
            PendingOperation::Initialize => serialize_request(
                writer,
                id,
                self.method(),
                &InitializeParams {
                    client_info: ClientInfo {
                        name: CLIENT_NAME,
                        title: "Build",
                        version: env!("CARGO_PKG_VERSION"),
                    },
                    capabilities: EmptyObject {},
                },
            ),
            PendingOperation::StartThread { cwd, model } => serialize_request(
                writer,
                id,
                self.method(),
                &ThreadStartParams {
                    config: thread_config,
                    cwd,
                    model: model.as_deref(),
                    approval_policy: "never",
                    sandbox: "danger-full-access",
                },
            ),
            PendingOperation::ResumeThread {
                thread_id,
                cwd,
                model,
            } => serialize_request(
                writer,
                id,
                self.method(),
                &ThreadResumeParams {
                    config: thread_config,
                    thread_id,
                    cwd,
                    model: model.as_deref(),
                    approval_policy: "never",
                    sandbox: "danger-full-access",
                    exclude_turns: true,
                },
            ),
            PendingOperation::StartTurn {
                thread_id,
                input,
                audio,
                model,
                effort,
            } => serialize_request(
                writer,
                id,
                self.method(),
                &TurnStartParams {
                    thread_id,
                    input: user_input(input, audio),
                    model: model.as_deref(),
                    effort: effort.as_deref(),
                },
            ),
            PendingOperation::SteerTurn {
                thread_id,
                turn_id,
                input,
                audio,
            } => serialize_request(
                writer,
                id,
                self.method(),
                &TurnSteerParams {
                    thread_id,
                    expected_turn_id: turn_id,
                    input: user_input(input, audio),
                },
            ),
            PendingOperation::InterruptTurn { thread_id, turn_id } => serialize_request(
                writer,
                id,
                self.method(),
                &TurnInterruptParams { thread_id, turn_id },
            ),
            PendingOperation::ReadThread { thread_id } => serialize_request(
                writer,
                id,
                self.method(),
                &ThreadReadParams {
                    thread_id,
                    include_turns: false,
                },
            ),
            PendingOperation::ReadGoal { thread_id, .. } => serialize_request(
                writer,
                id,
                self.method(),
                &ThreadGoalGetParams { thread_id },
            ),
            PendingOperation::CompactThread { thread_id } => serialize_request(
                writer,
                id,
                self.method(),
                &ThreadCompactStartParams { thread_id },
            ),
        }
    }

    pub fn decode_result(&self, value: &Value) -> Result<OperationResult, String> {
        match self {
            PendingOperation::Initialize => decode(value).map(OperationResult::Initialize),
            PendingOperation::StartThread { .. } | PendingOperation::ResumeThread { .. } => {
                decode(value).map(OperationResult::ThreadOpened)
            }
            PendingOperation::StartTurn { .. } => decode(value).map(OperationResult::TurnStarted),
            PendingOperation::SteerTurn { .. } => decode(value).map(OperationResult::TurnSteered),
            PendingOperation::InterruptTurn { .. } => {
                if value.is_object() {
                    Ok(OperationResult::TurnInterrupted)
                } else {
                    Err("turn/interrupt response has the wrong body".to_string())
                }
            }
            PendingOperation::ReadThread { .. } => decode(value).map(OperationResult::ThreadRead),
            PendingOperation::ReadGoal { .. } => decode(value).map(OperationResult::GoalRead),
            PendingOperation::CompactThread { .. } => {
                if value.is_object() {
                    Ok(OperationResult::CompactionStarted)
                } else {
                    Err("thread/compact/start response has the wrong body".to_string())
                }
            }
        }
        .map_err(|error| format!("{} response has the wrong body: {error}", self.method()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OperationResult {
    Initialize(InitializeResult),
    ThreadOpened(ThreadOpenResult),
    TurnStarted(TurnStartResult),
    TurnSteered(TurnSteerResult),
    TurnInterrupted,
    ThreadRead(ThreadReadResult),
    GoalRead(ThreadGoalGetResult),
    CompactionStarted,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ThreadGoalGetResult {
    // Intentionally lacks `default`: the provider schema permits omission, but an
    // omitted field supplies no evidence. Only an explicit null confirms no goal.
    #[serde(deserialize_with = "deserialize_nullable_goal")]
    pub goal: Option<ThreadGoal>,
}

fn deserialize_nullable_goal<'de, D>(deserializer: D) -> Result<Option<ThreadGoal>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<ThreadGoal>::deserialize(deserializer)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadGoal {
    pub thread_id: String,
    pub objective: String,
    pub status: String,
    pub token_budget: Option<u64>,
    pub tokens_used: u64,
    pub time_used_seconds: u64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadReadResult {
    pub thread: ThreadSummary,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadGoalGetParams<'a> {
    thread_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadCompactStartParams<'a> {
    thread_id: &'a str,
}

/// `thread/tokenUsage/updated`, down to the two readings Build keeps.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenUsageUpdated {
    token_usage: ThreadTokenUsage,
}

#[derive(Deserialize)]
struct ThreadTokenUsage {
    last: TokenUsageBreakdown,
    total: TokenUsageBreakdown,
}

/// One request's tokens, or a thread's sum of them. Codex counts cached input
/// inside `inputTokens`, so it alone is what a request held in context.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenUsageBreakdown {
    input_tokens: u64,
    cached_input_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub id: String,
    pub parent_thread_id: Option<String>,
    pub preview: Option<String>,
    pub agent_role: Option<String>,
    pub agent_nickname: Option<String>,
    pub name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_nullable")]
    pub model: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_present_nullable")]
    pub reasoning_effort: Option<Option<String>>,
}

fn deserialize_present_nullable<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    pub user_agent: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadOpenResult {
    pub thread: ThreadIdentity,
    pub model: String,
    pub reasoning_effort: Option<String>,
    pub cwd: String,
    pub approval_policy: String,
    pub sandbox: SandboxResult,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ThreadIdentity {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SandboxResult {
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TurnStartResult {
    pub turn: TurnIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TurnIdentity {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSteerResult {
    pub turn_id: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcError {
    #[cfg(test)]
    pub fn new(code: i64, message: impl Into<String>) -> RpcError {
        RpcError {
            code,
            message: message.into(),
            data: None,
        }
    }

    #[cfg(test)]
    pub fn with_data(code: i64, message: impl Into<String>, data: Value) -> RpcError {
        RpcError {
            code,
            message: message.into(),
            data: Some(data),
        }
    }

    pub fn from_value(value: &Value) -> Result<RpcError, String> {
        let code = value["code"]
            .as_i64()
            .ok_or_else(|| "JSON-RPC error is missing integer code".to_string())?;
        let message = value["message"]
            .as_str()
            .ok_or_else(|| "JSON-RPC error is missing message".to_string())?;
        Ok(RpcError {
            code,
            message: message.to_string(),
            data: value.get("data").cloned(),
        })
    }

    pub fn is_no_active_turn(&self) -> bool {
        self.code == -32600
            && matches!(
                self.message.to_ascii_lowercase().as_str(),
                "no active turn" | "no active turn to steer" | "no active turn to interrupt"
            )
    }

    pub fn is_active_turn_not_steerable(&self) -> bool {
        self.data
            .as_ref()
            .and_then(|data| data.pointer("/codexErrorInfo/activeTurnNotSteerable"))
            .is_some_and(Value::is_object)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ConnectionEvent {
    Response {
        operation: PendingOperation,
        result: Box<Result<OperationResult, RpcError>>,
    },
    Notification(InboundNotification),
    Request(InboundServerRequest),
}

#[derive(Debug, Clone, PartialEq)]
pub struct InboundNotification {
    pub method: String,
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct InboundServerRequest {
    pub id: Value,
    pub method: String,
    pub params: Value,
}

/// Metadata emitted for a thread independently of its turn/item lifecycle.
///
/// Child-thread notifications are normally isolated from the parent session. This
/// narrow projection lets the sub-agent surface observe descriptive/configuration
/// fields without treating child traffic as parent activity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThreadMetadataNotification {
    Started {
        thread_id: String,
        parent_thread_id: Option<String>,
        preview: Option<String>,
        label: Option<String>,
        model: Option<String>,
        reasoning_effort: Option<String>,
    },
    SettingsUpdated {
        thread_id: String,
        model: Option<String>,
        /// `Some(None)` is an authoritative explicit null; `None` is absent.
        reasoning_effort: Option<Option<String>>,
    },
}

impl ThreadMetadataNotification {
    pub fn decode(method: &str, params: &Value) -> Result<Option<Self>, String> {
        match method {
            "thread/started" => Ok(Some(ThreadMetadataNotification::Started {
                thread_id: required_string(
                    params,
                    THREAD_STARTED_ID_POINTER,
                    "thread/started thread id",
                )?,
                parent_thread_id: optional_string(params, THREAD_STARTED_PARENT_POINTER),
                preview: optional_string(params, "/thread/preview"),
                label: optional_string(params, "/thread/agentRole")
                    .or_else(|| optional_string(params, "/thread/agentNickname"))
                    .or_else(|| optional_string(params, "/thread/name")),
                model: optional_string(params, "/thread/model"),
                reasoning_effort: optional_string(params, "/thread/reasoningEffort"),
            })),
            "thread/settings/updated" => Ok(Some(ThreadMetadataNotification::SettingsUpdated {
                thread_id: required_string(
                    params,
                    THREAD_ID_POINTER,
                    "thread/settings/updated thread id",
                )?,
                model: optional_string(params, "/threadSettings/model"),
                reasoning_effort: optional_nullable_string(params, "/threadSettings/effort"),
            })),
            _ => Ok(None),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnCompletion {
    pub turn_id: String,
    pub status: String,
    pub error: Option<String>,
    pub details: Option<NotificationError>,
}

impl TurnCompletion {
    #[cfg(test)]
    pub fn new(turn_id: String, error: Option<String>) -> TurnCompletion {
        let status = if error.is_some() {
            "failed".to_string()
        } else {
            "completed".to_string()
        };
        TurnCompletion::observed(turn_id, status, error)
    }

    pub fn observed(turn_id: String, status: String, error: Option<String>) -> TurnCompletion {
        TurnCompletion {
            turn_id,
            status: normalize_text(&status).to_ascii_lowercase(),
            error: error
                .map(|message| normalize_text(&message))
                .filter(|message| !message.is_empty()),
            details: None,
        }
    }

    fn from_params(params: &Value) -> Result<TurnCompletion, String> {
        let turn_id = required_string(params, "/turn/id", "turn/completed turn id")?;
        let status = required_string(params, "/turn/status", "turn/completed status")?;
        let mut details = params
            .pointer("/turn/error")
            .filter(|value| !value.is_null())
            .map(decode::<NotificationError>)
            .transpose()?;
        if let Some(details) = &mut details {
            details.message = normalize_text(&details.message);
        }
        let error = details.as_ref().map(|error| error.message.clone());
        let mut completion = TurnCompletion::observed(turn_id, status, error);
        completion.details = details;
        Ok(completion)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemLifecycle {
    Started,
    Completed,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ItemNotification {
    pub lifecycle: ItemLifecycle,
    pub thread_id: String,
    pub turn_id: String,
    pub item: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorNotification {
    pub thread_id: String,
    pub turn_id: String,
    pub error: NotificationError,
    pub will_retry: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationError {
    pub message: String,
    pub codex_error_info: Option<Value>,
    pub additional_details: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ServerNotification {
    ThreadStarted {
        thread_id: String,
        parent_thread_id: Option<String>,
    },
    TurnStarted {
        thread_id: String,
        turn_id: String,
    },
    TurnCompleted {
        thread_id: String,
        completion: TurnCompletion,
    },
    Item(ItemNotification),
    Error(ErrorNotification),
    /// What the thread's newest request held in context, and every cache read
    /// the thread has made.
    TokenUsage(TurnContext),
    /// The thread's context was just compacted.
    ContextCompacted,
    Delta,
    Unknown,
}

impl ServerNotification {
    pub fn decode(method: &str, params: Value) -> Result<ServerNotification, String> {
        tag_for(NOTIFICATION_METHODS, method).map_or(Ok(ServerNotification::Unknown), |row| {
            (row.decode)(method, params)
        })
    }
}

fn thread_started_notification(_method: &str, params: Value) -> Result<ServerNotification, String> {
    Ok(ServerNotification::ThreadStarted {
        thread_id: required_string(
            &params,
            THREAD_STARTED_ID_POINTER,
            "thread/started thread id",
        )?,
        parent_thread_id: params
            .pointer(THREAD_STARTED_PARENT_POINTER)
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

fn turn_started_notification(_method: &str, params: Value) -> Result<ServerNotification, String> {
    Ok(ServerNotification::TurnStarted {
        thread_id: required_string(&params, THREAD_ID_POINTER, "turn/started thread id")?,
        turn_id: required_string(&params, "/turn/id", "turn/started turn id")?,
    })
}

// What Codex says when it runs out of usage is not known yet (task #58): no
// limited Codex turn has been observed, so nothing here maps one to
// `usage_limit::UsageLimited`. When one is seen, recognise it here.
fn turn_completed_notification(_method: &str, params: Value) -> Result<ServerNotification, String> {
    Ok(ServerNotification::TurnCompleted {
        thread_id: required_string(&params, THREAD_ID_POINTER, "turn/completed thread id")?,
        completion: TurnCompletion::from_params(&params)?,
    })
}

fn item_started_notification(method: &str, params: Value) -> Result<ServerNotification, String> {
    item_notification(ItemLifecycle::Started, method, params)
}

fn item_completed_notification(method: &str, params: Value) -> Result<ServerNotification, String> {
    item_notification(ItemLifecycle::Completed, method, params)
}

fn error_notification(_method: &str, params: Value) -> Result<ServerNotification, String> {
    decode(&params).map(ServerNotification::Error)
}

fn token_usage_notification(_method: &str, params: Value) -> Result<ServerNotification, String> {
    let usage = decode::<TokenUsageUpdated>(&params)?.token_usage;
    Ok(ServerNotification::TokenUsage(TurnContext {
        context_tokens: usage.last.input_tokens,
        cache_read_tokens: usage.total.cached_input_tokens,
    }))
}

fn context_compacted_notification(
    _method: &str,
    _params: Value,
) -> Result<ServerNotification, String> {
    Ok(ServerNotification::ContextCompacted)
}

fn delta_notification(_method: &str, _params: Value) -> Result<ServerNotification, String> {
    Ok(ServerNotification::Delta)
}

fn item_notification(
    lifecycle: ItemLifecycle,
    method: &str,
    params: Value,
) -> Result<ServerNotification, String> {
    let item = params
        .get("item")
        .filter(|item| item.is_object())
        .cloned()
        .ok_or_else(|| format!("{method} item is missing"))?;
    Ok(ServerNotification::Item(ItemNotification {
        lifecycle,
        thread_id: required_string(&params, THREAD_ID_POINTER, "item thread id")?,
        turn_id: required_string(&params, "/turnId", "item turn id")?,
        item,
    }))
}

type NotificationDecoder = fn(&str, Value) -> Result<ServerNotification, String>;

const THREAD_ID_POINTER: &str = "/threadId";
const THREAD_STARTED_ID_POINTER: &str = "/thread/id";
const THREAD_STARTED_PARENT_POINTER: &str = "/thread/parentThreadId";

/// The field a notification is scoped by, before any of its params are decoded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NotificationRouting {
    ThreadId,
    ThreadStarted,
}

impl NotificationRouting {
    fn route(self, params: &Value, expected_parent: Option<&str>) -> ParentThreadRoute {
        match self {
            NotificationRouting::ThreadId => route_id(
                params.pointer(THREAD_ID_POINTER).and_then(Value::as_str),
                expected_parent,
            ),
            NotificationRouting::ThreadStarted => {
                if params
                    .pointer(THREAD_STARTED_PARENT_POINTER)
                    .is_some_and(|parent| !parent.is_null())
                {
                    return ParentThreadRoute::Child;
                }
                route_id(
                    params
                        .pointer(THREAD_STARTED_ID_POINTER)
                        .and_then(Value::as_str),
                    expected_parent,
                )
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct NotificationMethod {
    routing: NotificationRouting,
    decode: NotificationDecoder,
}

const fn thread_id_routed(decode: NotificationDecoder) -> NotificationMethod {
    NotificationMethod {
        routing: NotificationRouting::ThreadId,
        decode,
    }
}

const fn thread_start_routed(decode: NotificationDecoder) -> NotificationMethod {
    NotificationMethod {
        routing: NotificationRouting::ThreadStarted,
        decode,
    }
}

const NOTIFICATION_METHODS: &[(&str, NotificationMethod)] = &[
    (
        "thread/started",
        thread_start_routed(thread_started_notification),
    ),
    ("turn/started", thread_id_routed(turn_started_notification)),
    (
        "turn/completed",
        thread_id_routed(turn_completed_notification),
    ),
    ("item/started", thread_id_routed(item_started_notification)),
    (
        "item/completed",
        thread_id_routed(item_completed_notification),
    ),
    ("error", thread_id_routed(error_notification)),
    (
        "thread/tokenUsage/updated",
        thread_id_routed(token_usage_notification),
    ),
    (
        "thread/compacted",
        thread_id_routed(context_compacted_notification),
    ),
    (
        "item/agentMessage/delta",
        thread_id_routed(delta_notification),
    ),
    (
        "item/commandExecution/outputDelta",
        thread_id_routed(delta_notification),
    ),
    (
        "item/fileChange/outputDelta",
        thread_id_routed(delta_notification),
    ),
    (
        "item/reasoning/summaryTextDelta",
        thread_id_routed(delta_notification),
    ),
    (
        "item/reasoning/textDelta",
        thread_id_routed(delta_notification),
    ),
];

#[derive(Debug, Clone, Copy)]
struct ServerRequestMethod {
    routing_pointer: Option<&'static str>,
    build: fn(Value) -> ServerRequest,
}

const fn thread_scoped(build: fn(Value) -> ServerRequest) -> ServerRequestMethod {
    ServerRequestMethod {
        routing_pointer: Some(THREAD_ID_POINTER),
        build,
    }
}

const fn conversation_scoped(build: fn(Value) -> ServerRequest) -> ServerRequestMethod {
    ServerRequestMethod {
        routing_pointer: Some("/conversationId"),
        build,
    }
}

const fn unscoped(build: fn(Value) -> ServerRequest) -> ServerRequestMethod {
    ServerRequestMethod {
        routing_pointer: None,
        build,
    }
}

const SERVER_REQUEST_METHODS: &[(&str, ServerRequestMethod)] = &[
    (
        "item/commandExecution/requestApproval",
        thread_scoped(|id| ServerRequest::CommandApproval { id }),
    ),
    (
        "item/fileChange/requestApproval",
        thread_scoped(|id| ServerRequest::FileApproval { id }),
    ),
    (
        "execCommandApproval",
        conversation_scoped(|id| ServerRequest::LegacyCommandApproval { id }),
    ),
    (
        "applyPatchApproval",
        conversation_scoped(|id| ServerRequest::LegacyPatchApproval { id }),
    ),
    (
        "mcpServer/elicitation/request",
        thread_scoped(|id| ServerRequest::Elicitation { id }),
    ),
    (
        "item/tool/requestUserInput",
        thread_scoped(|id| ServerRequest::UserInput { id }),
    ),
    (
        "item/permissions/requestApproval",
        thread_scoped(|id| ServerRequest::Permissions { id }),
    ),
    (
        "item/tool/call",
        thread_scoped(|id| ServerRequest::DynamicTool { id }),
    ),
    (
        "account/chatgptAuthTokens/refresh",
        unscoped(|id| ServerRequest::RefreshAuth { id }),
    ),
    (
        "attestation/generate",
        unscoped(|id| ServerRequest::Attestation { id }),
    ),
    (
        "currentTime/read",
        thread_scoped(|id| ServerRequest::CurrentTime { id }),
    ),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParentThreadRoute {
    Parent,
    Child,
    Unscoped,
}

pub struct ParentThreadFilter;

impl ParentThreadFilter {
    pub fn notification(
        method: &str,
        params: &Value,
        expected_parent: Option<&str>,
    ) -> ParentThreadRoute {
        tag_for(NOTIFICATION_METHODS, method)
            .map_or(NotificationRouting::ThreadId, |row| row.routing)
            .route(params, expected_parent)
    }

    fn server_request(
        method: ServerRequestMethod,
        inbound: &InboundServerRequest,
        expected_parent: Option<&str>,
    ) -> Result<ParentThreadRoute, String> {
        let Some(pointer) = method.routing_pointer else {
            return Ok(ParentThreadRoute::Unscoped);
        };
        match inbound.params.pointer(pointer).and_then(Value::as_str) {
            Some(routing_id) => Ok(route_id(Some(routing_id), expected_parent)),
            None => Err(format!("{} routing id is missing", inbound.method)),
        }
    }
}

fn route_id(candidate: Option<&str>, expected_parent: Option<&str>) -> ParentThreadRoute {
    match (candidate, expected_parent) {
        (Some(candidate), Some(expected)) if candidate != expected => ParentThreadRoute::Child,
        (Some(_), _) => ParentThreadRoute::Parent,
        (None, _) => ParentThreadRoute::Unscoped,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ServerRequest {
    CommandApproval { id: Value },
    FileApproval { id: Value },
    LegacyCommandApproval { id: Value },
    LegacyPatchApproval { id: Value },
    Elicitation { id: Value },
    UserInput { id: Value },
    Permissions { id: Value },
    DynamicTool { id: Value },
    RefreshAuth { id: Value },
    Attestation { id: Value },
    CurrentTime { id: Value },
    Unknown { id: Value, method: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct RoutedServerRequest {
    pub request: ServerRequest,
    pub route: ParentThreadRoute,
}

impl RoutedServerRequest {
    pub fn decode(
        inbound: &InboundServerRequest,
        expected_parent: Option<&str>,
    ) -> Result<RoutedServerRequest, String> {
        let Some(method) = tag_for(SERVER_REQUEST_METHODS, &inbound.method) else {
            return Ok(RoutedServerRequest {
                request: ServerRequest::Unknown {
                    id: inbound.id.clone(),
                    method: inbound.method.clone(),
                },
                route: ParentThreadRoute::Unscoped,
            });
        };
        let route = ParentThreadFilter::server_request(method, inbound, expected_parent)?;
        Ok(RoutedServerRequest {
            request: (method.build)(inbound.id.clone()),
            route,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "method", content = "params")]
pub enum ClientNotification {
    #[serde(rename = "initialized")]
    Initialized,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ServerResponse {
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<ServerResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<RpcErrorBody>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct RpcErrorBody {
    code: i64,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
enum ServerResult {
    Approval(ApprovalResult),
    LegacyApproval(LegacyApprovalResult),
    Elicitation(ElicitationResult),
    CurrentTime(CurrentTimeResult),
    #[cfg(test)]
    Test(Value),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct ApprovalResult {
    decision: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct LegacyApprovalResult {
    decision: DeniedDecision,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct DeniedDecision {
    denied: DeniedReason,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct DeniedReason {
    rejection: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct ElicitationResult {
    action: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct CurrentTimeResult {
    current_time_at: i64,
}

const JSON_RPC_METHOD_NOT_FOUND: i64 = -32601;

impl ServerResponse {
    pub fn approval_declined(id: Value) -> ServerResponse {
        ServerResponse::success(
            id,
            ServerResult::Approval(ApprovalResult {
                decision: "decline",
            }),
        )
    }

    pub fn legacy_command_declined(id: Value) -> ServerResponse {
        ServerResponse::legacy_declined(id, "Build does not approve commands")
    }

    pub fn legacy_patch_declined(id: Value) -> ServerResponse {
        ServerResponse::legacy_declined(id, "Build does not approve file changes")
    }

    fn legacy_declined(id: Value, rejection: &'static str) -> ServerResponse {
        ServerResponse::success(
            id,
            ServerResult::LegacyApproval(LegacyApprovalResult {
                decision: DeniedDecision {
                    denied: DeniedReason { rejection },
                },
            }),
        )
    }

    pub fn elicitation_declined(id: Value) -> ServerResponse {
        ServerResponse::success(
            id,
            ServerResult::Elicitation(ElicitationResult { action: "decline" }),
        )
    }

    pub fn current_time(id: Value, current_unix_seconds: i64) -> ServerResponse {
        ServerResponse::success(
            id,
            ServerResult::CurrentTime(CurrentTimeResult {
                current_time_at: current_unix_seconds,
            }),
        )
    }

    fn success(id: Value, result: ServerResult) -> ServerResponse {
        ServerResponse {
            id,
            result: Some(result),
            error: None,
        }
    }

    #[cfg(test)]
    pub fn result(id: Value, result: Value) -> ServerResponse {
        ServerResponse::success(id, ServerResult::Test(result))
    }

    /// The JSON-RPC `-32601` reply Build sends for every server request it
    /// refuses to serve, whether the method is known but unsupported or unknown.
    pub fn method_not_found(id: Value, message: impl Into<String>) -> ServerResponse {
        ServerResponse {
            id,
            result: None,
            error: Some(RpcErrorBody {
                code: JSON_RPC_METHOD_NOT_FOUND,
                message: message.into(),
                data: None,
            }),
        }
    }

    #[cfg(test)]
    pub fn error_code(&self) -> Option<i64> {
        self.error.as_ref().map(|error| error.code)
    }

    #[cfg(test)]
    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).expect("a typed server response serializes")
    }
}

#[derive(Serialize)]
struct RpcRequest<'a, Params> {
    id: RequestId,
    method: &'a str,
    params: Params,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitializeParams<'a> {
    client_info: ClientInfo<'a>,
    capabilities: EmptyObject,
}

#[derive(Serialize)]
struct ClientInfo<'a> {
    name: &'a str,
    title: &'a str,
    version: &'a str,
}

#[derive(Serialize)]
struct EmptyObject {}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadStartParams<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    config: Option<&'a Value>,
    cwd: &'a str,
    model: Option<&'a str>,
    approval_policy: &'a str,
    sandbox: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadResumeParams<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    config: Option<&'a Value>,
    thread_id: &'a str,
    cwd: &'a str,
    model: Option<&'a str>,
    approval_policy: &'a str,
    sandbox: &'a str,
    exclude_turns: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnStartParams<'a> {
    thread_id: &'a str,
    input: Vec<UserInput<'a>>,
    model: Option<&'a str>,
    effort: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnSteerParams<'a> {
    thread_id: &'a str,
    expected_turn_id: &'a str,
    input: Vec<UserInput<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnInterruptParams<'a> {
    thread_id: &'a str,
    turn_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ThreadReadParams<'a> {
    thread_id: &'a str,
    include_turns: bool,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum UserInput<'a> {
    Text { text: &'a str },
    LocalAudio { path: &'a Path },
}

/// The text stays first and whole: Codex's echo of it is the turn's receipt.
fn user_input<'a>(text: &'a str, audio: &'a [PathBuf]) -> Vec<UserInput<'a>> {
    std::iter::once(UserInput::Text { text })
        .chain(audio.iter().map(|path| UserInput::LocalAudio { path }))
        .collect()
}

fn serialize_request<Params: Serialize>(
    writer: &mut dyn Write,
    id: RequestId,
    method: &str,
    params: Params,
) -> Result<(), serde_json::Error> {
    serde_json::to_writer(writer, &RpcRequest { id, method, params })
}

fn decode<ResultType: for<'de> Deserialize<'de>>(value: &Value) -> Result<ResultType, String> {
    serde_json::from_value(value.clone()).map_err(|error| error.to_string())
}

pub fn tag_for<Tag: Copy>(table: &[(&str, Tag)], name: &str) -> Option<Tag> {
    table
        .iter()
        .find_map(|(known, tag)| (*known == name).then_some(*tag))
}

fn required_string(value: &Value, pointer: &str, label: &str) -> Result<String, String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("{label} is missing"))
}

fn optional_string(value: &Value, pointer: &str) -> Option<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn optional_nullable_string(value: &Value, pointer: &str) -> Option<Option<String>> {
    value.pointer(pointer).and_then(|value| match value {
        Value::Null => Some(None),
        Value::String(value) => Some(Some(value.clone())),
        _ => None,
    })
}

fn normalize_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod thread_metadata_tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn decodes_only_whitelisted_thread_metadata_fields() {
        let started = ThreadMetadataNotification::decode(
            "thread/started",
            &json!({
                "thread": {
                    "id":"child", "parentThreadId":"parent", "preview":"Inspect parser",
                    "agentRole":"reviewer", "agentNickname":"nickname", "name":"name",
                    "model":"gpt-6-astra", "reasoningEffort":"high",
                    "turns":[{"items":[{"private":"not projected"}]}]
                }
            }),
        )
        .unwrap();
        assert_eq!(
            started,
            Some(ThreadMetadataNotification::Started {
                thread_id: "child".to_string(),
                parent_thread_id: Some("parent".to_string()),
                preview: Some("Inspect parser".to_string()),
                label: Some("reviewer".to_string()),
                model: Some("gpt-6-astra".to_string()),
                reasoning_effort: Some("high".to_string()),
            })
        );
        assert_eq!(
            ThreadMetadataNotification::decode("item/started", &json!({"threadId":"child"}))
                .unwrap(),
            None
        );
    }

    #[test]
    fn settings_distinguish_absent_and_explicit_null_effort() {
        let decode_effort = |settings: Value| {
            let Some(ThreadMetadataNotification::SettingsUpdated {
                reasoning_effort, ..
            }) = ThreadMetadataNotification::decode(
                "thread/settings/updated",
                &json!({"threadId":"child", "threadSettings":settings}),
            )
            .unwrap()
            else {
                panic!("settings metadata was not decoded");
            };
            reasoning_effort
        };
        assert_eq!(decode_effort(json!({"model":"gpt-5.6-sol"})), None);
        assert_eq!(
            decode_effort(json!({"model":"gpt-5.6-sol", "effort":null})),
            Some(None)
        );
        assert_eq!(
            decode_effort(json!({"model":"gpt-5.6-sol", "effort":"high"})),
            Some(Some("high".to_string()))
        );
    }

    #[test]
    fn malformed_whitelisted_metadata_is_rejected() {
        assert!(ThreadMetadataNotification::decode(
            "thread/started",
            &json!({"thread":{"parentThreadId":"parent"}})
        )
        .is_err());
        assert!(ThreadMetadataNotification::decode(
            "thread/settings/updated",
            &json!({"threadSettings":{"model":"gpt-5.6-sol"}})
        )
        .is_err());
    }

    #[test]
    fn thread_read_is_bounded_and_preserves_nullable_configuration() {
        let operation = PendingOperation::ReadThread {
            thread_id: "child".to_string(),
        };
        let mut bytes = Vec::new();
        operation.serialize_request(7, &mut bytes).unwrap();
        let request: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(request["method"], "thread/read");
        assert_eq!(
            request["params"],
            json!({"threadId":"child", "includeTurns":false})
        );

        let OperationResult::ThreadRead(result) = operation
            .decode_result(&json!({"thread": {
                "id":"child", "parentThreadId":"parent", "model":"gpt-5.6-sol",
                "reasoningEffort":null
            }}))
            .unwrap()
        else {
            panic!("wrong operation result");
        };
        assert_eq!(result.thread.model, Some(Some("gpt-5.6-sol".to_string())));
        assert_eq!(result.thread.reasoning_effort, Some(None));
    }
}
