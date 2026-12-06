use super::*;
use crate::secrets::SecretService;
use crate::store::secrets::{TaskSecretCreator, TaskSecretOwner};
use crate::store::Store;
use crate::tracker::{Actor, Task, TaskComment};
use std::sync::{Arc, Mutex};

const PROJECT: &str = "synthetic-project";
const KEY: &str = "/synthetic-project";

struct Fixture {
    dir: tempfile::TempDir,
    store: Store,
    service: SecretService,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().join("store")).unwrap();
        store
            .writer_for_test()
            .execute(
                "INSERT INTO device_project_ids(path,project_id) VALUES(?1,?2)",
                [KEY, PROJECT],
            )
            .unwrap();
        super::super::seed_current_project_for_test(&store, PROJECT);
        let service = SecretService::open(dir.path(), "synthetic-device", store.writer()).unwrap();
        Self {
            dir,
            store,
            service,
        }
    }

    fn task(&self) -> Task {
        self.store
            .create_tracker_task(
                Task::drafted(KEY, "Synthetic task", Actor::User, "2026-12-03T00:00:00Z"),
                &[],
            )
            .unwrap()
    }

    fn comment(&self, task: &Task) -> TaskComment {
        let comment = serde_json::from_value(serde_json::json!({
            "id": crate::tracker::new_comment_id(),
            "task_id": task.id,
            "author": Actor::User,
            "body": "Synthetic comment",
            "created_at": task.created_at,
        }))
        .unwrap();
        self.store
            .save_tracker_task_activity(task, std::slice::from_ref(&comment), &[])
            .unwrap();
        comment
    }

    fn bind(&self, task: &Task, comment: Option<&TaskComment>) -> String {
        self.service.seed_task_grant_for_test(
            &self.store,
            PROJECT,
            Some(TaskSecretOwner {
                project_id: PROJECT,
                task_id: &task.id,
                comment_id: comment.map(|comment| comment.id.as_str()),
            }),
            TaskSecretCreator::DeviceUser {
                id: "device_user".into(),
            },
        )
    }

    fn assert_live(&self, id: &str) {
        let grant = self
            .store
            .writer()
            .task_secret_record(id)
            .unwrap()
            .unwrap()
            .record;
        assert!(grant.revoked_at.is_none() && grant.blob_present);
    }
}

#[test]
fn task_grant_retirement_comment_scope_is_full_and_keeps_body_and_sibling() {
    let f = Fixture::new();
    let task = f.task();
    let first = f.comment(&task);
    let body = f.bind(&task, None);
    let first_secret = f.bind(&task, Some(&first));
    let second_secret = f.bind(&task, Some(&f.comment(&task)));

    let writer = f.store.writer();
    let hints = Arc::new(Mutex::new(Vec::new()));
    let received = hints.clone();
    writer.set_task_secret_observer(Arc::new(move |project, id, revision| {
        received
            .lock()
            .unwrap()
            .push((project.to_owned(), id.to_owned(), revision));
    }));
    let retire = |tx: &Transaction<'_>| {
        let retired = retire_task_bindings_in(tx, &task.id, Some(&first.id))
            .map_err(super::super::store_error)?;
        tx.execute(
            "DELETE FROM tracker_comments WHERE task_id=?1 AND id=?2",
            (&task.id, &first.id),
        )?;
        Ok(retired)
    };
    assert!(
        writer.transaction(retire).is_err(),
        "retirement requires FULL"
    );
    let retired = writer.durable_transaction(retire).unwrap();
    assert_eq!(retired.len(), 1);
    assert_eq!(retired[0].record.context.id, first_secret);
    assert!(f.store.load_tracker_comment(&first.id).unwrap().is_none());
    let path = f.dir.path().join("secrets").join(&first_secret);
    assert!(
        path.exists(),
        "the SQL writer leaves the ciphertext for post-commit cleanup"
    );
    assert!(hints.lock().unwrap().is_empty());
    writer.finish_task_secret_retirements(&retired);
    assert!(!path.exists());
    assert_eq!(
        *hints.lock().unwrap(),
        [(PROJECT.to_owned(), first_secret, retired[0].record.revision)]
    );
    f.assert_live(&body);
    f.assert_live(&second_secret);
}

