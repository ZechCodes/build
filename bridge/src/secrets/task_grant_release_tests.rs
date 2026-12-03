use super::*;
use crate::store::secrets::{TaskSecretCreator, TaskSecretOwner};
use crate::tracker::{Actor, Task};

const PROJECT: &str = "synthetic-project";
const KEY: &str = "/synthetic-project";

fn task(f: &Fixture) -> Task {
    f.store
        .create_tracker_task(
            Task::drafted(KEY, "Synthetic task", Actor::User, "2026-12-03T00:00:00Z"),
            &[],
        )
        .unwrap()
}

fn browser() -> TaskSecretCreator {
    TaskSecretCreator::DeviceUser {
        id: "device_user".into(),
    }
}

fn attached(f: &Fixture, task: &Task, creator: TaskSecretCreator) -> String {
    f.service.seed_task_grant_for_test(
        &f.store,
        PROJECT,
        Some(TaskSecretOwner {
            project_id: PROJECT,
            task_id: &task.id,
            comment_id: None,
        }),
        creator,
    )
}

#[test]
fn task_grant_release_only_current_project_members_with_durable_audit() {
    let f = Fixture::new();
    let task = task(&f);
    let id = attached(&f, &task, browser());
    for member in [
        f.caller.clone(),
        f.add_member(
            "synthetic-coordinator",
            "synthetic-coordinator-owner",
            PROJECT,
            true,
        ),
    ] {
        let value = f
            .service
            .release(&member, &id, "synthetic-request", || true)
            .unwrap();
        assert_eq!(value.as_bytes(), super::super::task_grant_fixture::VALUE);
    }
    assert!(matches!(
        f.service
            .release(&f.caller, &id, "synthetic-request", || false),
        Err(SecretError::Unauthorized)
    ));
    f.store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER deny_task_grant_release BEFORE INSERT ON secret_audit
         WHEN NEW.outcome='released' BEGIN SELECT RAISE(ABORT,'test release audit'); END;",
        )
        .unwrap();
    assert!(f.release(&id).is_err());
    let count: i64 = f
        .store
        .writer_for_test()
        .query_row(
            "SELECT count(*) FROM secret_audit WHERE secret_id=?1 AND stage_kind='task'
         AND outcome='released' AND task_id=?2 AND actor_kind='agent'",
            [&id, &task.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 2);
    f.store
        .writer_for_test()
        .execute("DELETE FROM agents WHERE id=?1", [&f.caller.agent_id])
        .unwrap();
    assert!(matches!(f.release(&id), Err(SecretError::Unauthorized)));
}

#[test]
fn task_grant_release_foreign_selectors_share_fixed_denial_and_audit() {
    let f = Fixture::new();
    let id = attached(&f, &task(&f), browser());
    let other = f.add_member(
        "synthetic-sibling",
        "synthetic-other-owner",
        "synthetic-other-project",
        false,
    );
    let unknown = format!("sec_{}", uuid::Uuid::new_v4());
    for candidate in [&id, &unknown] {
        assert!(matches!(
            f.service
                .release(&other, candidate, "synthetic-request", || true),
            Err(SecretError::Unavailable)
        ));
    }
    f.store.writer().secrets_retire_project(PROJECT).unwrap();
    assert!(matches!(
        f.service.release(&other, &id, "synthetic-request", || true),
        Err(SecretError::Unavailable)
    ));
    let denials = f
        .store
        .writer()
        .secret_audit_by_caller_page(&other.agent_id, 0, 10)
        .unwrap();
    assert!(denials
        .iter()
        .all(|event| event.secret_id == "unavailable" && event.outcome == "secret_unavailable"));
    assert_eq!(
        denials.iter().map(|event| event.attempt_count).sum::<i64>(),
        3
    );
}

#[test]
fn task_grant_retirement_project_history_deletes_bound_rows() {
    let f = Fixture::new();
    let task = task(&f);
    let id = attached(&f, &task, browser());
    f.store
        .delete_tracker_tasks_of_project(KEY, |_| Ok(()))
        .unwrap();
    assert!(f.store.load_tracker_task(&task.id).unwrap().is_none());
    let retired = f
        .store
        .writer()
        .task_secret_record(&id)
        .unwrap()
        .unwrap()
        .record;
    assert_eq!(retired.revocation_reason.as_deref(), Some("revoked"));
    assert!(!retired.blob_present);
    assert!(!f._dir.path().join("secrets").join(id).exists());
}

