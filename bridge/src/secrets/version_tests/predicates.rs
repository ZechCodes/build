use super::super::super::release_tests::Fixture;
use super::expiry::{edit, project};
use super::*;
use crate::api::v1::secrets::{AuditParams, ListParams, MetadataPage};
use crate::secrets::{SecretCaller, SecretPostBinding};
use crate::store::secrets::{attach_post_in, attach_task_secrets_in, TaskSecretClaim};
use serde_json::json;

fn store_page(f: &Fixture, params: ListParams) -> MetadataPage {
    f.store
        .writer()
        .secret_metadata_page(&f.caller.device_id, "synthetic-user", &params)
        .unwrap()
}

fn with_tx<T>(f: &Fixture, run: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
    let mut db = f.store.writer_for_test();
    let synchronous: i64 = db.pragma_query_value(None, "synchronous", |row| row.get(0))?;
    db.pragma_update(None, "synchronous", "FULL")?;
    let tx = db.transaction()?;
    let result = run(&tx);
    if result.is_ok() {
        tx.commit()?;
    } else {
        tx.rollback()?;
    }
    db.pragma_update(None, "synchronous", synchronous)?;
    result
}

fn assert_thread_replay(f: &Fixture, original: &SecretRecord, selected_id: &str, now: i64) {
    let binding = SecretPostBinding {
        ids: vec![selected_id.into()],
        device_id: f.caller.device_id.clone(),
        creator: original.context.creator.clone(),
        project_id: f.caller.project_id.clone(),
        owner_id: f.caller.owner_id.clone(),
        agent_id: f.caller.agent_id.clone(),
        conversation_id: f.caller.conversation_id.clone(),
        generation: f.caller.generation.clone(),
        draft_id: None,
        attached_at: now,
    };
    assert!(f.store.writer().secrets_post_preflight(&binding).is_err());
    let operation = format!("synthetic-send-{}", original.context.id);
    assert!(with_tx(f, |tx| attach_post_in(tx, &binding, "synthetic-new-claim")).is_err());
    if selected_id != original.context.id {
        assert!(with_tx(f, |tx| attach_post_in(tx, &binding, &operation)).is_err());
    }
    let original_binding = SecretPostBinding {
        ids: vec![original.context.id.clone()],
        ..binding
    };
    let replay = with_tx(f, |tx| attach_post_in(tx, &original_binding, &operation)).unwrap();
    assert_eq!(replay[0].context.ttl_seconds, Some(60));
    assert_eq!(
        replay[0].expires_at,
        replay[0].attached_at.map(|at| at + 60)
    );
}

fn assert_inheritance(f: &Fixture, caller: &SecretCaller, inherited: &str, visible: bool) {
    let params = serde_json::from_value(json!({
        "scope": {"project_id": caller.project_id},
        "include_environment": true,
        "secret_ids": [inherited],
        "limit": 1
    }))
    .unwrap();
    let release = f
        .service
        .release(caller, inherited, "synthetic-inherited", || true);
    assert_eq!(release.is_ok(), visible);
    assert_eq!(!store_page(f, params).secrets.is_empty(), visible);
}

#[test]
fn v3_thread_edits_and_successors_agree_on_post_shadowing_metadata_and_sweep() {
    let _format = allow_immutable_versions_for_test();
    for successor in [false, true] {
        let f = Fixture::new();
        let now = crate::store::sync::now_ms() / 1000 + 10;
        f.set_time(now, 0);
        let sibling = f.add_member(
            "synthetic-sibling-agent",
            "synthetic-sibling-owner",
            "synthetic-sibling",
            false,
        );
        assert_project_override_lifetime(&f, &sibling, now, successor);
    }
}

