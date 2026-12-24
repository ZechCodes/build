use super::*;
use crate::app::projects::ProjectSource;
use crate::harness::HarnessContext;
use serde_json::json;
use std::path::PathBuf;

fn app(root: &Path) -> AppState {
    let context =
        HarnessContext::resolved(root.join("synthetic-mcp.sock"), root.to_path_buf()).unwrap();
    let mut app = AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context)
        .with_task_store(root.join("tasks"))
        .unwrap();
    app.projects_dir = root.join("projects");
    app
}

fn protected_app(root: &Path) -> AppState {
    app(root)
        .with_secret_vault(root, "synthetic-device")
        .unwrap()
}

#[test]
fn secrets_startup_degrades_for_registered_source_and_directory_root_overlaps() {
    for kind in ["source", "projects", "worktrees"] {
        let root = tempfile::tempdir().unwrap();
        let mut app = app(root.path());
        match kind {
            "source" => {
                app.add_project(root.path().to_path_buf(), "main".into());
            }
            "projects" => app.projects_dir = root.path().to_path_buf(),
            _ => app.worktrees_root = root.path().to_path_buf(),
        }
        let app = app
            .with_secret_vault(root.path(), "synthetic-device")
            .expect("layout overlap must not stop the normal daemon");
        assert!(app.secret_service().is_none(), "{kind}");
        assert!(!root.path().join("secrets").exists());
    }
}

#[test]
fn secrets_startup_degrades_for_a_workspace_location_in_the_vault() {
    for (place, refused) in [("secrets/not-created", true), ("drive", false)] {
        let root = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(root.path()).unwrap();
        let registry = base.join("worktrees/workspaces");
        std::fs::create_dir_all(&registry).unwrap();
        let location = base.join(place);
        std::fs::write(
            registry.join(".workspace-locations.json"),
            json!({"version":1,"projects":{"proj-1":{
                "active":location,"locations":[{"path":location,"id":"drive-id"}]}}})
            .to_string(),
        )
        .unwrap();
        let app = protected_app(&base);
        assert_eq!(app.secret_service().is_none(), refused, "{place}");
        assert_eq!(!base.join("secrets").exists(), refused, "{place}");
    }
}

