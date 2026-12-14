use super::fake::FakeHosted;
use super::*;
use crate::store::webhook_hooks::WebhookHookState;
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

const ISSUER: &str = "https://build.example";
const DEVICE: &str = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

struct Fixture {
    dir: tempfile::TempDir,
    controls: Arc<HookControls<FakeHosted>>,
    /// The key clock the controls read, in ms.
    clock: Arc<AtomicU64>,
}

impl Fixture {
    fn new() -> Self {
        Self::with_scripts(|root| crate::webhook_handler::ScriptStore::open(root).unwrap())
    }

    fn unsupported() -> Self {
        Self::with_scripts(|root| {
            crate::webhook_handler::ScriptStore::open_unsupported_for_tests(root).unwrap()
        })
    }

    fn with_scripts(
        open: impl FnOnce(&std::path::Path) -> crate::webhook_handler::ScriptStore,
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path().join("build.db")).unwrap();
        let identity = crate::identity::generate("controls test");
        let controls = HookControls::new(HookControlsConfig {
            store,
            api: FakeHosted::new(4),
            keys: crate::webhook_crypto::RecipientKeyStore::new(
                dir.path().join("keys.json"),
                DEVICE,
            ),
            scripts: open(&dir.path().join("handlers")),
            identity_private_key_b64: identity.identity_private_key_b64.clone(),
            issuer: ISSUER.into(),
        });
        let clock = Arc::new(AtomicU64::new(1_000));
        let reading = clock.clone();
        let controls = controls.with_key_clock(Arc::new(move || reading.load(Ordering::SeqCst)));
        Self {
            dir,
            controls: Arc::new(controls),
            clock,
        }
    }

    /// The change a registry write to `hook_id` publishes, at the current
    /// revision.
    async fn changed(&self, hook_id: &str) -> WebhookChange {
        WebhookChange {
            project_id: Some("proj-1".into()),
            hook_ids: vec![hook_id.to_owned()],
            revision: self.controls.store.webhook_hooks_revision().await.unwrap(),
            truncated: false,
        }
    }

    async fn state(&self, hook_id: &str) -> WebhookHookState {
        self.controls
            .store
            .webhook_hook(hook_id)
            .await
            .unwrap()
            .unwrap()
            .state
    }

    /// This device's retired hooks whose hosted revocation is unconfirmed.
    async fn awaiting(&self) -> Vec<String> {
        let records = self
            .controls
            .store
            .webhook_hooks_awaiting_revocation(DEVICE);
        let records = records.await.unwrap();
        records
            .into_iter()
            .map(|r| r.hook_id.unwrap_or(r.registration_key))
            .collect()
    }

    fn hosted(&self) -> &FakeHosted {
        &self.controls.api
    }

    fn script(&self, name: &str, body: &str) -> std::path::PathBuf {
        let path = self.dir.path().join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        path
    }

    fn request(&self, agent: &str, label: &str, script: &std::path::Path) -> HookRequest {
        HookRequest {
            project_id: "proj-1".into(),
            target: WebhookTarget {
                entity_id: format!("run-{agent}"),
                agent_id: agent.into(),
            },
            script: script.to_owned(),
            label: label.into(),
        }
    }
}

#[tokio::test]
async fn an_unsupported_platform_is_refused_before_any_key_or_secret_exists() {
    let fx = Fixture::unsupported();
    let script = fx.script("ci.sh", "cat");
    let error = fx
        .controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap_err();

    assert_eq!(error, ControlError::Unsupported);
    fx.hosted().with(|s| {
        assert_eq!((s.register_calls, s.published.len()), (0, 0));
    });
    assert!(!fx.dir.path().join("keys.json").exists());
}

/// Every hook row in the store, whatever its state.
fn hook_rows(fx: &Fixture) -> i64 {
    fx.controls
        .store
        .writer_for_test()
        .query_row("SELECT COUNT(*) FROM webhook_hooks", [], |row| row.get(0))
        .unwrap()
}

