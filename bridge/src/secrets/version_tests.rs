use super::*;
use crate::secrets::{GrantScope, VersionOrigin};
use crate::store::secrets::{TaskSecretCreator, TaskSecretOwner, TaskSecretRecord};
use rusqlite::params;
use std::io;
use std::os::unix::fs::{symlink, PermissionsExt};

const REPLACEMENT: &[u8] = b"synthetic replacement";

fn value() -> SecretValue {
    SecretValue::new(REPLACEMENT.to_vec()).unwrap()
}

fn rotate_in(
    tx: &Transaction<'_>,
    id: &str,
    physical_id: &str,
    expires_at: Option<i64>,
) -> Result<()> {
    let updated = tx.execute(
        "UPDATE secret_records SET active_blob_id=?2,
         original_ttl_seconds=CASE WHEN active_blob_id IS NULL THEN ttl_seconds ELSE original_ttl_seconds END,
         expires_at=?3, ttl_seconds=?3-attached_at, revision=revision+1 WHERE id=?1",
        params![id, physical_id, expires_at],
    )?;
    assert_eq!(updated, 1);
    Ok(())
}

#[test]
fn v2a_sweep_between_fsync_and_publication_preserves_both_selections() {
    let (dir, store, clock, service) = super::super::tests::fixture();
    let original = super::super::tests::stage(&service, None);
    super::super::tests::attach(&service, &original);
    let id = &original.context.id;
    let writer = store.writer();
    let context = writer.secret_version_context(id).unwrap();
    let candidate = service
        .prepare_secret_version(id, 2, context, 3, value())
        .unwrap();
    let vault_dir = dir.path().join("secrets");
    let selected_path = vault_dir.join(&candidate.version.physical_id);
    let old_path = vault_dir.join(id);
    assert_eq!(service.sweep().unwrap().deleted, 0);
    assert!(selected_path.is_file());
    assert_eq!(
        service.read(id).unwrap().as_bytes(),
        b"synthetic-value-only"
    );

    candidate
        .publish(|tx, physical| rotate_in(tx, id, physical, None))
        .unwrap();
    assert!(!old_path.exists());
    assert_eq!(service.read(id).unwrap().as_bytes(), REPLACEMENT);

    drop(service);
    drop(store);
    let store = crate::store::Store::new(dir.path().join("tasks")).unwrap();
    let service =
        SecretService::open_with_clock(dir.path(), "synthetic-device", store.writer(), clock)
            .unwrap();
    assert!(selected_path.is_file());
    assert_eq!(service.read(id).unwrap().as_bytes(), REPLACEMENT);
}

#[test]
fn v2a_failed_file_or_directory_fsync_keeps_prior_pointer_and_recovers_reservation() {
    let (dir, store, clock, service) = super::super::tests::fixture();
    let original = super::super::tests::stage(&service, None);
    super::super::tests::attach(&service, &original);
    let id = &original.context.id;
    for fail_directory in [false, true] {
        let context = store.writer().secret_version_context(id).unwrap();
        let result = service.prepare_version_with_sync((id, 2), context, 3, value(), |file| {
            if file.metadata()?.is_dir() == fail_directory {
                let errno = if fail_directory {
                    libc::EIO
                } else {
                    libc::ENOSPC
                };
                Err(io::Error::from_raw_os_error(errno))
            } else {
                file.sync_all()
            }
        });
        assert!(matches!(
            result,
            Err(SecretError::Io(error)) if error.raw_os_error()
                == Some(if fail_directory { libc::EIO } else { libc::ENOSPC })
        ));
        assert!(store
            .writer()
            .secret_selected_version(id)
            .unwrap()
            .is_none());
    }
    assert_eq!(allocations(&store), (3, 0));
    drop(service);
    let service =
        SecretService::open_with_clock(dir.path(), "synthetic-device", store.writer(), clock)
            .unwrap();
    assert_eq!(allocations(&store), (1, 0));
    assert_eq!(
        service.read(id).unwrap().as_bytes(),
        b"synthetic-value-only"
    );
}

