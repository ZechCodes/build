//! An agent's own hooks over MCP (#1519). The project and target come from
//! the calling session's binding, never from an argument; no reply carries a
//! credential, which the user gets once from settings.
use serde::Serialize;
use serde_json::Value;

use super::{now_ms, reply};
use crate::api::v1::webhooks::{refusal_message, RevokedState};
use crate::app::{AppState, DeferredWork};
use crate::mcp::BridgeAction;
use crate::store::webhook_inbox::WebhookTarget;
use crate::webhook_controls::{ControlError, CreatedHook, HookRequest, WebhookSettings};

const CREDENTIAL_NOTE: &str =
    "The user gets this hook's credential once, from Settings, Webhooks. It is never shown to agents.";

type AgentWork =
    Box<dyn FnOnce(&dyn WebhookSettings, WebhookTarget) -> Result<Value, String> + Send>;

#[derive(Serialize)]
struct Created {
    #[serde(flatten)]
    hook: CreatedHook,
    credential: &'static str,
}

#[derive(Serialize)]
struct Deleted {
    hook_id: String,
    state: RevokedState,
    cancelled_pending: u64,
    revoked_at_ms: u64,
}

impl AppState {
    /// `create_webhook` and `delete_webhook`; `None` for any other tool.
    pub(in crate::app) fn webhook_tool_action(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        action: &BridgeAction,
    ) -> Option<Result<Value, String>> {
        let work: AgentWork = match action {
            BridgeAction::CreateWebhook { label, script } => {
                let (label, script) = (label.clone(), script.clone());
                let project_id = self.projects.project_id_of(entity_id).map(str::to_owned);
                Box::new(move |settings, target| {
                    let project_id = project_id.ok_or("this session belongs to no project")?;
                    create(
                        settings,
                        HookRequest {
                            project_id,
                            target,
                            script: script.into(),
                            label,
                        },
                    )
                })
            }
            BridgeAction::DeleteWebhook { hook_id } => {
                let hook_id = hook_id.clone();
                Box::new(move |settings, target| delete(settings, &target, &hook_id))
            }
            _ => return None,
        };
        let target = WebhookTarget {
            entity_id: entity_id.to_owned(),
            agent_id: agent_id.to_owned(),
        };
        Some(self.defer_agent_hook_work(target, work))
    }

    fn defer_agent_hook_work(
        &mut self,
        target: WebhookTarget,
        work: AgentWork,
    ) -> Result<Value, String> {
        self.webhooks
            .require()
            .map_err(|refused| refused.message().to_owned())?;
        let settings = self
            .webhook_settings
            .clone()
            .ok_or_else(|| refusal_message(ControlError::Unavailable))?;
        self.deferred_work = Some(DeferredWork::External(Box::new(move || {
            work(settings.as_ref(), target)
        })));
        Ok(Value::Null)
    }
}

fn create(settings: &dyn WebhookSettings, request: HookRequest) -> Result<Value, String> {
    let hook = settings
        .register(request, now_ms())
        .map_err(agent_refusal)?;
    reply(&Created {
        hook,
        credential: CREDENTIAL_NOTE,
    })
}

/// One operation per hook, so a retry after a lost reply replays it.
fn delete(
    settings: &dyn WebhookSettings,
    owner: &WebhookTarget,
    hook_id: &str,
) -> Result<Value, String> {
    let deleted = settings
        .delete_own(owner, hook_id, &agent_delete_operation(hook_id))
        .map_err(agent_refusal)?;
    reply(&Deleted {
        hook_id: deleted.hook_id,
        state: RevokedState::Revoked,
        cancelled_pending: deleted.cancelled_pending,
        revoked_at_ms: deleted.revoked_at_ms,
    })
}

/// The operation id an agent's delete of `hook_id` runs under, one per hook
/// so a retry replays it. Its own prefix keeps it apart from settings' ids.
fn agent_delete_operation(hook_id: &str) -> String {
    format!("agent-delete:{hook_id}")
}

/// What an agent reads when a tool is refused: what is wrong with its own
/// request said plainly, anything else in the settings wording.
fn agent_refusal(refused: ControlError) -> String {
    match refused {
        ControlError::Unsupported | ControlError::Script | ControlError::TargetMissing => {
            refused.to_string()
        }
        other => refusal_message(other),
    }
}

impl AppState {
    /// `agent_id` of `entity_id` is gone: its hooks stop dispatching. Runs
    /// whether or not webhooks are offered, off the lock, and never blocks
    /// the removal.
    pub(in crate::app) fn retire_agent_hooks(&self, entity_id: &str, agent_id: &str) {
        if let Some(retirement) = &self.webhook_retirement {
            retirement.target_removed(WebhookTarget {
                entity_id: entity_id.to_owned(),
                agent_id: agent_id.to_owned(),
            });
        }
    }

    /// Every agent of `entity_id` is gone, as [`retire_agent_hooks`](Self::retire_agent_hooks).
    pub(in crate::app) fn retire_entity_hooks(&self, entity_id: &str) {
        if let Some(retirement) = &self.webhook_retirement {
            retirement.entity_removed(entity_id.to_owned());
        }
    }
}
