//! Durable receipts for reviewer operations that cross a provider boundary.
//!
//! A receipt is committed with the transcript mutation it acknowledges.  Its
//! delivery intent is then claimed durably before any provider-facing write.
//! That ordering makes restart recovery conservative: queued work is safe to
//! replay, while a claim left behind by a dead process is explicitly uncertain.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::agent_message::{BuildTool, MessageKind, ReplyChannel, TurnAttachments};
use crate::models::{AgentProvider, ModelChoice};
use crate::templates::{
    fill, MESSAGE_AGENT_NAME, MESSAGE_DELIVERY_EMPTY_BODY, MESSAGE_DELIVERY_HANDED_TASK,
    MESSAGE_DELIVERY_NATIVE_PAYLOAD, MESSAGE_DELIVERY_PRIOR_CONTEXT,
    MESSAGE_DELIVERY_REPLY_CONTEXT, MESSAGE_DELIVERY_SCOPE_OPERATION,
    MESSAGE_DELIVERY_SCOPE_UNREAD, MESSAGE_DELIVERY_SCOPE_WEBHOOK, MESSAGE_DELIVERY_VIEWED_TASK,
    MESSAGE_DELIVERY_WORKSPACE,
};
use crate::thread::ThreadMessage;

pub const THREAD_POST_METHOD: &str = "thread.post";
pub const NATIVE_REVIEWER_MESSAGES_HEADING: &str = "Exact accepted messages:";
pub(crate) const DEPENDENCY_NOTICE_OPERATION_PREFIX: &str = "task-dependency-notice-";

/// The request an unnamed agent hears on its first turn, on its own lines.
pub(crate) fn agent_name_note(provider: AgentProvider) -> String {
    let set_name = tool_name(provider, BuildTool::SetName);
    format!(
        "\n{}\n",
        fill(MESSAGE_AGENT_NAME, &[("set_name", &set_name)])
    )
}

/// The first coding turn in an unnamed workspace asks for its label.
pub(crate) fn workspace_name_note(provider: AgentProvider) -> String {
    let tool = tool_name(provider, BuildTool::SetWorkspaceName);
    format!(
        "\n{}\n",
        fill(
            crate::templates::MESSAGE_WORKSPACE_NAME,
            &[("set_workspace_name", &tool)]
        )
    )
}

