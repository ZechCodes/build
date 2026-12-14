//! Values the webhook inbox accepts and hands back. Every type here is plain
//! data: the inbox never opens, parses or logs the sealed envelope.

use std::fmt;
use std::str::FromStr;

/// Largest sealed envelope the inbox stores: a 1 MiB body plus 64 KiB of
/// envelope overhead, the limit #1512 seals to.
pub const MAX_SEALED_BYTES: usize = 1_114_112;
/// Largest framed agent message, the thread-post body cap.
pub const MAX_AGENT_INPUT_BYTES: usize = 32_000;
/// Claims a call may use before the inbox gives up on it.
pub const MAX_ATTEMPTS: u32 = 3;
/// Failed thread posts a message may use before the outbox gives up on it.
pub const MAX_POST_FAILURES: u32 = 10;
/// Wait after a message's first failed post; each further failure doubles it.
pub const FIRST_POST_RETRY_MS: u64 = 5_000;
/// Longest wait between two posts of one message.
pub const MAX_POST_RETRY_MS: u64 = 600_000;
/// Longest identifier in a call's clear binding.
pub const MAX_IDENTIFIER_BYTES: usize = 128;

/// Identity of one call on this bridge. Uniqueness is per paired device and
/// authorization epoch, so a replay that changes its hook or revision is a
/// conflict instead of a second call.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WebhookCallId {
    pub device_id: String,
    pub device_epoch: u64,
    pub delivery_id: String,
}

/// The agent a hook delivers to.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WebhookTarget {
    pub entity_id: String,
    pub agent_id: String,
}

/// The clear binding of a call: which hook, which pinned script and which
/// recipient key it was sealed to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookBinding {
    pub hook_id: String,
    pub handler_revision: String,
    pub key_version: u64,
    pub target: WebhookTarget,
}

/// A call as the socket receives it. `sealed` is stored byte for byte.
#[derive(Clone, PartialEq, Eq)]
pub struct SealedWebhookCall {
    pub id: WebhookCallId,
    pub binding: WebhookBinding,
    pub received_at_ms: u64,
    pub sealed: Vec<u8>,
}

impl fmt::Debug for SealedWebhookCall {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SealedWebhookCall")
            .field("id", &self.id)
            .field("binding", &self.binding)
            .field("received_at_ms", &self.received_at_ms)
            .field("sealed_len", &self.sealed.len())
            .finish()
    }
}

/// What acceptance did. Both mean the call is durably stored and the
/// socket may acknowledge it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookAcceptance {
    Accepted,
    Duplicate,
}

/// A call the caller now holds for one attempt. Settle it with `attempt`.
#[derive(Clone, PartialEq, Eq)]
pub struct ClaimedWebhookCall {
    pub id: WebhookCallId,
    pub binding: WebhookBinding,
    pub received_at_ms: u64,
    pub attempt: u32,
    pub sealed: Vec<u8>,
}

impl fmt::Debug for ClaimedWebhookCall {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClaimedWebhookCall")
            .field("id", &self.id)
            .field("binding", &self.binding)
            .field("attempt", &self.attempt)
            .field("sealed_len", &self.sealed.len())
            .finish()
    }
}

/// How one attempt ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebhookSettlement {
    /// The handler produced the framed message for the target agent.
    Succeeded { agent_input: String },
    /// The handler ran and failed.
    ScriptFailed(WebhookFailureCode),
    /// The call was refused before or instead of running.
    Refused(WebhookFailureCode),
}

/// Local delivery status of a call. This is not agent execution: once a
/// message is delivered, its `operations` receipt tracks the agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookCallState {
    Pending,
    Running,
    /// The handler succeeded and the message waits in the outbox.
    Delivering,
    Delivered,
    ScriptFailed,
    Refused,
}

