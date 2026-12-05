use crate::store::{Store, DB_FILE};
use rusqlite::Connection;

const LEGACY_ID: &str = "sec_00000000-0000-4000-8000-000000000001";

fn legacy_fixture() -> (tempfile::TempDir, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let db = Connection::open(dir.path().join(DB_FILE)).unwrap();
    db.execute_batch(include_str!(
        "../../../tests/fixtures/task-secret-receipts-schema-28.sql"
    ))
    .unwrap();
    db.execute_batch(include_str!(
        "../../../tests/fixtures/secrets-schema-27.sql"
    ))
    .unwrap();
    db.execute("UPDATE meta SET value='27' WHERE key='schema_version'", [])
        .unwrap();
    (dir, db)
}

fn schema_version(db: &Connection) -> i64 {
    db.query_row(
        "SELECT value+0 FROM meta WHERE key='schema_version'",
        [],
        |r| r.get(0),
    )
    .unwrap()
}

#[test]
fn edit_migration_reopen_preserves_schema_cookie() {
    let (dir, db) = legacy_fixture();
    drop(db);
    let open = || Store::new(dir.path()).unwrap();
    let schema_cookie = |store: &Store| -> i64 {
        store
            .writer_for_test()
            .pragma_query_value(None, "schema_version", |row| row.get(0))
            .unwrap()
    };
    let migrated = open();
    let cookie = schema_cookie(&migrated);
    drop(migrated);

    let reopened = open();
    assert_eq!(schema_version(&reopened.writer_for_test()), 31);
    assert_eq!(schema_cookie(&reopened), cookie);

    // Replay migration against the current tables after restoring an older
    // version marker.
    reopened.set_schema_version(29);
    drop(reopened);
    let retried = open();
    assert_eq!(schema_version(&retried.writer_for_test()), 31);
    assert_eq!(schema_cookie(&retried), cookie);
}

