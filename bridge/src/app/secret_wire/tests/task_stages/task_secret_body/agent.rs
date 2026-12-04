use super::*;
use crate::secrets::{SecretContext, TaskStageTarget};
use crate::store::secrets::{
    edit_task_body_secrets_in, stage_task_secret_in, BodySecretEdit, TaskSecretClaim,
    TaskSecretCreator, TaskSecretOwner, TaskSecretRecord,
};

fn append_agent_grant(f: &Fixture, task: &Value) -> String {
    let task_id = task["id"].as_str().unwrap();
    let project = task["project_id"].as_str().unwrap();
    let creator = TaskSecretCreator::Agent {
        id: "fixture-agent".into(),
        generation: "fixture-generation".into(),
        incarnation: "fixture-incarnation".into(),
    };
    let stage = TaskStageContext::Task(TaskStageTarget::Body {
        project_id: project.into(),
        draft_id: DRAFT.into(),
        task_id: task_id.into(),
    });
    let id = format!("sec_{}", uuid::Uuid::new_v4());
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let record = TaskSecretRecord {
        record: SecretRecord {
            context: SecretContext {
                id: id.clone(),
                device_id: "synthetic-device".into(),
                creator: creator.key(),
                name: "AGENT_PROJECT_FIXTURE".into(),
                ttl_seconds: None,
                grant: GrantScope::Project {
                    project_id: project.into(),
                },
                stage: stage.clone(),
            },
            created_at: now,
            attached_at: None,
            expires_at: None,
            revoked_at: None,
            revocation_reason: None,
            message_operation_id: None,
            revision: 1,
            upload_request_id: uuid::Uuid::new_v4().to_string(),
            upload_digest: None,
            blob_present: true,
        },
        creator: creator.clone(),
    };
    Vault::open(f.root.path(), true)
        .unwrap()
        .write(
            &record.record.context,
            &SecretValue::new(STAGE_VALUE.to_vec()).unwrap(),
        )
        .unwrap();
    let mut db = database(f);
    db.pragma_update(None, "synchronous", "FULL").unwrap();
    let tx = db.transaction().unwrap();
    stage_task_secret_in(&tx, &record).unwrap();
    let operation = uuid::Uuid::new_v4().to_string();
    let claim = TaskSecretClaim {
        device_id: "synthetic-device",
        creator: &creator,
        operation_id: &operation,
        owner: TaskSecretOwner {
            project_id: project,
            task_id,
            comment_id: None,
        },
        stage,
        first_ordinal: 0,
    };
    let existing = [task["secrets"][0]["secret_id"].as_str().unwrap().to_owned()];
    let appended = edit_task_body_secrets_in(
        &tx,
        &existing,
        BodySecretEdit::Append(std::slice::from_ref(&id)),
        &claim,
        now,
    )
    .unwrap();
    assert_eq!(json!(appended.descriptors[0]), task["secrets"][0]);
    assert_eq!(appended.descriptors[1].secret_id, id);
    assert!(appended.retired.is_empty());
    let refused = edit_task_body_secrets_in(
        &tx,
        &[existing[0].clone(), id.clone()],
        BodySecretEdit::Replace(&[]),
        &claim,
        now,
    );
    assert!(matches!(
        refused,
        Err(crate::store::StoreError::TaskSecretUnauthorized)
    ));
    tx.commit().unwrap();
    id
}

#[test]
fn task_secret_body_user_removes_agent_origin_project_grant_with_separate_audit() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let agent = append_agent_grant(&f, &task);
    let body = f
        .app
        .dispatch_api("tasks.get", &json!({"task_id":task["id"]}))
        .unwrap();
    assert_eq!(body["task"]["body"], task["body"]);
    let retained = &task["secrets"][0];
    let mut request = edit(&task, "original", &[retained["secret_id"].clone()]);
    request["expected_secret_ids"] = json!([retained["secret_id"], agent]);
    let accepted = update(&mut f, &request).unwrap();
    assert_eq!(accepted["task"]["secrets"], json!([retained]));
    assert_retired_project_grant(&f, &agent, task["project_id"].as_str().unwrap());
    assert_eq!(refs(&f, &task), [retained["secret_id"].as_str().unwrap()]);
}

fn assert_retired_project_grant(f: &Fixture, id: &str, project: &str) {
    let db = database(f);
    let tombstone: (String, String, bool, bool) = db
        .query_row(
            "SELECT grant_scope,grant_project_id,revoked_at IS NOT NULL,blob_present
         FROM secret_records WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(tombstone, ("project".into(), project.into(), true, false));
    assert!(!f.root.path().join("secrets").join(id).exists());
    let actors = db
        .prepare(
            "SELECT outcome,actor_kind,actor_id FROM secret_audit WHERE secret_id=?1
         AND outcome IN ('attached','revoked') ORDER BY sequence",
        )
        .unwrap()
        .query_map([id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(
        actors,
        [
            ("attached".into(), "agent".into(), "fixture-agent".into()),
            ("revoked".into(), "device_user".into(), "device_user".into()),
        ]
    );
}