#[test]
fn v2a_version_rejects_swapped_ids_context_and_unsafe_leaves() {
    let (dir, store, _, service) = super::super::tests::fixture();
    let original = super::super::tests::stage(&service, None);
    super::super::tests::attach(&service, &original);
    let context = store
        .writer()
        .secret_version_context(&original.context.id)
        .unwrap();
    let candidate = service
        .prepare_secret_version(&original.context.id, 2, context, 3, value())
        .unwrap();
    let vault = service.vault().unwrap();
    assert_eq!(
        vault.read_version(&candidate.version).unwrap().as_bytes(),
        REPLACEMENT
    );

    let mut swapped = candidate.version.clone();
    swapped.physical_id = format!("sec_{}", uuid::Uuid::new_v4());
    let vault_dir = dir.path().join("secrets");
    std::fs::copy(
        vault_dir.join(&candidate.version.physical_id),
        vault_dir.join(&swapped.physical_id),
    )
    .unwrap();
    assert!(vault.read_version(&swapped).is_err());
    assert_context_is_bound(vault, &candidate.version);
    assert_unsafe_path_is_refused(vault, swapped, &vault_dir);
}

fn assert_context_is_bound(vault: &Vault, selected: &SelectedVersion) {
    let changes: &[fn(&mut SelectedVersion)] = &[
        |v| v.context.id = format!("sec_{}", uuid::Uuid::new_v4()),
        |v| v.context.device_id = "synthetic-other-device".into(),
        |v| v.context.name = "SYNTHETIC_OTHER".into(),
        |v| v.context.creator = "synthetic-other-user".into(),
        |v| v.context.expires_at = Some(1001),
        |v| {
            v.context.grant = GrantScope::Environment {
                environment_id: "synthetic-other".into(),
            }
        },
        |v| v.material_version = Some(4),
        |v| {
            if let VersionOrigin::Thread { operation_id, .. } = &mut v.context.origin {
                *operation_id = "synthetic-different-activation".into();
            }
        },
    ];
    for change in changes {
        let mut bad = selected.clone();
        change(&mut bad);
        assert!(vault.read_version(&bad).is_err());
    }
}

fn assert_unsafe_path_is_refused(vault: &Vault, mut swapped: SelectedVersion, vault_dir: &Path) {
    let path = vault_dir.join(&swapped.physical_id);
    std::fs::remove_file(&path).unwrap();
    symlink(vault_dir.join("vault.key"), &path).unwrap();
    assert!(vault.read_version(&swapped).is_err());
    assert!(vault
        .write_version_with_sync(&swapped, &value(), File::sync_all)
        .is_err());
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(vault.read_version(&swapped).is_err());
    swapped.physical_id = "../outside".into();
    assert!(vault
        .write_version_with_sync(&swapped, &value(), File::sync_all)
        .is_err());
    assert!(vault.read_version(&swapped).is_err());
}

fn allocations(store: &crate::store::Store) -> (i64, i64) {
    store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*), COUNT(*) FILTER(WHERE payer='agent') FROM secret_blob_allocations",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
}

