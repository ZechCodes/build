//! The settings operations as blocking calls, for RPC work that runs off the
//! app lock on the blocking pool. Each call drives the hosted request on the
//! bridge's runtime from that thread; never call these from async code.

use std::collections::{HashMap, HashSet};
use std::future::Future;

use super::{
    CallList, ControlError, CreatedHook, HookControls, HookDeletion, HookList, HookRequest,
    IssuedCredential, WebhookChanges,
};
use crate::http::hosted::webhook_device::{RotationMode, WebhookDeviceApi};
use crate::store::webhook_inbox::WebhookTarget;

/// What settings may ask of this device's hooks.
pub(crate) trait WebhookSettings: Send + Sync {
    /// The device whose paired user may manage these hooks.
    fn device_id(&self) -> &str;
    /// Registry changes from now on, for `webhooks.changed`.
    fn changes(&self) -> WebhookChanges;
    fn list(
        &self,
        project_id: Option<&str>,
        cursor: Option<&str>,
        limit: u32,
        agent_names: &HashMap<String, String>,
    ) -> Result<HookList, ControlError>;
    fn calls(
        &self,
        hook_id: &str,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<CallList, ControlError>;
    fn delete(
        &self,
        hook_id: &str,
        expected_pending: u64,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError>;
    fn rotate(
        &self,
        hook_id: &str,
        mode: RotationMode,
        operation_id: &str,
    ) -> Result<IssuedCredential, ControlError>;
    /// An agent's own hook, targeting that agent.
    fn register(&self, request: HookRequest, now_ms: u64) -> Result<CreatedHook, ControlError>;
    /// An agent's delete of a hook that targets it.
    fn delete_own(
        &self,
        owner: &WebhookTarget,
        hook_id: &str,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError>;
    /// The target agent is gone; returns the hooks that changed.
    fn target_removed(&self, target: &WebhookTarget) -> Result<Vec<String>, ControlError>;
    /// Every agent of `entity_id` is gone; returns the hooks that changed.
    fn entity_removed(&self, entity_id: &str) -> Result<Vec<String>, ControlError>;
    /// Settle the registry at boot against the targets that exist.
    fn reconcile(&self, live: &HashSet<WebhookTarget>);
}

impl<A: WebhookDeviceApi + Send + Sync> WebhookSettings for HookControls<A> {
    fn device_id(&self) -> &str {
        self.keys.device_id()
    }

    fn changes(&self) -> WebhookChanges {
        self.changes.subscribe()
    }

    fn list(
        &self,
        project_id: Option<&str>,
        cursor: Option<&str>,
        limit: u32,
        agent_names: &HashMap<String, String>,
    ) -> Result<HookList, ControlError> {
        block_on(HookControls::list(
            self,
            project_id,
            cursor,
            limit,
            agent_names,
        ))?
    }

    fn calls(
        &self,
        hook_id: &str,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<CallList, ControlError> {
        block_on(HookControls::calls(self, hook_id, cursor, limit))?
    }

    fn delete(
        &self,
        hook_id: &str,
        expected_pending: u64,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError> {
        block_on(HookControls::delete(
            self,
            hook_id,
            expected_pending,
            operation_id,
        ))?
    }

    fn rotate(
        &self,
        hook_id: &str,
        mode: RotationMode,
        operation_id: &str,
    ) -> Result<IssuedCredential, ControlError> {
        block_on(HookControls::rotate(self, hook_id, mode, operation_id))?
    }

    fn register(&self, request: HookRequest, now_ms: u64) -> Result<CreatedHook, ControlError> {
        block_on(HookControls::register(self, request, now_ms))?
    }

    fn delete_own(
        &self,
        owner: &WebhookTarget,
        hook_id: &str,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError> {
        block_on(HookControls::delete_own(self, owner, hook_id, operation_id))?
    }

    fn target_removed(&self, target: &WebhookTarget) -> Result<Vec<String>, ControlError> {
        let changed = HookControls::target_removed(self, target)?;
        self.retire_upstream_now();
        Ok(changed)
    }

    fn entity_removed(&self, entity_id: &str) -> Result<Vec<String>, ControlError> {
        let changed = HookControls::entity_removed(self, entity_id)?;
        self.retire_upstream_now();
        Ok(changed)
    }

    fn reconcile(&self, live: &HashSet<WebhookTarget>) {
        let now_ms = u64::try_from(crate::agent::now_ms()).unwrap_or(u64::MAX);
        if block_on(HookControls::reconcile(self, live, now_ms)).is_err() {
            eprintln!("webhook registry reconcile could not run");
        }
    }
}

impl<A: WebhookDeviceApi + Send + Sync> HookControls<A> {
    /// After the local retirement has committed, revoke upstream; a failure
    /// leaves the hook for the next boot or registration.
    fn retire_upstream_now(&self) {
        let now_ms = u64::try_from(crate::agent::now_ms()).unwrap_or(u64::MAX);
        if block_on(self.retire_upstream(now_ms)).is_err() {
            eprintln!("webhook hosted revocation could not run");
        }
    }
}

/// Run `work` to completion on the bridge's runtime, or on a private one
/// where there is none (a synchronous test).
fn block_on<F: Future>(work: F) -> Result<F::Output, ControlError> {
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        return Ok(crate::timing::driving_runtime(|| runtime.block_on(work)));
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| ControlError::Unavailable)?;
    Ok(crate::timing::driving_runtime(|| runtime.block_on(work)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::webhook_controls::fake::FakeHosted;

    fn controls(dir: &std::path::Path) -> HookControls<FakeHosted> {
        crate::webhook_controls::reads_tests::controls(dir)
    }

    #[test]
    fn a_synchronous_caller_reads_without_a_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let settings = controls(dir.path());
        let page = WebhookSettings::calls(&settings, "hk_1", None, 20).unwrap();
        assert!(page.calls.is_empty());
        assert_eq!(WebhookSettings::device_id(&settings), "dev-1");
    }

    #[test]
    fn a_removed_target_is_revoked_upstream_after_its_local_retirement() {
        let dir = tempfile::tempdir().unwrap();
        let settings = controls(dir.path());
        let target = WebhookTarget {
            entity_id: "run-agent-1".into(),
            agent_id: "agent-1".into(),
        };
        settings
            .store
            .webhook_hook_reserve(&crate::store::webhook_hooks::NewWebhookHook {
                registration_key: "reg-1".into(),
                device_id: "dev-1".into(),
                device_epoch: 4,
                project_id: "proj-1".into(),
                target: target.clone(),
                handler_revision: format!("sha256:{}", "ab".repeat(32)),
                label: "CI".into(),
                reserved_at_ms: 1_000,
            })
            .unwrap();
        settings
            .store
            .webhook_hook_activate("reg-1", "hk_1", 1_000)
            .unwrap();

        let changed = WebhookSettings::target_removed(&settings, &target).unwrap();
        assert_eq!(changed, ["hk_1"]);
        settings.api.with(|s| assert_eq!(s.deleted, ["hk_1"]));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn the_blocking_pool_drives_the_bridge_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let settings = std::sync::Arc::new(controls(dir.path()));
        settings.api.with(|s| s.unavailable = true);
        let refused = tokio::task::spawn_blocking(move || {
            WebhookSettings::list(&*settings, None, None, 50, &HashMap::new())
        })
        .await
        .unwrap();
        assert_eq!(refused.unwrap_err(), ControlError::Unavailable);
    }
}