#[test]
fn edit_migration_reopens_populated_schema_27_and_preserves_legacy_evidence() {
    let (dir, db) = legacy_fixture();
    drop(db);
    for _ in 0..2 {
        let store = Store::new(dir.path()).unwrap();
        let writer = store.writer();
        let record = writer.secret_record(LEGACY_ID).unwrap().unwrap();
        assert_eq!(record.attached_at, Some(1010));
        assert_eq!(record.expires_at, Some(1070));
        assert_eq!(record.context.ttl_seconds, Some(60));
        assert_eq!(writer.secret_clock_highwater().unwrap(), 1010);
        let db = writer.connection();
        assert_eq!(schema_version(&db), 31);
        let audit_sequence: i64 = db
            .query_row(
                "SELECT seq FROM sqlite_sequence WHERE name='secret_audit'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(audit_sequence, 90);
    }
}

#[test]
fn edit_migration_failure_rolls_back_populated_schema_29() {
    let (dir, db) = legacy_fixture();
    db.execute("UPDATE meta SET value='28' WHERE key='schema_version'", [])
        .unwrap();
    super::schema::initialize_schema_29(&db).unwrap();
    seed_task_attachment(&db);
    db.execute_batch(
        "CREATE TRIGGER refuse_edit_migration BEFORE UPDATE ON meta
         WHEN NEW.key='schema_version' AND NEW.value='31'
         BEGIN SELECT RAISE(ABORT, 'injected edit migration failure'); END;",
    )
    .unwrap();
    drop(db);

    let path = dir.path().join(DB_FILE);
    let before = std::fs::read(&path).unwrap();
    let failure = Store::new(dir.path())
        .err()
        .expect("schema publication must fail");
    assert!(failure
        .to_string()
        .contains("injected edit migration failure"));
    assert!(std::fs::read(&path).unwrap() == before);
    let db = Connection::open(path).unwrap();
    assert_eq!(schema_version(&db), 29);
    assert_eq!(
        db.query_row(
            "SELECT expires_at FROM secret_records WHERE id=?1",
            [LEGACY_ID],
            |r| { r.get::<_, i64>(0) }
        )
        .unwrap(),
        1070
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM pragma_table_info('secret_records') WHERE name='active_blob_id'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap(),
        0
    );
    let frozen_descriptor: String = db
        .query_row(
            "SELECT descriptor FROM secret_task_bindings WHERE secret_id=?1",
            [TASK_SECRET],
            |r| r.get(0),
        )
        .unwrap();
    db.execute_batch("DROP TRIGGER refuse_edit_migration")
        .unwrap();
    drop(db);
    let store = Store::new(dir.path()).unwrap();
    let task = store
        .writer()
        .task_secret_record(TASK_SECRET)
        .unwrap()
        .unwrap();
    assert!(
        task.creator
            == super::TaskSecretCreator::Agent {
                id: "fixture-agent".into(),
                generation: "fixture-generation".into(),
                incarnation: "fixture-incarnation".into(),
            }
    );
    assert_eq!(task.record.expires_at, Some(1071));
    let db = store.writer_for_test();
    assert_eq!(schema_version(&db), 31);
    let descriptor: String = db
        .query_row(
            "SELECT descriptor FROM secret_task_bindings WHERE secret_id=?1",
            [TASK_SECRET],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(descriptor, frozen_descriptor);
    assert_eq!(
        db.query_row(
            "SELECT seq FROM sqlite_sequence WHERE name='secret_audit'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        91
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        0
    );
}

#[test]
fn edit_migration_audit_copy_failure_leaves_database_files_byte_identical() {
    use rusqlite::ffi;
    use std::ffi::{c_char, c_int, c_void, CStr};

    unsafe extern "C" fn deny_audit_copy(
        _: *mut c_void,
        action: c_int,
        table: *const c_char,
        _: *const c_char,
        _: *const c_char,
        _: *const c_char,
    ) -> c_int {
        // SQLite supplies a NUL-terminated table name for SQLITE_INSERT.
        if action == ffi::SQLITE_INSERT
            && !table.is_null()
            && unsafe { CStr::from_ptr(table) }.to_bytes() == b"secret_audit_next"
        {
            return ffi::SQLITE_DENY;
        }
        ffi::SQLITE_OK
    }

    let (dir, db) = legacy_fixture();
    super::schema::initialize_schema_29(&db).unwrap();
    seed_task_attachment(&db);
    drop(db);
    let files = || {
        std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (entry.file_name(), std::fs::read(entry.path()).unwrap())
            })
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    let before = files();
    let db = Connection::open(dir.path().join(DB_FILE)).unwrap();
    // The callback has no state to outlive this exclusive connection.
    assert_eq!(
        unsafe {
            ffi::sqlite3_set_authorizer(db.handle(), Some(deny_audit_copy), std::ptr::null_mut())
        },
        ffi::SQLITE_OK
    );
    let failure = super::schema::upgrade_edit_schema(&db, 29, None).unwrap_err();
    assert_eq!(
        failure.sqlite_error_code(),
        Some(rusqlite::ErrorCode::AuthorizationForStatementDenied)
    );
    drop(db);
    assert!(
        files() == before,
        "audit-copy rollback changed database files"
    );
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(schema_version(&store.writer_for_test()), 31);
}

const TASK_SECRET: &str = "sec_00000000-0000-4000-8000-000000000010";
const ENV_SECRET: &str = "sec_00000000-0000-4000-8000-000000000011";
const MOVE_SECRET: &str = "sec_00000000-0000-4000-8000-000000000012";
const INTERMEDIATE_ENV_SECRET: &str = "sec_00000000-0000-4000-8000-000000000014";
const MOVE_OPERATION: &str = "00000000-0000-4000-8000-000000000020";
const THREAD_OPERATION: &str = "33333333-3333-4333-8333-333333333333";

fn seed_task_attachment(db: &Connection) {
    db.execute_batch(
        "INSERT INTO secret_records (
            id,device_id,creator,name,ttl_seconds,grant_scope,grant_project_id,stage_kind,
            stage_project_id,stage_target,stage_task_id,stage_draft_id,origin,creator_kind,
            creator_agent_id,creator_generation,creator_incarnation,created_at,attached_at,
            expires_at,revision,message_operation_id,upload_request_id,blob_present
        ) VALUES (
            'sec_00000000-0000-4000-8000-000000000010','fixture-device',
            'agent:v1:13:fixture-agentfixture-generation','SYNTHETIC_UPGRADE',60,'project',
            'proj-receipt','task','proj-receipt','body','task-00000000000000000000000001',
            '44444444-4444-4444-8444-444444444444','private','agent','fixture-agent',
            'fixture-generation','fixture-incarnation',1001,1011,1071,2,
            '33333333-3333-4333-8333-333333333333','00000000-0000-4000-8000-000000000013',1
        );
        INSERT INTO secret_bindings VALUES (
            'task','fixture-device','agent','agent:v1:13:fixture-agentfixture-generation',
            '33333333-3333-4333-8333-333333333333',
            '[\"sec_00000000-0000-4000-8000-000000000010\"]',1011
        );
        INSERT INTO secret_task_bindings VALUES (
            'sec_00000000-0000-4000-8000-000000000010','proj-receipt',
            'task-00000000000000000000000001',NULL,0,'33333333-3333-4333-8333-333333333333',
            '{\"secret_id\":\"sec_00000000-0000-4000-8000-000000000010\",\"ttl_seconds\":60}'
        );
        INSERT INTO secret_audit (
            secret_id,creator,project_id,request_id,occurred_at,last_occurred_at,outcome,stage_kind,
            task_id,actor_kind,actor_id,actor_generation,actor_incarnation
        ) VALUES (
            'sec_00000000-0000-4000-8000-000000000010','agent:v1:13:fixture-agentfixture-generation',
            'proj-receipt','fixture-task-audit',1011,1011,'attached','task',
            'task-00000000000000000000000001','agent','fixture-agent','fixture-generation',
            'fixture-incarnation'
        );",
    )
    .unwrap();
}

fn seed_project_move(db: &Connection, time: i64) {
    let environment_activation = time - 1;
    db.execute(
        "UPDATE secret_records SET active_blob_id='fixture-edited-task-blob',
            original_ttl_seconds=ttl_seconds,ttl_seconds=?1+600-attached_at,
            expires_at=?1+600,revision=revision+1 WHERE id=?2 AND expires_at<=?1",
        (environment_activation, TASK_SECRET),
    )
    .unwrap();
    db.execute(
        "UPDATE secret_records SET revoked_at=?1,revocation_reason='revoked',revision=revision+1
         WHERE id=?2",
        (environment_activation, TASK_SECRET),
    )
    .unwrap();
    db.execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,ttl_seconds,grant_scope,grant_environment_id,
            created_at,attached_at,expires_at,revision,blob_present,stage_kind,origin,
            creator_kind,creator_agent_id,creator_generation,creator_incarnation,
            active_blob_id,predecessor_id,activation_operation_id,activation_actor_id
        )
        SELECT ?1,device_id,creator,name,expires_at-?2,'environment','fixture-environment',
            ?2,?2,expires_at,1,1,'settings_move',NULL,creator_kind,creator_agent_id,
            creator_generation,creator_incarnation,'fixture-move-env-blob',id,
            '00000000-0000-4000-8000-000000000024','fixture-editor'
        FROM secret_records WHERE id=?3",
        (INTERMEDIATE_ENV_SECRET, environment_activation, TASK_SECRET),
    )
    .unwrap();
    db.execute(
        "UPDATE secret_records SET revoked_at=?1,revocation_reason='revoked',revision=revision+1
         WHERE id=?2",
        (time, INTERMEDIATE_ENV_SECRET),
    )
    .unwrap();
    db.execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,ttl_seconds,grant_scope,grant_project_id,
            created_at,attached_at,expires_at,revision,blob_present,stage_kind,origin,
            creator_kind,creator_agent_id,creator_generation,creator_incarnation,
            active_blob_id,predecessor_id,activation_operation_id,activation_actor_id
        )
        SELECT ?1,device_id,creator,name,600,'project','sibling',?2,?2,?2+600,1,1,
            'settings_move',NULL,creator_kind,creator_agent_id,creator_generation,
            creator_incarnation,'fixture-move-blob',id,?3,'fixture-editor'
        FROM secret_records WHERE id=?4",
        (MOVE_SECRET, time, MOVE_OPERATION, INTERMEDIATE_ENV_SECRET),
    )
    .unwrap();
}

