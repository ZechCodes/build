use build_bridge::secrets::vault::Vault;
use build_bridge::secrets::{
    GrantScope, SecretContext, SecretRecord, SecretValue, StageContext, TaskStageContext,
    TaskStageTarget,
};
use build_bridge::store::secrets::{
    attach_task_secrets_in, revoke_task_secret_in, stage_task_secret_in, TaskSecretClaim,
    TaskSecretCreator, TaskSecretOwner, TaskSecretRecord,
};
use build_bridge::store::Store;
use rusqlite::Connection;
use std::fs;
use std::path::Path;

const LEGACY_ID: &str = "sec_00000000-0000-4000-8000-000000000001";
const OPERATION: &str = "33333333-3333-4333-8333-333333333333";
const LEGACY_VALUE: &[u8] = b"synthetic upgrade witness";
const TASK_ID: &str = "task-00000000000000000000000001";
const PROJECT_ID: &str = "proj-receipt";
const DRAFT: &str = "44444444-4444-4444-8444-444444444444";

fn seed_legacy(dir: &Path, version: i64) {
    let db = Connection::open(dir.join("build.db")).unwrap();
    db.execute_batch(include_str!("fixtures/task-secret-receipts-schema-28.sql"))
        .unwrap();
    if version == 27 {
        db.execute_batch(
            "DROP TRIGGER task_secret_receipt_deleted_task;
             DROP TRIGGER task_secret_receipt_deleted_comment;
             DROP TABLE task_secret_receipts;
             UPDATE meta SET value='27' WHERE key='schema_version';",
        )
        .unwrap();
    }
    db.execute_batch(include_str!("fixtures/secrets-schema-27.sql"))
        .unwrap();
}

fn legacy_context() -> SecretContext {
    SecretContext {
        id: LEGACY_ID.into(),
        device_id: "fixture-device".into(),
        creator: "fixture-user".into(),
        name: "SYNTHETIC_UPGRADE".into(),
        ttl_seconds: Some(60),
        grant: GrantScope::Project {
            project_id: "proj-receipt".into(),
        },
        stage: StageContext {
            owner_id: "fixture-owner".into(),
            conversation_id: "fixture-conversation".into(),
            generation: "fixture-generation".into(),
            draft_id: Some("fixture-draft".into()),
        },
    }
}

