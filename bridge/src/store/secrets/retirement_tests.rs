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
