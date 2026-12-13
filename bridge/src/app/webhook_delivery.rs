//! The bridge as the webhook inbox's downstream: each queued message becomes
//! one `thread.post` to its target agent under the message's operation id.
//! The `operations` ledger deduplicates that id, and owns the agent's
//! execution status from there on.

use super::AppState;
use crate::store::webhook_inbox::{PendingWebhookMessage, WebhookFailureCode};
use crate::webhook_inbox::{EnqueueError, WebhookMessageSink};
use serde_json::json;

impl WebhookMessageSink for AppState {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String> {
        Ok(self.operation_receipt(operation_id)?.is_some())
    }

    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError> {
        let target = &message.binding.target;
        let exists = self.runs.contains_key(&target.entity_id)
            && self
                .resolve_agent(&target.entity_id, Some(&target.agent_id))
                .is_ok();
        if !exists {
            return Err(EnqueueError::Refused(WebhookFailureCode::TargetMissing));
        }
        self.thread_post(&json!({
            "entity_id": target.entity_id,
            "agent_id": target.agent_id,
            "operation_id": message.operation_id,
            "body": message.agent_input,
        }))
        .map(|_| ())
        .map_err(EnqueueError::Retry)
    }
}