fn scope_inherits_environment(db: &Connection, project: &str) -> bool {
    let query = serde_json::from_value(serde_json::json!({
        "scope": {"project_id": project},
        "include_environment": true,
        "secret_ids": [ENV_SECRET],
        "limit": 1
    }))
    .unwrap();
    let record = super::records::required(db, ENV_SECRET).unwrap();
    let page = super::metadata::list(db, "fixture-device", "fixture-user", &query).unwrap();
    let overridden = super::membership::overridden(db, project, &record, page.server_now).unwrap();
    assert_eq!(page.secrets.is_empty(), overridden);
    !overridden
}

fn assert_project_selector_matrix(db: &Connection, id: &str, project: &str, time: i64) {
    let sql = format!(
        "SELECT
            ({live_project} AND device_id='fixture-device' AND grant_project_id=?2
                AND (expires_at IS NULL OR expires_at>?3)),
            (attached_at IS NULL AND revoked_at IS NULL AND blob_present=1),
            (created_at<=?3-86400 AND attached_at IS NULL),
            (expires_at IS NOT NULL AND expires_at<=?3 AND revoked_at IS NULL),
            (attached_at IS NOT NULL AND grant_scope='project' AND grant_project_id=?2
                AND revoked_at IS NULL),
            (blob_present=1 AND active_blob_id IS NOT NULL AND blob_format=2)
         FROM secret_records p WHERE id=?1",
        live_project = super::membership::LIVE_PROJECT_OVERRIDE,
    );
    let read = |project, time| -> [bool; 6] {
        db.query_row(&sql, (id, project, time), |r| {
            Ok([
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ])
        })
        .unwrap()
    };
    assert_eq!(read(project, time), [true, false, false, false, true, true]);
    assert_eq!(
        read("foreign-project", time),
        [false, false, false, false, false, true]
    );
}

