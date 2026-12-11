use super::*;
use crate::secrets::SecretCaller;

use super::super::super::release_tests::Fixture;

pub(super) fn project(caller: &SecretCaller) -> GrantScope {
    GrantScope::Project {
        project_id: caller.project_id.clone(),
    }
}

fn prepare_edit(
    f: &Fixture,
    id: &str,
    revision: i64,
    expires_at: Option<i64>,
) -> Result<PreparedSecretVersion> {
    let mut context = f.store.writer().secret_version_context(id)?;
    context.expires_at = expires_at;
    f.service
        .prepare_secret_version(id, revision, context, revision + 1, value())
}

pub(super) fn edit(f: &Fixture, id: &str, revision: i64, expiry: Option<i64>) -> Result<String> {
    prepare_edit(f, id, revision, expiry)?.publish(|tx, physical| {
        rotate_in(tx, id, physical, expiry)?;
        Ok(physical.into())
    })
}

#[test]
fn v3_expiry_can_be_set_cleared_and_set_again_while_wall_time_is_frozen() {
    let f = Fixture::new();
    let id = f.secret(project(&f.caller), None).context.id;
    f.set_time(1000, 50);
    edit(&f, &id, 2, Some(1060)).unwrap();
    f.set_time(1000, 109);
    assert!(f.release(&id).is_ok());
    edit(&f, &id, 3, None).unwrap();

    f.set_time(1000, 120);
    assert!(f.release(&id).is_ok());
    edit(&f, &id, 4, Some(1060)).unwrap();
    f.set_time(1000, 179);
    assert!(f.release(&id).is_ok());
    f.set_time(1000, 180);
    assert!(matches!(f.release(&id), Err(SecretError::Expired)));
}

#[test]
fn v3_changed_expiry_uses_the_earlier_calibrated_deadline() {
    for (expiry, deadline) in [(1060, 60), (1180, 180)] {
        let f = Fixture::new();
        let id = f.secret(project(&f.caller), Some(120)).context.id;
        f.set_time(1000, 50);
        edit(&f, &id, 2, Some(expiry)).unwrap();
        f.set_time(1000, deadline - 1);
        assert!(f.release(&id).is_ok());
        edit(&f, &id, 3, Some(expiry)).unwrap();
        f.set_time(1000, deadline);
        assert!(
            matches!(f.release(&id), Err(SecretError::Expired)),
            "expiry {expiry} must retire at monotonic time {deadline}"
        );
    }
}

#[test]
fn v3_failed_rotation_restores_the_original_monotonic_deadline() {
    let f = Fixture::new();
    let id = f.secret(project(&f.caller), Some(60)).context.id;
    f.set_time(1000, 59);
    let candidate = prepare_edit(&f, &id, 2, Some(1100)).unwrap();

    let result = candidate.publish(|tx, physical| {
        rotate_in(tx, &id, physical, Some(1100))?;
        Err::<(), _>(SecretError::Unavailable)
    });
    assert!(matches!(result, Err(SecretError::Unavailable)));
    assert!(f
        .store
        .writer()
        .secret_selected_version(&id)
        .unwrap()
        .is_none());

    f.set_time(1000, 60);
    assert!(matches!(f.release(&id), Err(SecretError::Expired)));
}

#[test]
fn v3_rollback_blocks_expiry_changes_and_kept_expiry_stays_retired_after_restart() {
    let f = Fixture::new();
    let id = f.secret(project(&f.caller), Some(60)).context.id;
    f.set_time(1020, 20);
    assert!(f.release(&id).is_ok());
    let candidate = prepare_edit(&f, &id, 2, Some(1150)).unwrap();
    f.set_time(1010, 59);
    let result = candidate.publish::<()>(|_, _| panic!("rollback reached the edit writer"));
    assert!(matches!(result, Err(SecretError::ClockRollback)));
    for expiry in [None, Some(1150)] {
        assert!(matches!(
            edit(&f, &id, 2, expiry),
            Err(SecretError::ClockRollback)
        ));
    }
    edit(&f, &id, 2, Some(1060)).unwrap();
    assert!(matches!(f.release(&id), Err(SecretError::Unavailable)));
    f.set_time(1010, 60);
    assert!(matches!(f.release(&id), Err(SecretError::Expired)));

    let f = f.restart(1020);
    assert_eq!(f.store.writer().secret_clock_highwater().unwrap(), 1020);
    assert!(matches!(f.release(&id), Err(SecretError::Expired)));
}

#[test]
fn v3_expiry_is_rechecked_before_encryption_and_at_publication() {
    let f = Fixture::new();
    let id = f.secret(project(&f.caller), Some(60)).context.id;
    f.set_time(1000, 59);
    let prepared = prepare_edit(&f, &id, 2, None).unwrap();
    f.set_time(1000, 60);

    let result = prepared.publish::<()>(|_, _| panic!("expired predecessor reached the writer"));
    assert!(matches!(result, Err(SecretError::Expired)));
    assert!(matches!(f.release(&id), Err(SecretError::Expired)));
    assert_eq!(f.service.sweep().unwrap().deleted, 2);

    let id = f.secret(project(&f.caller), Some(60)).context.id;
    f.set_time(1000, 120);
    assert!(matches!(
        prepare_edit(&f, &id, 2, None),
        Err(SecretError::Expired)
    ));
    assert_eq!(
        allocations(&f.store),
        (1, 0),
        "expiry was checked before allocating"
    );
}

