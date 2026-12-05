use super::*;
use crate::api::v1::secrets::{
    AuditParams, AuditPosition, ManagementAuditParams, ManagementRevokeParams,
    ManagementRevokeReceipt,
};

fn source(kind: &str, scope: &str) -> InventorySource {
    let selector = if kind == "environment" {
        json!({"kind":kind,"environment_id":scope})
    } else {
        json!({"kind":kind,"project_id":scope})
    };
    serde_json::from_value(selector).unwrap()
}

fn audit(scope: InventorySource, n: u32, limit: usize) -> ManagementAuditParams {
    ManagementAuditParams {
        scope,
        secret_id: id(n),
        after: None,
        limit,
    }
}

fn revoke(scope: InventorySource, n: u32) -> ManagementRevokeParams {
    ManagementRevokeParams {
        scope,
        secret_id: id(n),
        operation_id: uuid::Uuid::new_v4().to_string(),
    }
}

fn retire(
    store: &Store,
    request: &ManagementRevokeParams,
) -> Result<(ManagementRevokeReceipt, bool)> {
    store.writer().secret_management_revoke(
        DEVICE,
        "device_user",
        request,
        || true,
        |_, _| Ok((NOW + 20, false)),
    )
}

fn refused<T>(result: Result<T>) {
    assert!(matches!(result, Err(SecretError::Unavailable)));
}

#[tokio::test]
async fn management_audit_pages_historical_agent_binding_after_archive() {
    let (_dir, store) = fixture();
    seed_project_rows(&store);
    store
        .writer_for_test()
        .execute(
            "UPDATE secret_project_membership SET archived=1 WHERE project_id=?1",
            [PROJECT],
        )
        .unwrap();
    let writer = store.writer();
    let mut request = audit(source("agent", PROJECT), 7, 1);
    let first = writer
        .secret_management_audit(DEVICE, "device_user", &request)
        .unwrap();
    let Some(AuditPosition::Scoped(cursor)) = first.next else {
        panic!("expected a scoped audit cursor");
    };
    request.after = Some(cursor.clone());
    let mut connection = store.read_pool().acquire().await;
    let second = connection
        .read(|snapshot| snapshot.secret_management_audit(DEVICE, "device_user", &request))
        .unwrap()
        .unwrap();
    assert_ne!(
        serde_json::to_value(first.events).unwrap()[0]["sequence"],
        serde_json::to_value(second.events).unwrap()[0]["sequence"]
    );
    let mut wrong_id = audit(source("agent", PROJECT), 9, 1);
    wrong_id.after = Some(cursor);
    assert!(matches!(
        writer.secret_management_audit(DEVICE, "device_user", &wrong_id),
        Err(SecretError::Invalid)
    ));
    refused(writer.secret_management_audit(
        DEVICE,
        "device_user",
        &audit(source("project", PROJECT), 7, 1),
    ));
    refused(writer.secret_management_audit(
        DEVICE,
        "device_user",
        &audit(source("agent", SIBLING), 7, 1),
    ));
    refused(writer.secret_management_audit("other-device", "device_user", &request));
    refused(writer.secret_management_audit(DEVICE, "former-agent", &request));

    let (receipt, changed) = retire(&store, &revoke(source("agent", PROJECT), 7)).unwrap();
    assert!(!changed);
    assert_eq!(receipt.secret.status, "revoked");
    assert_eq!(
        receipt.secret.recipient.unwrap().generation,
        "final-generation"
    );
    assert_eq!(receipt.revoked_at, NOW + 1);
}

#[test]
fn management_revoke_targets_a_live_final_binding_after_its_origin_is_gone() {
    let (_dir, store) = fixture();
    stage(&store, agent_grant(), 7);
    finish_agent(&store, 7, PROJECT);
    stage(&store, agent_grant(), 8);
    finish_agent(&store, 8, SIBLING);
    let request = revoke(source("agent", PROJECT), 7);
    let (receipt, changed) = retire(&store, &request).unwrap();
    assert!(changed);
    assert_eq!(
        receipt.secret.recipient.unwrap().owner_id,
        "final-forgotten-owner"
    );
    let mut wrong = revoke(source("agent", PROJECT), 8);
    wrong.operation_id = request.operation_id.clone();
    refused(retire(&store, &wrong));
    wrong.scope = source("agent", SIBLING);
    assert!(matches!(retire(&store, &wrong), Err(SecretError::Conflict)));
    assert!(store
        .writer()
        .secret_record(&id(8))
        .unwrap()
        .unwrap()
        .revoked_at
        .is_none());

    let old: AuditParams = serde_json::from_value(json!({
        "scope":{"project_id":PROJECT},"secret_id":id(7)
    }))
    .unwrap();
    refused(
        store
            .writer()
            .secret_metadata_audit(DEVICE, "device_user", &old),
    );
}