/// A hook registered before this device could no longer confine scripts
/// (an older build, another platform) stays listable and deletable; a new
/// registration leaves no local row and no hosted hook or secret.
#[tokio::test]
async fn an_unsupported_platform_keeps_existing_hooks_manageable_and_registers_nothing() {
    let fx = Fixture::unsupported();
    let store = &fx.controls.store;
    store
        .webhook_hook_reserve(&crate::store::webhook_hooks::NewWebhookHook {
            registration_key: "reg-1".into(),
            device_id: DEVICE.into(),
            device_epoch: 4,
            project_id: "proj-1".into(),
            target: WebhookTarget {
                entity_id: "run-agent-1".into(),
                agent_id: "agent-1".into(),
            },
            handler_revision: format!("sha256:{}", "ab".repeat(32)),
            label: "CI".into(),
            reserved_at_ms: 500,
        })
        .unwrap();
    store.webhook_hook_activate("reg-1", "hk_1", 600).unwrap();
    fx.hosted()
        .with(|s| s.listed_hooks = vec![listed("hk_1", "active")]);

    let script = fx.script("ci.sh", "cat");
    let error = fx
        .controls
        .register(fx.request("agent-2", "Deploy", &script), 1_000)
        .await
        .unwrap_err();
    assert_eq!(error, ControlError::Unsupported);
    assert_eq!(hook_rows(&fx), 1, "the refused registration left a row");
    fx.hosted().with(|s| {
        assert_eq!(s.register_calls, 0);
        assert!(s.hooks.is_empty(), "a hosted hook (and its secret) exists");
        assert!(s.published.is_empty());
    });

    let names = std::collections::HashMap::new();
    let page = fx.controls.list(None, None, 20, &names).await.unwrap();
    let listed: Vec<&str> = page.hooks.iter().map(|h| h.hook_id.as_str()).collect();
    assert_eq!(listed, ["hk_1"]);

    fx.controls.delete("hk_1", 0, "op-1").await.unwrap();
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
    fx.hosted().with(|s| assert_eq!(s.deleted, ["hk_1"]));
}

#[tokio::test]
async fn a_registration_publishes_the_key_and_discards_the_creation_secret() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let created = fx
        .controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();

    assert_eq!(created.hook_id, "hk_1");
    assert_eq!(created.endpoint, "https://build.example/api/webhooks/calls");
    assert_eq!(created.header_name, "X-Build-Webhook-Token");
    let shown = format!("{created:?} {}", serde_json::to_string(&created).unwrap());
    assert!(!shown.contains("whsec"), "{shown}");

    let record = fx
        .controls
        .store
        .webhook_hook("hk_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(record.state, WebhookHookState::Active);
    assert!(
        !record.credential_issued,
        "the creation secret was never shown"
    );
    fx.hosted().with(|s| {
        assert_eq!(s.published.len(), 1);
        assert_eq!(s.published[0].device_epoch, 4);
    });
}

#[tokio::test]
async fn a_lost_key_publication_reply_republishes_the_same_key() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.hosted().with(|s| s.lose_next_publish = true);
    let error = fx
        .controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap_err();
    assert_eq!(error, ControlError::Unavailable);

    fx.controls
        .register(fx.request("agent-1", "CI", &script), 2_000)
        .await
        .unwrap();
    fx.hosted()
        .with(|s| assert_eq!(s.published.len(), 1, "one key, one version"));
    let keyring = fx.controls.keys.load().unwrap().unwrap();
    assert_eq!(keyring.published_version(4), Some(1));
}

#[tokio::test]
async fn a_lost_registration_reply_recovers_the_same_hook() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.hosted().with(|s| s.lose_next_register = true);
    let first = fx
        .controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await;
    assert_eq!(first.unwrap_err(), ControlError::Unavailable);

    let again = fx
        .controls
        .register(fx.request("agent-1", "CI", &script), 2_000)
        .await
        .unwrap();
    assert_eq!(again.hook_id, "hk_1");
    assert!(
        again.created,
        "the agent's first success reports the hook new"
    );
    fx.hosted().with(|s| {
        assert_eq!(s.hooks.len(), 1, "never a second hook");
        assert_eq!(s.register_calls, 2);
    });
}

#[tokio::test]
async fn repeating_a_finished_registration_returns_the_hook_without_calling_out() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = || fx.request("agent-1", "CI", &script);
    let first = fx.controls.register(request(), 1_000).await.unwrap();
    let again = fx.controls.register(request(), 2_000).await.unwrap();
    assert_eq!(again.hook_id, first.hook_id);
    assert!(!again.created);
    fx.hosted().with(|s| assert_eq!(s.register_calls, 1));
}