#[test]
fn v2a_total_cap_counts_unpublished_reservations_and_never_evicts() {
    let (_dir, store, _, service) = super::super::tests::fixture();
    let original = super::super::tests::stage(&service, None);
    super::super::tests::attach(&service, &original);
    let writer = store.writer();
    let id = &original.context.id;
    let context = writer.secret_version_context(id).unwrap();
    for _ in 0..998 {
        writer
            .reserve_secret_blob(
                &format!("sec_{}", uuid::Uuid::new_v4()),
                service.device_id(),
                Payer::DeviceUser,
                1,
            )
            .unwrap();
    }
    let candidate = service
        .prepare_secret_version(id, 2, context.clone(), 3, value())
        .unwrap();
    assert_eq!(allocations(&store), (1000, 0));
    assert!(matches!(
        service.prepare_secret_version(id, 2, context, 3, value()),
        Err(SecretError::Limit)
    ));
    assert!(matches!(
        writer.reserve_secret_blob(
            &format!("sec_{}", uuid::Uuid::new_v4()),
            service.device_id(),
            Payer::Agent,
            1,
        ),
        Err(SecretError::Limit)
    ));
    assert_eq!(allocations(&store), (1000, 0));
    assert_eq!(
        service.read(&original.context.id).unwrap().as_bytes(),
        b"synthetic-value-only"
    );
    drop(candidate);
}

#[test]
fn v2a_old_agent_allocation_survives_failed_unlink_until_sweep_confirms_absence() {
    let f = super::super::release_tests::Fixture::new();
    let owner = f
        .store
        .create_tracker_task(
            crate::tracker::Task::drafted(
                "/synthetic-project",
                "Synthetic allocation",
                crate::tracker::Actor::User,
                "2026-12-03T00:00:00Z",
            ),
            &[],
        )
        .unwrap()
        .id;
    let id = f.service.seed_task_grant_with_ttl_for_test(
        &f.store,
        &f.caller.project_id,
        Some(TaskSecretOwner {
            project_id: &f.caller.project_id,
            task_id: &owner,
            comment_id: None,
        }),
        TaskSecretCreator::from_agent(&f.caller),
        None,
    );
    fill_agent_headroom(&f, &id);
    assert_eq!(allocations(&f.store), (800, 800));

    let writer = f.store.writer();
    let context = writer.secret_version_context(&id).unwrap();
    let revision = writer
        .task_secret_record(&id)
        .unwrap()
        .unwrap()
        .record
        .revision;
    let candidate = f
        .service
        .prepare_secret_version(&id, revision, context, revision + 1, value())
        .unwrap();
    let old = f._dir.path().join("secrets").join(&id);
    std::fs::remove_file(&old).unwrap();
    std::fs::create_dir(&old).unwrap();

    candidate
        .publish(|tx, physical| rotate_in(tx, &id, physical, None))
        .unwrap();
    assert_eq!(allocations(&f.store), (801, 800));
    assert!(matches!(agent_stage_admission(&f), Err(SecretError::Limit)));
    // Body chip order can change while creator and recipient stay bound.
    f.store
        .writer_for_test()
        .execute(
            "UPDATE secret_task_bindings SET ordinal=1 WHERE secret_id=?1",
            [&id],
        )
        .unwrap();
    assert_eq!(f.release(&id).unwrap().as_bytes(), REPLACEMENT);

    assert_eq!(f.service.sweep().unwrap().failed, 1);
    std::fs::remove_dir(&old).unwrap();
    assert_eq!(f.service.sweep().unwrap().deleted, 1);
    assert_eq!(f.service.sweep().unwrap().deleted, 0);
    assert_eq!(allocations(&f.store), (800, 799));
    assert!(agent_stage_admission(&f).is_ok());
    assert_eq!(f.release(&id).unwrap().as_bytes(), REPLACEMENT);
}

fn fill_agent_headroom(f: &super::super::release_tests::Fixture, prototype: &str) {
    let db = f.store.writer_for_test();
    for _ in 0..799 {
        db.execute(
            "INSERT INTO secret_records(id, device_id,creator,name, grant_scope, grant_project_id,
             stage_draft_id, created_at,attached_at, revision,message_operation_id,upload_request_id,
             blob_present,stage_kind,stage_project_id,stage_target,origin,creator_kind,
             creator_agent_id,creator_generation,creator_incarnation)
             SELECT ?1,device_id,creator,name,grant_scope,grant_project_id,stage_draft_id,
                    created_at,attached_at,revision,message_operation_id,?2,
                    1,stage_kind,stage_project_id,stage_target,origin,creator_kind,
                    creator_agent_id,creator_generation,creator_incarnation
             FROM secret_records WHERE id=?3",
            params![format!("sec_{}", uuid::Uuid::new_v4()), uuid::Uuid::new_v4().to_string(), prototype],
        ).unwrap();
    }
}

