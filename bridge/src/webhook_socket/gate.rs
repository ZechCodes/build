//! The revocation gate: the hook list of the current connection, as a
//! [`WebhookTargets`] check the runner composes with its own.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use super::protocol::{Hook, HookList};
use crate::store::webhook_inbox::{WebhookBinding, WebhookCallId, WebhookFailureCode};
use crate::webhook_inbox::{TargetCheck, WebhookTargets};

/// Answer while no connection has welcomed this bridge.
pub const NO_HOOK_LIST: &str = "webhook hook list unavailable: no current welcome";

/// The live hook list of the current connection, shared by clones. It is
/// empty before the first welcome and again from a disconnect until the
/// next welcome; while empty every check is a transient error, so nothing
/// runs and no attempt is charged.
#[derive(Debug, Clone, Default)]
pub struct RevocationGate {
    current: Arc<RwLock<Option<Snapshot>>>,
}

#[derive(Debug)]
struct Snapshot {
    device_id: String,
    device_epoch: u64,
    hooks: HashMap<String, Hook>,
}

impl RevocationGate {
    pub fn new() -> Self {
        Self::default()
    }

    /// Take the list a `welcome` or `hooks` frame carried for `device_id`.
    pub fn update(&self, device_id: &str, list: &HookList) {
        let hooks = list
            .hooks
            .iter()
            .map(|hook| (hook.hook_id.clone(), hook.clone()))
            .collect();
        *self.current.write().unwrap_or_else(|e| e.into_inner()) = Some(Snapshot {
            device_id: device_id.to_owned(),
            device_epoch: list.device_epoch,
            hooks,
        });
    }

    /// Forget the list: the connection that sent it is gone.
    pub fn invalidate(&self) {
        *self.current.write().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// Whether a welcome of the current connection is in force.
    pub fn is_current(&self) -> bool {
        self.current
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    /// Check a call against the list. `Err` means there is no current list.
    pub fn check(
        &self,
        id: &WebhookCallId,
        binding: &WebhookBinding,
    ) -> Result<TargetCheck, String> {
        let current = self.current.read().unwrap_or_else(|e| e.into_inner());
        let snapshot = current.as_ref().ok_or_else(|| NO_HOOK_LIST.to_owned())?;
        Ok(snapshot.check(id, binding))
    }

    /// This gate first, then `rest` for calls the gate lets through.
    pub fn then<T: WebhookTargets>(&self, rest: T) -> Gated<T> {
        Gated {
            gate: self.clone(),
            rest,
        }
    }
}

impl Snapshot {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> TargetCheck {
        let same_pairing = id.device_id == self.device_id && id.device_epoch == self.device_epoch;
        let Some(hook) = self.hooks.get(&binding.hook_id).filter(|_| same_pairing) else {
            return TargetCheck::Refuse(WebhookFailureCode::HookRevoked);
        };
        let matches = hook.project_id == binding.target.entity_id
            && hook.target_agent_id == binding.target.agent_id
            && hook.handler_revision == binding.handler_revision;
        if matches {
            TargetCheck::Deliver
        } else {
            TargetCheck::Refuse(WebhookFailureCode::TargetMismatch)
        }
    }
}

impl WebhookTargets for RevocationGate {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> Result<TargetCheck, String> {
        RevocationGate::check(self, id, binding)
    }
}

/// The gate composed in front of another check.
pub struct Gated<T> {
    gate: RevocationGate,
    rest: T,
}

impl<T: WebhookTargets> WebhookTargets for Gated<T> {
    fn check(&self, id: &WebhookCallId, binding: &WebhookBinding) -> Result<TargetCheck, String> {
        match self.gate.check(id, binding)? {
            TargetCheck::Deliver => self.rest.check(id, binding),
            refused => Ok(refused),
        }
    }
}

#[cfg(test)]
#[path = "gate_tests.rs"]
mod tests;