#[tokio::test]
async fn the_same_label_with_another_script_is_refused_locally() {
    let fx = Fixture::new();
    let first = fx.script("a.sh", "cat");
    let second = fx.script("b.sh", "cat; echo");
    fx.controls
        .register(fx.request("agent-1", "CI", &first), 1_000)
        .await
        .unwrap();
    let error = fx
        .controls
        .register(fx.request("agent-1", "CI", &second), 2_000)
        .await
        .unwrap_err();
    assert_eq!(error, ControlError::Conflict);
    fx.hosted().with(|s| assert_eq!(s.register_calls, 1));
}

#[tokio::test]
async fn racing_registrations_make_one_hook() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let tasks: Vec<_> = (0..6)
        .map(|_| {
            let controls = Arc::clone(&fx.controls);
            let request = fx.request("agent-1", "CI", &script);
            tokio::spawn(async move { controls.register(request, 1_000).await })
        })
        .collect();
    for task in tasks {
        assert_eq!(task.await.unwrap().unwrap().hook_id, "hk_1");
    }
    fx.hosted().with(|s| {
        assert_eq!((s.hooks.len(), s.published.len()), (1, 1));
    });
}

#[tokio::test]
async fn first_issuance_shows_the_credential_once_and_records_no_secret() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();

    let issued = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-1")
        .await
        .unwrap();
    assert_eq!(issued.secret.as_ref().unwrap().expose(), "whsec_v2");
    let record = fx
        .controls
        .store
        .webhook_hook("hk_1")
        .await
        .unwrap()
        .unwrap();
    assert!(record.credential_issued);
    assert_eq!(record.credential.key_version, 2);

    let operation = fx
        .controls
        .store
        .webhook_hook_operation("op-1")
        .await
        .unwrap()
        .unwrap();
    assert!(!operation.result.to_string().contains("whsec"));
    assert!(!format!("{issued:?}").contains("whsec"));

    let replay = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-1")
        .await
        .unwrap();
    assert!(replay.replayed);
    assert!(
        replay.secret.is_none(),
        "a repeated operation never shows it again"
    );
}

#[tokio::test]
async fn a_lost_rotation_reply_needs_a_new_operation_for_a_new_credential() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.hosted().with(|s| s.lose_next_rotate = true);
    let lost = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-1")
        .await;
    assert_eq!(lost.unwrap_err(), ControlError::Unavailable);
    assert!(fx
        .controls
        .store
        .webhook_hook_operation("op-1")
        .await
        .unwrap()
        .is_none());

    let fresh = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-2")
        .await
        .unwrap();
    assert_eq!(fresh.secret.as_ref().unwrap().expose(), "whsec_v3");
}

#[tokio::test]
async fn an_agent_deletes_only_its_own_hooks() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let mine = fx.request("agent-1", "CI", &script);
    let owner = mine.target.clone();
    fx.controls.register(mine, 1_000).await.unwrap();
    let other = WebhookTarget {
        entity_id: "run-agent-2".into(),
        agent_id: "agent-2".into(),
    };

    let refused = fx.controls.delete_own(&other, "hk_1", "op-x").await;
    assert_eq!(refused.unwrap_err(), ControlError::NotFound);
    fx.hosted().with(|s| assert!(s.deleted.is_empty()));

    fx.controls
        .delete_own(&owner, "hk_1", "op-1")
        .await
        .unwrap();
    let record = fx
        .controls
        .store
        .webhook_hook("hk_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(record.state, WebhookHookState::Revoked);
}

#[tokio::test]
async fn a_changed_pending_count_is_reported_not_overridden() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.hosted().with(|s| s.pending.insert("hk_1".into(), 3));

    let error = fx.controls.delete("hk_1", 0, "op-1").await.unwrap_err();
    assert_eq!(error, ControlError::PendingChanged(3));
    fx.controls.delete("hk_1", 3, "op-2").await.unwrap();
}

#[tokio::test]
async fn removing_a_target_marks_its_hooks_target_missing() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let target = request.target.clone();
    fx.controls.register(request, 1_000).await.unwrap();

    let changed = fx.controls.target_removed(&target).unwrap();
    assert_eq!(changed, vec!["hk_1".to_owned()]);
    let record = fx
        .controls
        .store
        .webhook_hook("hk_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(record.state, WebhookHookState::TargetMissing);
}