fn agent_stage_admission(
    f: &super::super::release_tests::Fixture,
) -> Result<Option<TaskSecretRecord>> {
    use crate::secrets::{upload::UploadContext, TaskStageContext, TaskStageTarget};
    let project_id = f.caller.project_id.clone();
    let stage = TaskStageContext::Task(TaskStageTarget::NewBody {
        project_id: project_id.clone(),
        draft_id: uuid::Uuid::new_v4().to_string(),
    });
    let expected = UploadContext {
        device_id: f.caller.device_id.clone(),
        creator: TaskSecretCreator::from_agent(&f.caller).key(),
        request_id: uuid::Uuid::new_v4().to_string(),
        name: "SYNTHETIC_STAGE".into(),
        ttl_seconds: None,
        grant: GrantScope::Project { project_id },
        stage,
    };
    f.service
        .agent_stage_preflight(&expected, &f.caller, "/synthetic-project", || true)
}

#[test]
fn v2a_sql_refusal_leaves_no_selected_candidate_and_sweep_releases_its_charge() {
    let (_dir, store, _, service) = super::super::tests::fixture();
    let original = super::super::tests::stage(&service, None);
    super::super::tests::attach(&service, &original);
    let id = &original.context.id;
    let writer = store.writer();
    let context = writer.secret_version_context(id).unwrap();
    let candidate = service
        .prepare_secret_version(id, 2, context, 3, value())
        .unwrap();
    let failed = candidate.publish(|tx, physical| {
        rotate_in(tx, id, physical, None)?;
        Err::<(), _>(SecretError::Unavailable)
    });
    assert!(matches!(failed, Err(SecretError::Unavailable)));
    assert!(writer.secret_selected_version(id).unwrap().is_none());
    assert_eq!(allocations(&store), (2, 0));
    assert_eq!(service.sweep().unwrap().deleted, 1);
    assert_eq!(allocations(&store), (1, 0));
    assert_eq!(
        service.read(id).unwrap().as_bytes(),
        b"synthetic-value-only"
    );
}

#[test]
fn v2a_private_get_opens_a_successor_for_its_committed_recipient() {
    let f = super::super::release_tests::Fixture::new();
    let source = f.secret(
        GrantScope::Project {
            project_id: f.caller.project_id.clone(),
        },
        None,
    );
    let writer = f.store.writer();
    let source_id = &source.context.id;
    let (successor, _) = publish_move(
        &f,
        source_id,
        GrantScope::Environment {
            environment_id: "synthetic-environment".into(),
        },
        1000,
        None,
    );
    assert!(matches!(f.release(source_id), Err(SecretError::Revoked)));
    assert_eq!(f.release(&successor).unwrap().as_bytes(), REPLACEMENT);
    let audit = writer.secret_audit_summary(&successor).unwrap().unwrap();
    assert_eq!(audit.release_count, 1);
    assert_eq!(f.service.sweep().unwrap().deleted, 0);
}

fn publish_move(
    f: &super::super::release_tests::Fixture,
    source: &str,
    grant: GrantScope,
    now: i64,
    expires_at: Option<i64>,
) -> (String, String) {
    let (candidate, context) = prepare_move(f, source, grant, now, expires_at);
    let physical_id = candidate
        .publish(|tx, physical| {
            seed_move_in(tx, source, &context, physical)?;
            Ok(physical.into())
        })
        .unwrap();
    (context.id, physical_id)
}

