use super::fake::FakeHosted;
use super::*;
use crate::store::webhook_hooks::WebhookHookState;
use std::sync::Arc;

const ISSUER: &str = "https://build.example";
const DEVICE: &str = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

struct Fixture {
    dir: tempfile::TempDir,
    controls: Arc<HookControls<FakeHosted>>,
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
        Self {
            dir,
            controls: Arc::new(controls),
        }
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

    let record = fx.controls.store.webhook_hook("hk_1").unwrap().unwrap();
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
    let record = fx.controls.store.webhook_hook("hk_1").unwrap().unwrap();
    assert!(record.credential_issued);
    assert_eq!(record.credential.key_version, 2);

    let operation = fx
        .controls
        .store
        .webhook_hook_operation("op-1")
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
    let record = fx.controls.store.webhook_hook("hk_1").unwrap().unwrap();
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
    let record = fx.controls.store.webhook_hook("hk_1").unwrap().unwrap();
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
    let record = fx.controls.store.webhook_hook("hk_1").unwrap().unwrap();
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
    let record = fx.controls.store.webhook_hook("hk_1").unwrap().unwrap();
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
    let record = fx.controls.store.webhook_hook("hk_1").unwrap().unwrap();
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
    let record = fx.controls.store.webhook_hook("hk_1").unwrap().unwrap();
    assert_eq!(issued.revision, record.revision);
}

#[tokio::test]
async fn every_registry_change_is_published_once_for_its_project() {
    let fx = Fixture::new();
    let mut changes = WebhookSettings::changes(&*fx.controls);
    let script = fx.script("ci.sh", "cat");
    let changed = |hook_id: &str| WebhookChange {
        project_id: Some("proj-1".into()),
        hook_ids: vec![hook_id.to_owned()],
        revision: fx.controls.store.webhook_hooks_revision().unwrap(),
        truncated: false,
    };

    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    assert_eq!(changes.next().await, Some(changed("hk_1")));
    fx.controls
        .register(fx.request("agent-1", "CI", &script), 1_000)
        .await
        .unwrap();
    fx.controls
        .rotate("hk_1", RotationMode::Immediate, "op-1")
        .await
        .unwrap();
    assert_eq!(changes.next().await, Some(changed("hk_1")));
    fx.controls.delete("hk_1", 0, "op-2").await.unwrap();
    assert_eq!(changes.next().await, Some(changed("hk_1")));
    fx.controls.delete("hk_1", 0, "op-2").await.unwrap();

    let other = fx.request("agent-2", "Deploys", &script);
    let target = other.target.clone();
    fx.controls.register(other, 2_000).await.unwrap();
    assert_eq!(changes.next().await, Some(changed("hk_2")));
    fx.controls.target_removed(&target).unwrap();
    assert_eq!(changes.next().await, Some(changed("hk_2")));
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
