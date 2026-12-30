//! The runner's target checks: the connection's hook list, the local
//! registry and the agent roster, each able to refuse a call.

use crate::store::webhook_inbox::{
    WebhookBinding, WebhookCallId, WebhookFailureCode, WebhookTarget,
};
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
///
/// A hook whose stored row cannot be read (an unknown state, a negative
/// count or time) has no usable local registration, exactly like a hook
/// that is missing: its call is refused `hook_revoked` at whichever check
/// reads it, so one damaged row never holds up other hooks' calls. The row
/// and the hosted hook are left as they are, and nothing about the row is
/// logged or reported beyond that code.
#[derive(Clone)]
pub struct LocalRegistry {
    store: Store,
}

impl LocalRegistry {
    pub fn new(store: Store) -> Self {
        Self { store }
    }
}

impl LocalRegistry {
    /// The run this call's hook delivers to, from its validated active
    /// record, or why the call is refused. `Err` is a registry outage.
    pub fn resolve(
        &self,
        id: &WebhookCallId,
        binding: &WebhookBinding,
    ) -> Result<Result<WebhookTarget, WebhookFailureCode>, String> {
        let hook = self
            .store
            .webhook_hook_for_delivery(&binding.hook_id)
            .map_err(|_| "webhook registry unavailable".to_owned())?;
        Ok(hook.resolve(id, binding, &binding.target.entity_id))
    }
}

impl WebhookTargets for LocalRegistry {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> Result<TargetCheck, String> {
        Ok(match self.resolve(id, binding)? {
            Ok(_) => TargetCheck::Deliver,
            Err(code) => TargetCheck::Refuse(code),
        })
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