#[test]
fn task_grant_retirement_task_scope_keeps_other_tasks_in_the_project() {
    let f = Fixture::new();
    let task = f.task();
    let comment = f.comment(&task);
    let body_grant = f.bind(&task, None);
    let comment_grant = f.bind(&task, Some(&comment));
    let sibling = f.task();
    let sibling_grant = f.bind(&sibling, None);

    let writer = f.store.writer();
    let retired = writer
        .durable_transaction(|tx| {
            let retired =
                retire_task_bindings_in(tx, &task.id, None).map_err(super::super::store_error)?;
            tx.execute("DELETE FROM tracker_comments WHERE task_id=?1", [&task.id])?;
            tx.execute("DELETE FROM tracker_tasks WHERE id=?1", [&task.id])?;
            Ok(retired)
        })
        .unwrap();
    assert_eq!(retired.len(), 2);
    writer.finish_task_secret_retirements(&retired);
    for id in [body_grant, comment_grant] {
        let grant = writer.task_secret_record(&id).unwrap().unwrap().record;
        assert_eq!(grant.revocation_reason.as_deref(), Some("revoked"));
        assert!(!grant.blob_present);
    }
    assert!(f.store.load_tracker_task(&sibling.id).unwrap().is_some());
    f.assert_live(&sibling_grant);
}

const EDITED: &str = "sec_00000000-0000-4000-8000-000000000041";
const MOVED: &str = "sec_00000000-0000-4000-8000-000000000042";
const PREDECESSOR: &str = "sec_00000000-0000-4000-8000-000000000043";

fn seed_retirement_grants(db: &rusqlite::Connection, scope: &str) {
    let grant = (
        (scope == "project").then_some("target-project"),
        (scope == "environment").then_some("target-environment"),
        (scope == "agent").then_some("target-agent"),
        (scope == "agent").then_some("target-conversation"),
        (scope == "agent").then_some("target-generation"),
    );
    db.execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,grant_scope,grant_project_id,grant_environment_id,
            grant_agent_id,grant_conversation_id,grant_generation,
            stage_owner_id,stage_conversation_id,stage_generation,created_at,attached_at,revision,
            message_operation_id,upload_request_id,upload_digest,blob_present,active_blob_id
         ) VALUES (?1,'fixture-device','fixture-attacher','SYNTHETIC_RETIREMENT',?2,?3,?4,?5,?6,?7,
            'fixture-stage-owner','fixture-stage-conversation','fixture-stage-generation',1000,1010,3,
            'fixture-claim','fixture-edited-upload',?8,1,'fixture-edited-blob')",
        params![EDITED, scope, grant.0, grant.1, grant.2, grant.3, grant.4, "ab".repeat(32)],
    ).unwrap();
    db.execute(
        "INSERT INTO secret_final_bindings (
            secret_id,operation_id,project_id,owner_id,agent_id,conversation_id,generation
         ) VALUES (?1,'fixture-claim','target-project','target-owner','target-agent',
                   'target-conversation','target-generation')",
        [EDITED],
    )
    .unwrap();
    db.execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,grant_scope,grant_environment_id,
            stage_owner_id,stage_conversation_id,stage_generation,created_at,attached_at,revision,
            message_operation_id,upload_request_id,upload_digest,blob_present,revoked_at,revocation_reason
         ) VALUES (?1,'fixture-device','fixture-attacher','SYNTHETIC_RETIREMENT',
            'environment','prior-environment','prior-owner','prior-conversation','prior-generation',
            1000,1010,3,'fixture-prior-claim','fixture-prior-upload',?2,1,1040,'revoked')",
        params![PREDECESSOR, "cd".repeat(32)],
    ).unwrap();
    db.execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,grant_scope,grant_project_id,grant_environment_id,
            grant_agent_id,grant_conversation_id,grant_generation,agent_project_id,agent_owner_id,
            created_at,attached_at,revision,blob_present,stage_kind,origin,active_blob_id,
            predecessor_id,activation_operation_id,activation_actor_id
         ) VALUES (?1,'fixture-device','fixture-attacher','SYNTHETIC_RETIREMENT',?2,?3,?4,?5,?6,?7,
            ?8,?9,1040,1040,1,1,'settings_move',NULL,'fixture-successor-blob',?10,
            '00000000-0000-4000-8000-000000000044','fixture-editor')",
        params![
            MOVED,
            scope,
            grant.0,
            grant.1,
            grant.2,
            grant.3,
            grant.4,
            (scope == "agent").then_some("target-project"),
            (scope == "agent").then_some("target-owner"),
            PREDECESSOR
        ],
    )
    .unwrap();
}