fn assert_project_override_lifetime(
    f: &Fixture,
    sibling: &SecretCaller,
    now: i64,
    successor: bool,
) {
    let inherited = f.secret(
        GrantScope::Environment {
            environment_id: "synthetic-environment".into(),
        },
        None,
    );
    let source_project = if successor {
        &sibling.project_id
    } else {
        &f.caller.project_id
    };
    let original = f.secret(
        GrantScope::Project {
            project_id: source_project.clone(),
        },
        Some(60),
    );
    let lifetime = crate::secrets::STAGED_LIFETIME_SECONDS + 120;
    let expiry = now + lifetime;
    let (id, selected) = if successor {
        let result = publish_move(
            f,
            &original.context.id,
            project(&f.caller),
            now,
            Some(expiry),
        );
        f.store
            .writer()
            .secrets_retire_project(source_project)
            .unwrap();
        result
    } else {
        let id = original.context.id.clone();
        let selected = edit(f, &id, 2, Some(expiry)).unwrap();
        (id, selected)
    };

    assert_eq!(f.release(&id).unwrap().as_bytes(), REPLACEMENT);
    assert!(f
        .service
        .release(sibling, &id, "synthetic-foreign", || true)
        .is_err());
    assert_thread_replay(f, &original, &id, now);
    assert_inheritance(f, &f.caller, &inherited.context.id, false);
    assert_inheritance(f, sibling, &inherited.context.id, true);

    assert_override_expiry_boundary(
        f,
        &id,
        &inherited.context.id,
        &selected,
        expiry,
        lifetime,
        successor,
    );
}

fn assert_override_expiry_boundary(
    f: &Fixture,
    id: &str,
    inherited: &str,
    selected: &str,
    expiry: i64,
    lifetime: i64,
    successor: bool,
) {
    f.set_time(expiry - 1, (lifetime - 1) as u64);
    let path = f._dir.path().join("secrets").join(selected);
    assert_eq!(f.service.sweep().unwrap().deleted, 0);
    assert!(path.is_file());
    assert!(f.release(id).is_ok());
    assert_inheritance(f, &f.caller, inherited, false);
    assert_grant_projection(f, id, expiry, lifetime, successor, "available");

    f.set_time(expiry, lifetime as u64);
    // The first inherited request must see the expired override even before
    // the sweeper or a request for the overriding grant writes a tombstone.
    assert_inheritance(f, &f.caller, inherited, true);
    assert_grant_projection(f, id, expiry, lifetime, successor, "expired");
    if !successor {
        assert!(matches!(f.release(id), Err(SecretError::Expired)));
        assert!(path.is_file());
    }
    assert_eq!(f.service.sweep().unwrap().deleted, 1);
    assert!(matches!(f.release(id), Err(SecretError::Expired)));
    assert!(!path.exists());
    assert_eq!(f.service.sweep().unwrap().deleted, 0);
}

fn assert_grant_projection(
    f: &Fixture,
    id: &str,
    expiry: i64,
    lifetime: i64,
    successor: bool,
    status: &str,
) {
    let params = |task_attachments| {
        serde_json::from_value(json!({
            "scope": {"project_id": f.caller.project_id, "task_attachments": task_attachments},
            "secret_ids": [id],
            "limit": 1
        }))
        .unwrap()
    };
    let page = store_page(f, params(false));
    if successor {
        assert!(
            page.secrets.is_empty(),
            "successors have no legacy thread DTO"
        );
    } else {
        let row = page.secrets.first().unwrap();
        assert_eq!(
            (row.ttl_seconds, row.expires_at, row.status.as_str()),
            (Some(lifetime), Some(expiry), status)
        );
    }
    assert!(store_page(f, params(true)).secrets.is_empty());
}

#[test]
fn v3_retirement_uses_the_effective_grant_for_both_versioned_shapes() {
    let _format = allow_immutable_versions_for_test();
    let f = Fixture::new();
    let edited = f.secret(project(&f.caller), None).context.id;
    let edited_file = edit(&f, &edited, 2, None).unwrap();
    let predecessor = f
        .secret(
            GrantScope::Project {
                project_id: "synthetic-former-project".into(),
            },
            None,
        )
        .context
        .id;
    let (successor, successor_file) =
        publish_move(&f, &predecessor, project(&f.caller), 1000, None);
    let writer = f.store.writer();
    writer
        .secrets_retire_project("synthetic-former-project")
        .unwrap();
    assert!(f.release(&successor).is_ok());
    writer.secrets_retire_project(&f.caller.project_id).unwrap();
    for (id, file) in [(edited, edited_file), (successor, successor_file)] {
        assert!(matches!(f.release(&id), Err(SecretError::Revoked)));
        assert!(f._dir.path().join("secrets").join(file).is_file());
    }
    assert_eq!(f.service.sweep().unwrap().deleted, 2);
}

