//! The runner's target checks: the connection's hook list, the local
//! registry and the agent roster, each able to refuse a call.

use crate::store::webhook_hooks::{WebhookHookRecord, WebhookHookState};
use crate::store::webhook_inbox::{WebhookBinding, WebhookCallId, WebhookFailureCode};
use crate::store::Store;
use crate::webhook_inbox::{TargetCheck, WebhookTargets};

/// The hook as this device last committed it. A hook is delivered to only
/// while it is active, for this pairing, bound to the project, agent and
/// script revision the call carries. The call's `target.entity_id` is the
/// hosted hook's project id (the socket stores what the hosted side sends);
/// the run the agent lives in is known only to this registry.
///
/// `Err` means the registry could not be read at all, so it is the same for
/// every call: the inbox leaves the call untouched and charges no attempt,
/// and there is no per-call deferral to manage.
#[derive(Clone)]
pub struct LocalRegistry {
    store: Store,
}

impl LocalRegistry {
    pub fn new(store: Store) -> Self {
        Self { store }
    }
}

impl WebhookTargets for LocalRegistry {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> Result<TargetCheck, String> {
        let hook = self
            .store
            .webhook_hook_for_delivery(&binding.hook_id)
            .map_err(|_| "webhook registry unavailable".to_owned())?;
        Ok(match hook {
            Some(hook) => registry_check(&hook, id, binding),
            None => TargetCheck::Refuse(WebhookFailureCode::HookRevoked),
        })
    }
}

fn registry_check(
    hook: &WebhookHookRecord,
    id: &WebhookCallId,
    binding: &WebhookBinding,
) -> TargetCheck {
    let same_pairing = hook.device_id == id.device_id && hook.device_epoch == id.device_epoch;
    let refusal = match hook.state {
        _ if !same_pairing => Some(WebhookFailureCode::HookRevoked),
        WebhookHookState::Active => None,
        WebhookHookState::TargetMissing => Some(WebhookFailureCode::TargetMissing),
        _ => Some(WebhookFailureCode::HookRevoked),
    };
    // The hosted hook names the project; the run behind it is local only.
    let bound = hook.project_id == binding.target.entity_id
        && hook.target.agent_id == binding.target.agent_id
        && hook.handler_revision == binding.handler_revision;
    match refusal {
        Some(code) => TargetCheck::Refuse(code),
        None if bound => TargetCheck::Deliver,
        None => TargetCheck::Refuse(WebhookFailureCode::TargetMismatch),
    }
}

/// Every check in order; the first refusal or outage wins.
pub struct AllOf<'a>(pub &'a [&'a dyn WebhookTargets]);

impl WebhookTargets for AllOf<'_> {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> Result<TargetCheck, String> {
        for targets in self.0 {
            if let refused @ TargetCheck::Refuse(_) = targets.check(id, binding)? {
                return Ok(refused);
            }
        }
        Ok(TargetCheck::Deliver)
    }
}