#[test]
fn degraded_secret_storage_still_publishes_metadata_retirement() {
    use crate::secrets::{GrantScope, SecretContext, SecretRecord, StageContext};
    let root = tempfile::tempdir().unwrap();
    let mut state = app(root.path());
    let record = SecretRecord {
        context: SecretContext {
            id: format!("sec_{}", uuid::Uuid::new_v4()),
            device_id: "synthetic-device".into(),
            creator: "synthetic-user".into(),
            name: "SYNTHETIC_DEGRADED_TOKEN".into(),
            ttl_seconds: None,
            grant: GrantScope::Project {
                project_id: "synthetic-project".into(),
            },
            stage: StageContext {
                owner_id: "synthetic-project".into(),
                conversation_id: "synthetic-conversation".into(),
                generation: "synthetic-generation".into(),
                draft_id: None,
            },
        },
        created_at: 1_800_000_000,
        attached_at: None,
        expires_at: None,
        revoked_at: None,
        revocation_reason: None,
        revision: 1,
        message_operation_id: None,
        upload_request_id: uuid::Uuid::new_v4().to_string(),
        upload_digest: "ab".repeat(32),
        blob_present: true,
    };
    state
        .store
        .as_ref()
        .unwrap()
        .writer()
        .secrets_stage(&record)
        .unwrap();
    state.projects_dir = root.path().to_path_buf();
    let state = state
        .with_secret_vault(root.path(), "synthetic-device")
        .unwrap();
    assert!(state.secret_service().is_none());
    let (browser, mut rx, key) = crate::carrier::SessionSender::observable("degraded-secret");
    state.changes.subscribe(
        &browser,
        crate::changes::SubscriptionSpec {
            id: "degraded-secret".into(),
            scope: crate::changes::Scope::All,
            kinds: [crate::changes::Kind::SecretsChanged].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    state
        .store
        .as_ref()
        .unwrap()
        .writer()
        .secrets_retire_project("synthetic-project")
        .unwrap();
    assert_eq!(state.changes.flush(), 1);
    let event = crate::carrier::SessionSender::decrypt_push(&key, &rx.try_recv().unwrap());
    assert_eq!(event["secret_ids"], json!([record.context.id]));
}

#[test]
fn secrets_startup_degrades_for_parked_primary_and_secondary_sources() {
    for secondary in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let mut app = app(root.path());
        let blocked = root.path().join("secrets/not-created");
        let primary = if secondary {
            root.path().join("safe-missing")
        } else {
            blocked.clone()
        };
        app.projects.park(json!({
            "id":"proj-7", "path":primary,
            "sources":[{"id":"source-1","path":primary},{"id":"source-2","path":blocked}]
        }));
        let app = app
            .with_secret_vault(root.path(), "synthetic-device")
            .expect("parked source overlap must not stop the normal daemon");
        assert!(app.secret_service().is_none());
        assert!(!root.path().join("secrets").exists());
    }
}

#[test]
fn secrets_project_create_and_multisource_admission_refuse_vault_before_deferring() {
    let root = tempfile::tempdir().unwrap();
    let mut app = protected_app(root.path());
    let result = app
        .project_create(&json!({"name":"synthetic-source","parent":root.path().join("secrets")}));
    assert!(result.is_err());
    assert!(!root.path().join("secrets/synthetic-source").exists());
    let result =
        app.project_create(&json!({"name":"synthetic-project","sources":[{"path":root.path()}]}));
    assert!(result.is_err());
}

#[test]
fn secrets_source_add_and_move_refuse_vault_and_preserve_registered_sources() {
    let root = tempfile::tempdir().unwrap();
    let primary = root.path().join("synthetic-primary");
    let secondary = root.path().join("synthetic-secondary");
    for path in [&primary, &secondary] {
        std::fs::create_dir(path).unwrap();
    }
    let mut app = protected_app(root.path());
    let id = app.add_project(primary.clone(), "main".into());
    let sources: Vec<_> = [&primary, &secondary]
        .into_iter()
        .enumerate()
        .map(|(index, path)| {
            ProjectSource::added(
                format!("source-{}", index + 1),
                format!("synthetic-{index}"),
                format!("synthetic-{index}"),
                path.clone(),
                false,
                "main".into(),
            )
        })
        .collect();
    app.projects.set_sources(&id, sources);
    let before: Vec<PathBuf> = app
        .projects
        .get(&id)
        .unwrap()
        .sources
        .iter()
        .map(|source| source.path.clone())
        .collect();
    assert!(app
        .project_add_source(&json!({"project_id":id,"path":root.path()}))
        .is_err());
    assert!(app
        .project_update_source(
            &json!({"project_id":id,"source_id":"source-2","path":root.path().join("secrets")})
        )
        .is_err());
    let after: Vec<PathBuf> = app
        .projects
        .get(&id)
        .unwrap()
        .sources
        .iter()
        .map(|source| source.path.clone())
        .collect();
    assert_eq!(before, after);
}

#[test]
fn secrets_safe_project_admission_remains_available() {
    let root = tempfile::tempdir().unwrap();
    let mut app = protected_app(root.path());
    let safe = root.path().join("synthetic-safe");
    std::fs::create_dir(&safe).unwrap();
    let reply = app
        .project_create(&json!({"name":"synthetic-project","sources":[{"path":safe}]}))
        .unwrap();
    assert!(reply.is_deferred());
}

fn attached_synthetic_secret(app: &AppState) -> crate::secrets::SecretRecord {
    use crate::secrets::{GrantScope, SecretContext, SecretValue, StageContext};
    let service = app.secret_service().unwrap();
    let context = SecretContext {
        id: format!("sec_{}", uuid::Uuid::new_v4()),
        device_id: "synthetic-device".into(),
        creator: "synthetic-user".into(),
        name: "SYNTHETIC_RECOVERY_TOKEN".into(),
        ttl_seconds: None,
        grant: GrantScope::Project {
            project_id: "synthetic-project".into(),
        },
        stage: StageContext {
            owner_id: "synthetic-owner".into(),
            conversation_id: "synthetic-conversation".into(),
            generation: "synthetic-generation".into(),
            draft_id: None,
        },
    };
    let record = service
        .stage(
            context,
            SecretValue::new(b"synthetic-recovery-value-only".to_vec()).unwrap(),
            uuid::Uuid::new_v4().to_string(),
            "a".repeat(64),
        )
        .unwrap();
    service
        .attach(
            std::slice::from_ref(&record.context.id),
            &uuid::Uuid::new_v4().to_string(),
        )
        .unwrap()
        .remove(0)
}

fn assert_secrets_key_loss_recovery(app: &AppState, old_id: &str) -> String {
    use crate::secrets::SecretError;
    let service = app.secret_service().unwrap();
    for _ in 0..2 {
        assert!(matches!(
            service.read(old_id),
            Err(SecretError::Unavailable)
        ));
    }
    let store = app.attached_store_for_test().unwrap();
    let retired = store.writer().secret_record(old_id).unwrap().unwrap();
    assert!(retired.revoked_at.is_some());
    assert_eq!(retired.revocation_reason.as_deref(), Some("key_lost"));
    assert!(!retired.blob_present);
    let fresh = attached_synthetic_secret(app);
    assert_ne!(fresh.context.id, old_id);
    assert_eq!(
        service.read(&fresh.context.id).unwrap().as_bytes(),
        b"synthetic-recovery-value-only"
    );
    assert!(matches!(
        service.read(old_id),
        Err(SecretError::Unavailable)
    ));
    fresh.context.id
}

#[test]
fn secrets_database_only_restore_starts_normal_app_retires_old_ids_and_accepts_new_values() {
    let fixture = tempfile::tempdir().unwrap();
    let original = fixture.path().join("synthetic-original-state");
    std::fs::create_dir(&original).unwrap();
    let source_app = protected_app(&original);
    let old = attached_synthetic_secret(&source_app);
    let original_key = std::fs::read(original.join("secrets/vault.key")).unwrap();
    let restored = fixture.path().join("synthetic-restored-state");
    source_app
        .attached_store_for_test()
        .unwrap()
        .backup_to(&restored.join("tasks/build.db"))
        .unwrap();
    assert!(!restored.join("secrets").exists());

    let restored_app = app(&restored)
        .with_secret_vault(&restored, "synthetic-device")
        .expect("a database-only restore must start the normal daemon");
    let new_id = assert_secrets_key_loss_recovery(&restored_app, &old.context.id);
    let restored_key = std::fs::read(restored.join("secrets/vault.key")).unwrap();
    assert_eq!(restored_key.len(), 32);
    assert_ne!(restored_key, original_key);
    assert_eq!(
        source_app
            .secret_service()
            .unwrap()
            .read(&old.context.id)
            .unwrap()
            .as_bytes(),
        b"synthetic-recovery-value-only"
    );
    assert_eq!(
        std::fs::read(original.join("secrets/vault.key")).unwrap(),
        original_key
    );
    drop(restored_app);
    let restarted = protected_app(&restored);
    assert_eq!(
        restarted
            .secret_service()
            .unwrap()
            .read(&new_id)
            .unwrap()
            .as_bytes(),
        b"synthetic-recovery-value-only"
    );
}

#[test]
fn secrets_corrupt_present_key_preserves_state_and_repair_restores_access() {
    for corrupt in [vec![b'T'; 32], b"synthetic-short-key".to_vec()] {
        assert_corrupt_key_preserved_and_repairable(&corrupt);
    }
}

fn assert_corrupt_key_preserved_and_repairable(corrupt: &[u8]) {
    let root = tempfile::tempdir().unwrap();
    let source_app = protected_app(root.path());
    let old = attached_synthetic_secret(&source_app);
    let key_path = root.path().join("secrets/vault.key");
    let blob_path = root.path().join("secrets").join(&old.context.id);
    let original_key = std::fs::read(&key_path).unwrap();
    let original_blob = std::fs::read(&blob_path).unwrap();
    drop(source_app);
    std::fs::write(&key_path, corrupt).unwrap();

    let unavailable_app = app(root.path())
        .with_secret_vault(root.path(), "synthetic-device")
        .expect("a present corrupt key must not prevent normal daemon startup");
    let service = unavailable_app.secret_service().unwrap();
    assert_secret_reads_and_stage_unavailable(&service, &old.context);
    let store = unavailable_app.attached_store_for_test().unwrap();
    let preserved = store
        .writer()
        .secret_record(&old.context.id)
        .unwrap()
        .unwrap();
    assert_eq!(preserved, old);
    assert!(preserved.revoked_at.is_none());
    assert!(preserved.revocation_reason.is_none());
    assert_eq!(store.writer().secret_records().unwrap(), vec![old.clone()]);
    assert_eq!(std::fs::read(&key_path).unwrap(), corrupt);
    assert_eq!(std::fs::read(&blob_path).unwrap(), original_blob);
    drop(service);
    drop(store);
    drop(unavailable_app);

    assert_original_key_repair(root.path(), &old, &original_key, &original_blob);
}

fn assert_secret_reads_and_stage_unavailable(
    service: &crate::secrets::SecretService,
    context: &crate::secrets::SecretContext,
) {
    use crate::secrets::{SecretError, SecretValue};
    for _ in 0..2 {
        assert!(matches!(
            service.read(&context.id),
            Err(SecretError::Unavailable)
        ));
    }
    let mut context = context.clone();
    context.id = format!("sec_{}", uuid::Uuid::new_v4());
    assert!(matches!(
        service.stage(
            context,
            SecretValue::new(b"synthetic-new-value-only".to_vec()).unwrap(),
            uuid::Uuid::new_v4().to_string(),
            "b".repeat(64),
        ),
        Err(SecretError::Unavailable)
    ));
}

fn assert_original_key_repair(
    root: &Path,
    old: &crate::secrets::SecretRecord,
    original_key: &[u8],
    original_blob: &[u8],
) {
    let key_path = root.join("secrets/vault.key");
    let blob_path = root.join("secrets").join(&old.context.id);
    std::fs::write(&key_path, original_key).unwrap();
    let repaired_app = protected_app(root);
    assert_eq!(
        repaired_app
            .secret_service()
            .unwrap()
            .read(&old.context.id)
            .unwrap()
            .as_bytes(),
        b"synthetic-recovery-value-only"
    );
    let restored = repaired_app
        .attached_store_for_test()
        .unwrap()
        .writer()
        .secret_record(&old.context.id)
        .unwrap()
        .unwrap();
    assert_eq!(&restored, old);
    assert_eq!(std::fs::read(&key_path).unwrap(), original_key);
    assert_eq!(std::fs::read(&blob_path).unwrap(), original_blob);
}

#[test]
fn secrets_degraded_layout_keeps_existing_key_blob_and_records_untouched() {
    for kind in ["source", "ancestor", "projects", "worktrees", "parked"] {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("synthetic-device-state");
        std::fs::create_dir(&root).unwrap();
        let original = protected_app(&root);
        let record = attached_synthetic_secret(&original);
        let key = std::fs::read(root.join("secrets/vault.key")).unwrap();
        let blob = std::fs::read(root.join("secrets").join(&record.context.id)).unwrap();
        drop(original);

        let mut loaded = app(&root);
        match kind {
            "source" => {
                loaded.add_project(root.clone(), "main".into());
            }
            "ancestor" => {
                loaded.add_project(fixture.path().to_path_buf(), "main".into());
            }
            "projects" => loaded.projects_dir = root.clone(),
            "worktrees" => loaded.worktrees_root = root.clone(),
            _ => loaded
                .projects
                .park(json!({"id":"proj-7","path":root.join("secrets/parked-source")})),
        }
        let loaded = loaded
            .with_secret_vault(&root, "synthetic-device")
            .expect("a layout overlap must disable only the secret service");
        assert!(loaded.secret_service().is_none());
        let persisted = loaded
            .attached_store_for_test()
            .unwrap()
            .writer()
            .secret_record(&record.context.id)
            .unwrap()
            .unwrap();
        assert_eq!(persisted, record);
        assert_eq!(std::fs::read(root.join("secrets/vault.key")).unwrap(), key);
        assert_eq!(
            std::fs::read(root.join("secrets").join(&record.context.id)).unwrap(),
            blob
        );
    }
}

#[test]
fn secrets_degraded_startup_keeps_admission_fence_and_allows_disjoint_sources() {
    let root = tempfile::tempdir().unwrap();
    let mut loaded = app(root.path());
    loaded.projects_dir = root.path().to_path_buf();
    let mut loaded = loaded
        .with_secret_vault(root.path(), "synthetic-device")
        .expect("overlap must disable only secret access");
    assert!(loaded.secret_service().is_none());
    assert!(loaded
        .validate_secret_source(&root.path().join("secrets/new-source"))
        .is_err());
    assert!(loaded
        .project_create(&json!({"name":"synthetic-blocked","parent":root.path().join("secrets")}))
        .is_err());
    let reply = loaded
        .project_create(&json!({"name":"synthetic-safe","parent":root.path()}))
        .unwrap();
    assert!(reply.is_deferred());
    assert!(!root.path().join("secrets").exists());
}

#[test]
fn secrets_open_error_keeps_normal_app_available_and_retains_admission_policy() {
    let root = tempfile::tempdir().unwrap();
    let loaded = app(root.path())
        .with_secret_vault(root.path(), "")
        .expect("a secret-service open error must not stop the normal daemon");
    assert!(loaded.secret_service().is_none());
    assert!(loaded
        .validate_secret_source(&root.path().join("secrets/new-source"))
        .is_err());
    assert!(!root.path().join("secrets").exists());
}

#[test]
fn secret_membership_projection_follows_config_writes_and_startup() {
    let root = tempfile::tempdir().unwrap();
    let mut state = protected_app(root.path());
    let source = root.path().join("source");
    std::fs::create_dir(&source).unwrap();
    let project = state.add_project(source, "main".into());
    let environment = state.projects.get(&project).unwrap().environment_id.clone();
    let config = state.config_value(&state.projects_dir, state.default_harness, state.isolation);
    state.persist_config(&config).unwrap();
    let store = state.store.as_ref().unwrap().clone();
    assert_eq!(
        store
            .writer_for_test()
            .query_row(
                "SELECT environment_id FROM secret_project_membership WHERE project_id=?1",
                [&project],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        environment
    );
    assert!(store
        .writer()
        .device_registry_generation()
        .unwrap()
        .is_some());
    state.project_archive(&project).unwrap();
    let config = state.config_value(&state.projects_dir, state.default_harness, state.isolation);
    state.persist_config(&config).unwrap();
    state.settle_device_lifecycle();
    assert!(store
        .writer_for_test()
        .query_row(
            "SELECT archived FROM secret_project_membership WHERE project_id=?1",
            [&project],
            |r| r.get::<_, bool>(0)
        )
        .unwrap());
    // A stale disk projection cannot survive composition from current config.
    store
        .writer_for_test()
        .execute("UPDATE secret_project_membership SET archived=0", [])
        .unwrap();
    let state = state
        .with_secret_vault(root.path(), "synthetic-device")
        .unwrap();
    assert!(state.secret_service().is_some());
    assert!(store
        .writer_for_test()
        .query_row(
            "SELECT archived FROM secret_project_membership WHERE project_id=?1",
            [project],
            |r| r.get::<_, bool>(0)
        )
        .unwrap());
}

#[test]
fn secrets_daemon_open_requires_loaded_config_only_for_existing_old_store() {
    for config_state in ["absent", "unreadable", "fresh"] {
        let root = tempfile::tempdir().unwrap();
        let tasks = root.path().join("tasks");
        let config_path = root.path().join("config.json");
        let path = tasks.join("build.db");
        if config_state != "fresh" {
            std::fs::create_dir_all(&tasks).unwrap();
            let c = rusqlite::Connection::open(&path).unwrap();
            c.execute_batch(include_str!(
                "../../../tests/fixtures/secrets-schema-26.sql"
            ))
            .unwrap();
            c.execute_batch("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO meta VALUES('schema_version','26'); INSERT INTO secret_vault_state VALUES(1,'retained-key',NULL);INSERT INTO secret_records(id,device_id,creator,name,grant_scope,grant_project_id,stage_owner_id,stage_conversation_id,stage_generation,created_at,revision,upload_request_id,upload_digest,blob_present) VALUES('sec_00000000-0000-4000-8000-000000000001','device','creator','RETAINED','project','project-a','owner','conversation','generation',100,1,'00000000-0000-4000-8000-000000000002','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1);").unwrap();
        }
        let before = std::fs::read(&path).ok();
        if config_state == "unreadable" {
            // A directory gives a deterministic read failure, even under root.
            std::fs::create_dir(&config_path).unwrap();
        }
        let context =
            HarnessContext::resolved(root.path().join("mcp.sock"), root.path().to_path_buf())
                .unwrap();
        let state =
            AppState::new_unrooted_configured(root.path().join("worktrees"), "main", true, context);
        let configured = state.with_config(&config_path);
        if config_state == "unreadable" {
            let error = configured
                .err()
                .expect("unreadable config must refuse startup");
            assert!(error.to_string().contains("read config"), "{error}");
        } else {
            let opened = configured.unwrap().with_task_store(&tasks);
            if config_state == "fresh" {
                assert!(opened.is_ok());
            } else {
                let error = opened.err().expect("missing config must not migrate");
                assert!(error.contains("authoritative config"), "{error}");
            }
        }
        if let Some(before) = before {
            assert_eq!(std::fs::read(&path).unwrap(), before, "{config_state}");
        }
    }
}

#[test]
fn vault_floor_blocks_database_only_restore_before_serving_the_old_id() {
    let root = tempfile::tempdir().unwrap();
    let source = protected_app(root.path());
    let old = attached_synthetic_secret(&source);
    let backup = root.path().join("pre-edit.db");
    source
        .attached_store_for_test()
        .unwrap()
        .backup_to(&backup)
        .unwrap();
    let vault = root.path().join("secrets");
    let old_blob = vault.join(&old.context.id);
    let ciphertext = std::fs::read(&old_blob).unwrap();
    let orphan = vault.join("sec_00000000-0000-4000-8000-000000000132");
    std::fs::write(&orphan, b"synthetic sweep witness").unwrap();
    commit_fixture_edit(&source.secret_service().unwrap(), |tx| {
        Ok(tx.execute(
            "UPDATE secret_records SET revoked_at=attached_at, revocation_reason='revoked',
                 revision=revision+1 WHERE id=?1",
            [&old.context.id],
        )?)
    })
    .unwrap();
    assert!(vault.join("format-floor").is_file());
    assert!(source
        .secret_service()
        .unwrap()
        .read(&old.context.id)
        .is_err());
    drop(source);

    std::fs::rename(backup, root.path().join("tasks/build.db")).unwrap();
    let restored = protected_app(root.path());
    assert!(
        restored.secret_service().is_none(),
        "pre-edit metadata must not reopen the edited vault"
    );
    let store = restored.attached_store_for_test().unwrap();
    let error = SecretService::open(root.path(), "synthetic-device", store.writer())
        .err()
        .expect("the stale database must be refused by vault admission");
    let supported = crate::secrets::vault::format_floor::SUPPORTED_FORMAT;
    assert_eq!(
        error.to_string(),
        format!("vault format floor admission refused (supported format {supported}). Use a matching task database and a compatible bridge.")
    );
    assert_eq!(std::fs::read(old_blob).unwrap(), ciphertext);
    assert_eq!(std::fs::read(orphan).unwrap(), b"synthetic sweep witness");
}

#[test]
fn vault_floor_schema_30_upgrades_through_allocations_31_and_first_edit_32() {
    let root = tempfile::tempdir().unwrap();
    let legacy = protected_app(root.path());
    let original = attached_synthetic_secret(&legacy);
    let id = &original.context.id;
    legacy
        .attached_store_for_test()
        .unwrap()
        .writer_for_test()
        .execute_batch(
            "DROP TRIGGER secret_blob_track_insert;
             DROP TRIGGER secret_blob_track_rotation;
             DROP TABLE secret_blob_allocations;
             UPDATE meta SET value='30' WHERE key='schema_version';",
        )
        .unwrap();
    drop(legacy);

    let migrated = protected_app(root.path());
    assert_eq!(vault_floor_schema_and_allocations(&migrated, id), (31, 1));
    assert!(!root.path().join("secrets/format-floor").exists());
    revise_fixture(&migrated.secret_service().unwrap(), id).unwrap();
    assert_eq!(vault_floor_schema_and_allocations(&migrated, id), (32, 1));
    assert!(root.path().join("secrets/format-floor").is_file());
    drop(migrated);

    let reopened = protected_app(root.path());
    assert_eq!(vault_floor_schema_and_allocations(&reopened, id), (32, 1));
    assert_eq!(
        reopened
            .secret_service()
            .unwrap()
            .read(id)
            .unwrap()
            .as_bytes(),
        b"synthetic-recovery-value-only"
    );
}

fn vault_floor_schema_and_allocations(app: &AppState, id: &str) -> (i64, i64) {
    app.attached_store_for_test()
        .unwrap()
        .writer_for_test()
        .query_row(
            "SELECT CAST(value AS INTEGER),
                (SELECT COUNT(*) FROM secret_blob_allocations WHERE physical_id=?1)
         FROM meta WHERE key='schema_version'",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
}

#[test]
fn vault_floor_current_database_reopens_and_an_earlier_edit_generation_does_not() {
    let root = tempfile::tempdir().unwrap();
    let source = protected_app(root.path());
    let record = attached_synthetic_secret(&source);
    let service = source.secret_service().unwrap();
    let backup = root.path().join("first-edit.db");
    revise_fixture(&service, &record.context.id).unwrap();
    source
        .attached_store_for_test()
        .unwrap()
        .backup_to(&backup)
        .unwrap();
    revise_fixture(&service, &record.context.id).unwrap();
    drop(service);
    drop(source);

    let reopened = protected_app(root.path());
    assert!(reopened
        .secret_service()
        .unwrap()
        .read(&record.context.id)
        .is_ok());
    drop(reopened);

    std::fs::rename(backup, root.path().join("tasks/build.db")).unwrap();
    let restored = protected_app(root.path());
    assert!(restored.secret_service().is_none());
}

fn revise_fixture(service: &SecretService, id: &str) -> Result<usize, crate::store::StoreError> {
    commit_fixture_edit(service, |tx| {
        Ok(tx.execute(
            "UPDATE secret_records SET revision=revision+1 WHERE id=?1",
            [id],
        )?)
    })
}

fn commit_fixture_edit<T>(
    service: &SecretService,
    edit: impl FnOnce(&rusqlite::Transaction<'_>) -> crate::secrets::Result<T>,
) -> Result<T, crate::store::StoreError> {
    service
        .commit_edit(edit, |_| true, || Ok(()))
        .map_err(crate::store::secrets::store_error)
}

#[test]
fn vault_floor_edit_is_refused_during_probation_without_changing_schema_or_revision() {
    let root = tempfile::tempdir().unwrap();
    let source = protected_app(root.path());
    let record = attached_synthetic_secret(&source);
    let service = source.secret_service().unwrap();
    let active_path = root.path().join("updates/active.json");
    std::fs::create_dir(active_path.parent().unwrap()).unwrap();
    std::fs::write(&active_path, b"synthetic active update fixture").unwrap();

    assert!(revise_fixture(&service, &record.context.id)
        .unwrap_err()
        .to_string()
        .contains("during a bridge update"));
    assert!(!root.path().join("secrets/format-floor").exists());
    let store = source.attached_store_for_test().unwrap();
    let (schema, revision): (String, i64) = store
        .writer_for_test()
        .query_row(
            "SELECT meta.value, secret_records.revision FROM meta, secret_records
         WHERE meta.key='schema_version' AND secret_records.id=?1",
            [&record.context.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(schema, "31");
    assert_eq!(revision, record.revision);

    std::fs::remove_file(active_path).unwrap();
    assert_eq!(revise_fixture(&service, &record.context.id).unwrap(), 1);
}

#[test]
fn vault_floor_versioned_edit_requires_a_reader_that_honors_physical_versions() {
    use crate::secrets::vault::format_floor::SUPPORTED_FORMAT;
    let root = tempfile::tempdir().unwrap();
    let source = protected_app(root.path());
    let record = attached_synthetic_secret(&source);
    let physical = "sec_00000000-0000-4000-8000-000000000132";
    let result = commit_fixture_edit(&source.secret_service().unwrap(), |tx| {
        Ok(tx.execute(
            "UPDATE secret_records SET active_blob_id=?1, revision=revision+1 WHERE id=?2",
            [physical, record.context.id.as_str()],
        )?)
    });

    let store = source.attached_store_for_test().unwrap();
    let selected: Option<String> = store
        .writer_for_test()
        .query_row(
            "SELECT active_blob_id FROM secret_records WHERE id=?1",
            [&record.context.id],
            |row| row.get(0),
        )
        .unwrap();
    let capable = SUPPORTED_FORMAT >= 2;
    assert_eq!(result.is_ok(), capable, "{result:?}");
    assert_eq!(selected.as_deref(), capable.then_some(physical));
    let marker = std::fs::read_to_string(root.path().join("secrets/format-floor")).ok();
    assert_eq!(
        marker
            .as_deref()
            .and_then(|contents| contents.lines().next()),
        capable.then_some("2")
    );
}

#[test]
fn vault_floor_recovers_after_failed_sql_commit_following_floor_fsync() {
    let root = tempfile::tempdir().unwrap();
    let app = protected_app(root.path());
    let record = attached_synthetic_secret(&app);
    let service = app.secret_service().unwrap();
    let store = app.attached_store_for_test().unwrap();
    store
        .writer_for_test()
        .execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TEMP TABLE edit_parent(id INTEGER PRIMARY KEY);
             CREATE TEMP TABLE edit_child(parent INTEGER REFERENCES edit_parent(id)
                 DEFERRABLE INITIALLY DEFERRED);",
        )
        .unwrap();
    let marker = root.path().join("secrets/format-floor");
    let physical = "sec_00000000-0000-4000-8000-000000000133";
    let result = commit_fixture_edit(&service, |tx| {
        tx.execute(
            "UPDATE secret_records SET active_blob_id=?1, revision=revision+1 WHERE id=?2",
            [physical, &record.context.id],
        )?;
        tx.execute("INSERT INTO edit_child VALUES(1)", [])?;
        Ok(())
    });
    assert!(result.unwrap_err().to_string().contains("FOREIGN KEY"));
    let (revision, selected): (i64, Option<String>) = store
        .writer_for_test()
        .query_row(
            "SELECT revision, active_blob_id FROM secret_records WHERE id=?1",
            [&record.context.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((revision, selected), (record.revision, None));
    assert!(
        !marker.exists(),
        "a rolled-back first rotation must restore the prior floor"
    );
    assert_eq!(revise_fixture(&service, &record.context.id).unwrap(), 1);
    drop(store);
    drop(service);
    drop(app);
    let reopened = protected_app(root.path());
    assert!(reopened
        .secret_service()
        .unwrap()
        .read(&record.context.id)
        .is_ok());
}

#[test]
fn vault_floor_startup_refuses_a_newer_format_even_with_matching_metadata() {
    use crate::secrets::vault::format_floor::SUPPORTED_FORMAT;
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let source = protected_app(root.path());
    let record = attached_synthetic_secret(&source);
    let vault = root.path().join("secrets");
    let marker = vault.join("format-floor");
    let floor = format!(
        "{}\n00000000-0000-4000-8000-000000000132\n",
        SUPPORTED_FORMAT + 1
    );
    std::fs::write(&marker, &floor).unwrap();
    std::fs::set_permissions(&marker, std::fs::Permissions::from_mode(0o600)).unwrap();
    let store = source.attached_store_for_test().unwrap();
    store.set_schema_version(crate::store::SECRET_VAULT_EDIT_SCHEMA_VERSION);
    store
        .writer_for_test()
        .execute(
            "INSERT INTO meta VALUES('secret_vault_format_floor',?1)",
            [&floor],
        )
        .unwrap();
    let blob = vault.join(&record.context.id);
    let ciphertext = std::fs::read(&blob).unwrap();
    drop(store);
    drop(source);

    let restored = protected_app(root.path());
    assert!(restored.secret_service().is_none());
    assert_eq!(std::fs::read(blob).unwrap(), ciphertext);
}

#[test]
fn vault_floor_metadata_restore_without_a_vault_can_recover_a_fresh_key() {
    let root = tempfile::tempdir().unwrap();
    let source_path = root.path().join("original");
    std::fs::create_dir(&source_path).unwrap();
    let source = protected_app(&source_path);
    let record = attached_synthetic_secret(&source);
    revise_fixture(&source.secret_service().unwrap(), &record.context.id).unwrap();
    let restored_path = root.path().join("restored");
    source
        .attached_store_for_test()
        .unwrap()
        .backup_to(&restored_path.join("tasks/build.db"))
        .unwrap();

    let restored = protected_app(&restored_path);
    let new_id = assert_secrets_key_loss_recovery(&restored, &record.context.id);
    assert!(restored_path.join("secrets/format-floor").is_file());
    drop(restored);
    let reopened = protected_app(&restored_path);
    assert!(reopened.secret_service().unwrap().read(&new_id).is_ok());
}

#[test]
fn secret_reset_routes_to_the_retired_generation_and_its_project_only_after_commit() {
    use crate::changes::{Kind, Scope, SubscriptionSpec};
    use crate::secrets::{GrantScope, SecretContext, SecretRecord, StageContext};

    let root = tempfile::tempdir().unwrap();
    let state = protected_app(root.path());
    let store = state.store.as_ref().unwrap();
    let bus = &state.changes;
    let stage = StageContext {
        owner_id: "reset-owner".into(),
        conversation_id: "reset-conversation".into(),
        generation: "retired-generation".into(),
        draft_id: None,
    };
    let record = SecretRecord {
        context: SecretContext {
            id: format!("sec_{}", uuid::Uuid::new_v4()),
            device_id: "synthetic-device".into(),
            creator: "device_user".into(),
            name: "SYNTHETIC_RESET".into(),
            ttl_seconds: None,
            grant: GrantScope::Agent {
                agent_id: "reset-agent".into(),
                conversation_id: stage.conversation_id.clone(),
                generation: stage.generation.clone(),
            },
            stage,
        },
        created_at: 1_800_000_000,
        attached_at: None,
        expires_at: None,
        revoked_at: None,
        revocation_reason: None,
        revision: 1,
        message_operation_id: None,
        upload_request_id: uuid::Uuid::new_v4().to_string(),
        upload_digest: "ab".repeat(32),
        blob_present: true,
    };
    store.writer_for_test().execute_batch(
        "INSERT INTO device_project_ids VALUES ('reset-path','reset-project');
         INSERT INTO device_owner_projects(owner_id,project_path) VALUES ('reset-owner','reset-path');",
    ).unwrap();
    store.writer().secrets_stage(&record).unwrap();
    let (mut owner, owner_key) = subscribe_to_secret_changes(bus, "reset-owner");
    let (mut project, project_key) = subscribe_to_secret_changes(bus, "reset-project");
    let (mut other, _) = subscribe_to_secret_changes(bus, "other-project");
    let reset = || {
        store.reset_conversation(
            "reset-conversation",
            &[],
            &Default::default(),
            &Default::default(),
        )
    };

    store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER refuse_reset_audit BEFORE INSERT ON secret_audit
         WHEN NEW.outcome='revoked' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;",
        )
        .unwrap();
    assert!(reset().is_err());
    assert_eq!(bus.flush(), 0);

    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER refuse_reset_audit")
        .unwrap();
    reset().unwrap();
    assert_eq!(bus.flush(), 2);
    let hint = crate::carrier::SessionSender::decrypt_push(&owner_key, &owner.try_recv().unwrap());
    assert_eq!(hint["generation"], "retired-generation");
    assert_eq!(hint["secret_ids"], json!([record.context.id]));
    let hint =
        crate::carrier::SessionSender::decrypt_push(&project_key, &project.try_recv().unwrap());
    assert_eq!(hint["scope"], "project");
    assert_eq!(hint["truncated"], true);
    assert_eq!(hint["secret_ids"], json!([]));
    assert!(other.try_recv().is_err());

    fn subscribe_to_secret_changes(
        bus: &crate::changes::ChangeBus,
        entity: &str,
    ) -> (
        tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
        String,
    ) {
        let (sender, rx, key) = crate::carrier::SessionSender::observable(entity);
        bus.subscribe(
            &sender,
            SubscriptionSpec {
                id: "secrets".into(),
                scope: Scope::Entity(entity.into()),
                kinds: [Kind::SecretsChanged].into_iter().collect(),
                mode: Default::default(),
                priority: Default::default(),
            },
        );
        (rx, key)
    }
}
