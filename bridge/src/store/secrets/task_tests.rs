use super::{attach_task_secrets_in, revoke_task_secret_in, stage_task_secret_in, writes};
use super::{TaskSecretClaim, TaskSecretCreator, TaskSecretOwner, TaskSecretRecord};
use crate::secrets::{GrantScope, SecretContext, SecretRecord, TaskStageContext, TaskStageTarget};
use crate::store::{Store, DB_FILE};

const DEVICE_ID: &str = "fixture-device";
const TASK_ID: &str = "task-00000000000000000000000001";
const PROJECT_ID: &str = "proj-receipt";
const OPERATION: &str = "33333333-3333-4333-8333-333333333333";
const DRAFT: &str = "44444444-4444-4444-8444-444444444444";

fn fixture() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let connection = rusqlite::Connection::open(dir.path().join(DB_FILE)).unwrap();
    connection
        .execute_batch(include_str!(
            "../../../tests/fixtures/task-secret-receipts-schema-28.sql"
        ))
        .unwrap();
    connection
        .execute_batch(include_str!(
            "../../../tests/fixtures/secrets-schema-27.sql"
        ))
        .unwrap();
    drop(connection);
    let store = Store::new(dir.path()).unwrap();
    super::seed_current_project_for_test(&store, PROJECT_ID);
    (dir, store)
}

fn user() -> TaskSecretCreator {
    TaskSecretCreator::DeviceUser {
        id: "canonical-actor".into(),
    }
}

fn staged_body(creator: TaskSecretCreator) -> TaskSecretRecord {
    let project_id = PROJECT_ID.to_owned();
    TaskSecretRecord {
        record: SecretRecord {
            context: SecretContext {
                id: format!("sec_{}", uuid::Uuid::new_v4()),
                device_id: DEVICE_ID.into(),
                creator: creator.key(),
                name: "SYNTHETIC_TASK_STAGE".into(),
                ttl_seconds: Some(60),
                grant: GrantScope::Project {
                    project_id: project_id.clone(),
                },
                stage: TaskStageContext::Task(TaskStageTarget::Body {
                    project_id,
                    draft_id: DRAFT.into(),
                    task_id: TASK_ID.into(),
                }),
            },
            created_at: 1020,
            attached_at: None,
            expires_at: None,
            revoked_at: None,
            revocation_reason: None,
            revision: 1,
            message_operation_id: None,
            upload_request_id: uuid::Uuid::new_v4().to_string(),
            upload_digest: Some("bc".repeat(32)),
            blob_present: true,
        },
        creator,
    }
}

fn body_claim<'a>(creator: &'a TaskSecretCreator, operation_id: &'a str) -> TaskSecretClaim<'a> {
    TaskSecretClaim {
        device_id: DEVICE_ID,
        creator,
        operation_id,
        owner: TaskSecretOwner {
            project_id: PROJECT_ID,
            task_id: TASK_ID,
            comment_id: None,
        },
        stage: TaskStageContext::Task(TaskStageTarget::Body {
            project_id: PROJECT_ID.into(),
            draft_id: DRAFT.into(),
            task_id: TASK_ID.into(),
        }),
        first_ordinal: 0,
    }
}

#[test]
fn task_stage_storage_rejects_an_occupied_owner_slot_across_claims() {
    let (_dir, store) = fixture();
    let creator = user();
    let stages: Vec<_> = (0..11)
        .map(|index| {
            let mut stage = staged_body(creator.clone());
            stage.record.context.name = format!("SYNTHETIC_STAGE_{index}");
            stage
        })
        .collect();
    writes::durable(&store.writer(), |tx| {
        for stage in &stages {
            stage_task_secret_in(tx, stage)?;
        }
        Ok(())
    })
    .unwrap();

    let first = body_claim(&creator, OPERATION);
    let first_ids: Vec<_> = stages[..10]
        .iter()
        .map(|stage| stage.record.context.id.clone())
        .collect();
    writes::durable(&store.writer(), |tx| {
        attach_task_secrets_in(tx, &first_ids, &first, 1030)
    })
    .unwrap();

    let second = TaskSecretClaim {
        operation_id: "55555555-5555-4555-8555-555555555555",
        ..first
    };
    let second_id = &stages[10].record.context.id;
    assert!(writes::durable(&store.writer(), |tx| {
        attach_task_secrets_in(tx, std::slice::from_ref(second_id), &second, 1040)
    })
    .is_err());
    let untouched = store
        .writer()
        .task_secret_record(second_id)
        .unwrap()
        .unwrap();
    assert_eq!(untouched.record, stages[10].record);
    let db = store.writer_for_test();
    let owners: i64 = db
        .query_row(
            "SELECT count(*) FROM secret_task_bindings WHERE task_id=?1 AND comment_id IS NULL",
            [TASK_ID],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owners, 10);
    let rolled_back: bool = db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM secret_bindings WHERE kind='task' AND operation_id=?1)",
        [second.operation_id],
        |row| row.get(0),
    ).unwrap();
    assert!(rolled_back);
}