fn seed_override_environment(db: &Connection) {
    db.execute_batch(
        "INSERT INTO device_project_ids VALUES ('project:sibling','sibling'),('project:third','third');
         INSERT INTO secret_environments VALUES ('fixture-environment');
         INSERT INTO secret_project_membership
            SELECT project_id,'fixture-environment',0 FROM device_project_ids;
         INSERT INTO secret_records (
            id,device_id,creator,name,grant_scope,grant_environment_id,
            stage_owner_id,stage_conversation_id,stage_generation,created_at,attached_at,
            revision,message_operation_id,upload_request_id,upload_digest,blob_present
         ) SELECT 'sec_00000000-0000-4000-8000-000000000011',device_id,creator,name,
            'environment','fixture-environment',stage_owner_id,stage_conversation_id,
            stage_generation,1000,1010,2,'fixture-env-claim','fixture-env-upload',
            upload_digest,1 FROM secret_records WHERE stage_kind='thread';",
    )
    .unwrap();
}

#[test]
fn edit_migration_task_project_grant_does_not_override_environment() {
    let (dir, db) = legacy_fixture();
    super::schema::initialize_schema_29(&db).unwrap();
    seed_task_attachment(&db);
    drop(db);
    let store = Store::new(dir.path()).unwrap();
    let db = store.writer_for_test();
    seed_override_environment(&db);
    let now = crate::store::sync::now_ms() / 1000;
    db.execute(
        "UPDATE secret_records SET original_ttl_seconds=ttl_seconds,
            active_blob_id='fixture-edited-task-blob', revision=revision+1,
            ttl_seconds=?1+600-attached_at, expires_at=?1+600 WHERE id=?2",
        (now, TASK_SECRET),
    )
    .unwrap();
    db.execute("UPDATE secret_clock SET high_water=?1", [now])
        .unwrap();
    assert!(scope_inherits_environment(&db, "proj-receipt"));
}

fn assert_reopened_grant_columns(db: &Connection, now: i64) {
    let edited = super::records::required(db, LEGACY_ID).unwrap();
    assert_eq!(
        (
            edited.attached_at,
            edited.expires_at,
            edited.revision,
            edited.blob_present
        ),
        (Some(1010), None, 3, true)
    );
    let bound_owner: String = db
        .query_row(
            "SELECT owner_id FROM secret_final_bindings WHERE secret_id=?1 AND operation_id=?2",
            (LEGACY_ID, THREAD_OPERATION),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(bound_owner, "fixture-final-owner");
    let moved: (i64, i64, i64, i64, String, String, String, bool) = db
        .query_row(
            "SELECT created_at,attached_at,expires_at,ttl_seconds,grant_project_id,
                 creator_id,activation_actor_id,blob_present
         FROM secret_records WHERE id=?1 AND stage_kind='settings_move'
           AND message_operation_id IS NULL AND upload_request_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM secret_final_bindings WHERE secret_id=?1)
           AND NOT EXISTS (SELECT 1 FROM secret_task_bindings WHERE secret_id=?1)",
            [MOVE_SECRET],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        moved,
        (
            now,
            now,
            now + 600,
            600,
            "sibling".into(),
            "fixture-agent".into(),
            "fixture-editor".into(),
            true
        )
    );
}