#[test]
fn v3_uncommitted_expiry_cannot_gain_time_while_the_writer_waits() {
    let f = Fixture::new();
    let id = f.secret(project(&f.caller), None).context.id;
    let prepared = prepare_edit(&f, &id, 2, Some(1060)).unwrap();
    f.set_time(1000, 60);
    let result = prepared.publish::<()>(|_, _| panic!("elapsed new deadline reached the writer"));
    assert!(matches!(result, Err(SecretError::Expired)));
    assert_eq!(f.release(&id).unwrap().as_bytes(), b"synthetic-value-only");
}

#[test]
fn v3_release_requires_the_same_physical_selection_and_revision_at_audit() {
    for change_pointer in [false, true] {
        let f = Fixture::new();
        let id = f.secret(project(&f.caller), None).context.id;
        edit(&f, &id, 2, None).unwrap();
        let competing_commit = || {
            if change_pointer {
                edit(&f, &id, 3, None).unwrap();
            } else {
                f.store
                    .writer_for_test()
                    .execute(
                        "UPDATE secret_records SET revision=revision+1 WHERE id=?1",
                        [&id],
                    )
                    .unwrap();
            }
        };
        assert!(matches!(
            f.service
                .release_after_candidate_for_test(&f.caller, &id, competing_commit),
            Err(SecretError::Unavailable)
        ));
        let writer = f.store.writer();
        let audit = writer.secret_audit_page(&id, 0, 10).unwrap();
        assert_eq!(audit.len(), 1);
        assert_eq!(audit[0].outcome, "secret_unavailable");
        assert_eq!(f.release(&id).unwrap().as_bytes(), REPLACEMENT);
        let audit = writer.secret_audit_summary(&id).unwrap().unwrap();
        assert_eq!(audit.release_count, 1);
    }
}

#[test]
fn v3_release_and_sweep_retire_expired_versions_that_fail_authentication() {
    for sweep_first in [false, true] {
        let f = Fixture::new();
        let id = f.secret(project(&f.caller), None).context.id;
        let selected = edit(&f, &id, 2, Some(1120)).unwrap();
        let mut wrong_deadline = f
            .store
            .writer()
            .secret_selected_version(&id)
            .unwrap()
            .unwrap();
        let path = f._dir.path().join("secrets").join(&selected);
        std::fs::remove_file(&path).unwrap();
        wrong_deadline.context.expires_at = Some(1180);
        f.service
            .vault()
            .unwrap()
            .write_version_with_sync(&wrong_deadline, &value(), File::sync_all)
            .unwrap();

        assert!(matches!(f.release(&id), Err(SecretError::Unavailable)));
        f.set_time(1000, 120);
        if !sweep_first {
            assert!(matches!(f.release(&id), Err(SecretError::Expired)));
        }
        let sweep = f.service.sweep().unwrap();
        assert_eq!(sweep.failed, 0);
        assert_eq!(sweep.deleted, 1);
        assert_eq!(allocations(&f.store), (0, 0));
        assert!(!path.exists());
        assert!(matches!(f.release(&id), Err(SecretError::Expired)));
    }
}

#[test]
fn v3_publication_shares_the_full_transaction_with_vault_admission_and_expiry() {
    let f = Fixture::new();
    let id = f.secret(project(&f.caller), Some(60)).context.id;
    let floor_path = f._dir.path().join("secrets/format-floor");
    let active_update = f._dir.path().join("updates/active.json");
    std::fs::create_dir(active_update.parent().unwrap()).unwrap();
    std::fs::write(&active_update, b"synthetic update fixture").unwrap();

    let denied = prepare_edit(&f, &id, 2, Some(1060)).unwrap();
    let rejection = denied.publish(|tx, physical| {
        let synchronous: i64 = tx.pragma_query_value(None, "synchronous", |row| row.get(0))?;
        assert_eq!(synchronous, 2);
        rotate_in(tx, &id, physical, Some(1060))
    });
    assert!(
        rejection.is_err(),
        "publication must be refused during update probation"
    );
    assert!(!floor_path.exists());
    assert_eq!(f.release(&id).unwrap().as_bytes(), b"synthetic-value-only");

    std::fs::remove_file(active_update).unwrap();
    let stale = prepare_edit(&f, &id, 2, None).unwrap();
    edit(&f, &id, 2, Some(1060)).unwrap();
    let floor = std::fs::read_to_string(&floor_path).unwrap();
    assert_eq!(floor.lines().next(), Some("2"));
    let database_floor: String = f
        .store
        .writer_for_test()
        .query_row(
            "SELECT value FROM meta WHERE key='secret_vault_format_floor'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(floor, database_floor);
    assert!(matches!(
        stale.publish::<()>(|_, _| panic!("stale source reached the writer")),
        Err(SecretError::Conflict)
    ));

    let expires = prepare_edit(&f, &id, 3, None).unwrap();
    f.set_time(1000, 60);
    assert!(matches!(
        expires.publish::<()>(|_, _| panic!("expired source reached the writer")),
        Err(SecretError::Expired)
    ));
    assert!(matches!(f.release(&id), Err(SecretError::Expired)));
    assert_eq!(std::fs::read_to_string(&floor_path).unwrap(), floor);
}

#[test]
fn v3_publication_respects_the_supported_vault_format() {
    use crate::secrets::vault::format_floor::SUPPORTED_FORMAT;

    let f = Fixture::new();
    let id = f.secret(project(&f.caller), None).context.id;
    let supports_versions = SUPPORTED_FORMAT >= 2;
    assert_eq!(edit(&f, &id, 2, None).is_ok(), supports_versions);
    assert_eq!(
        f._dir.path().join("secrets/format-floor").is_file(),
        supports_versions
    );
    let expected = if supports_versions {
        REPLACEMENT
    } else {
        b"synthetic-value-only"
    };
    assert_eq!(f.release(&id).unwrap().as_bytes(), expected);
}