#[test]
fn task_stage_storage_revoke_uses_the_durable_clock_floor() {
    let (dir, store) = fixture();
    let creator = user();
    let stage = staged_body(creator.clone());
    let id = &stage.record.context.id;
    let claim = body_claim(&creator, OPERATION);
    writes::durable(&store.writer(), |tx| {
        stage_task_secret_in(tx, &stage)?;
        attach_task_secrets_in(tx, std::slice::from_ref(id), &claim, 1030)
    })
    .unwrap();
    assert!(store.writer().secret_clock_observe(1050).unwrap());
    let revoked = writes::durable(&store.writer(), |tx| {
        revoke_task_secret_in(tx, id, "revoking-user", 1010)
    })
    .unwrap();
    assert_eq!(revoked.record.revoked_at, Some(1050));

    let later = staged_body(creator);
    let later_id = &later.record.context.id;
    writes::durable(&store.writer(), |tx| stage_task_secret_in(tx, &later)).unwrap();
    writes::durable(&store.writer(), |tx| {
        revoke_task_secret_in(tx, later_id, "revoking-user", 1060)
    })
    .unwrap();
    assert_eq!(store.writer().secret_clock_highwater().unwrap(), 1060);

    drop(store);
    let reopened = Store::new(dir.path()).unwrap();
    let replay = writes::durable(&reopened.writer(), |tx| {
        revoke_task_secret_in(tx, id, "revoking-user", 1010)
    })
    .unwrap();
    assert_eq!(replay.record.revoked_at, Some(1050));
    let db = reopened.writer_for_test();
    let audit: (i64, i64) = db.query_row(
        "SELECT count(*), max(occurred_at) FROM secret_audit WHERE secret_id=?1 AND outcome='revoked'",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).unwrap();
    assert_eq!(audit, (1, 1050));
}

#[test]
fn task_stage_and_thread_post_claims_reject_same_project_same_draft_substitution() {
    use crate::secrets::{SecretError, SecretPostBinding, StageContext};

    let (_dir, store) = fixture();
    let creator = user();
    let staged_task = staged_body(creator.clone());
    let task_secret = staged_task.record.context.id.clone();
    let thread_secret = format!("sec_{}", uuid::Uuid::new_v4());
    let thread = SecretRecord {
        context: SecretContext {
            id: thread_secret.clone(),
            device_id: DEVICE_ID.into(),
            creator: creator.key(),
            name: "SYNTHETIC_THREAD_STAGE".into(),
            ttl_seconds: Some(60),
            grant: staged_task.record.context.grant.clone(),
            stage: StageContext {
                owner_id: PROJECT_ID.into(),
                conversation_id: "draft-agent".into(),
                generation: "draft-generation".into(),
                draft_id: Some(DRAFT.into()),
            },
        },
        created_at: 1020,
        attached_at: None,
        expires_at: None,
        revoked_at: None,
        revocation_reason: None,
        revision: 1,
        upload_request_id: uuid::Uuid::new_v4().to_string(),
        message_operation_id: None,
        upload_digest: "ab".repeat(32),
        blob_present: true,
    };
    let writer = store.writer();
    writer.secrets_stage(&thread).unwrap();
    writes::durable(&writer, |tx| stage_task_secret_in(tx, &staged_task)).unwrap();

    let mut post = SecretPostBinding {
        ids: vec![task_secret.clone()],
        device_id: DEVICE_ID.into(),
        creator: creator.key(),
        project_id: PROJECT_ID.into(),
        owner_id: PROJECT_ID.into(),
        agent_id: "test-agent".into(),
        conversation_id: "test-conversation".into(),
        generation: "test-generation".into(),
        draft_id: Some(DRAFT.into()),
        attached_at: 1030,
    };
    let operation = uuid::Uuid::new_v4().to_string();
    let task = body_claim(&creator, &operation);
    assert!(matches!(
        writer.secrets_post_preflight(&post),
        Err(SecretError::Unavailable)
    ));
    assert!(matches!(
        writes::durable(&writer, |tx| super::attach_post_in(tx, &post, &operation)),
        Err(SecretError::Unavailable)
    ));
    assert!(matches!(
        writes::durable(&writer, |tx| attach_task_secrets_in(
            tx,
            std::slice::from_ref(&thread_secret),
            &task,
            1030
        )),
        Err(SecretError::Unavailable)
    ));
    assert_eq!(
        writer
            .task_secret_record(&task_secret)
            .unwrap()
            .unwrap()
            .record,
        staged_task.record
    );
    assert_eq!(
        writer.secret_record(&thread_secret).unwrap().unwrap(),
        thread
    );

    post.ids = vec![thread_secret];
    writes::durable(&writer, |tx| super::attach_post_in(tx, &post, &operation)).unwrap();
    writes::durable(&writer, |tx| {
        attach_task_secrets_in(tx, &[task_secret], &task, 1030)
    })
    .unwrap();
}