#[test]
fn edit_migration_project_overrides_and_effective_columns_survive_reload() {
    let (dir, db) = legacy_fixture();
    super::schema::initialize_schema_29(&db).unwrap();
    seed_task_attachment(&db);
    drop(db);
    let now = crate::store::sync::now_ms() / 1000;
    let store = Store::new(dir.path()).unwrap();
    let db = store.writer_for_test();
    seed_override_environment(&db);
    db.execute_batch(
        "UPDATE secret_records SET original_ttl_seconds=ttl_seconds,
            active_blob_id='fixture-edited-blob',revision=revision+1,
            ttl_seconds=NULL, expires_at=NULL WHERE stage_kind='thread' AND grant_scope='project';",
    )
    .unwrap();
    db.execute("UPDATE secret_clock SET high_water=?1", [now - 1])
        .unwrap();
    assert!(!scope_inherits_environment(&db, "proj-receipt"));
    assert!(scope_inherits_environment(&db, "sibling"));
    seed_project_move(&db, now);
    db.execute("UPDATE secret_clock SET high_water=?1", [now])
        .unwrap();
    drop(db);
    drop(store);

    let store = Store::new(dir.path()).unwrap();
    let db = store.writer_for_test();
    assert!(!scope_inherits_environment(&db, "proj-receipt"));
    assert!(!scope_inherits_environment(&db, "sibling"));
    assert!(scope_inherits_environment(&db, "third"));
    assert_project_selector_matrix(&db, LEGACY_ID, "proj-receipt", now);
    assert_project_selector_matrix(&db, MOVE_SECRET, "sibling", now);
    assert_reopened_grant_columns(&db, now);
    db.execute(
        "UPDATE secret_records SET revoked_at=?1,revocation_reason='revoked',
                revision=revision+1 WHERE id=?2",
        (now + 1, LEGACY_ID),
    )
    .unwrap();
    db.execute("UPDATE secret_clock SET high_water=?1", [now + 600])
        .unwrap();
    assert!(scope_inherits_environment(&db, "proj-receipt"));
    assert!(scope_inherits_environment(&db, "sibling"));
    drop(db);
    for id in [LEGACY_ID, MOVE_SECRET] {
        assert!(store
            .writer()
            .secrets_attach(&[id.into()], "fixture-new-claim", now + 600)
            .is_err());
        store.writer().secrets_mark_deleted(id).unwrap();
    }
    let replay = store
        .writer()
        .secrets_attach(&[LEGACY_ID.into()], THREAD_OPERATION, now)
        .unwrap();
    assert_eq!(
        (replay[0].context.ttl_seconds, replay[0].expires_at),
        (Some(60), Some(1070))
    );
    assert!(replay[0].blob_present);
    let db = store.writer_for_test();
    assert!(db
        .query_row(
            "SELECT blob_present FROM secret_records WHERE id=?1",
            [MOVE_SECRET],
            |r| r.get::<_, bool>(0)
        )
        .unwrap());
}

