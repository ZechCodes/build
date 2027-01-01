//! The webhook inbox service: the narrow API the socket, runner and
//! lifecycle use on top of the store's durable inbox.
//!
//! - The socket stores calls with [`Store::webhook_accept`] and acknowledges
//!   after it returns.
//! - The runner takes a call with [`WebhookInbox::claim`], which refuses
//!   calls whose hook or target is gone before any script runs, opens and
//!   runs it, then hands the result to [`WebhookInbox::complete`].
//! - [`WebhookInbox::drain_messages`] posts queued messages through a
//!   [`WebhookMessageSink`] that deduplicates on the operation id, so a lost
//!   reply or a restart never posts a message twice.
//!
//! Untrusted handler output reaches the agent only inside a fenced frame that
//! names its provenance (hook, delivery, handler revision, receipt time).

use crate::store::webhook_inbox::{
    ClaimedWebhookCall, PendingWebhookMessage, WebhookBinding, WebhookCallId, WebhookFailureCode,
    WebhookRetry, WebhookSettlement,
};
use crate::store::{Store, StoreError};
use crate::templates;
use sha2::{Digest, Sha256};

/// Whether a call's hook and target still allow delivery.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetCheck {
    Deliver,
    /// Fail closed: the hook was revoked, the target is gone or it no
    /// longer matches the hook's registered target.
    Refuse(WebhookFailureCode),
}

/// The local hook registry and agent roster, as the inbox sees them.
///
/// An `Err` means the whole registry did not answer (its store is
/// unavailable), never that one call's target is in doubt: the call is left
/// as it is, charged nothing, and a drain stops there until a later one, so
/// no other call overtakes it. A target that is gone, closed or changed is a
/// [`TargetCheck::Refuse`], which settles that call alone.
pub trait WebhookTargets {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> Result<TargetCheck, String>;
}

/// Where queued messages go. `enqueue` must be idempotent on
/// `message.operation_id`; `already_enqueued` answers whether an earlier
/// attempt landed even though its reply was lost. Its `Err`, like
/// [`WebhookTargets::check`]'s, means receipts could not be read at all:
/// the message stays queued, uncharged and unposted, and the drain stops, so
/// an uncertain receipt never leads to a post.
pub trait WebhookMessageSink {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String>;
    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError>;
}

/// Why a message was not enqueued.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnqueueError {
    /// The destination can never take it, e.g. the agent was deleted; the
    /// call settles as refused with this code.
    Refused(WebhookFailureCode),
    /// Transient or ambiguous; the message stays queued and is tried again
    /// after a backoff.
    Retry(String),
}

/// What one drain did.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DrainReport {
    pub delivered: usize,
    pub refused: usize,
    /// Messages left queued for a later drain. A message given up after its
    /// last failed post counts as refused.
    pub retry: usize,
}

pub struct WebhookInbox<'a> {
    store: &'a Store,
}

impl<'a> WebhookInbox<'a> {
    pub fn new(store: &'a Store) -> Self {
        Self { store }
    }

    /// The oldest call whose hook and target still allow delivery. Calls
    /// that fail the check are refused on the way.
    pub fn claim(
        &self,
        now_ms: u64,
        lease_ms: u64,
        targets: &dyn WebhookTargets,
    ) -> Result<Option<ClaimedWebhookCall>, ClaimError> {
        while let Some(claimed) = self.store.webhook_claim_next(now_ms, lease_ms)? {
            let check = targets.check(&claimed.id, &claimed.binding);
            match check {
                Ok(TargetCheck::Deliver) => return Ok(Some(claimed)),
                Ok(TargetCheck::Refuse(code)) => self.store.webhook_settle(
                    &claimed.id,
                    claimed.attempt,
                    WebhookSettlement::Refused(code),
                    now_ms,
                )?,
                Err(error) => {
                    // Never settle on a lookup that did not answer, and never
                    // charge the call a script attempt for it either.
                    self.store
                        .webhook_release_claim(&claimed.id, claimed.attempt)?;
                    return Err(ClaimError::TargetsUnavailable(error));
                }
            }
        }
        Ok(None)
    }

