//! The local registry as the runner's target check.

use crate::store::webhook_hooks::{NewWebhookHook, WebhookHookState};
use crate::store::webhook_inbox::{
    WebhookBinding, WebhookCallId, WebhookFailureCode, WebhookTarget,
};
use crate::store::Store;
use crate::webhook_inbox::{TargetCheck, WebhookTargets};
use crate::webhook_runner::LocalRegistry;

const DEVICE: &str = "dev-1";

pub(super) fn revision() -> String {
    format!("sha256:{}", "ab".repeat(32))
}

fn target() -> WebhookTarget {
    WebhookTarget {
        entity_id: "run-1".into(),
        agent_id: "agent-1".into(),
    }
}

/// A store holding active hook `hk_1` for `target()` at epoch 4.
pub(super) fn registry() -> (tempfile::TempDir, Store, LocalRegistry) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    store
        .webhook_hook_reserve(&NewWebhookHook {
            registration_key: "reg-1".into(),
            device_id: DEVICE.into(),
            device_epoch: 4,
            project_id: "proj-1".into(),
            target: target(),
            handler_revision: revision(),
            label: "CI".into(),
            reserved_at_ms: 1_000,
        })
        .unwrap();
    store.webhook_hook_activate("reg-1", "hk_1", 2_000).unwrap();
    let registry = LocalRegistry::new(store.clone());
    (dir, store, registry)
}

/// A call as the socket stores it: the hosted hook names the project, not
/// the run, so the binding's `entity_id` is the project id.
pub(super) fn call() -> (WebhookCallId, WebhookBinding) {
    (
        WebhookCallId {
            device_id: DEVICE.into(),
            device_epoch: 4,
            delivery_id: "d1".into(),
        },
        WebhookBinding {
            hook_id: "hk_1".into(),
            handler_revision: revision(),
            key_version: 1,
            target: WebhookTarget {
                entity_id: "proj-1".into(),
                agent_id: "agent-1".into(),
            },
        },
    )
}

fn check(registry: &LocalRegistry, id: &WebhookCallId, binding: &WebhookBinding) -> TargetCheck {
    registry.check(id, binding).expect("the registry answers")
}

const REVOKED: TargetCheck = TargetCheck::Refuse(WebhookFailureCode::HookRevoked);
const MISMATCH: TargetCheck = TargetCheck::Refuse(WebhookFailureCode::TargetMismatch);

#[test]
fn an_active_hook_bound_as_the_call_says_delivers() {
    let (_dir, _store, registry) = registry();
    let (id, binding) = call();
    assert_eq!(check(&registry, &id, &binding), TargetCheck::Deliver);
}

#[test]
fn an_unknown_hook_is_revoked() {
    let (_dir, _store, registry) = registry();
    let (id, mut binding) = call();
    binding.hook_id = "hk_other".into();
    assert_eq!(check(&registry, &id, &binding), REVOKED);
}

#[test]
fn another_pairing_is_revoked() {
    let (_dir, _store, registry) = registry();
    let (mut id, binding) = call();
    id.device_epoch = 5;
    assert_eq!(check(&registry, &id, &binding), REVOKED);
    let (mut id, binding) = call();
    id.device_id = "dev-2".into();
    assert_eq!(check(&registry, &id, &binding), REVOKED);
}

#[test]
fn a_hook_that_left_active_refuses_by_its_state() {
    for (state, expected) in [
        (WebhookHookState::Revoked, REVOKED),
        (WebhookHookState::PairingReplaced, REVOKED),
        (
            WebhookHookState::TargetMissing,
            TargetCheck::Refuse(WebhookFailureCode::TargetMissing),
        ),
    ] {
        let (_dir, store, registry) = registry();
        store.webhook_hook_set_state("hk_1", state).unwrap();
        let (id, binding) = call();
        assert_eq!(check(&registry, &id, &binding), expected, "{state}");
    }
}

#[test]
fn a_call_bound_to_another_target_or_revision_is_a_mismatch() {
    let (_dir, _store, registry) = registry();
    let (id, mut binding) = call();
    binding.target.agent_id = "agent-2".into();
    assert_eq!(check(&registry, &id, &binding), MISMATCH);
    let (id, mut binding) = call();
    binding.target.entity_id = "proj-2".into();
    assert_eq!(check(&registry, &id, &binding), MISMATCH);
    let (id, mut binding) = call();
    binding.handler_revision = format!("sha256:{}", "cd".repeat(32));
    assert_eq!(check(&registry, &id, &binding), MISMATCH);
}

#[test]
fn a_registry_that_cannot_be_read_is_an_outage_not_a_refusal() {
    let (_dir, store, registry) = registry();
    store
        .writer_for_test()
        .execute_batch("DROP TABLE webhook_hooks")
        .unwrap();
    let (id, binding) = call();
    assert!(registry.check(&id, &binding).is_err());
}