fn witness_legacy_metadata(store: &Store) {
    let writer = store.writer();
    let record = writer.secret_record(LEGACY_ID).unwrap().unwrap();
    assert_eq!(record.context, legacy_context());
    assert_eq!(record.message_operation_id.as_deref(), Some(OPERATION));
    assert_eq!(record.upload_digest, "a".repeat(64));
    assert_eq!(record.expires_at, Some(1070));
    assert_eq!(writer.secret_clock_highwater().unwrap(), 1010);
    let db = store.writer_for_test();
    let audit: (i64, String, String) = db
        .query_row(
            "SELECT sequence,creator,generation FROM secret_audit WHERE secret_id=?1",
            [LEGACY_ID],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        audit,
        (50, "fixture-user".into(), "fixture-final-generation".into())
    );
    let high_water: i64 = db
        .query_row(
            "SELECT seq FROM sqlite_sequence WHERE name='secret_audit'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(high_water, 90);
    let final_owner: String = db
        .query_row(
            "SELECT owner_id FROM secret_final_bindings WHERE secret_id=?1",
            [LEGACY_ID],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(final_owner, "fixture-final-owner");
}

#[test]
fn task_stage_storage_upgrades_legacy_grants_and_reopens() {
    for version in [27, 28] {
        let dir = tempfile::tempdir().unwrap();
        let tasks = dir.path().join("tasks");
        fs::create_dir(&tasks).unwrap();
        seed_legacy(&tasks, version);
        let context = legacy_context();
        let vault = Vault::open(dir.path(), false).unwrap();
        vault
            .write(&context, &SecretValue::new(LEGACY_VALUE.to_vec()).unwrap())
            .unwrap();
        drop(vault);
        let blob = dir.path().join("secrets").join(LEGACY_ID);
        let original_blob = fs::read(&blob).unwrap();

        for _ in 0..2 {
            let store = Store::new(&tasks).unwrap();
            witness_legacy_metadata(&store);
            let db = store.writer_for_test();
            let schema: String = db
                .query_row(
                    "SELECT value FROM meta WHERE key='schema_version'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(schema, "29");
            let kind: String = db
                .query_row(
                    "SELECT kind FROM secret_bindings WHERE operation_id=?1",
                    [OPERATION],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(kind, "thread");
            let receipts: i64 = db
                .query_row("SELECT COUNT(*) FROM task_secret_receipts", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(receipts, i64::from(version == 28));
            drop(db);
            let record = store.writer().secret_record(LEGACY_ID).unwrap().unwrap();
            let vault = Vault::open(dir.path(), true).unwrap();
            assert_eq!(
                vault.read(&record.context).unwrap().as_bytes(),
                LEGACY_VALUE
            );
            assert_eq!(fs::read(&blob).unwrap(), original_blob);
        }

        let store = Store::new(&tasks).unwrap();
        let backup = tempfile::tempdir().unwrap();
        store.backup_to(&backup.path().join("build.db")).unwrap();
        let restored = Store::new_after_restore(backup.path()).unwrap();
        witness_legacy_metadata(&restored);
        assert!(Vault::open(backup.path(), true).is_err());
    }
}

#[test]
fn task_stage_storage_schema_29_failure_rolls_back() {
    let dir = tempfile::tempdir().unwrap();
    seed_legacy(dir.path(), 28);
    let db = Connection::open(dir.path().join("build.db")).unwrap();
    db.execute_batch(
        "CREATE TRIGGER refuse_v29 BEFORE UPDATE ON meta WHEN NEW.value='29'
         BEGIN SELECT RAISE(ABORT, 'injected schema 29 failure'); END;",
    )
    .unwrap();
    drop(db);
    let error = Store::new(dir.path()).err().expect("migration must fail");
    assert!(error.to_string().contains("injected schema 29 failure"));
    let db = Connection::open(dir.path().join("build.db")).unwrap();
    let version: String = db
        .query_row(
            "SELECT value FROM meta WHERE key='schema_version'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, "28");
    assert!(db.prepare("SELECT kind FROM secret_bindings").is_err());
    assert!(db.prepare("SELECT * FROM secret_task_bindings").is_err());
    db.execute_batch("DROP TRIGGER refuse_v29").unwrap();
    drop(db);
    witness_legacy_metadata(&Store::new(dir.path()).unwrap());
}

#[test]
fn task_stage_storage_checks_origin_and_stage_shape() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let db = store.writer_for_test();
    let stage = |id: &str, origin, kind, agent, generation, incarnation, digest: Option<String>| {
        db.execute(
            "INSERT INTO secret_records(id,device_id,creator,name,grant_scope,grant_project_id,
             stage_kind,stage_project_id,stage_target,stage_draft_id,origin,creator_kind,
             creator_agent_id,creator_generation,creator_incarnation,created_at,revision,
             upload_request_id,upload_digest,blob_present)
             VALUES(?1,'device','same-creator-key','FIXTURE','project','proj-fixture','task',
             'proj-fixture','new_body',?1,?2,?3,?4,?5,?6,1000,1,'same-request',?7,1)",
            rusqlite::params![id, origin, kind, agent, generation, incarnation, digest],
        )
    };
    let digest = || Some("aB".repeat(32));
    stage(
        "browser",
        "browser",
        "device_user",
        None,
        None,
        None,
        digest(),
    )
    .unwrap();
    stage(
        "private",
        "private",
        "agent",
        Some("same-creator-key"),
        Some("g"),
        Some("i"),
        None,
    )
    .unwrap();
    for invalid in [
        stage(
            "no-digest",
            "browser",
            "device_user",
            None,
            None,
            None,
            None,
        ),
        stage(
            "private-digest",
            "private",
            "agent",
            Some("agent"),
            Some("g"),
            Some("i"),
            digest(),
        ),
        stage(
            "private-user",
            "private",
            "device_user",
            None,
            None,
            None,
            None,
        ),
        stage(
            "missing-incarnation",
            "private",
            "agent",
            Some("agent"),
            Some("g"),
            None,
            None,
        ),
    ] {
        assert!(invalid.is_err());
    }
    let count: i64 = db.query_row(
        "SELECT count(*) FROM secret_records WHERE creator_id='same-creator-key' AND stage_kind='task'",
        [],
        |row| row.get(0),
    ).unwrap();
    assert_eq!(count, 2);
    assert!(db
        .execute(
            "UPDATE secret_records SET stage_draft_id='substitution' WHERE id='private'",
            []
        )
        .is_err());
    let mixed = db.execute(
        "INSERT INTO secret_records(id,device_id,creator,name,grant_scope,grant_project_id,
         stage_kind,stage_project_id,stage_target,stage_draft_id,stage_owner_id,created_at,revision,
         upload_request_id,upload_digest,blob_present)
         VALUES('mixed','device','creator','FIXTURE','project','proj-fixture','task','proj-fixture',
         'new_body','draft','thread-owner',1000,1,'mixed-request',?1,1)",
        [digest()],
    );
    assert!(mixed.is_err());
}

fn staged_task(creator: TaskSecretCreator, target: TaskStageTarget) -> TaskSecretRecord {
    let upload_digest =
        matches!(&creator, TaskSecretCreator::DeviceUser { .. }).then(|| "bc".repeat(32));
    TaskSecretRecord {
        record: SecretRecord {
            context: SecretContext {
                id: format!("sec_{}", uuid::Uuid::new_v4()),
                device_id: "fixture-device".into(),
                creator: creator.key(),
                name: "SYNTHETIC_TASK_STAGE".into(),
                ttl_seconds: Some(60),
                grant: GrantScope::Project {
                    project_id: PROJECT_ID.into(),
                },
                stage: TaskStageContext::Task(target),
            },
            created_at: 1020,
            attached_at: None,
            expires_at: None,
            revoked_at: None,
            revocation_reason: None,
            revision: 1,
            message_operation_id: None,
            upload_request_id: uuid::Uuid::new_v4().to_string(),
            upload_digest,
            blob_present: true,
        },
        creator,
    }
}

fn agent(incarnation: &str) -> TaskSecretCreator {
    TaskSecretCreator::Agent {
        id: "canonical-actor".into(),
        generation: "fixture-generation".into(),
        incarnation: incarnation.into(),
    }
}

fn user() -> TaskSecretCreator {
    TaskSecretCreator::DeviceUser {
        id: "canonical-actor".into(),
    }
}

fn body() -> TaskStageTarget {
    TaskStageTarget::Body {
        project_id: PROJECT_ID.into(),
        draft_id: DRAFT.into(),
        task_id: TASK_ID.into(),
    }
}

fn task_owner(comment_id: Option<&str>) -> TaskSecretOwner<'_> {
    TaskSecretOwner {
        project_id: PROJECT_ID,
        task_id: TASK_ID,
        comment_id,
    }
}

fn full_tx<T>(
    store: &Store,
    f: impl FnOnce(&rusqlite::Transaction<'_>) -> build_bridge::secrets::Result<T>,
) -> build_bridge::secrets::Result<T> {
    let mut db = store.writer_for_test();
    db.pragma_update(None, "synchronous", "FULL")?;
    let tx = db.transaction()?;
    let result = f(&tx)?;
    tx.commit()?;
    Ok(result)
}

#[test]
fn task_stage_storage_claim_namespaces_and_audit_survive_reopen_and_backup() {
    let dir = tempfile::tempdir().unwrap();
    seed_legacy(dir.path(), 28);
    let project_agent = agent("staging-session");
    let attacher = agent("attaching-session");
    let device_user = user();
    let browser = staged_task(
        device_user.clone(),
        TaskStageTarget::NewBody {
            project_id: PROJECT_ID.into(),
            draft_id: DRAFT.into(),
        },
    );
    let private = staged_task(project_agent, body());
    let store = Store::new(dir.path()).unwrap();
    let vault = Vault::open(dir.path(), false).unwrap();
    let value = SecretValue::new(b"synthetic task-stage witness".to_vec()).unwrap();
    for stage in [&browser, &private] {
        vault.write(&stage.record.context, &value).unwrap();
        full_tx(&store, |tx| stage_task_secret_in(tx, stage)).unwrap();
    }
    drop(vault);
    drop(store);

    let first_claim = |creator, ordinal| TaskSecretClaim {
        device_id: "fixture-device",
        creator,
        operation_id: OPERATION,
        owner: task_owner(None),
        first_ordinal: ordinal,
    };
    let store = Store::new(dir.path()).unwrap();
    let vault = Vault::open(dir.path(), true).unwrap();
    for stage in [&browser, &private] {
        let stored = store
            .writer()
            .task_secret_record(&stage.record.context.id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.record, stage.record);
        assert_eq!(
            vault.read(&stored.record.context).unwrap().as_bytes(),
            value.as_bytes()
        );
        assert!(store
            .writer()
            .secret_record(&stored.record.context.id)
            .unwrap()
            .is_none());
    }
    full_tx(&store, |tx| {
        for (ordinal, (stage, creator)) in [(&browser, &device_user), (&private, &attacher)]
            .into_iter()
            .enumerate()
        {
            let claim = first_claim(creator, ordinal);
            let ids = std::slice::from_ref(&stage.record.context.id);
            let accepted = attach_task_secrets_in(tx, ids, &claim, 1030)?;
            assert_eq!(accepted[0].record.expires_at, Some(1090));
            let replay = attach_task_secrets_in(tx, ids, &claim, 1035)?;
            assert_eq!(accepted[0].record, replay[0].record);
        }
        Ok(())
    })
    .unwrap();
    let legacy_replay = store
        .writer()
        .secrets_attach(&[LEGACY_ID.into()], OPERATION, 1040)
        .unwrap();
    assert_eq!(legacy_replay[0].expires_at, Some(1070));

    let secret = &private.record.context.id;
    full_tx(&store, |tx| {
        revoke_task_secret_in(tx, secret, "revoking-user", 1040)?;
        revoke_task_secret_in(tx, secret, "different-user", 1041)?;
        Ok(())
    })
    .unwrap();

    let backup = tempfile::tempdir().unwrap();
    store.backup_to(&backup.path().join("build.db")).unwrap();
    drop(store);
    let reopened = Store::new(dir.path()).unwrap();
    let restored = Store::new_after_restore(backup.path()).unwrap();
    assert!(!backup.path().join("secrets").exists());
    for store in [&reopened, &restored] {
        assert_task_history(store, &browser, &private);
    }
}

fn assert_task_history(store: &Store, browser: &TaskSecretRecord, private: &TaskSecretRecord) {
    let secret = &private.record.context.id;
    let stored = store.writer().task_secret_record(secret).unwrap().unwrap();
    assert_eq!(stored.record.context, private.record.context);
    assert_eq!(stored.record.revoked_at, Some(1040));
    assert_eq!(stored.record.upload_digest, None);
    assert_eq!(
        store
            .writer()
            .task_secret_record(&browser.record.context.id)
            .unwrap()
            .unwrap()
            .record
            .upload_digest,
        browser.record.upload_digest
    );
    let db = store.writer_for_test();
    let mut statement = db.prepare(
        "SELECT outcome,actor_kind,actor_id,actor_generation,actor_incarnation,task_id,comment_id
         FROM secret_audit WHERE secret_id=?1 AND stage_kind='task'
         AND owner_id IS NULL AND agent_id IS NULL AND conversation_id IS NULL
         AND generation IS NULL AND session_incarnation IS NULL ORDER BY sequence",
    ).unwrap();
    let history = statement
        .query_map([secret], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(
        history,
        [
            (
                "created".into(),
                "agent".into(),
                "canonical-actor".into(),
                Some("fixture-generation".into()),
                Some("staging-session".into()),
                Some(TASK_ID.into()),
                None
            ),
            (
                "attached".into(),
                "agent".into(),
                "canonical-actor".into(),
                Some("fixture-generation".into()),
                Some("attaching-session".into()),
                Some(TASK_ID.into()),
                None
            ),
            (
                "revoked".into(),
                "device_user".into(),
                "revoking-user".into(),
                None,
                None,
                Some(TASK_ID.into()),
                None
            )
        ]
    );
    let namespace_count: i64 = db
        .query_row(
            "SELECT count(*) FROM secret_bindings WHERE operation_id=?1",
            [OPERATION],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(namespace_count, 3);
    let first: i64 = db
        .query_row(
            "SELECT min(sequence) FROM secret_audit WHERE stage_kind='task'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(first, 91);
}

#[test]
fn task_stage_storage_enforces_comment_owner_and_rolls_back_failed_claim() {
    let dir = tempfile::tempdir().unwrap();
    seed_legacy(dir.path(), 28);
    let store = Store::new(dir.path()).unwrap();
    let creator = user();
    let stage = staged_task(
        creator.clone(),
        TaskStageTarget::Comment {
            project_id: PROJECT_ID.into(),
            draft_id: DRAFT.into(),
            task_id: TASK_ID.into(),
        },
    );
    let ids = std::slice::from_ref(&stage.record.context.id);
    full_tx(&store, |tx| stage_task_secret_in(tx, &stage)).unwrap();
    let claim = |comment| TaskSecretClaim {
        device_id: "fixture-device",
        creator: &creator,
        operation_id: OPERATION,
        owner: task_owner(Some(comment)),
        first_ordinal: 0,
    };
    {
        let db = store.writer_for_test();
        db.execute("INSERT INTO tracker_comments VALUES ('wrong-comment','different-task','2026-12-03T00:00:00Z','{}')", []).unwrap();
        db.execute(
            "INSERT INTO tracker_comments VALUES ('right-comment',?1,'2026-12-03T00:00:00Z','{}')",
            [TASK_ID],
        )
        .unwrap();
    }
    assert!(full_tx(&store, |tx| attach_task_secrets_in(
        tx,
        ids,
        &claim("wrong-comment"),
        1030
    ))
    .is_err());
    let after_error = store
        .writer()
        .task_secret_record(&stage.record.context.id)
        .unwrap()
        .unwrap();
    assert_eq!(after_error.record, stage.record);
    full_tx(&store, |tx| {
        attach_task_secrets_in(tx, ids, &claim("right-comment"), 1030)
    })
    .unwrap();

    let db = store.writer_for_test();
    assert!(db.execute(
        "INSERT INTO secret_task_bindings SELECT secret_id,project_id,task_id,comment_id,ordinal,operation_id,descriptor FROM secret_task_bindings WHERE secret_id=?1",
        [ids[0].as_str()],
    ).is_err());
    let query_plan = |sql| {
        db.query_row(sql, [TASK_ID], |row| row.get::<_, String>(3))
            .unwrap()
    };
    assert!(query_plan("EXPLAIN QUERY PLAN SELECT descriptor FROM secret_task_bindings WHERE task_id=?1 AND comment_id IS NULL ORDER BY ordinal,secret_id")
        .contains("secret_task_bindings_owner"));
    assert!(
        query_plan("EXPLAIN QUERY PLAN DELETE FROM secret_task_bindings WHERE task_id=?1")
            .contains("secret_task_bindings_owner")
    );
    assert_task_project_change_guard(&db);
}

fn assert_task_project_change_guard(db: &Connection) {
    db.execute(
        "INSERT INTO device_project_ids(path,project_id)
         VALUES ('project:renamed',?1),('project:foreign','proj-foreign')",
        [PROJECT_ID],
    )
    .unwrap();
    assert!(db
        .execute(
            "UPDATE tracker_tasks SET project_key='project:foreign' WHERE id=?1",
            [TASK_ID],
        )
        .is_err());
    assert_eq!(
        db.execute(
            "UPDATE tracker_tasks SET project_key='project:renamed' WHERE id=?1",
            [TASK_ID],
        )
        .unwrap(),
        1
    );
}

#[test]
fn task_stage_storage_rejects_an_occupied_owner_slot_across_claims() {
    let dir = tempfile::tempdir().unwrap();
    seed_legacy(dir.path(), 28);
    let store = Store::new(dir.path()).unwrap();
    let creator = user();
    let stages: Vec<_> = (0..11)
        .map(|_| staged_task(creator.clone(), body()))
        .collect();
    full_tx(&store, |tx| {
        for stage in &stages {
            stage_task_secret_in(tx, stage)?;
        }
        Ok(())
    })
    .unwrap();

    let first = TaskSecretClaim {
        device_id: "fixture-device",
        creator: &creator,
        operation_id: OPERATION,
        owner: task_owner(None),
        first_ordinal: 0,
    };
    let first_ids: Vec<_> = stages[..10]
        .iter()
        .map(|stage| stage.record.context.id.clone())
        .collect();
    full_tx(&store, |tx| {
        attach_task_secrets_in(tx, &first_ids, &first, 1030)
    })
    .unwrap();

    let second = TaskSecretClaim {
        operation_id: "55555555-5555-4555-8555-555555555555",
        ..first
    };
    let second_id = &stages[10].record.context.id;
    assert!(full_tx(&store, |tx| {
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
    let dir = tempfile::tempdir().unwrap();
    seed_legacy(dir.path(), 28);
    let store = Store::new(dir.path()).unwrap();
    let creator = user();
    let stage = staged_task(creator.clone(), body());
    let id = &stage.record.context.id;
    let claim = TaskSecretClaim {
        device_id: "fixture-device",
        creator: &creator,
        operation_id: OPERATION,
        owner: task_owner(None),
        first_ordinal: 0,
    };
    full_tx(&store, |tx| {
        stage_task_secret_in(tx, &stage)?;
        attach_task_secrets_in(tx, std::slice::from_ref(id), &claim, 1030)
    })
    .unwrap();
    assert!(store.writer().secret_clock_observe(1050).unwrap());
    let revoked = full_tx(&store, |tx| {
        revoke_task_secret_in(tx, id, "revoking-user", 1010)
    })
    .unwrap();
    assert_eq!(revoked.record.revoked_at, Some(1050));

    let later = staged_task(creator, body());
    let later_id = &later.record.context.id;
    full_tx(&store, |tx| stage_task_secret_in(tx, &later)).unwrap();
    full_tx(&store, |tx| {
        revoke_task_secret_in(tx, later_id, "revoking-user", 1060)
    })
    .unwrap();
    assert_eq!(store.writer().secret_clock_highwater().unwrap(), 1060);

    drop(store);
    let reopened = Store::new(dir.path()).unwrap();
    let replay = full_tx(&reopened, |tx| {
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