    /// Settle a claimed call with the handler's output text or its failure.
    pub fn complete(
        &self,
        claimed: &ClaimedWebhookCall,
        output: Result<String, WebhookFailureCode>,
        now_ms: u64,
    ) -> Result<(), StoreError> {
        let settlement = match output.and_then(|text| {
            frame_agent_input(&claimed.id, &claimed.binding, claimed.received_at_ms, &text)
        }) {
            Ok(agent_input) => WebhookSettlement::Succeeded { agent_input },
            Err(code) => WebhookSettlement::ScriptFailed(code),
        };
        self.store
            .webhook_settle(&claimed.id, claimed.attempt, settlement, now_ms)
    }

    pub fn recover_expired(&self, now_ms: u64) -> Result<usize, StoreError> {
        self.store.webhook_recover_expired(now_ms)
    }

    pub fn recover_after_restart(&self, now_ms: u64) -> Result<usize, StoreError> {
        self.store.webhook_recover_after_restart(now_ms)
    }

    /// Post up to `limit` queued messages, one target's oldest at a time in
    /// rotation. A message whose earlier post landed is marked delivered
    /// without posting again; one whose target is gone or closed is refused;
    /// a failed post backs off. A lookup that does not answer ends the drain
    /// and charges no message for it.
    pub fn drain_messages(
        &self,
        targets: &dyn WebhookTargets,
        sink: &mut dyn WebhookMessageSink,
        now_ms: u64,
        limit: usize,
    ) -> Result<DrainReport, StoreError> {
        let mut report = DrainReport::default();
        for _ in 0..limit {
            let Some(message) = self.store.webhook_pending_messages(now_ms, 1)?.pop() else {
                break;
            };
            let step = deliver_step(&message, targets, sink);
            self.record_step(&message, step, now_ms, &mut report)?;
            if step == Step::Unanswered {
                break;
            }
        }
        Ok(report)
    }

    fn record_step(
        &self,
        message: &PendingWebhookMessage,
        step: Step,
        now_ms: u64,
        report: &mut DrainReport,
    ) -> Result<(), StoreError> {
        match step {
            Step::Delivered => {
                self.store
                    .webhook_mark_delivered(&message.id, &message.operation_id, now_ms)?;
                report.delivered += 1;
            }
            Step::Refused(code) => {
                self.store
                    .webhook_refuse_message(&message.id, code, now_ms)?;
                report.refused += 1;
            }
            Step::PostFailed => match self.store.webhook_retry_message(&message.id, now_ms)? {
                WebhookRetry::Later { .. } => report.retry += 1,
                WebhookRetry::GaveUp => report.refused += 1,
            },
            Step::Unanswered => report.retry += 1,
        }
        Ok(())
    }
}

/// Why a claim returned without a call.
#[derive(Debug, thiserror::Error)]
pub enum ClaimError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("webhook targets unavailable: {0}")]
    TargetsUnavailable(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Delivered,
    Refused(WebhookFailureCode),
    /// The post itself failed: back off before trying it again.
    PostFailed,
    /// A lookup did not answer, so nothing is known about the message.
    Unanswered,
}

