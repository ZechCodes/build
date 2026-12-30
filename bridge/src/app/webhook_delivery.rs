//! The bridge as the webhook inbox's downstream: each queued message becomes
//! one `thread.post` to its target agent under the message's operation id.
//! The `operations` ledger deduplicates that id, and owns the agent's
//! execution status from there on.
//!
//! The post goes out as the webhook, not as the human: it wears the hook's
//! provenance, leaves the user's attention anchor where it was, and never
//! answers a Blocked or Failed run.

use super::conversations::WebhookPost;
use super::AppState;
use crate::store::webhook_hooks::WebhookPostAdmission;
use crate::store::webhook_inbox::{PendingWebhookMessage, WebhookFailureCode, WebhookTarget};
use crate::webhook_inbox::{EnqueueError, WebhookMessageSink};
use crate::webhook_runner::AgentRoster;
use serde_json::json;

impl crate::webhook_runner::SharedAgents for super::AppMutex {
    type Agents = AppState;
    fn lock_agents(&self) -> impl std::ops::DerefMut<Target = AppState> + '_ {
        self.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl WebhookMessageSink for AppState {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String> {
        Ok(self.operation_receipt(operation_id)?.is_some())
    }

    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError> {
        self.unreachable_target(&message.binding.target)
            .map_or(Ok(()), |code| Err(EnqueueError::Refused(code)))?;
        let target = &message.binding.target;
        let params = json!({
            "entity_id": target.entity_id,
            "agent_id": target.agent_id,
            "operation_id": message.operation_id,
            "body": message.agent_input,
        });
        let project_id = self
            .projects
            .project_id_of(&target.entity_id)
            .ok_or(EnqueueError::Refused(WebhookFailureCode::TargetMismatch))?;
        let webhook = WebhookPost {
            provenance: message.provenance(),
            admission: WebhookPostAdmission {
                call: message.id.clone(),
                binding: message.binding.clone(),
                project_id: project_id.to_owned(),
            },
        };
        self.thread_post_from_webhook(&params, webhook)
            .map(|_| ())
            .map_err(|error| {
                let code = error
                    .strip_prefix("run store: ")
                    .or_else(|| error.strip_prefix("task store: "))
                    .and_then(|error| error.strip_prefix("webhook post refused: "))
                    .and_then(|code| code.parse().ok());
                code.map_or(EnqueueError::Retry(error), EnqueueError::Refused)
            })
    }
}

/// The runner hands `enqueue` a copy bound to the hook's run; the stored
/// call names the hosted project. This answers, under the same app lock as
/// the post that follows it, whether that run still belongs to the project.
impl AgentRoster for AppState {
    fn webhook_target_refusal(
        &self,
        project_id: &str,
        target: &WebhookTarget,
    ) -> Option<WebhookFailureCode> {
        self.unreachable_target(target).or_else(|| {
            (self.projects.project_id_of(&target.entity_id) != Some(project_id))
                .then_some(WebhookFailureCode::TargetMismatch)
        })
    }
}

impl AppState {
    /// Why no post to this run's agent can ever land, if none can: the run
    /// or agent is gone, or the run's conversation is closed.
    fn unreachable_target(&self, target: &WebhookTarget) -> Option<WebhookFailureCode> {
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