#[test]
fn task_grant_retirement_sweeps_browser_stage_and_attached_private_grant() {
    let f = Fixture::new();
    let staged = f
        .service
        .seed_task_grant_for_test(&f.store, PROJECT, None, browser());
    let bound = attached(&f, &task(&f), TaskSecretCreator::from_agent(&f.caller));
    assert!(matches!(f.release(&staged), Err(SecretError::Unavailable)));
    assert_eq!(
        f.release(&bound).unwrap().as_bytes(),
        super::super::task_grant_fixture::VALUE
    );
    f.clock.0.store(
        1000 + crate::secrets::STAGED_LIFETIME_SECONDS,
        Ordering::SeqCst,
    );
    f.clock.1.store(
        crate::secrets::STAGED_LIFETIME_SECONDS as u64,
        Ordering::SeqCst,
    );
    assert_eq!(f.service.sweep().unwrap().deleted, 2);
    for id in [staged, bound] {
        let saved = f
            .store
            .writer()
            .task_secret_record(&id)
            .unwrap()
            .unwrap()
            .record;
        assert_eq!(saved.revocation_reason.as_deref(), Some("expired"));
        assert!(!saved.blob_present);
    }
}

#[test]
fn task_grant_retirement_canonical_project_unlinks_staged_and_bound_blobs() {
    let f = Fixture::new();
    let staged = f
        .service
        .seed_task_grant_for_test(&f.store, PROJECT, None, browser());
    let bound = attached(&f, &task(&f), browser());
    let sibling =
        f.service
            .seed_task_grant_for_test(&f.store, "synthetic-other-project", None, browser());
    let vault = f._dir.path().join("secrets");
    for id in [&staged, &bound, &sibling] {
        assert!(vault.join(id).is_file());
    }

    let writer = f.store.writer();
    writer.secrets_retire_project(PROJECT).unwrap();
    for id in [&staged, &bound] {
        let saved = writer.task_secret_record(id).unwrap().unwrap().record;
        assert_eq!(saved.revocation_reason.as_deref(), Some("revoked"));
        assert!(!saved.blob_present);
        assert!(!vault.join(id).exists());
    }
    assert!(writer
        .task_secret_record(&sibling)
        .unwrap()
        .unwrap()
        .record
        .revoked_at
        .is_none());
    assert!(vault.join(&sibling).is_file());
}

#[test]
fn task_grant_retirement_store_refuses_cross_project_transfer() {
    let f = Fixture::new();
    let task = task(&f);
    let id = attached(&f, &task, browser());
    f.add_member(
        "synthetic-other",
        "synthetic-other",
        "synthetic-other",
        false,
    );
    let transfer = |key: &str| {
        f.store.writer_for_test().execute(
            "UPDATE tracker_tasks SET project_key=?2,record=json_set(record,'$.project_path',?2)
             WHERE id=?1",
            (task.id.as_str(), key),
        )
    };
    let refused = transfer("/synthetic-project-synthetic-other").unwrap_err();
    assert!(refused
        .to_string()
        .contains("task with secrets cannot change projects"));
    assert_eq!(
        f.store
            .load_tracker_task(&task.id)
            .unwrap()
            .unwrap()
            .project_path,
        KEY
    );

    let alias = "/synthetic-renamed-project";
    f.store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids(path,project_id) VALUES (?1,?2)",
            (alias, PROJECT),
        )
        .unwrap();
    assert_eq!(transfer(alias).unwrap(), 1);
    assert_eq!(
        f.release(&id).unwrap().as_bytes(),
        super::super::task_grant_fixture::VALUE
    );
}

#[test]
fn task_grant_retirement_failed_unlink_remains_denied_and_retries_on_restart() {
    let f = Fixture::new();
    let id = attached(&f, &task(&f), browser());
    let blob = f._dir.path().join("secrets").join(&id);
    let encrypted = std::fs::read(&blob).unwrap();
    let permissions = std::fs::metadata(&blob).unwrap().permissions();
    std::fs::remove_file(&blob).unwrap();
    std::fs::create_dir(&blob).unwrap();

    let writer = f.store.writer();
    let floor = SystemClock::default().wall_seconds() + 3600;
    writer.secret_clock_observe(floor).unwrap();
    f.store
        .delete_tracker_tasks_of_project(KEY, |_| Ok(()))
        .unwrap();
    let load = || writer.task_secret_record(&id).unwrap().unwrap().record;
    assert_eq!(load().revoked_at, Some(floor));
    assert!(load().blob_present && blob.is_dir());
    assert!(matches!(f.release(&id), Err(SecretError::Revoked)));
    assert_eq!(f.service.sweep().unwrap().failed, 1);

    // Restore the same encrypted bytes to show the persisted tombstone wins.
    std::fs::remove_dir(&blob).unwrap();
    std::fs::write(&blob, encrypted).unwrap();
    std::fs::set_permissions(&blob, permissions).unwrap();
    assert!(matches!(f.release(&id), Err(SecretError::Revoked)));
    let reopened =
        SecretService::open_with_clock(f._dir.path(), &f.caller.device_id, writer, f.clock.clone())
            .unwrap();
    assert!(!blob.exists());
    assert!(matches!(
        reopened.release(&f.caller, &id, "synthetic-request", || true),
        Err(SecretError::Revoked)
    ));
    let count: i64 = f.store.writer_for_test().query_row(
        "SELECT count(*) FROM secret_audit WHERE secret_id=?1 AND outcome='revoked' AND actor_kind='system'",
        [&id], |row| row.get(0),
    ).unwrap();
    assert_eq!(count, 1);
}