fn prepare_move(
    f: &super::super::release_tests::Fixture,
    source: &str,
    grant: GrantScope,
    now: i64,
    expires_at: Option<i64>,
) -> (PreparedSecretVersion, VersionContext) {
    let writer = f.store.writer();
    let mut context = writer.secret_version_context(source).unwrap();
    context.id = format!("sec_{}", uuid::Uuid::new_v4());
    context.grant = grant;
    context.created_at = now;
    context.attached_at = now;
    context.expires_at = expires_at;
    context.origin = VersionOrigin::SettingsMove {
        predecessor_id: source.into(),
        operation_id: uuid::Uuid::new_v4().to_string(),
        actor_id: "synthetic-editor".into(),
        agent_project_id: None,
        agent_owner_id: None,
    };
    let candidate = f
        .service
        .prepare_secret_version(source, 2, context.clone(), 1, value())
        .unwrap();
    (candidate, context)
}

fn seed_move_in(
    tx: &Transaction<'_>,
    source: &str,
    target: &VersionContext,
    physical_id: &str,
) -> Result<()> {
    let (scope, project, environment) = match &target.grant {
        GrantScope::Project { project_id } => ("project", Some(project_id), None),
        GrantScope::Environment { environment_id } => ("environment", None, Some(environment_id)),
        GrantScope::Agent { .. } => unreachable!("fixture uses project and environment"),
    };
    let VersionOrigin::SettingsMove {
        operation_id,
        actor_id,
        ..
    } = &target.origin
    else {
        unreachable!("fixture writes a successor");
    };
    tx.execute(
        "UPDATE secret_records SET revoked_at=?2,revocation_reason='revoked',revision=revision+1 WHERE id=?1",
        params![source, target.attached_at],
    )?;
    tx.execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,grant_scope,grant_project_id,grant_environment_id,created_at,
            attached_at,revision,blob_present,stage_kind,origin,active_blob_id,predecessor_id,
            activation_operation_id,activation_actor_id,expires_at,ttl_seconds,creator_kind,
            creator_agent_id,creator_generation,creator_incarnation
         ) SELECT :id,device_id,creator,name,:scope,:project,:environment,:now,:now,
                1,1,'settings_move',NULL,:physical,id,:operation,:actor,:expiry,:expiry-:now,
                creator_kind,creator_agent_id,creator_generation,creator_incarnation
           FROM secret_records WHERE id=:source",
        rusqlite::named_params! {
            ":id":target.id, ":source":source, ":scope":scope, ":project":project,
            ":environment":environment, ":now":target.attached_at, ":physical":physical_id,
            ":operation":operation_id, ":actor":actor_id, ":expiry":target.expires_at,
        },
    )?;
    Ok(())
}

#[test]
fn v2a_schema_30_backfills_legacy_allocations_without_rewriting_ciphertext() {
    let (dir, store, clock, service) = super::super::tests::fixture();
    let original = super::super::tests::stage(&service, None);
    super::super::tests::attach(&service, &original);
    let id = &original.context.id;
    let file = dir.path().join("secrets").join(id);
    let before = std::fs::read(&file).unwrap();
    store
        .writer_for_test()
        .execute_batch(
            "DROP TRIGGER secret_blob_track_insert;
         DROP TRIGGER secret_blob_track_rotation;
         DROP TABLE secret_blob_allocations;
         UPDATE meta SET value='30' WHERE key='schema_version';",
        )
        .unwrap();
    drop(service);
    drop(store);

    let store = crate::store::Store::new(dir.path().join("tasks")).unwrap();
    let service =
        SecretService::open_with_clock(dir.path(), "synthetic-device", store.writer(), clock)
            .unwrap();
    assert_eq!(allocations(&store), (1, 0));
    assert_eq!(std::fs::read(file).unwrap(), before);
    assert_eq!(
        service.read(id).unwrap().as_bytes(),
        b"synthetic-value-only"
    );
}