#[tokio::test]
async fn removing_an_entity_marks_its_hooks_and_announces_them() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let entity_id = request.target.entity_id.clone();
    fx.controls.register(request, 1_000).await.unwrap();
    let mut changes = WebhookSettings::changes(&*fx.controls);

    let changed = fx.controls.entity_removed(&entity_id).unwrap();

    assert_eq!(changed, vec!["hk_1".to_owned()]);
    let record = fx
        .controls
        .store
        .webhook_hook("hk_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(record.state, WebhookHookState::TargetMissing);
    let announced = changes.next().await.unwrap();
    assert_eq!(announced.hook_ids, ["hk_1"]);
}

#[tokio::test]
async fn a_late_first_reply_superseded_by_a_newer_rotation_reveals_nothing() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    // v3 committed and recorded while v2's first reply was still in flight.
    let newer = WebhookCredentialMeta {
        key_version: 3,
        rotated_at_ms: 9_000,
        previous_valid_until_ms: None,
    };
    fx.controls
        .store
        .webhook_hook_record_rotation("hk_1", &newer)
        .unwrap();

    let late = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-v2")
        .await
        .unwrap();
    assert!(
        late.secret.is_none(),
        "a superseded credential is never shown"
    );
    assert!(late.superseded);
    assert_eq!(
        late.credential, newer,
        "the settings row shows the current one"
    );
    let record = fx
        .controls
        .store
        .webhook_hook("hk_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(record.credential, newer);

    let replay = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-v2")
        .await
        .unwrap();
    assert!(replay.replayed && replay.secret.is_none() && replay.superseded);
    assert!(fx
        .controls
        .store
        .webhook_hook_operation("op-v2")
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn a_delete_reports_its_revocation_and_a_retry_returns_the_first_result() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.hosted().with(|s| s.pending.insert("hk_1".into(), 2));

    let first = fx.controls.delete("hk_1", 2, "op-1").await.unwrap();
    let record = fx
        .controls
        .store
        .webhook_hook("hk_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        first,
        HookDeletion {
            hook_id: "hk_1".into(),
            cancelled_pending: 2,
            revoked_at_ms: 7_000,
            revision: record.revision,
        }
    );

    fx.hosted().with(|s| s.pending.insert("hk_1".into(), 0));
    let retried = fx.controls.delete("hk_1", 2, "op-1").await.unwrap();
    assert_eq!(retried, first);
    fx.hosted().with(|s| assert_eq!(s.deleted, ["hk_1"]));
}

#[tokio::test]
async fn a_revoked_hook_refuses_new_rotations_and_deletions_as_conflicts() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.controls.delete("hk_1", 0, "op-1").await.unwrap();

    let rotate = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-2")
        .await;
    assert_eq!(rotate.unwrap_err(), ControlError::Conflict);
    let delete = fx.controls.delete("hk_1", 0, "op-3").await;
    assert_eq!(delete.unwrap_err(), ControlError::Conflict);
    let unknown = fx.controls.delete("hk_9", 0, "op-4").await;
    assert_eq!(unknown.unwrap_err(), ControlError::NotFound);
}

#[tokio::test]
async fn a_rotation_reports_the_registry_revision_it_left() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();

    let issued = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-1")
        .await
        .unwrap();
    let record = fx
        .controls
        .store
        .webhook_hook("hk_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(issued.revision, record.revision);
}

#[tokio::test]
async fn every_registry_change_is_published_once_for_its_project() {
    let fx = Fixture::new();
    let mut changes = WebhookSettings::changes(&*fx.controls);
    let script = fx.script("ci.sh", "cat");

    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    assert_eq!(changes.next().await, Some(fx.changed("hk_1").await));
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.controls
        .rotate("hk_1", RotationMode::Immediate, "op-1")
        .await
        .unwrap();
    assert_eq!(changes.next().await, Some(fx.changed("hk_1").await));
    fx.controls.delete("hk_1", 0, "op-2").await.unwrap();
    assert_eq!(changes.next().await, Some(fx.changed("hk_1").await));
    fx.controls.delete("hk_1", 0, "op-2").await.unwrap();

    let other = fx.request("agent-2", "Deploys", &script);
    let target = other.target.clone();
    fx.controls.register(other, 2_000).await.unwrap();
    assert_eq!(changes.next().await, Some(fx.changed("hk_2").await));
    fx.controls.target_removed(&target).unwrap();
    assert_eq!(changes.next().await, Some(fx.changed("hk_2").await));
}