fn deliver_step(
    message: &PendingWebhookMessage,
    targets: &dyn WebhookTargets,
    sink: &mut dyn WebhookMessageSink,
) -> Step {
    match sink.already_enqueued(&message.operation_id) {
        Ok(true) => return Step::Delivered,
        Ok(false) => {}
        Err(_) => return Step::Unanswered,
    }
    match targets.check(&message.id, &message.binding) {
        Ok(TargetCheck::Deliver) => {}
        Ok(TargetCheck::Refuse(code)) => return Step::Refused(code),
        Err(_) => return Step::Unanswered,
    }
    match sink.enqueue(message) {
        Ok(()) => Step::Delivered,
        Err(error) => {
            let (step, reason) = match error {
                EnqueueError::Refused(code) => (Step::Refused(code), code.as_str()),
                EnqueueError::Retry(error) => (Step::PostFailed, retry_reason(error)),
            };
            crate::logline::say(format_args!(
                "webhook post failed operation_id={} reason={reason}",
                crate::store::webhook_inbox::webhook_operation_id(&message.id)
            ));
            step
        }
    }
}

/// A post error can contain arbitrary text. Emit only fixed reasons or the
/// bridge's closed set of API codes, never the message or its details.
fn retry_reason(error: String) -> &'static str {
    let error = crate::api::ApiError::classify(error);
    match error.message() {
        "stale unversioned mutation: cleared conversation requires current thread_id" => {
            "missing_thread_id"
        }
        "conversation.reset: conversation is being cleared; try again shortly" => {
            "reset_in_progress"
        }
        "Run recovery is in progress; try again" => "run_recovery_in_progress",
        "thread.post: operation_id already used with different request" => "operation_conflict",
        "webhook message reached admission without its checked run" => "unresolved_run",
        message if message.starts_with("run store: ") => "run_store",
        message if message.starts_with("task store: ") => "task_store",
        message if message.starts_with("operation store: ") => "operation_store",
        _ => error.code(),
    }
}

/// The message an agent receives for one call: provenance first, then the
/// handler's output between two fence lines no output can forge.
pub fn frame_agent_input(
    id: &WebhookCallId,
    binding: &WebhookBinding,
    received_at_ms: u64,
    output: &str,
) -> Result<String, WebhookFailureCode> {
    if output.trim().is_empty() {
        return Err(WebhookFailureCode::HandlerOutputEmpty);
    }
    if output.contains(FENCE_PREFIX) {
        return Err(WebhookFailureCode::HandlerOutputInvalid);
    }
    let fence = fence_line(id, output);
    Ok(templates::fill(
        templates::MESSAGE_WEBHOOK_CALL,
        &[
            ("hook_id", &binding.hook_id),
            ("delivery_id", &id.delivery_id),
            ("handler_revision", &binding.handler_revision),
            ("received_at", &rfc3339_ms(received_at_ms)),
            ("fence", &fence),
            ("body", output),
        ],
    ))
}

/// Every fence line starts with this, and output containing it is refused,
/// so no output can fake a closing fence or a second frame.
const FENCE_PREFIX: &str = "----- webhook output";

/// Sixteen letters, none of them a hex digit.
const FENCE_NONCE_LETTERS: &[u8; 16] = b"ghjkmnpqrstvwxyz";

/// A fence unique to the call and its output.
fn fence_line(id: &WebhookCallId, output: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(crate::store::webhook_inbox::webhook_operation_id(id).as_bytes());
    hasher.update([0]);
    hasher.update(output.as_bytes());
    // Letters outside the hex digits, so no reader of the message (the
    // conversation's commit detection, or the agent) mistakes it for a sha.
    let nonce: String = hasher.finalize()[..12]
        .iter()
        .flat_map(|byte| [byte >> 4, byte & 0x0f])
        .map(|nibble| char::from(FENCE_NONCE_LETTERS[usize::from(nibble)]))
        .collect();
    format!("{FENCE_PREFIX} {nonce} -----")
}

pub(crate) fn rfc3339_ms(ms: u64) -> String {
    let nanos = i128::from(ms) * 1_000_000;
    time::OffsetDateTime::from_unix_timestamp_nanos(nanos)
        .ok()
        .and_then(|at| {
            at.format(&time::format_description::well_known::Rfc3339)
                .ok()
        })
        .unwrap_or_else(|| ms.to_string())
}

#[cfg(test)]
mod tests;