/// `tool` as a delivery's wording names it to `provider`'s model.
fn tool_name(provider: AgentProvider, tool: BuildTool) -> String {
    crate::harness::harness_for(provider).build_tool_name(tool)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OperationStatus {
    Queued,
    Claimed,
    Delivered,
    Uncertain,
}

impl OperationStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Claimed => "claimed",
            Self::Delivered => "delivered",
            Self::Uncertain => "uncertain",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeliveryIntent {
    pub root: PathBuf,
    pub owner_id: String,
    pub agent_id: String,
    pub model_choice: ModelChoice,
    pub choice_revision: u64,
    pub interrupt: bool,
    /// Immutable conversation slice this provider turn is allowed to consume.
    /// `None` only decodes short-lived pre-fence development receipts; recovery
    /// treats those as ambiguous instead of issuing an unrestricted read.
    #[serde(default)]
    pub payload: Option<OperationPayload>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationPayload {
    pub start_sequence: u64,
    pub end_sequence: u64,
    pub messages: Vec<ThreadMessage>,
    /// Bounded conversation context as it stood immediately before acceptance.
    pub prior_context: String,
    /// Whether this turn tells its reader how full each sending agent's
    /// context was (#68). Only the project agent's are: it is the one that
    /// decides who takes the next task. Decided where the recipient is known.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tells_sender_context: bool,
    /// Actual device channel, frozen with a secret-bearing accepted delivery.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_environment: Option<crate::thread::SecretEnvironment>,
}

impl OperationPayload {
    pub fn delivery_prompt(
        &self,
        operation_id: &str,
        cold: bool,
        provider: AgentProvider,
    ) -> String {
        let scope = if self.relays_a_webhook() {
            MESSAGE_DELIVERY_SCOPE_WEBHOOK
        } else {
            MESSAGE_DELIVERY_SCOPE_OPERATION
        };
        self.render_delivery_prompt(self.scoped(scope, operation_id), cold, provider)
    }

    /// Whether a webhook, not a person or an agent, sent every message here.
    fn relays_a_webhook(&self) -> bool {
        !self.messages.is_empty()
            && self
                .messages
                .iter()
                .all(|message| message.from_webhook.is_some())
    }

    pub fn legacy_delivery_prompt(&self, cold: bool, provider: AgentProvider) -> String {
        self.render_delivery_prompt(
            self.scoped(MESSAGE_DELIVERY_SCOPE_UNREAD, ""),
            cold,
            provider,
        )
    }

    /// `template` naming the sequences this payload covers, and the operation
    /// that carries them where it names one.
    fn scoped(&self, template: &str, operation_id: &str) -> String {
        fill(
            template,
            &[
                ("operation_id", operation_id),
                ("start", &self.start_sequence.to_string()),
                ("end", &self.end_sequence.to_string()),
            ],
        )
    }

    fn render_delivery_prompt(&self, scope: String, cold: bool, provider: AgentProvider) -> String {
        if let Some(command) = self.unadorned_command(provider) {
            return command.to_string();
        }
        let messages = serde_json::to_string_pretty(&self.messages)
            .expect("operation messages always serialize");
        let context = if cold && !self.prior_context.is_empty() {
            format!(
                "\n{}\n",
                fill(
                    MESSAGE_DELIVERY_PRIOR_CONTEXT,
                    &[("context", &self.prior_context)]
                )
            )
        } else {
            String::new()
        };
        // Keep the reviewer's words first. Provider slash commands are parsed
        // only when the slash is the first token; putting Build's delivery
        // envelope ahead of it turns commands such as `/goal ...` into prose.
        let sender_context = self.sender_context_note();
        let workspace = self.workspace_note();
        let task = self.task_note(provider);
        let looking = self.viewing_task_note(provider);
        let secrets = self.secret_note(provider);
        let reply_context = self.reply_context_note();
        let user_prompt = self
            .messages
            .first()
            .map(|message| message.body.trim())
            .filter(|body| !body.is_empty())
            .unwrap_or(MESSAGE_DELIVERY_EMPTY_BODY);
        let prompt = format!("{user_prompt}\n\n{scope}{context}{sender_context}{workspace}{task}{looking}{secrets}\n{MESSAGE_DELIVERY_NATIVE_PAYLOAD}{reply_context}\n{NATIVE_REVIEWER_MESSAGES_HEADING}\n{messages}");
        if cold {
            crate::orchestrator::conversation_prompt(&prompt)
        } else {
            prompt
        }
    }

    fn reply_context_note(&self) -> String {
        if self
            .messages
            .iter()
            .any(|message| message.reply_to.is_some())
        {
            format!("\n{MESSAGE_DELIVERY_REPLY_CONTEXT}")
        } else {
            String::new()
        }
    }

    /// One line per sending agent saying how full its context was when it
    /// wrote — "Rail scroll is at 190k of 200k (95%, compacts at 200k)." — for the project agent,
    /// which is choosing who takes the next task. Empty for every other
    /// reader, for a notice Build wrote, and for a sender with no reading.
    fn sender_context_note(&self) -> String {
        if !self.tells_sender_context {
            return String::new();
        }
        let mut lines: Vec<String> = self
            .messages
            .iter()
            .filter(|message| !message.from_build)
            .filter_map(|message| message.from_agent.as_deref())
            .filter_map(|sender| {
                let author = sender
                    .name
                    .clone()
                    .unwrap_or_else(|| format!("Agent `{}`", sender.id));
                sender
                    .context
                    .as_ref()
                    .map(|reading| reading.sentence(&author))
            })
            .collect();
        lines.dedup();
        lines.iter().map(|line| format!("\n{line}\n")).collect()
    }

    fn secret_note(&self, provider: AgentProvider) -> String {
        let Some(environment) = self.secret_environment else {
            return String::new();
        };
        let attachment = crate::agent_message::Attachment::Secrets {
            environment,
            descriptors: self
                .messages
                .iter()
                .flat_map(|message| message.secrets.iter())
                .cloned()
                .collect(),
        };
        let harness = crate::harness::harness_for(provider);
        attachment.text(harness).map_or_else(String::new, |text| {
            format!("\n{}\n", harness.wrap_attachment(&text))
        })
    }

    /// What to do about the task this turn was handed, when being HANDED one
    /// is what sent it. Empty for every other message.
    ///
    /// Tracking and dependency notices carry a task envelope for the link.
    /// Only a hand-off needs the instructions to start work and report on it.
    ///
    /// The body already says who assigned what — it is the notice — so this
    /// does not say it again. What it adds is the id, which the notice has no
    /// room for and `get_task` needs, and the two tools that keep the task
    /// honest about where the work got to. The payload is JSON inside a prompt
    /// written in the user's voice, and the sentence around it is what an agent
    /// actually acts on.
    fn task_note(&self, provider: AgentProvider) -> String {
        self.handed_task().map_or_else(String::new, |task| {
            let note = fill(
                MESSAGE_DELIVERY_HANDED_TASK,
                &[
                    ("task_id", &task.task_id),
                    ("get_task", &tool_name(provider, BuildTool::GetTask)),
                    ("comment_task", &tool_name(provider, BuildTool::CommentTask)),
                    ("move_task", &tool_name(provider, BuildTool::MoveTask)),
                ],
            );
            format!("\n{note}\n")
        })
    }

    /// One line naming the workspace the user was standing in, when the message
    /// says which. Empty for everything sent from nowhere in particular.
    ///
    /// The workspace rides the message's viewing context, but that context is
    /// JSON inside a prompt written in the user's voice — and the project's
    /// agent is reachable from every workspace in the project, so "this
    /// workspace" is a question the envelope has to answer in prose.
    fn workspace_note(&self) -> String {
        self.messages
            .iter()
            .filter_map(|message| message.viewing_context.as_deref())
            .find_map(crate::thread::ViewingContext::workspace)
            .map_or_else(String::new, |(workspace_id, name)| {
                let note = fill(
                    MESSAGE_DELIVERY_WORKSPACE,
                    &[("name", name), ("workspace_id", workspace_id)],
                );
                format!("\n{note}\n")
            })
    }

    /// One line naming the task the user was LOOKING at, when the message
    /// says which. Empty for everything sent from anywhere else.
    ///
    /// Not the same sentence as [`Self::task_note`], and deliberately not:
    /// that one hands the agent work and names the two tools that keep the
    /// task honest about it. This one answers "this task" for a user who is
    /// standing on the board and asking about what is on screen — the agent
    /// has not been given the task, only pointed at it.
    ///
    /// It carries no body, because the item does not: a task moves on after
    /// the message is sent, so the agent is told to go and read it rather than
    /// handed a copy that reads as current and is not.
    fn viewing_task_note(&self, provider: AgentProvider) -> String {
        self.viewed_task()
            .map_or_else(String::new, |(number, title, task_id)| {
                let note = fill(
                    MESSAGE_DELIVERY_VIEWED_TASK,
                    &[
                        ("number", &number.to_string()),
                        ("title", title),
                        ("task_id", task_id),
                        ("get_task", &tool_name(provider, BuildTool::GetTask)),
                    ],
                );
                format!("\n{note}\n")
            })
    }

    /// Where each of these messages is answered, and the other Build tools
    /// the envelope tells the agent to use: what the delivery attaches.
    ///
    /// The user's words are answered in the thread, another agent's to that
    /// agent, and a task the user handed over or commented on on the task — a
    /// tracking notice about a comment included. Build's other notices ask
    /// for no answer.
    pub fn turn_attachments(&self) -> TurnAttachments {
        let mut asks = TurnAttachments::default();
        for message in &self.messages {
            let reply = reply_channel(message);
            let reads_comment = message.from_build && reply.is_some();
            asks.merge(TurnAttachments {
                replies: reply.into_iter().collect(),
                tools: if reads_comment {
                    vec![BuildTool::ReadComment]
                } else {
                    Vec::new()
                },
                recordings: recordings(message),
                must_be_heard: crate::voice_message::must_be_heard(message),
            });
        }
        let mut tools = Vec::new();
        if self.handed_task().is_some() {
            tools.extend([
                BuildTool::GetTask,
                BuildTool::CommentTask,
                BuildTool::MoveTask,
            ]);
        }
        if self.viewed_task().is_some() || self.messages.iter().any(is_dependency_notice) {
            tools.push(BuildTool::GetTask);
        }
        asks.merge(TurnAttachments {
            replies: Vec::new(),
            tools,
            ..Default::default()
        });
        asks
    }

    /// The task this turn hands over, when being handed one is what sent it:
    /// see [`Self::task_note`].
    fn handed_task(&self) -> Option<&crate::thread::TaskEnvelope> {
        self.messages
            .iter()
            .filter(|message| !message.from_build && !is_dependency_notice(message))
            .find_map(|message| message.from_task.as_deref())
    }

    /// The task the user was looking at, as `(number, title, task_id)`.
    fn viewed_task(&self) -> Option<(u64, &str, &str)> {
        self.messages
            .iter()
            .filter_map(|message| message.viewing_context.as_deref())
            .find_map(crate::thread::ViewingContext::task)
    }

    /// Commands that must reach the provider's command parser byte-for-byte.
    /// Claude and the Codex app server own `/compact`; both provider families
    /// own `/clear`. A payload
    /// containing anything else is a reviewer turn and keeps its delivery
    /// envelope, after the user's leading prompt.
    fn unadorned_command(&self, provider: AgentProvider) -> Option<&str> {
        let [message] = self.messages.as_slice() else {
            return None;
        };
        if message.reply_to.is_some() {
            return None;
        }
        let body = message.body.trim();
        crate::harness::harness_for(provider)
            .requires_unadorned_command(body)
            .then_some(body)
    }

    pub(crate) fn requires_unadorned_delivery(&self, provider: AgentProvider) -> bool {
        self.unadorned_command(provider).is_some()
    }

    /// What delivering this payload to `provider` sends: its one provider
    /// command bare, a standalone dependency notice, or a general delivery.
    pub fn message_kind(&self, provider: AgentProvider) -> MessageKind {
        if self.requires_unadorned_delivery(provider) {
            MessageKind::ProviderCommand
        } else if matches!(self.messages.as_slice(), [message] if is_dependency_notice(message)) {
            MessageKind::DependencyNotice
        } else {
            MessageKind::Delivery
        }
    }
}

/// Native dependency notices bind the outbox's operation ID to the message.
/// The task's envelope and the opening shared by the notice templates
/// distinguish them from ordinary posts and hand-offs with caller-chosen IDs.
fn is_dependency_notice(message: &ThreadMessage) -> bool {
    message.from_task.is_some()
        && message.from_agent.is_none()
        && message.body.starts_with("Task #")
        && message
            .operation_id
            .as_deref()
            .is_some_and(|id| id.starts_with(DEPENDENCY_NOTICE_OPERATION_PREFIX))
}

/// The audio files `message` carries that a model could listen to.
fn recordings(message: &crate::thread::ThreadMessage) -> Vec<std::path::PathBuf> {
    message
        .attachments
        .iter()
        .filter(|attachment| crate::voice_message::is_recording(attachment))
        .map(|attachment| attachment.path.as_str().into())
        .collect()
}

/// Where `message` is answered: see [`OperationPayload::turn_attachments`].
fn reply_channel(message: &crate::thread::ThreadMessage) -> Option<ReplyChannel> {
    if is_dependency_notice(message) {
        return None;
    }
    let on_task = |task: &crate::thread::TaskEnvelope| ReplyChannel::Task {
        task_id: task.task_id.clone(),
    };
    if message.from_build {
        return message
            .task_notice
            .as_deref()
            .filter(|notice| notice.action == "commented")
            .and(message.from_task.as_deref())
            .map(on_task);
    }
    if let Some(sender) = message.from_agent.as_deref() {
        return Some(ReplyChannel::Agent {
            agent_id: sender.id.clone(),
        });
    }
    Some(
        message
            .from_task
            .as_deref()
            .map_or(ReplyChannel::Thread, on_task),
    )
}

/// Who asked for an operation, when an agent did rather than the human.
///
/// The message itself already wears the sender — `from_agent` on the
/// `ThreadMessage` says who wrote the words. This says where the ANSWER is
/// owed: the agent's own conversation, which the identity on a message does not
/// carry and which nothing else on the receipt names, because every other
/// address on it is the recipient's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationRequester {
    /// The agent that asked. Its id is what the message wears.
    pub agent_id: String,
    /// The conversation owner that agent belongs to.
    pub entity_id: String,
    /// The agent's own conversation, which an answer is posted back into.
    pub conversation_id: String,
}

impl OperationRequester {
    /// The sender as a message wears it.
    pub fn identity(&self) -> crate::thread::AgentIdentity {
        crate::thread::AgentIdentity::new(self.agent_id.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OperationReceipt {
    pub operation_id: String,
    pub method: String,
    pub entity_id: String,
    pub agent_id: String,
    pub conversation_id: String,
    pub choice_revision: u64,
    pub posted_sequence: u64,
    pub message_start_sequence: u64,
    pub status: OperationStatus,
    /// A known terminal delivery failure. Absence means either delivery is
    /// still pending/ambiguous or the provider handoff completed normally.
    #[serde(default)]
    pub execution_error: Option<String>,
    pub request_hash: String,
    pub delivery: Option<DeliveryIntent>,
    /// The agent that asked for this operation, when one did. Absent is the
    /// human, whose answer comes back to the screen they are looking at.
    #[serde(default)]
    pub requested_by: Option<OperationRequester>,
}

impl OperationReceipt {
    pub(crate) fn accepts_native_refusal(&self) -> bool {
        matches!(
            self.status,
            OperationStatus::Claimed | OperationStatus::Delivered
        ) && self.execution_error.is_none()
    }

    /// Provider target can differ from the original address for historical
    /// Task posts forwarded to an implementation sharing its conversation.
    pub(crate) fn delivery_target(&self) -> (&str, &str) {
        self.delivery.as_ref().map_or(
            (self.entity_id.as_str(), self.agent_id.as_str()),
            |delivery| (delivery.owner_id.as_str(), delivery.agent_id.as_str()),
        )
    }

    /// Immutable messages owned by this operation after its provider payload
    /// has been discarded. Forwarded deliveries retain a target-only intent.
    /// A late native receipt can make either form uncertain without restoring
    /// a replayable payload. Queued/claimed unbounded legacy intents remain
    /// ambiguous.
    pub(crate) fn delivery_message_span(&self) -> Option<(u64, u64)> {
        if self.method != THREAD_POST_METHOD {
            return None;
        }
        let span = match self.delivery.as_ref() {
            Some(delivery) => match delivery.payload.as_ref() {
                Some(payload) => Some((payload.start_sequence, payload.end_sequence)),
                None if matches!(
                    self.status,
                    OperationStatus::Delivered | OperationStatus::Uncertain
                ) =>
                {
                    None
                }
                None => return None,
            },
            None => None,
        };
        let (start, end) = span.unwrap_or((
            if self.message_start_sequence == 0 {
                self.posted_sequence
            } else {
                self.message_start_sequence
            },
            self.posted_sequence,
        ));
        (start > 0 && start <= end).then_some((start, end))
    }

    pub fn wire_value(&self) -> Value {
        serde_json::json!({
            "operation_id": self.operation_id,
            "method": self.method,
            "entity_id": self.entity_id,
            "agent_id": self.agent_id,
            "conversation_id": self.conversation_id,
            "choice_revision": self.choice_revision,
            "posted_sequence": self.posted_sequence,
            "message_start_sequence": self.message_start_sequence,
            "status": self.status,
            "operation_error": self.execution_error,
        })
    }

    pub fn matches_request(&self, method: &str, request_hash: &str) -> bool {
        self.method == method && self.request_hash == request_hash
    }
}

/// Hash a request independently of JSON object insertion order. The operation
/// id itself is excluded: it names the receipt and is not part of its payload.
pub fn request_hash(method: &str, params: &Value) -> String {
    let mut params = params.clone();
    if let Some(object) = params.as_object_mut() {
        object.remove("operation_id");
        object.remove("thread_limit");
        object.remove("thread_after_sequence");
        object.remove("before_sequence");
    }
    let normalized = normalize_json(params);
    let envelope = serde_json::json!({ "method": method, "params": normalized });
    format!("{:x}", Sha256::digest(envelope.to_string().as_bytes()))
}

/// Bind a post's semantic payload to the address the bridge validated. Read
/// projection fields are deliberately absent, so changing the returned page on
/// retry does not turn the same send into an operation-id conflict.
pub fn thread_post_request_hash(
    params: &Value,
    entity_id: &str,
    agent_id: &str,
    conversation_id: &str,
) -> String {
    let payload_hash = request_hash(THREAD_POST_METHOD, params);
    let envelope = serde_json::json!({
        "payload_hash": payload_hash,
        "entity_id": entity_id,
        "agent_id": agent_id,
        "conversation_id": conversation_id,
    });
    format!("{:x}", Sha256::digest(envelope.to_string().as_bytes()))
}

fn normalize_json(value: Value) -> Value {
    match value {
        Value::Array(values) => Value::Array(values.into_iter().map(normalize_json).collect()),
        Value::Object(values) => {
            let mut keys = values.keys().cloned().collect::<Vec<_>>();
            keys.sort();
            let mut normalized = Map::new();
            for key in keys {
                let value = values
                    .get(&key)
                    .expect("the key came from this object")
                    .clone();
                normalized.insert(key, normalize_json(value));
            }
            Value::Object(normalized)
        }
        scalar => scalar,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload() -> OperationPayload {
        OperationPayload {
            start_sequence: 7,
            end_sequence: 7,
            messages: vec![serde_json::from_value(serde_json::json!({
                "id": "message-7",
                "sequence": 7,
                "updated_sequence": 7,
                "role": "user",
                "body": "inspect the screenshot",
                "created_at": "2026-09-15T12:00:00Z",
                "attachments": [{
                    "name": "failure.png",
                    "path": ".build/attachments/failure.png",
                    "mime": "image/png",
                    "size": 123
                }]
            }))
            .unwrap()],
            prior_context: "The previous revision changed the parser.".into(),
            tells_sender_context: false,
            secret_environment: None,
        }
    }

    #[test]
    fn a_saved_delivery_with_the_retired_name_flag_still_loads() {
        let expected = payload();
        let mut saved = serde_json::to_value(&expected).unwrap();
        saved["ask_to_name"] = Value::Bool(true);

        let restored: OperationPayload = serde_json::from_value(saved).unwrap();

        assert_eq!(restored, expected);
    }

    /// A message from an agent at 190k of a chat that compacts at 200k, on a
    /// known 1M window, named Rail scroll.
    fn from_rail_scroll(from_build: bool) -> ThreadMessage {
        let mut sender = crate::thread::AgentIdentity::new("agent-9");
        sender.name = Some("Rail scroll".to_string());
        sender.context = Some(crate::thread::ContextReading {
            tokens: 190_000,
            window: Some(1_000_000),
            compact_at: Some(200_000),
            at: "2026-09-21T12:00:00Z".to_string(),
        });
        ThreadMessage {
            from_agent: Some(Box::new(sender)),
            from_build,
            ..payload().messages[0].clone()
        }
    }

    /// The project agent is told how full a sender's context is, in one line;
    /// nobody else is, and a notice Build wrote carries no such line.
    #[test]
    fn the_project_agent_is_told_how_full_a_senders_context_is() {
        let told = OperationPayload {
            messages: vec![from_rail_scroll(false)],
            tells_sender_context: true,
            ..payload()
        };
        let prompt = told.delivery_prompt("post-1", false, AgentProvider::Claude);
        assert!(
            prompt.contains("\nRail scroll is at 190k of 200k (95%, compacts at 200k).\n"),
            "{prompt}"
        );

        let not_the_project_agent = OperationPayload {
            tells_sender_context: false,
            secret_environment: None,
            ..told.clone()
        };
        let prompt = not_the_project_agent.delivery_prompt("post-1", false, AgentProvider::Claude);
        assert!(!prompt.contains("Rail scroll is at"), "{prompt}");

        let a_notice = OperationPayload {
            messages: vec![from_rail_scroll(true)],
            ..told
        };
        let prompt = a_notice.delivery_prompt("post-1", false, AgentProvider::Claude);
        assert!(!prompt.contains("Rail scroll is at"), "{prompt}");
    }

    #[test]
    fn operation_delivery_is_native_and_cold_reestablishes_protocol() {
        let payload = payload();
        let warm = payload.delivery_prompt("post-1", false, AgentProvider::Claude);
        assert!(warm.contains("reviewer operation `post-1`"), "{warm}");
        assert!(warm.contains("inspect the screenshot"), "{warm}");
        assert!(warm.contains(".build/attachments/failure.png"), "{warm}");
        assert!(!warm.contains("read_unread_messages"), "{warm}");
        assert!(!warm.contains("Build conversation protocol"), "{warm}");

        let cold = payload.delivery_prompt("post-1", true, AgentProvider::Claude);
        assert!(
            cold.contains("Conversation context before this operation"),
            "{cold}"
        );
        assert!(cold.contains("Build conversation protocol"), "{cold}");
        assert!(!cold.contains("read_unread_messages"), "{cold}");
    }

    /// A notice gets no envelope paragraph at all (#61).
    ///
    /// The line IS the notice — "New comment tc-… on #53 from the user" — and
    /// a paragraph under it explaining what a notice is would be more words
    /// than the thing it explains. The assignment brief is for the one message
    /// that hands work over.
    #[test]
    fn a_notice_gets_the_line_and_no_envelope_paragraph() {
        use crate::test_support::user_involvement::{says, TASK_COMMENT_EVENTS};
        let envelope = crate::thread::TaskEnvelope {
            task_id: "task-01K5Z".into(),
            number: 13,
            title: "Kanban drag".into(),
            links: crate::tracker::TaskLinks::default(),
        };
        let notice = crate::thread::TaskNotice {
            actor: crate::thread::NoticeActor {
                who: crate::tracker::Actor::User,
                name: None,
                identity: None,
            },
            action: "moved".into(),
            comment_id: None,
            mentions_user: false,
            from: Some("in_progress".into()),
            to: Some("in_review".into()),
            assignee: None,
            assignee_identity: None,
        };
        let watching = OperationPayload {
            messages: vec![ThreadMessage {
                from_build: true,
                body: "#13 moved to In review by the user.".into(),
                from_task: Some(Box::new(envelope.clone())),
                task_notice: Some(Box::new(notice)),
                ..payload().messages[0].clone()
            }],
            ..payload()
        };

        let warm = watching.delivery_prompt("post-1", false, AgentProvider::Claude);
        assert!(
            warm.contains("#13 moved to In review by the user."),
            "{warm}"
        );
        for absent in [
            "which you are tracking",
            "nobody is waiting",
            "The task is `",
            "Comment on the task with",
            "move it to In review with",
        ] {
            assert!(!warm.contains(absent), "{absent:?} is still said: {warm}");
        }

        // The assignee's own hand-off still says all of it: that message hands
        // work over, and this one does not.
        let handed = OperationPayload {
            messages: vec![ThreadMessage {
                from_task: Some(Box::new(envelope)),
                ..payload().messages[0].clone()
            }],
            ..payload()
        };
        let brief = handed.delivery_prompt("post-1", false, AgentProvider::Claude);
        assert!(
            brief.contains("read it with mcp__build__get_task before you start"),
            "{brief}"
        );
        assert!(
            brief.contains("move it to In review with mcp__build__move_task"),
            "{brief}"
        );
        // Pi names Build's tools plainly, as the role prompts do, so its
        // envelope says the shared rule word for word.
        for cold in [false, true] {
            let prompt = handed.delivery_prompt("post-1", cold, AgentProvider::Pi);
            assert!(says(&prompt, TASK_COMMENT_EVENTS), "{prompt}");
            assert!(
                !says(&prompt, "Comment your progress"),
                "assignment still asks for running commentary: {prompt}"
            );
        }
    }

    /// A task the user is LOOKING at is not one they handed over, and the
    /// envelope says which it is: the agent is being asked about the task on
    /// screen, and has to go and read it before it can answer.
    #[test]
    fn the_task_the_user_is_looking_at_is_named_and_not_mistaken_for_a_hand_off() {
        let looking = OperationPayload {
            messages: vec![ThreadMessage {
                viewing_context: Some(Box::new(
                    serde_json::from_value(serde_json::json!({
                        "version": 1,
                        "items": [{
                            "kind": "task",
                            "task_id": "task-01K5Z",
                            "number": 9,
                            "title": "Kanban drag does not persist"
                        }]
                    }))
                    .unwrap(),
                )),
                ..payload().messages[0].clone()
            }],
            ..payload()
        };

        let warm = looking.delivery_prompt("post-1", false, AgentProvider::Claude);
        assert!(
            warm.contains(
                "The user is looking at task #9 \"Kanban drag does not persist\" \
                 (`task-01K5Z`)"
            ),
            "{warm}"
        );
        assert!(
            warm.contains("read it with mcp__build__get_task"),
            "the agent is told how to read it: {warm}"
        );
        assert!(
            !warm.contains("hands you task"),
            "looking at a task is not being handed one: {warm}"
        );

        // And a message sent from nowhere near the board says nothing about
        // one, which is what keeps the sentence worth reading.
        let ordinary = payload().delivery_prompt("post-1", false, AgentProvider::Claude);
        assert!(!ordinary.contains("is looking at task"), "{ordinary}");
    }

    /// Words another agent sent are named as such in the envelope, not only in
    /// the payload's JSON: a harness that answers them as if the user had
    /// asked is answering the wrong person.
    #[test]
    fn words_another_agent_sent_say_whose_they_are() {
        let handed_over = OperationPayload {
            messages: vec![ThreadMessage {
                from_agent: Some(Box::new(crate::thread::AgentIdentity::new("router-7"))),
                ..payload().messages[0].clone()
            }],
            ..payload()
        };

        assert_eq!(
            handed_over.turn_attachments().replies,
            vec![ReplyChannel::Agent {
                agent_id: "router-7".to_string()
            }]
        );
        let prompt = handed_over.legacy_delivery_prompt(false, AgentProvider::Claude);
        assert!(
            !prompt.contains("message_agent"),
            "the reply attachment says it, once: {prompt}"
        );
        assert_eq!(
            payload().turn_attachments().replies,
            vec![ReplyChannel::Thread],
            "the user's own words are answered in the thread"
        );
    }

    /// Sound a model can take is handed over in the order it was sent; other
    /// files, and audio in a format no model takes, stay with the words.
    #[test]
    fn only_audio_a_model_can_hear_is_a_recording() {
        let mut delivered = payload();
        let file = |name: &str, mime: &str| crate::thread::MessageAttachment {
            name: name.into(),
            path: format!(".build/attachments/{name}"),
            mime: mime.into(),
            size: 9,
        };
        delivered.messages[0].attachments = vec![
            file("shot.png", "image/png"),
            file("second.webm", "audio/webm"),
            crate::thread::MessageAttachment {
                size: 5 * 1_048_576 + 1,
                ..file("large.wav", "audio/wav")
            },
            file("clip.webm", "video/webm"),
            file("song.flac", "audio/flac"),
            file("first.wav", "audio/wav"),
        ];
        assert_eq!(
            delivered.turn_attachments().recordings,
            [
                std::path::PathBuf::from(".build/attachments/second.webm"),
                ".build/attachments/first.wav".into(),
            ]
        );
    }

    /// A comment on a task is answered on that task, whether it reached the
    /// agent as a tracking notice or inside a delivery beside other words;
    /// Build's other notices ask for no answer.
    #[test]
    fn a_task_comment_is_answered_on_the_task() {
        let comment = |actor: crate::tracker::Actor| ThreadMessage {
            from_build: true,
            body: "New comment tc-9 on #42 from the user.".into(),
            from_task: Some(Box::new(crate::thread::TaskEnvelope {
                task_id: "task-42".into(),
                number: 42,
                title: "Fix the parser".into(),
                links: crate::tracker::TaskLinks::default(),
            })),
            task_notice: Some(Box::new(crate::thread::TaskNotice {
                actor: crate::thread::NoticeActor {
                    who: actor,
                    name: None,
                    identity: None,
                },
                action: "commented".into(),
                comment_id: Some("tc-9".into()),
                mentions_user: false,
                from: None,
                to: None,
                assignee: None,
                assignee_identity: None,
            })),
            ..payload().messages[0].clone()
        };
        let on_the_task = ReplyChannel::Task {
            task_id: "task-42".to_string(),
        };

        let notice = OperationPayload {
            messages: vec![comment(crate::tracker::Actor::User)],
            ..payload()
        };
        assert_eq!(
            notice.turn_attachments(),
            TurnAttachments {
                replies: vec![on_the_task.clone()],
                tools: vec![BuildTool::ReadComment],
                ..Default::default()
            }
        );

        let beside_the_thread = OperationPayload {
            messages: vec![
                payload().messages[0].clone(),
                comment(crate::tracker::Actor::User),
            ],
            ..payload()
        };
        assert_eq!(
            beside_the_thread.turn_attachments().replies,
            vec![ReplyChannel::Thread, on_the_task]
        );

        let moved = OperationPayload {
            messages: vec![ThreadMessage {
                task_notice: Some(Box::new(crate::thread::TaskNotice {
                    action: "moved".into(),
                    comment_id: None,
                    to: Some("in_review".into()),
                    ..*comment(crate::tracker::Actor::User).task_notice.unwrap()
                })),
                ..comment(crate::tracker::Actor::User)
            }],
            ..payload()
        };
        assert_eq!(moved.turn_attachments(), TurnAttachments::default());
    }

    /// The tools the envelope tells the agent to use are the ones its tool
    /// hint loads: the hand-off's four and `get_task` for a task on screen.
    #[test]
    fn the_envelope_names_the_tools_it_asks_for() {
        let envelope = crate::thread::TaskEnvelope {
            task_id: "task-42".into(),
            number: 42,
            title: "Fix the parser".into(),
            links: crate::tracker::TaskLinks::default(),
        };
        let handed = OperationPayload {
            messages: vec![ThreadMessage {
                from_task: Some(Box::new(envelope)),
                ..payload().messages[0].clone()
            }],
            ..payload()
        };
        assert_eq!(
            handed.turn_attachments().tools,
            vec![
                BuildTool::GetTask,
                BuildTool::CommentTask,
                BuildTool::MoveTask,
            ]
        );
        assert_eq!(payload().turn_attachments().tools, Vec::new());
    }

    /// A task the user handed over is reported on the task, as its envelope
    /// says; one another agent handed over is answered to that agent.
    #[test]
    fn a_handed_task_is_answered_where_it_came_from() {
        let envelope = crate::thread::TaskEnvelope {
            task_id: "task-42".into(),
            number: 42,
            title: "Fix the parser".into(),
            links: crate::tracker::TaskLinks::default(),
        };
        let from_user = ThreadMessage {
            body: "The user assigned you Build task #42 — Fix the parser".into(),
            from_task: Some(Box::new(envelope)),
            // Assignment callers can choose an ID that resembles a notice ID.
            operation_id: Some("task-dependency-notice-te-1-agent-1".into()),
            ..payload().messages[0].clone()
        };
        let from_agent = ThreadMessage {
            from_agent: Some(Box::new(crate::thread::AgentIdentity::new("router-7"))),
            ..from_user.clone()
        };
        let user_handed = OperationPayload {
            messages: vec![from_user],
            ..payload()
        };
        let agent_handed = OperationPayload {
            messages: vec![from_agent],
            ..payload()
        };
        assert_eq!(
            user_handed.turn_attachments().replies,
            vec![ReplyChannel::Task {
                task_id: "task-42".into()
            }]
        );
        assert!(!user_handed
            .turn_attachments()
            .tools
            .contains(&BuildTool::ReadComment));
        assert_eq!(
            agent_handed.turn_attachments().replies,
            vec![ReplyChannel::Agent {
                agent_id: "router-7".into()
            }]
        );
    }

    /// A task title or workspace name that looks like a template placeholder
    /// is the user's text and is said as written, never filled in.
    #[test]
    fn placeholder_shaped_names_are_said_as_written() {
        let looking = OperationPayload {
            messages: vec![ThreadMessage {
                viewing_context: Some(Box::new(
                    serde_json::from_value(serde_json::json!({
                        "version": 1,
                        "items": [
                            {"kind": "workspace", "workspace_id": "ws-1", "name": "{workspace_id}"},
                            {"kind": "task", "task_id": "task-9", "number": 9, "title": "{get_task} {task_id}"}
                        ]
                    }))
                    .unwrap(),
                )),
                ..payload().messages[0].clone()
            }],
            ..payload()
        };
        for provider in [AgentProvider::Claude, AgentProvider::Pi] {
            let prompt = looking.delivery_prompt("post-1", false, provider);
            assert!(
                prompt.contains("The user sent this from workspace \"{workspace_id}\" (ws-1)."),
                "{prompt}"
            );
            assert!(
                prompt
                    .contains("The user is looking at task #9 \"{get_task} {task_id}\" (`task-9`)"),
                "{prompt}"
            );
        }
    }

    /// The envelope names each tool it tells the agent to use the way that
    /// harness's model sees it: `mcp__build__get_task` through Claude Code's
    /// and Codex's MCP client, the plain name on Pi.
    #[test]
    fn the_envelope_names_its_tools_as_each_harness_sees_them() {
        let handed = OperationPayload {
            messages: vec![ThreadMessage {
                from_task: Some(Box::new(crate::thread::TaskEnvelope {
                    task_id: "task-42".into(),
                    number: 42,
                    title: "Fix the parser".into(),
                    links: crate::tracker::TaskLinks::default(),
                })),
                ..payload().messages[0].clone()
            }],
            ..payload()
        };
        for provider in AgentProvider::ALL {
            let named = |tool: &str| match provider {
                AgentProvider::Pi => tool.to_string(),
                _ => format!("mcp__build__{tool}"),
            };
            let prompt = handed.delivery_prompt("op-1", false, provider);
            for said in [
                format!("read it with {} before you start.", named("get_task")),
                format!("Comment on the task with {} when", named("comment_task")),
                format!("In review with {} when", named("move_task")),
            ] {
                assert!(
                    prompt.contains(&said),
                    "{provider:?} lacks {said:?}: {prompt}"
                );
            }
        }
        let pi = handed.delivery_prompt("op-1", false, AgentProvider::Pi);
        assert!(!pi.contains("mcp__build__"), "{pi}");
    }

    /// The workspace the user was standing in is named in the envelope, not
    /// only in the payload's JSON: the project agent is reachable from every
    /// workspace, and "this workspace" has to mean the one they were in.
    #[test]
    fn a_message_sent_from_a_workspace_names_it() {
        let from_workspace = OperationPayload {
            messages: vec![ThreadMessage {
                viewing_context: Some(Box::new(crate::thread::ViewingContext {
                    version: 1,
                    items: vec![crate::thread::ViewingContextItem::Workspace {
                        workspace_id: "ws-3f2a91c4".into(),
                        name: "wire-facade".into(),
                    }],
                })),
                ..payload().messages[0].clone()
            }],
            ..payload()
        };

        let prompt = from_workspace.legacy_delivery_prompt(false, AgentProvider::Claude);
        assert!(
            prompt.contains("The user sent this from workspace \"wire-facade\" (ws-3f2a91c4)."),
            "{prompt}"
        );
        assert!(
            !payload()
                .legacy_delivery_prompt(false, AgentProvider::Claude)
                .contains("from workspace"),
            "a message sent from nowhere in particular claims no workspace"
        );
    }

    #[test]
    fn legacy_delivery_has_exact_scope_without_inventing_an_operation() {
        let warm = payload().legacy_delivery_prompt(false, AgentProvider::Claude);
        assert!(
            warm.contains("conversation sequences 7 through 7"),
            "{warm}"
        );
        assert!(warm.contains(NATIVE_REVIEWER_MESSAGES_HEADING), "{warm}");
        assert!(!warm.contains("operation `"), "{warm}");
        assert!(!warm.contains("read_unread_messages"), "{warm}");
    }

    #[test]
    fn reviewer_text_precedes_the_injected_delivery_envelope() {
        let prompt = payload().delivery_prompt("post-1", true, AgentProvider::Codex);
        assert!(
            prompt.starts_with("inspect the screenshot\n\nProcess only reviewer operation"),
            "{prompt}"
        );
        let messages = prompt.find(NATIVE_REVIEWER_MESSAGES_HEADING).unwrap();
        let protocol = prompt.find("Build conversation protocol:").unwrap();
        assert!(
            messages < protocol,
            "the protocol is injected after the user prompt: {prompt}"
        );
    }

    #[test]
    fn provider_commands_that_require_a_bare_turn_skip_injection() {
        let command = |body: &str| OperationPayload {
            messages: vec![ThreadMessage {
                body: body.into(),
                attachments: Vec::new(),
                viewing_context: None,
                ..payload().messages[0].clone()
            }],
            ..payload()
        };

        for provider in [AgentProvider::Claude, AgentProvider::ClaudeAdk] {
            assert_eq!(
                command("/clear").delivery_prompt("op", true, provider),
                "/clear"
            );
            assert_eq!(
                command("/compact focus on API changes").delivery_prompt("op", true, provider),
                "/compact focus on API changes"
            );
        }
        for provider in [AgentProvider::Codex, AgentProvider::CodexAppServer] {
            assert_eq!(
                command("/clear").delivery_prompt("op", true, provider),
                "/clear"
            );
        }
        assert!(command("/compact")
            .delivery_prompt("op", true, AgentProvider::Codex)
            .contains("Build conversation protocol:"));
        assert_eq!(
            command("/compact").delivery_prompt("op", true, AgentProvider::CodexAppServer),
            "/compact"
        );
        assert!(command("/goal ship it")
            .delivery_prompt("op", true, AgentProvider::Codex)
            .starts_with("/goal ship it\n\nProcess only reviewer operation"));

        let mut contextual = command("/clear");
        contextual.messages[0].viewing_context = Some(Box::new(
            serde_json::from_value(serde_json::json!({ "version": 1, "items": [] })).unwrap(),
        ));
        assert_eq!(
            contextual.delivery_prompt("op", true, AgentProvider::Claude),
            "/clear"
        );
    }

    #[test]
    fn request_hash_ignores_object_order_and_operation_id() {
        let left = serde_json::json!({
            "operation_id": "first",
            "entity_id": "task-1",
            "body": "hello",
            "anchor": { "line": 3, "path": "src/lib.rs" }
        });
        let right = serde_json::json!({
            "anchor": { "path": "src/lib.rs", "line": 3 },
            "body": "hello",
            "entity_id": "task-1",
            "operation_id": "second"
        });
        assert_eq!(
            request_hash(THREAD_POST_METHOD, &left),
            request_hash(THREAD_POST_METHOD, &right)
        );
    }

    #[test]
    fn thread_post_hash_ignores_read_projection_but_binds_resolved_address() {
        let first = serde_json::json!({
            "entity_id": "task-1",
            "body": "hello",
            "thread_limit": 20
        });
        let retry = serde_json::json!({
            "entity_id": "task-1",
            "body": "hello",
            "thread_after_sequence": 9
        });
        let hash = thread_post_request_hash(&first, "task-1", "agent-1", "conversation-1");
        assert_eq!(
            hash,
            thread_post_request_hash(&retry, "task-1", "agent-1", "conversation-1",)
        );
        assert_ne!(
            hash,
            thread_post_request_hash(&retry, "task-1", "agent-2", "conversation-1",)
        );
    }

    #[test]
    fn thread_post_hash_binds_viewing_context_and_keeps_legacy_hash_stable() {
        let legacy = serde_json::json!({ "entity_id": "task-1", "body": "hello" });
        let expected = thread_post_request_hash(&legacy, "task-1", "agent-1", "conversation-1");
        assert_eq!(
            expected,
            thread_post_request_hash(&legacy, "task-1", "agent-1", "conversation-1")
        );

        let contextual = serde_json::json!({
            "entity_id": "task-1",
            "body": "hello",
            "viewing_context": { "version": 1, "items": [{ "kind": "file", "path": "src/lib.rs" }] }
        });
        assert_ne!(
            expected,
            thread_post_request_hash(&contextual, "task-1", "agent-1", "conversation-1")
        );
    }

    #[test]
    fn shared_browser_contract_matches_receipt_vocabulary() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../fixtures/api/v1/thread.post.json")).unwrap();
        let contract = &fixture["operations"];
        assert_eq!(contract["post_method"], THREAD_POST_METHOD);
        assert_eq!(contract["status_method"], "thread.operation");
        assert_eq!(contract["operation_id"]["max_bytes"], 128);
        assert_eq!(
            contract["statuses"],
            serde_json::json!(["queued", "claimed", "delivered", "uncertain"])
        );
    }
}