#[test]
fn management_revoke_requires_explicit_environment_and_freezes_move_receipt() {
    let (_dir, store) = fixture();
    stage(&store, project_grant(SIBLING), 1);
    seed_move(&store, 1, 2);
    let environment = source("environment", ENVIRONMENT);
    refused(retire(&store, &revoke(source("project", SIBLING), 2)));
    refused(retire(&store, &revoke(source("project", PROJECT), 2)));
    refused(store.writer().secret_management_audit(
        DEVICE,
        "device_user",
        &audit(source("project", PROJECT), 2, 1),
    ));
    let request = revoke(environment.clone(), 2);
    let (receipt, changed) = retire(&store, &request).unwrap();
    assert!(changed);
    let receipt = serde_json::to_value(receipt).unwrap();
    assert_eq!(receipt["secret"]["status"], "revoked");
    assert_eq!(
        receipt["secret"]["source"],
        json!({"kind":"environment","environment_id":ENVIRONMENT})
    );
    assert_eq!(receipt["secret"]["origin"], json!({"kind":"scope_move"}));
    for hidden in [
        id(1),
        "fixture-hidden-physical-version".into(),
        "upload_digest".into(),
        "synthetic-conversation".into(),
    ] {
        assert!(!receipt.to_string().contains(&hidden));
    }
    let (replay, changed) = retire(&store, &request).unwrap();
    assert!(!changed);
    assert_eq!(serde_json::to_value(replay).unwrap(), receipt);
    let page = store
        .writer()
        .secret_management_audit(DEVICE, "device_user", &audit(environment, 2, 100))
        .unwrap();
    let events = serde_json::to_value(page.events).unwrap();
    assert_eq!(events.as_array().unwrap().len(), 1);
    assert_eq!(events[0]["outcome"], "revoked");
    assert_eq!(events[0]["actor_kind"], "device_user");
    assert_eq!(events[0]["actor_id"], "device_user");
    assert!(!events.to_string().contains(&id(1)));

    store.writer_for_test().execute(
        "INSERT INTO sync_dirty (kind,key,generation,marked_at_ms) VALUES ('secrets','membership',1,0)",
        [],
    ).unwrap();
    refused(retire(&store, &request));
    refused(store.writer().secret_management_audit(
        DEVICE,
        "device_user",
        &audit(request.scope.clone(), 2, 1),
    ));
}

#[test]
fn management_revoke_reuses_task_authority_and_preserves_legacy_shapes() {
    let (_dir, store) = fixture();
    seed_task_rows(&store);
    store
        .writer_for_test()
        .execute(
            "UPDATE secret_project_membership SET archived=1 WHERE project_id=?1",
            [PROJECT],
        )
        .unwrap();
    let task = source("task", PROJECT);
    for n in [3, 4] {
        refused(retire(&store, &revoke(source("project", PROJECT), n)));
        let (receipt, changed) = retire(&store, &revoke(task.clone(), n)).unwrap();
        assert!(changed);
        assert_eq!(receipt.secret.status, "revoked");
        assert_eq!(
            receipt.secret.attaching_agent_id.as_deref(),
            (n == 4).then_some("former-agent")
        );
        let legacy: AuditParams = serde_json::from_value(json!({
            "scope":{"project_id":PROJECT,"task_attachments":true},
            "secret_id":id(n),
        }))
        .unwrap();
        let events = store
            .writer()
            .secret_metadata_audit(DEVICE, "device_user", &legacy)
            .unwrap();
        let value = serde_json::to_value(events).unwrap();
        let final_event = value["events"].as_array().unwrap().last().unwrap();
        assert_eq!(final_event["project_id"], PROJECT);
        assert_eq!(final_event["outcome"], "revoked");
        assert_eq!(final_event["actor_id"], "device_user");
        assert_eq!(final_event["task_id"], TASK);
    }
    refused(retire(&store, &revoke(task.clone(), 5)));
    assert_eq!(
        retire(&store, &revoke(task, 6)).unwrap().0.secret.status,
        "revoked"
    );
}

#[test]
fn management_revoke_rolls_back_on_audit_or_authority_failure() {
    let (_dir, store) = fixture();
    stage(&store, project_grant(PROJECT), 1);
    let request = revoke(source("project", PROJECT), 1);
    let writer = store.writer();
    let calls = std::cell::Cell::new(0);
    let retired = writer.secret_management_revoke(
        DEVICE,
        "device_user",
        &request,
        || {
            calls.set(calls.get() + 1);
            calls.get() == 1
        },
        |_, _| Ok((NOW + 20, false)),
    );
    assert!(matches!(retired, Err(SecretError::Unauthorized)));
    let db = store.writer_for_test();
    db.execute_batch(
        "CREATE TRIGGER refuse_management_audit BEFORE INSERT ON secret_audit
         WHEN NEW.outcome='revoked' BEGIN SELECT RAISE(IGNORE); END;",
    )
    .unwrap();
    drop(db);
    refused(retire(&store, &request));
    let record = writer.secret_record(&request.secret_id).unwrap().unwrap();
    assert_eq!(record.revision, 1);
    assert_eq!(record.revoked_at, None);
    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER refuse_management_audit")
        .unwrap();
    assert!(retire(&store, &request).unwrap().1);
}