#[tokio::test]
async fn an_agent_delete_retried_after_a_lost_reply_replays_its_result() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let owner = request.target.clone();
    fx.controls.register(request, 1_000).await.unwrap();
    let first = fx
        .controls
        .delete_own(&owner, "hk_1", "agent-delete-hk_1")
        .await
        .unwrap();

    let again = fx
        .controls
        .delete_own(&owner, "hk_1", "agent-delete-hk_1")
        .await
        .expect("the same operation replays");
    assert_eq!(again, first);
    fx.hosted().with(|s| assert_eq!(s.deleted.len(), 1));

    let other = WebhookTarget {
        entity_id: owner.entity_id.clone(),
        agent_id: "agent-2".into(),
    };
    let hidden = fx
        .controls
        .delete_own(&other, "hk_1", "agent-delete-hk_1")
        .await;
    assert_eq!(hidden.unwrap_err(), ControlError::NotFound);
}

fn listed(hook_id: &str, state: &str) -> crate::http::hosted::webhook_device::HostedHook {
    serde_json::from_value(serde_json::json!({
        "hook_id": hook_id, "label": "CI", "state": state, "project_id": "proj-1",
        "target_agent_id": "agent-1", "handler_revision": "sha256:x",
        "created_at_ms": 1_000, "pending_count": 0, "oldest_pending_received_at_ms": null,
        "stored_count": 0, "oldest_stored_received_at_ms": null, "credential_version": 1,
        "rotated_at_ms": 1_000, "previous_valid_until_ms": null
    }))
    .unwrap()
}

#[tokio::test]
async fn a_target_retired_before_registration_is_refused_without_calling_out() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    fx.controls.target_removed(&request.target).unwrap();

    let refused = fx.controls.register(request, 1_000).await;
    assert_eq!(refused.unwrap_err(), ControlError::TargetMissing);
    fx.hosted().with(|s| assert_eq!(s.register_calls, 0));
}

#[tokio::test]
async fn a_target_retired_while_registering_has_its_hosted_hook_revoked() {
    let fx = Fixture::new();
    let mut changes = WebhookSettings::changes(&*fx.controls);
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let (store, target) = (fx.controls.store.clone(), request.target.clone());
    fx.hosted().with(|s| {
        s.pending.insert("hk_1".into(), 2);
        s.during_register = Some(Box::new(move || {
            store.webhook_hooks_target_removed(&target).unwrap();
        }));
    });

    let refused = fx.controls.register(request, 1_000).await;
    assert_eq!(refused.unwrap_err(), ControlError::TargetMissing);
    fx.hosted().with(|s| assert_eq!(s.deleted, ["hk_1"]));
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
    assert_eq!(changes.next().await, Some(fx.changed("hk_1").await));
}

#[tokio::test]
async fn a_reservation_retired_after_a_lost_reply_is_revoked_at_the_next_boot() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let target = request.target.clone();
    fx.hosted().with(|s| s.lose_next_register = true);
    let lost = fx.controls.register(request, 1_000).await;
    assert_eq!(lost.unwrap_err(), ControlError::Unavailable);
    fx.controls.target_removed(&target).unwrap();

    // The first boot cannot reach the hosted side: the cleanup record stays.
    fx.hosted().with(|s| s.unavailable = true);
    fx.controls.reconcile(&HashSet::new(), 2_000).await;
    assert_eq!(fx.awaiting().await.len(), 1);

    fx.hosted().with(|s| s.unavailable = false);
    fx.controls.reconcile(&HashSet::new(), 3_000).await;
    fx.hosted().with(|s| assert_eq!(s.deleted, ["hk_1"]));
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
    assert!(fx.awaiting().await.is_empty());
}

#[tokio::test]
async fn an_orphan_the_hosted_side_never_kept_is_dropped() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let target = request.target.clone();
    fx.hosted().with(|s| s.lose_next_register = true);
    let _ = fx.controls.register(request, 1_000).await;
    fx.controls.target_removed(&target).unwrap();
    // Deleted on the hosted side meanwhile: the same key now conflicts.
    fx.hosted().with(|s| s.deleted.push("hk_1".into()));

    fx.controls.reconcile(&HashSet::new(), 2_000).await;
    assert!(fx.awaiting().await.is_empty());
}

#[tokio::test]
async fn the_next_registration_cleans_orphans_first() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let target = request.target.clone();
    fx.hosted().with(|s| s.lose_next_register = true);
    let _ = fx.controls.register(request, 1_000).await;
    fx.controls.target_removed(&target).unwrap();

    fx.controls
        .register(fx.request("agent-2", "Deploys", &script), 2_000)
        .await
        .unwrap();
    fx.hosted().with(|s| assert_eq!(s.deleted, ["hk_1"]));
}

