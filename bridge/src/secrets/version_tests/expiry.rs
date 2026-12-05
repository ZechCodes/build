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
fn v3_shortened_and_extended_deadlines_reanchor_but_kept_expiry_does_not() {
    let f = Fixture::new();
    let id = f.secret(project(&f.caller), Some(120)).context.id;
    f.set_time(1000, 50);
    edit(&f, &id, 2, Some(1060)).unwrap();
    f.set_time(1000, 75);
    assert!(f.release(&id).is_ok());
    edit(&f, &id, 3, Some(1180)).unwrap();

    f.set_time(1000, 254);
    assert!(f.release(&id).is_ok());
    edit(&f, &id, 4, Some(1180)).unwrap();
    f.set_time(1000, 255);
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
fn v3_release_and_sweep_require_the_selected_versions_authenticated_deadline() {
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
    let original = f._dir.path().join("synthetic-original");
    std::fs::rename(&path, &original).unwrap();
    wrong_deadline.context.expires_at = Some(1180);
    f.service
        .vault()
        .unwrap()
        .write_version_with_sync(&wrong_deadline, &value(), File::sync_all)
        .unwrap();

    f.set_time(1120, 120);
    assert!(matches!(f.release(&id), Err(SecretError::Unavailable)));
    assert_eq!(f.service.sweep().unwrap().failed, 1);
    assert!(path.is_file());

    std::fs::rename(&original, &path).unwrap();
    assert_eq!(f.service.sweep().unwrap().deleted, 1);
    assert!(matches!(f.release(&id), Err(SecretError::Expired)));
}
