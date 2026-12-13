//! The bridge as the webhook inbox's downstream: each queued message becomes
//! one `thread.post` to its target agent under the message's operation id.
//! The `operations` ledger deduplicates that id, and owns the agent's
//! execution status from there on.
//!
//! The post goes out as the webhook, not as the human: it wears the hook's
//! provenance, leaves the user's attention anchor where it was, and never
//! answers a Blocked or Failed run.

use super::AppState;
use crate::store::webhook_inbox::{PendingWebhookMessage, WebhookFailureCode};
use crate::webhook_inbox::{EnqueueError, WebhookMessageSink};
use serde_json::json;

impl WebhookMessageSink for AppState {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String> {
        Ok(self.operation_receipt(operation_id)?.is_some())
    }

    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError> {
        self.refuse_unreachable_target(message)
            .map_or(Ok(()), |code| Err(EnqueueError::Refused(code)))?;
        let target = &message.binding.target;
        let params = json!({
            "entity_id": target.entity_id,
            "agent_id": target.agent_id,
            "operation_id": message.operation_id,
            "body": message.agent_input,
        });
        self.thread_post_from_webhook(&params, message.provenance())
            .map(|_| ())
            .map_err(EnqueueError::Retry)
    }
}

impl AppState {
    /// Why no post to this message's target can ever land, if none can: the
    /// run or agent is gone, or the run's conversation is closed.
    fn refuse_unreachable_target(
        &self,
        message: &PendingWebhookMessage,
    ) -> Option<WebhookFailureCode> {
        let target = &message.binding.target;
        let Some(active) = self.runs.get(&target.entity_id) else {
            return Some(WebhookFailureCode::TargetMissing);
        };
        if active.run.state.is_terminal() {
            return Some(WebhookFailureCode::TargetClosed);
        }
        self.resolve_agent(&target.entity_id, Some(&target.agent_id))
            .err()
            .map(|_| WebhookFailureCode::TargetMissing)
    }
}