#[tokio::test]
async fn removing_a_target_retires_locally_then_revokes_its_hosted_hook() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let target = request.target.clone();
    fx.controls.register(request, 1_000).await.unwrap();
    fx.hosted().with(|s| s.pending.insert("hk_1".into(), 2));

    // The local retirement needs no network.
    fx.hosted().with(|s| s.unavailable = true);
    assert_eq!(fx.controls.target_removed(&target).unwrap(), ["hk_1"]);
    assert_eq!(fx.state("hk_1").await, WebhookHookState::TargetMissing);
    fx.controls.retire_upstream(2_000).await;
    assert_eq!(fx.awaiting().await, ["hk_1"]);

    fx.hosted().with(|s| s.unavailable = false);
    fx.controls.retire_upstream(3_000).await;
    fx.hosted().with(|s| assert_eq!(s.deleted, ["hk_1"]));
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
    assert!(fx.awaiting().await.is_empty());
}

#[tokio::test]
async fn a_failed_revocation_is_retried_at_the_next_boot() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let target = request.target.clone();
    fx.controls.register(request, 1_000).await.unwrap();
    fx.hosted().with(|s| s.unavailable = true);
    fx.controls.target_removed(&target).unwrap();
    fx.controls.retire_upstream(2_000).await;

    fx.hosted().with(|s| s.unavailable = false);
    fx.controls.reconcile(&HashSet::new(), 3_000).await;
    fx.hosted().with(|s| assert_eq!(s.deleted, ["hk_1"]));
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
}

#[tokio::test]
async fn a_failed_revocation_is_retried_at_the_next_registration() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let target = request.target.clone();
    fx.controls.register(request, 1_000).await.unwrap();
    fx.hosted().with(|s| s.unavailable = true);
    fx.controls.target_removed(&target).unwrap();
    fx.controls.retire_upstream(2_000).await;

    fx.hosted().with(|s| s.unavailable = false);
    fx.controls
        .register(fx.request("agent-2", "Deploys", &script), 3_000)
        .await
        .unwrap();
    fx.hosted().with(|s| assert_eq!(s.deleted, ["hk_1"]));
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
}

#[tokio::test]
async fn a_late_reply_whose_revocation_is_lost_is_retried_with_the_same_request() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    let request = fx.request("agent-1", "CI", &script);
    let (store, target) = (fx.controls.store.clone(), request.target.clone());
    fx.hosted().with(|s| {
        s.pending.insert("hk_1".into(), 1);
        s.lose_next_delete = true;
        s.during_register = Some(Box::new(move || {
            store.webhook_hooks_target_removed(&target).unwrap();
        }));
    });

    let refused = fx.controls.register(request, 1_000).await;
    assert_eq!(refused.unwrap_err(), ControlError::Unavailable);
    assert_eq!(fx.state("hk_1").await, WebhookHookState::TargetMissing);
    assert_eq!(fx.awaiting().await, ["hk_1"]);

    fx.controls.reconcile(&HashSet::new(), 2_000).await;
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
    fx.hosted().with(|s| {
        assert_eq!(s.deleted, ["hk_1"]);
        let sent: Vec<u64> = s.delete_calls.iter().map(|call| call.1).collect();
        assert_eq!(sent, [0, 1, 1], "the retry repeats the committed request");
    });
}

#[tokio::test]
async fn retirement_never_touches_another_pairings_hooks() {
    let fx = Fixture::new();
    let store = &fx.controls.store;
    let mut old = crate::store::webhook_hooks::NewWebhookHook {
        registration_key: "reg-old".into(),
        device_id: "0d1e2f3a-4b5c-4d6e-8f9a-0b1c2d3e4f5a".into(),
        device_epoch: 3,
        project_id: "proj-1".into(),
        target: WebhookTarget {
            entity_id: "run-agent-1".into(),
            agent_id: "agent-1".into(),
        },
        handler_revision: format!("sha256:{}", "ab".repeat(32)),
        label: "Old".into(),
        reserved_at_ms: 500,
    };
    store.webhook_hook_reserve(&old).unwrap();
    store
        .webhook_hook_activate("reg-old", "hk_old", 600)
        .unwrap();
    old.registration_key = "reg-old-2".into();
    old.label = "Unanswered".into();
    store.webhook_hook_reserve(&old).unwrap();
    fx.controls.target_removed(&old.target).unwrap();

    fx.controls.retire_upstream(1_000).await;
    fx.controls.reconcile(&HashSet::new(), 2_000).await;
    fx.hosted().with(|s| {
        assert!(s.delete_calls.is_empty());
        assert_eq!(s.register_calls, 0);
    });
    assert_eq!(fx.state("hk_old").await, WebhookHookState::PairingReplaced);
}