#[test]
fn v3_task_edit_keeps_claim_and_audit_binding_with_effective_metadata_ttl() {
    let _format = allow_immutable_versions_for_test();
    let f = Fixture::new();
    let now = crate::store::sync::now_ms() / 1000 + 10;
    f.set_time(now, 0);
    let task = f
        .store
        .create_tracker_task(
            crate::tracker::Task::drafted(
                "/synthetic-project",
                "Synthetic expiry",
                crate::tracker::Actor::User,
                "2026-12-03T00:00:00Z",
            ),
            &[],
        )
        .unwrap();
    let owner = TaskSecretOwner {
        project_id: &f.caller.project_id,
        task_id: &task.id,
        comment_id: None,
    };
    let id = f.service.seed_task_grant_with_ttl_for_test(
        &f.store,
        &f.caller.project_id,
        Some(owner),
        TaskSecretCreator::from_agent(&f.caller),
        Some(120),
    );
    let writer = f.store.writer();
    let original = writer.task_secret_record(&id).unwrap().unwrap();
    let expiry = now + 60;
    edit(&f, &id, original.record.revision, Some(expiry)).unwrap();
    assert_eq!(f.release(&id).unwrap().as_bytes(), REPLACEMENT);
    assert_task_claim(&f, owner, &original, &id, now);
    assert_task_metadata(&f, &id, expiry, "available");
    f.set_time(expiry, 60);
    assert!(matches!(f.release(&id), Err(SecretError::Expired)));
    assert_task_claim(&f, owner, &original, &id, expiry);
    assert_task_metadata(&f, &id, expiry, "expired");
    assert_eq!(f.service.sweep().unwrap().deleted, 1);
}

fn assert_task_claim(
    f: &Fixture,
    owner: TaskSecretOwner<'_>,
    original: &TaskSecretRecord,
    id: &str,
    now: i64,
) {
    let claim = TaskSecretClaim {
        device_id: &f.caller.device_id,
        creator: &original.creator,
        operation_id: original.record.message_operation_id.as_deref().unwrap(),
        owner,
        stage: original.record.context.stage.clone(),
        first_ordinal: 0,
    };
    let ids = [id.to_owned()];
    let replay = with_tx(f, |tx| attach_task_secrets_in(tx, &ids, &claim, now)).unwrap();
    assert_eq!(replay[0].record.context.ttl_seconds, Some(120));
    let new_operation = uuid::Uuid::new_v4().to_string();
    let new_claim = TaskSecretClaim {
        operation_id: &new_operation,
        ..claim
    };
    assert!(with_tx(f, |tx| attach_task_secrets_in(tx, &ids, &new_claim, now)).is_err());
    let (successor, _) = publish_move(
        f,
        &f.secret(project(&f.caller), None).context.id,
        project(&f.caller),
        now,
        None,
    );
    assert!(with_tx(f, |tx| attach_task_secrets_in(
        tx,
        &[successor],
        &new_claim,
        now
    ))
    .is_err());
}

fn assert_task_metadata(f: &Fixture, id: &str, expiry: i64, status: &str) {
    let list = serde_json::from_value(json!({
        "scope": {"project_id": f.caller.project_id, "task_attachments": true},
        "secret_ids": [id],
        "limit": 1
    }))
    .unwrap();
    let page = store_page(f, list);
    let row = page.secrets.first().unwrap();
    assert_eq!(
        (row.ttl_seconds, row.expires_at, row.status.as_str()),
        (Some(60), Some(expiry), status)
    );

    let mut params: AuditParams = serde_json::from_value(json!({
        "scope": {"project_id": f.caller.project_id, "task_attachments": true},
        "secret_id": id,
        "limit": 1
    }))
    .unwrap();
    let writer = f.store.writer();
    let audit = || {
        writer
            .secret_metadata_audit(&f.caller.device_id, "synthetic-user", &params)
            .unwrap()
    };
    let first = audit();
    assert_eq!(first.events.len(), 1);
    params.after = first.next.expect("next audited event");
    let second = writer
        .secret_metadata_audit(&f.caller.device_id, "synthetic-user", &params)
        .unwrap();
    assert_eq!(second.events.len(), 1);
}