/// Payload-free reasons a call did not reach its agent. Handler codes match
/// #1513's `HandlerFailure::code()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookFailureCode {
    HandlerRevisionUnavailable,
    HandlerSetupFailed,
    HandlerTimedOut,
    HandlerExitFailed,
    HandlerOutputTooLarge,
    HandlerOutputInvalid,
    HandlerOutputEmpty,
    HandlerRunnerUnsupported,
    /// The call was claimed `MAX_ATTEMPTS` times and never settled.
    HandlerInterrupted,
    DecryptFailed,
    TargetMissing,
    /// The target run is Merged, Abandoned or Archived: its conversation is
    /// closed, so no post to it can ever land.
    TargetClosed,
    HookRevoked,
    TargetMismatch,
    /// Posting kept failing until the outbox gave up on the message.
    DeliveryFailed,
}

/// A message waiting in the outbox. `operation_id` is fixed when the
/// handler's success commits, so every retry posts the same operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingWebhookMessage {
    pub id: WebhookCallId,
    pub binding: WebhookBinding,
    pub received_at_ms: u64,
    pub agent_input: String,
    pub operation_id: String,
}

impl PendingWebhookMessage {
    /// Who sent this message, as the conversation records it.
    pub fn provenance(&self) -> crate::thread::WebhookProvenance {
        crate::thread::WebhookProvenance {
            hook_id: self.binding.hook_id.clone(),
            delivery_id: self.id.delivery_id.clone(),
            handler_revision: self.binding.handler_revision.clone(),
            received_at: crate::webhook_inbox::rfc3339_ms(self.received_at_ms),
        }
    }
}

/// What became of a message whose post failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookRetry {
    /// It stays queued, at the back of the rotation, until `retry_at_ms`.
    Later { retry_at_ms: u64 },
    /// It failed `MAX_POST_FAILURES` times and settled as refused.
    GaveUp,
}

/// How long a message waits after its `failures`-th failed post.
pub fn post_retry_delay_ms(failures: u32) -> u64 {
    let doublings = failures.saturating_sub(1).min(16);
    FIRST_POST_RETRY_MS
        .saturating_mul(1 << doublings)
        .min(MAX_POST_RETRY_MS)
}

/// A settled call that has not yet been reported. Carries no payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookOutcome {
    pub id: WebhookCallId,
    pub hook_id: String,
    pub handler_revision: String,
    pub state: WebhookCallState,
    pub failure_code: Option<WebhookFailureCode>,
    pub settled_at_ms: u64,
    pub operation_id: Option<String>,
}

/// Unsettled work for one hook.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WebhookPendingSummary {
    pub count: u64,
    pub oldest_received_at_ms: Option<u64>,
}

/// Why the inbox refused a request. None of these carries call content.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WebhookInboxError {
    #[error("invalid")]
    Invalid,
    #[error("conflict")]
    Conflict,
    #[error("stale_claim")]
    StaleClaim,
}

macro_rules! wire_names {
    ($type:ty { $($variant:ident => $name:literal),+ $(,)? }) => {
        impl $type {
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $name),+ }
            }
        }
        impl FromStr for $type {
            type Err = WebhookInboxError;
            fn from_str(value: &str) -> Result<Self, Self::Err> {
                match value { $($name => Ok(Self::$variant),)+ _ => Err(WebhookInboxError::Invalid) }
            }
        }
        impl fmt::Display for $type {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }
    };
}

wire_names!(WebhookCallState {
    Pending => "pending",
    Running => "running",
    Delivering => "delivering",
    Delivered => "delivered",
    ScriptFailed => "script_failed",
    Refused => "refused",
});

wire_names!(WebhookFailureCode {
    HandlerRevisionUnavailable => "handler_revision_unavailable",
    HandlerSetupFailed => "handler_setup_failed",
    HandlerTimedOut => "handler_timed_out",
    HandlerExitFailed => "handler_exit_failed",
    HandlerOutputTooLarge => "handler_output_too_large",
    HandlerOutputInvalid => "handler_output_invalid",
    HandlerOutputEmpty => "handler_output_empty",
    HandlerRunnerUnsupported => "handler_runner_unsupported",
    HandlerInterrupted => "handler_interrupted",
    DecryptFailed => "decrypt_failed",
    TargetMissing => "target_missing",
    TargetClosed => "target_closed",
    HookRevoked => "hook_revoked",
    TargetMismatch => "target_mismatch",
    DeliveryFailed => "delivery_failed",
});