#[tokio::test]
async fn a_delete_another_attempt_committed_first_is_not_published_twice() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    let mut changes = WebhookSettings::changes(&*fx.controls);
    let store = fx.controls.store.clone();
    fx.hosted().with(|s| {
        s.during_delete = Some(Box::new(move || {
            let operation = WebhookHookOperation {
                operation_id: "op-1".into(),
                kind: WebhookOperationKind::Delete,
                hook_id: "hk_1".into(),
                result: serde_json::json!({"cancelled": 0, "deleted_at_ms": 7_000}),
            };
            let committed = store
                .webhook_hook_finish_operation(&operation, Some(WebhookHookState::Revoked), None)
                .unwrap();
            assert!(committed, "the other attempt commits first");
        }));
    });

    let deleted = fx.controls.delete("hk_1", 0, "op-1").await.unwrap();
    assert_eq!(deleted.revoked_at_ms, 7_000);
    // The next change published is another hook's: hk_1's was not repeated.
    let other = fx.request("agent-2", "Deploys", &script);
    fx.controls.register(other, 2_000).await.unwrap();
    assert_eq!(changes.next().await, Some(fx.changed("hk_2").await));
}

#[tokio::test]
async fn a_lost_delete_reply_is_retried_with_its_first_request() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.hosted().with(|s| {
        s.pending.insert("hk_1".into(), 2);
        s.lose_next_delete = true;
    });
    let lost = fx.controls.delete("hk_1", 2, "op-1").await;
    assert_eq!(lost.unwrap_err(), ControlError::Unavailable);

    // The caller's refreshed count is not what the hosted side committed.
    let retried = fx.controls.delete("hk_1", 0, "op-1").await.unwrap();
    assert_eq!(retried.cancelled_pending, 2);
    fx.hosted().with(|s| {
        let sent: Vec<u64> = s.delete_calls.iter().map(|call| call.1).collect();
        assert_eq!(sent, [2, 2]);
    });
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
}

#[tokio::test]
async fn a_refused_delete_of_a_hook_the_hosted_list_shows_revoked_settles_locally() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.hosted().with(|s| {
        s.deleted.push("hk_1".into());
        s.listed_hooks = vec![listed("hk_1", "revoked")];
    });

    let settled = fx.controls.delete("hk_1", 0, "op-1").await.unwrap();
    assert_eq!(settled.cancelled_pending, 0);
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
    assert_eq!(
        fx.controls.delete("hk_1", 0, "op-1").await.unwrap(),
        settled
    );
}

#[tokio::test]
async fn an_operation_conflict_alone_does_not_revoke_a_listed_active_hook() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.hosted().with(|s| {
        let other = crate::http::hosted::webhook_device::Deletion {
            hook_id: "hk_9".into(),
            cancelled: 0,
            deleted_at_ms: 7_000,
            replayed: false,
        };
        s.deletions.insert("op-1".into(), ("hk_9".into(), 0, other));
        s.listed_hooks = vec![listed("hk_1", "active")];
    });

    let refused = fx.controls.delete("hk_1", 0, "op-1").await;
    assert_eq!(refused.unwrap_err(), ControlError::Conflict);
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Active);
    // A hook absent from every hosted page is gone.
    fx.hosted().with(|s| s.listed_hooks.clear());
    fx.controls.delete("hk_1", 0, "op-1").await.unwrap();
    assert_eq!(fx.state("hk_1").await, WebhookHookState::Revoked);
}