fn assert_retirement(scope: &str, retire: impl Fn(&Transaction<'_>) -> Result<Vec<SecretChange>>) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    seed_retirement_grants(&store.writer_for_test(), scope);
    let writer = store.writer();
    let retired = writer
        .durable_transaction(|tx| retire(tx).map_err(super::super::store_error))
        .expect("retire the effective audience");
    assert_eq!(
        retired
            .iter()
            .map(|r| r.secret_id.as_str())
            .collect::<Vec<_>>(),
        [EDITED, MOVED]
    );
    assert!(writer
        .durable_transaction(|tx| retire(tx).map_err(super::super::store_error))
        .unwrap()
        .is_empty());

    let db = store.writer_for_test();
    for (id, revision, activation) in [(EDITED, 4, 1010), (MOVED, 2, 1040)] {
        let row = db
            .query_row(
                "SELECT revoked_at IS NOT NULL, revocation_reason, revision, attached_at,
                    blob_present, active_blob_id IS NOT NULL
             FROM secret_records WHERE id=?1",
                [id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .expect("the selected grant was tombstoned");
        assert_eq!(
            row,
            (
                true,
                Some("revoked".into()),
                revision,
                activation,
                true,
                true
            ),
            "retirement state for {id}"
        );
        let facts = db
            .query_row(
                "SELECT count(*) FROM secret_audit WHERE secret_id=?1 AND outcome='revoked'",
                [id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap();
        assert_eq!(facts, 1, "one lifecycle fact for {id}");
    }
    assert_eq!(
        db.query_row(
            "SELECT revision FROM secret_records WHERE id=?1 AND revoked_at=1040",
            [PREDECESSOR],
            |r| r.get::<_, i64>(0),
        )
        .unwrap(),
        3
    );
}

#[test]
fn edit_retirement_project_retires_edited_and_moved_grants() {
    assert_retirement("project", |tx| {
        retire_project_in(tx, "target-project", ProjectTaskRetirement::All)
            .map(|(grants, _)| grants)
    });
}

#[test]
fn edit_retirement_project_uses_the_moved_agents_destination_project() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    seed_retirement_grants(&store.writer_for_test(), "agent");
    store
        .writer()
        .secrets_retire_project("target-project")
        .unwrap();
    let db = store.writer_for_test();
    let destination: (String, String, String) = db
        .query_row(
            "SELECT project_id,owner_id,agent_id FROM secret_audit
         WHERE secret_id=?1 AND outcome='revoked' AND stage_kind='settings_move'",
            [MOVED],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        destination,
        (
            "target-project".into(),
            "target-owner".into(),
            "target-agent".into()
        )
    );
}

#[test]
fn edit_retirement_environment_retires_edited_and_moved_grants() {
    assert_retirement("environment", |tx| {
        retire_environment_in(tx, "target-environment")
    });
}

#[test]
fn edit_retirement_conversation_retires_edited_and_moved_grants() {
    assert_retirement("agent", |tx| {
        retire_conversation_in(tx, "target-conversation")
    });
}

#[test]
fn edit_retirement_agent_retires_edited_and_moved_grants() {
    assert_retirement("agent", |tx| retire_agent_in(tx, "target-agent"));
}

#[test]
fn edit_retirement_owner_retires_edited_and_moved_grants_without_roster() {
    assert_retirement("agent", |tx| retire_owner_in(tx, "target-owner"));
}

#[test]
fn edit_retirement_rolls_back_both_shapes_when_successor_audit_fails() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    {
        let db = store.writer_for_test();
        seed_retirement_grants(&db, "project");
        db.execute_batch(
            "CREATE TRIGGER refuse_move_retirement BEFORE INSERT ON secret_audit
             WHEN NEW.stage_kind='settings_move' AND NEW.outcome='revoked'
             BEGIN SELECT RAISE(ABORT,'injected successor retirement audit failure'); END;",
        )
        .unwrap();
    }
    let result = store.writer().durable_transaction(|tx| {
        retire_project_in(tx, "target-project", ProjectTaskRetirement::All)
            .map_err(super::super::store_error)
    });
    assert!(result
        .err()
        .unwrap()
        .to_string()
        .contains("injected successor retirement audit failure"));
    let db = store.writer_for_test();
    let live: i64 = db
        .query_row(
            "SELECT count(*) FROM secret_records WHERE id IN (?1,?2) AND revoked_at IS NULL",
            [EDITED, MOVED],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(live, 2);
}