#[test]
fn v3_edited_provisional_grant_uses_the_committed_final_owner_for_reads_and_audit() {
    let _format = allow_immutable_versions_for_test();
    let f = Fixture::new();
    let now = crate::store::sync::now_ms() / 1000 + 10;
    f.set_time(now, 0);
    let provisional = crate::secrets::StageContext {
        owner_id: f.caller.owner_id.clone(),
        conversation_id: f.caller.conversation_id.clone(),
        generation: "synthetic-provisional".into(),
        draft_id: Some(uuid::Uuid::new_v4().to_string()),
    };
    let id = format!("sec_{}", uuid::Uuid::new_v4());
    let record = stage_provisional(&f, &id, provisional.clone());
    let binding = SecretPostBinding {
        ids: vec![id.clone()],
        device_id: f.caller.device_id.clone(),
        creator: record.context.creator.clone(),
        project_id: f.caller.project_id.clone(),
        owner_id: f.caller.owner_id.clone(),
        agent_id: f.caller.agent_id.clone(),
        conversation_id: f.caller.conversation_id.clone(),
        generation: f.caller.generation.clone(),
        draft_id: provisional.draft_id.clone(),
        attached_at: now,
    };
    with_tx(&f, |tx| {
        attach_post_in(tx, &binding, "synthetic-provisional-claim")
    })
    .unwrap();
    edit(&f, &id, 2, Some(now + 60)).unwrap();
    assert_eq!(f.release(&id).unwrap().as_bytes(), REPLACEMENT);
    let final_stage = crate::secrets::StageContext {
        generation: binding.generation,
        draft_id: None,
        ..provisional.clone()
    };
    assert_owner_projection(&f, &id, provisional, final_stage);
}

fn stage_provisional(f: &Fixture, id: &str, stage: crate::secrets::StageContext) -> SecretRecord {
    f.service
        .stage(
            SecretContext {
                id: id.into(),
                device_id: f.caller.device_id.clone(),
                creator: "synthetic-user".into(),
                name: "SYNTHETIC_PROVISIONAL".into(),
                ttl_seconds: Some(120),
                grant: GrantScope::Agent {
                    agent_id: f.caller.agent_id.clone(),
                    conversation_id: stage.conversation_id.clone(),
                    generation: stage.generation.clone(),
                },
                stage,
            },
            value(),
            uuid::Uuid::new_v4().to_string(),
            "a".repeat(64),
        )
        .unwrap()
}

fn assert_owner_projection(
    f: &Fixture,
    id: &str,
    provisional: crate::secrets::StageContext,
    final_stage: crate::secrets::StageContext,
) {
    let wrong_owner = crate::secrets::StageContext {
        owner_id: "synthetic-foreign".into(),
        ..final_stage.clone()
    };
    let exact = |stage| {
        json!({
            "project_id": f.caller.project_id,
            "stage": stage,
        })
    };
    for stage in [provisional, final_stage] {
        let scope = exact(stage);
        let list = serde_json::from_value(json!({
            "scope": scope, "secret_ids": [id], "limit": 1
        }))
        .unwrap();
        let metadata = store_page(f, list);
        assert_eq!(metadata.secrets.first().unwrap().ttl_seconds, Some(60));
        let audit = serde_json::from_value(json!({
            "scope": scope, "secret_id": id, "limit": 1
        }))
        .unwrap();
        assert_eq!(
            f.store
                .writer()
                .secret_metadata_audit(&f.caller.device_id, "synthetic-user", &audit)
                .unwrap()
                .events
                .len(),
            1
        );
    }
    let wrong = serde_json::from_value(json!({
        "scope": exact(wrong_owner), "secret_ids": [id], "limit": 1
    }))
    .unwrap();
    assert!(f
        .store
        .writer()
        .secret_metadata_page(&f.caller.device_id, "synthetic-user", &wrong)
        .is_err());
}