#[test]
fn v2a_discovered_legacy_orphan_remains_charged_through_failed_unlink() {
    let (dir, store, _, service) = super::super::tests::fixture();
    let orphan = dir
        .path()
        .join("secrets")
        .join(format!(".sec-tmp-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&orphan).unwrap();
    assert_eq!(service.sweep().unwrap().failed, 1);
    assert_eq!(allocations(&store), (1, 1));
    std::fs::remove_dir(&orphan).unwrap();
    assert_eq!(service.sweep().unwrap().deleted, 1);
    assert_eq!(allocations(&store), (0, 0));
}

#[test]
fn v3_kept_move_expires_at_predecessors_monotonic_deadline() {
    let f = super::super::release_tests::Fixture::new();
    let before = f.secret(
        GrantScope::Project {
            project_id: f.caller.project_id.clone(),
        },
        Some(60),
    );
    let id = &before.context.id;
    assert!(f.release(id).is_ok());
    f.set_time(1000, 59);

    let (successor, _) = publish_move(
        &f,
        id,
        GrantScope::Environment {
            environment_id: "synthetic-environment".into(),
        },
        1000,
        Some(1060),
    );
    assert_eq!(f.release(&successor).unwrap().as_bytes(), REPLACEMENT);

    f.set_time(1000, 60);
    assert!(
        matches!(f.release(&successor), Err(SecretError::Expired)),
        "the successor must expire using its predecessor's monotonic deadline"
    );
    let f = f.restart(1000);
    assert!(matches!(f.release(&successor), Err(SecretError::Expired)));
}

#[test]
fn v3_inventory_keeps_successor_deadline_immediately_after_commit() {
    use std::{sync::mpsc, time::Duration};

    let f = super::super::release_tests::Fixture::new();
    let caller = &f.caller;
    let source = f.secret(
        GrantScope::Project {
            project_id: caller.project_id.clone(),
        },
        Some(60),
    );
    f.set_time(1000, 59);
    let (candidate, successor) = prepare_move(
        &f,
        &source.context.id,
        GrantScope::Environment {
            environment_id: "synthetic-environment".into(),
        },
        1000,
        Some(1060),
    );
    let query = crate::store::secrets::inventory::InventoryQuery::Agent {
        project_id: caller.project_id.clone(),
        owner_id: caller.owner_id.clone(),
        agent_id: caller.agent_id.clone(),
        conversation_id: caller.conversation_id.clone(),
        generation: caller.generation.clone(),
        include_task_attachments: false,
        include_environment: true,
        secret_ids: Some(vec![successor.id.clone()]),
        limit: 1,
        after: None,
    };
    let mut connection = f.store.read_pool().try_acquire().unwrap();
    let (send, receive) = mpsc::channel();
    std::thread::scope(|scope| {
        candidate
            .publish_observed(
                |_, _| Ok(PublishGate::Proceed(())),
                |tx, (), prepared| {
                    seed_move_in(tx, &source.context.id, &successor, &prepared.physical_id)
                },
                || Ok(()),
                || {
                    let fixture = &f;
                    scope.spawn(move || {
                        let before = fixture
                            .service
                            .inventory_page(&query, Some(&mut connection))
                            .unwrap();
                        fixture.set_time(1000, 60);
                        let after = fixture
                            .service
                            .inventory_page(&query, Some(&mut connection))
                            .unwrap();
                        send.send((before, after)).unwrap();
                    });
                    let (before_expiry, after_expiry) = receive
                        .recv_timeout(Duration::from_secs(2))
                        .expect("inventory should finish while publication holds the clock");
                    assert_eq!(before_expiry.secrets.len(), 1);
                    assert_eq!(before_expiry.secrets[0].secret_id, successor.id);
                    assert!(
                        after_expiry.secrets.is_empty(),
                        "the committed successor must expire at the carried monotonic deadline"
                    );
                },
            )
            .unwrap();
    });
}

#[path = "version_tests/expiry.rs"]
mod expiry;

#[path = "version_tests/predicates.rs"]
mod predicates;