fn agent(generation: &str, incarnation: &str) -> TaskSecretCreator {
    TaskSecretCreator::Agent {
        id: "canonical-agent".into(),
        generation: generation.into(),
        incarnation: incarnation.into(),
    }
}

#[test]
fn task_secret_create_common_claim_checks_creator_and_attributes_the_live_incarnation() {
    use crate::secrets::SecretError;

    let (_dir, store) = fixture();
    let writer = store.writer();
    let mut stage = staged_body(agent("current-generation", "staging-session"));
    stage.record.upload_digest = None;
    let id = &stage.record.context.id;
    writes::durable(&writer, |tx| stage_task_secret_in(tx, &stage)).unwrap();
    let claim = |creator: TaskSecretCreator| {
        writes::durable(&writer, |tx| {
            attach_task_secrets_in(
                tx,
                std::slice::from_ref(id),
                &body_claim(&creator, OPERATION),
                1030,
            )
        })
    };

    assert!(matches!(
        claim(agent("", "missing-generation")),
        Err(SecretError::Invalid)
    ));
    assert!(matches!(
        claim(agent("other-generation", "other-session")),
        Err(SecretError::Unavailable)
    ));
    assert!(matches!(claim(user()), Err(SecretError::Unavailable)));
    assert_eq!(
        claim(agent("current-generation", "binding-session")).unwrap()[0]
            .record
            .expires_at,
        Some(1090)
    );

    let actor: (String, String, String, String) = store
        .writer_for_test()
        .query_row(
            "SELECT actor_kind,actor_id,actor_generation,actor_incarnation FROM secret_audit
         WHERE outcome='attached' AND secret_id=?1 AND task_id=?2",
            (id, TASK_ID),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        actor,
        (
            "agent".into(),
            "canonical-agent".into(),
            "current-generation".into(),
            "binding-session".into()
        )
    );
}

#[test]
fn task_secret_create_common_claim_rejects_stage_deadline_and_clock_rollback() {
    use crate::secrets::{SecretError, STAGED_LIFETIME_SECONDS};

    let (_dir, store) = fixture();
    let creator = user();
    let stage = staged_body(creator.clone());
    let ids = std::slice::from_ref(&stage.record.context.id);
    let claim = body_claim(&creator, OPERATION);
    let writer = store.writer();
    writes::durable(&writer, |tx| stage_task_secret_in(tx, &stage)).unwrap();

    assert!(matches!(
        writes::durable(&writer, |tx| {
            attach_task_secrets_in(
                tx,
                ids,
                &claim,
                stage.record.created_at + STAGED_LIFETIME_SECONDS,
            )
        }),
        Err(SecretError::Unavailable)
    ));
    assert!(writer.secret_clock_observe(1040).unwrap());
    assert!(matches!(
        writes::durable(&writer, |tx| {
            attach_task_secrets_in(tx, ids, &claim, 1030)
        }),
        Err(SecretError::ClockRollback)
    ));
}
