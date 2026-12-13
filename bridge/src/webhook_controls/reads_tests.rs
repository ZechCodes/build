//! Settings reads: hosted pages with this bridge's progress overlaid.

use super::fake::FakeHosted;
use super::*;
use crate::http::hosted::webhook_device::{HostedCall, HostedHook};
use crate::store::webhook_inbox::{SealedWebhookCall, WebhookBinding, WebhookCallId};
use std::collections::HashMap;

fn controls(dir: &std::path::Path) -> HookControls<FakeHosted> {
    let identity = crate::identity::generate("reads test");
    HookControls::new(HookControlsConfig {
        store: crate::store::Store::new(&dir.join("build.db")).unwrap(),
        api: FakeHosted::new(4),
        keys: crate::webhook_crypto::RecipientKeyStore::new(dir.join("keys.json"), "dev-1"),
        scripts: crate::webhook_handler::ScriptStore::open(&dir.join("handlers")).unwrap(),
        identity_private_key_b64: identity.identity_private_key_b64.clone(),
        issuer: "https://build.example".into(),
    })
}

fn hosted_call(delivery_id: &str, status: &str) -> HostedCall {
    serde_json::from_value(serde_json::json!({
        "delivery_id": delivery_id, "status": status, "received_at_ms": 2_000,
        "expires_at_ms": 9_000, "stored_at_ms": 2_100, "closed_at_ms": null,
        "closed_code": null, "settled_at_ms": null, "failure_code": null, "body_bytes": 64
    }))
    .unwrap()
}

fn hosted_hook(last_call: Option<HostedCall>) -> HostedHook {
    let mut hook: HostedHook = serde_json::from_value(serde_json::json!({
        "hook_id": "hk_1", "label": "CI", "state": "active", "project_id": "proj-1",
        "target_agent_id": "agent-1", "handler_revision": "sha256:x",
        "created_at_ms": 1_000, "pending_count": 1, "oldest_pending_received_at_ms": 3_000,
        "stored_count": 1, "oldest_stored_received_at_ms": 2_000, "credential_version": 1,
        "rotated_at_ms": 1_000, "previous_valid_until_ms": null
    }))
    .unwrap();
    hook.last_call = last_call;
    hook
}

fn accept_and_claim(store: &crate::store::Store, delivery_id: &str) {
    store
        .webhook_accept(&SealedWebhookCall {
            id: WebhookCallId {
                device_id: "dev-1".into(),
                device_epoch: 4,
                delivery_id: delivery_id.into(),
            },
            binding: WebhookBinding {
                hook_id: "hk_1".into(),
                handler_revision: format!("sha256:{}", "ab".repeat(32)),
                key_version: 1,
                target: WebhookTarget {
                    entity_id: "run-agent-1".into(),
                    agent_id: "agent-1".into(),
                },
            },
            received_at_ms: 2_000,
            sealed: b"sealed".to_vec(),
        })
        .unwrap();
    store.webhook_claim_next(2_500, 60_000).unwrap().unwrap();
}

#[tokio::test]
async fn a_hook_page_names_the_agent_and_overlays_the_running_last_call() {
    let dir = tempfile::tempdir().unwrap();
    let controls = controls(dir.path());
    accept_and_claim(&controls.store, "d-1");
    controls.api.with(|s| {
        s.listed_hooks = vec![hosted_hook(Some(hosted_call("d-1", "stored")))];
    });
    let names = HashMap::from([("agent-1".to_owned(), "Builder".to_owned())]);

    let page = controls
        .list(Some("proj-1"), Some("c-1"), 20, &names)
        .await
        .unwrap();
    let query = controls.api.with(|s| s.hooks_query.clone()).unwrap();
    assert_eq!(query, (Some("proj-1".into()), Some("c-1".into()), 20));
    assert_eq!(page.next_cursor.as_deref(), Some("next-hooks"));
    let hook = &page.hooks[0];
    assert_eq!(hook.target.agent_name.as_deref(), Some("Builder"));
    assert_eq!(hook.pending.count, 2);
    let last = hook.last_call.as_ref().unwrap();
    assert_eq!((last.state.as_str(), last.attempts), ("running", 1));
}

#[tokio::test]
async fn a_call_page_overlays_local_progress_and_a_failed_read_has_no_local_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let controls = controls(dir.path());
    accept_and_claim(&controls.store, "d-1");
    controls.api.with(|s| {
        s.listed_calls = vec![hosted_call("d-1", "stored"), hosted_call("d-2", "pending")];
    });

    let page = controls.calls("hk_1", None, 50).await.unwrap();
    let states: Vec<_> = page.calls.iter().map(|call| call.state.as_str()).collect();
    assert_eq!(states, ["running", "pending"]);
    assert_eq!(page.next_cursor, None);

    controls.api.with(|s| s.unavailable = true);
    let names = HashMap::new();
    assert_eq!(
        controls.calls("hk_1", None, 50).await.unwrap_err(),
        ControlError::Unavailable
    );
    assert_eq!(
        controls.list(None, None, 50, &names).await.unwrap_err(),
        ControlError::Unavailable
    );
}