#[test]
fn task_grant_release_drops_decrypted_candidate_when_revoke_or_delete_commits_first() {
    for delete_owner in [false, true] {
        let f = Fixture::new();
        let id = attached(&f, &task(&f), TaskSecretCreator::from_agent(&f.caller));
        let retire = || {
            if delete_owner {
                f.store
                    .delete_tracker_tasks_of_project(KEY, |_| Ok(()))
                    .unwrap();
            } else {
                let params = serde_json::from_value(serde_json::json!({
                    "scope": {"project_id":PROJECT, "task_attachments":true},
                    "secret_id":id, "operation_id":uuid::Uuid::new_v4().to_string(),
                }))
                .unwrap();
                f.service.revoke_operation("device_user", &params).unwrap();
            }
        };
        let result = std::thread::scope(|scope| {
            let (decrypted, wait_for_decryption) = std::sync::mpsc::channel();
            let (committed, wait_for_retirement) = std::sync::mpsc::channel();
            let (service, caller, id) = (&f.service, &f.caller, id.as_str());
            let pending = scope.spawn(move || {
                service.release_after_candidate_for_test(caller, id, || {
                    decrypted.send(()).unwrap();
                    wait_for_retirement.recv().unwrap();
                })
            });
            wait_for_decryption.recv().unwrap();
            retire();
            committed.send(()).unwrap();
            pending.join().unwrap()
        });
        assert!(matches!(result, Err(SecretError::Revoked)));
        let summary = f.store.writer().secret_audit_summary(&id).unwrap().unwrap();
        assert_eq!((summary.release_count, summary.denial_count), (0, 1));
    }
}

#[test]
fn task_grant_release_rechecks_expiry_at_final_audit() {
    let f = Fixture::new();
    let id = attached(&f, &task(&f), browser());
    let result = f.service.release(&f.caller, &id, "synthetic-request", || {
        f.clock.0.store(1010, Ordering::SeqCst);
        f.clock.1.store(10, Ordering::SeqCst);
        true
    });
    assert!(matches!(result, Err(SecretError::Expired)));
    assert_eq!(
        f.store
            .writer()
            .task_secret_record(&id)
            .unwrap()
            .unwrap()
            .record
            .revoked_at,
        Some(1010)
    );
    let summary = f.store.writer().secret_audit_summary(&id).unwrap().unwrap();
    assert_eq!((summary.release_count, summary.denial_count), (0, 1));
}

#[test]
fn task_grant_retirement_rolls_back_with_failed_owner_delete() {
    let f = Fixture::new();
    let task = task(&f);
    let id = attached(&f, &task, browser());
    f.store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER refuse_task_history_delete BEFORE DELETE ON tracker_tasks
         BEGIN SELECT RAISE(ABORT,'test owner deletion'); END;",
        )
        .unwrap();
    assert!(f
        .store
        .delete_tracker_tasks_of_project(KEY, |_| Ok(()))
        .is_err());
    let original = f
        .store
        .writer()
        .task_secret_record(&id)
        .unwrap()
        .unwrap()
        .record;
    assert!(original.revoked_at.is_none() && original.blob_present);
    assert!(f.store.load_tracker_task(&task.id).unwrap().is_some());
    assert_eq!(
        f.release(&id).unwrap().as_bytes(),
        super::super::task_grant_fixture::VALUE
    );
    let count: i64 = f
        .store
        .writer_for_test()
        .query_row(
            "SELECT count(*) FROM secret_audit WHERE secret_id=?1 AND outcome='revoked'",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
}