#[tokio::test]
async fn another_pairings_hook_stays_readable_and_cannot_change() {
    let fx = Fixture::new();
    let store = &fx.controls.store;
    store
        .webhook_hook_reserve(&crate::store::webhook_hooks::NewWebhookHook {
            registration_key: "reg-old".into(),
            device_id: "0d1e2f3a-4b5c-4d6e-8f90-a1b2c3d4e5f6".into(),
            device_epoch: 3,
            project_id: "proj-1".into(),
            target: WebhookTarget {
                entity_id: "run-agent-1".into(),
                agent_id: "agent-1".into(),
            },
            handler_revision: format!("sha256:{}", "ab".repeat(32)),
            label: "Old".into(),
            reserved_at_ms: 500,
        })
        .unwrap();
    store
        .webhook_hook_activate("reg-old", "hk_old", 600)
        .unwrap();
    let before = store.webhook_hook("hk_old").await.unwrap().unwrap();

    let rotate = fx
        .controls
        .rotate("hk_old", RotationMode::Immediate, "op-1")
        .await;
    assert_eq!(rotate.unwrap_err(), ControlError::Conflict);
    let delete = fx.controls.delete("hk_old", 0, "op-2").await;
    assert_eq!(delete.unwrap_err(), ControlError::Conflict);
    fx.hosted().with(|s| assert!(s.delete_calls.is_empty()));
    assert_eq!(store.webhook_hook("hk_old").await.unwrap().unwrap(), before);

    fx.controls.reconcile(&HashSet::new(), 1_000).await;
    assert_eq!(fx.state("hk_old").await, WebhookHookState::PairingReplaced);
}

#[tokio::test]
async fn a_replayed_rotation_first_recorded_here_is_published() {
    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    let mut changes = WebhookSettings::changes(&*fx.controls);
    fx.hosted().with(|s| s.lose_next_rotate = true);
    let lost = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-1")
        .await;
    assert_eq!(lost.unwrap_err(), ControlError::Unavailable);

    let replayed = fx
        .controls
        .rotate("hk_1", RotationMode::Immediate, "op-1")
        .await
        .unwrap();
    assert!(replayed.replayed);
    assert_eq!(changes.next().await, Some(fx.changed("hk_1").await));
}

/// A registration that waited (on the registration lock, orphan cleanup or a
/// slow hosted reply) retires the older key when its replacement is
/// confirmed, not when the registration began: the retention window starts
/// once the hosted side no longer seals to the old key.
#[tokio::test]
async fn a_delayed_confirmation_starts_the_old_keys_retention_when_it_lands() {
    use crate::webhook_crypto::{test_seal, EnvelopeHeader, RETIRED_KEY_RETENTION_MS};
    use base64::Engine;
    use std::collections::BTreeSet;
    const HOUR_MS: u64 = 60 * 60 * 1000;

    let fx = Fixture::new();
    let script = fx.script("ci.sh", "cat");
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    let old_public = fx.hosted().with(|s| s.published[0].public_key.clone());

    // Re-paired: the next registration publishes a key for epoch 5. It
    // sampled its time at `began`; the hosted side takes two hours to answer
    // the publication, so the clock moves only while that reply is pending.
    let began = 10_000_000;
    let confirmed = began + 2 * HOUR_MS;
    fx.clock.store(began, Ordering::SeqCst);
    let clock = fx.clock.clone();
    fx.hosted().with(|s| {
        s.epoch = 5;
        s.during_publish = Some(Box::new(move || clock.store(confirmed, Ordering::SeqCst)));
    });
    fx.controls
        .register(fx.request("agent-2", "CI 2", &script), began)
        .await
        .unwrap();
    assert!(
        fx.hosted().with(|s| s.during_publish.is_none()),
        "the publication reply was the one delayed"
    );

    let header = EnvelopeHeader {
        device_id: DEVICE.into(),
        hook_id: "hk_1".into(),
        delivery_id: "late".into(),
        handler_revision: "sha256:00".into(),
        device_epoch: 4,
        key_version: 1,
        received_at_ms: confirmed - 1,
    };
    let public = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(&old_public)
        .unwrap();
    let late_call = test_seal::seal(&public, &header, &test_seal::plaintext(&[], b"{}"));

    let mut keyring = fx.controls.keys.load().unwrap().unwrap();
    let none = BTreeSet::new();
    assert!(
        keyring
            .prune(began + RETIRED_KEY_RETENTION_MS, &none)
            .is_empty(),
        "the old cutoff, measured from when registration began, keeps the key"
    );
    assert!(
        keyring.open(&late_call, &header).is_ok(),
        "a late call still opens"
    );
    let cutoff = confirmed + RETIRED_KEY_RETENTION_MS;
    assert!(keyring.prune(cutoff - 1, &none).is_empty());
    assert!(
        keyring.prune(cutoff, &BTreeSet::from([1])).is_empty(),
        "a sealed receipt keeps its key past the cutoff"
    );
    assert!(keyring.open(&late_call, &header).is_ok());
    assert_eq!(keyring.prune(cutoff, &none), vec![1]);
}