#[test]
fn edit_migration_rejects_malformed_shapes_and_retains_terminal_facts() {
    let (dir, db) = legacy_fixture();
    super::schema::initialize_schema_29(&db).unwrap();
    seed_task_attachment(&db);
    drop(db);
    let store = Store::new(dir.path()).unwrap();
    let db = store.writer_for_test();
    seed_project_move(&db, 1050);
    for update in [
        "attached_at=NULL",
        "expires_at=1050",
        "active_blob_id=NULL",
        "upload_request_id='fixture-upload'",
        "grant_agent_id='fixture-agent'",
        "agent_owner_id='fixture-owner'",
        "activation_actor_id=NULL",
    ] {
        assert_constraint(db.execute(
            &format!("UPDATE secret_records SET {update} WHERE id=?1"),
            [MOVE_SECRET],
        ));
    }
    assert_constraint(db.execute(
        "INSERT INTO secret_final_bindings(secret_id,operation_id,project_id,owner_id,agent_id,conversation_id,generation)
         VALUES (?1,'fixture-operation','sibling','fixture-owner','fixture-agent','fixture-conversation','fixture-generation')",
        [MOVE_SECRET],
    ));
    assert_constraint(db.execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,ttl_seconds,grant_scope,grant_project_id,
            created_at,attached_at,expires_at,revision,blob_present,stage_kind,origin,
            creator_kind,creator_agent_id,creator_generation,creator_incarnation,
            active_blob_id,predecessor_id,activation_operation_id,activation_actor_id
        )
        SELECT 'fixture-another-move',device_id,creator,name,ttl_seconds,grant_scope,
            grant_project_id,created_at,attached_at,expires_at,1,1,stage_kind,origin,
            creator_kind,creator_agent_id,creator_generation,creator_incarnation,
            'fixture-another-blob',predecessor_id,'00000000-0000-4000-8000-000000000023',
            activation_actor_id FROM secret_records WHERE id=?1",
        [MOVE_SECRET],
    ));
    assert_constraint(db.execute(
        "UPDATE secret_records SET active_blob_id='fixture-other-blob',
            original_ttl_seconds=120,revision=revision+1 WHERE id=?1",
        [LEGACY_ID],
    ));

    let receipt = |operation, status, digest, new_id, revision, advanced| {
        db.execute(
            "INSERT INTO secret_edit_receipts (
                device_id,principal_id,operation_id,source_scope,source_scope_id,source_selector_digest,source_secret_id,
                expected_revision,status,settled_at,source_revision,request_digest,
                result_secret_id,result_revision,abandonment_advanced
             ) VALUES ('fixture-device','fixture-editor',?1,'environment','fixture-environment',
                zeroblob(32),?2,1,?3,1050,2,?4,?5,?6,?7)",
            rusqlite::params![operation,INTERMEDIATE_ENV_SECRET,status,digest,new_id,revision,advanced],
        )
    };
    let digest = Some([3u8; 32]);
    assert_constraint(receipt(
        MOVE_OPERATION,
        "accepted",
        None,
        Some(MOVE_SECRET),
        Some(1),
        None,
    ));
    assert_constraint(receipt(
        MOVE_OPERATION,
        "abandoned",
        digest,
        None,
        None,
        Some(1),
    ));
    assert_constraint(receipt(
        MOVE_OPERATION,
        "accepted",
        digest,
        Some(MOVE_SECRET),
        Some(3),
        None,
    ));
    receipt(
        MOVE_OPERATION,
        "accepted",
        digest,
        Some(MOVE_SECRET),
        Some(1),
        None,
    )
    .unwrap();
    assert_constraint(receipt(
        MOVE_OPERATION,
        "abandoned",
        None,
        None,
        None,
        Some(1),
    ));
    let abandoned_operation = "00000000-0000-4000-8000-000000000021";
    receipt(abandoned_operation, "abandoned", None, None, None, Some(1)).unwrap();

    let append_audit = |actor_kind, revision, scope| {
        db.execute(
            "INSERT INTO secret_audit (
                secret_id,creator,project_id,request_id,occurred_at,last_occurred_at,outcome,
                stage_kind,actor_kind,actor_id,edit_device_id,edit_operation_id,edit_origin_kind,
                edit_grant_scope,edit_revision,edit_value_changed,edit_expiry_changed,
                edit_expires_at
             ) VALUES (?1,'agent:v1:13:fixture-agentfixture-generation','sibling','fixture-audit',
                1050,1050,'move_activated','settings_edit',?2,'fixture-editor','fixture-device',
                ?3,'settings_move',?4,?5,0,0,1650)",
            (MOVE_SECRET, actor_kind, MOVE_OPERATION, scope, revision),
        )
    };
    assert_constraint(append_audit("agent", 1, "project"));
    assert_constraint(append_audit("device_user", 2, "project"));
    assert_constraint(append_audit("device_user", 1, "environment"));
    append_audit("device_user", 1, "project").unwrap();
    assert_constraint(append_audit("device_user", 1, "project"));

    drop(db);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    let db = store.writer_for_test();
    let facts: (i64, i64) = db
        .query_row(
            "SELECT (SELECT COUNT(*) FROM secret_edit_receipts),
                (SELECT COUNT(*) FROM secret_audit WHERE stage_kind='settings_edit')",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(facts, (2, 1));
}

fn assert_constraint(result: rusqlite::Result<usize>) {
    assert!(
        matches!(
            result,
            Err(rusqlite::Error::SqliteFailure(error, _))
                if error.code == rusqlite::ErrorCode::ConstraintViolation
        ),
        "expected a SQLite constraint, got {result:?}"
    );
}
