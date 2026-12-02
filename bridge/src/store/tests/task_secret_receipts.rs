use super::support::NOW;
use super::*;
use crate::store::task_secret_receipts::{
    ObservedTaskActivity, ObservedTaskCreate, TaskSecretAcceptance, TaskSecretMethod,
    TaskSecretMutation, TaskSecretRequest,
};
use crate::thread::{MessageSecret, MessageSecretScope};
use crate::tracker::{Actor, Task, TaskComment, TaskEvent, TaskEventKind};
use serde_json::{json, Value};
use std::sync::{Arc, Barrier};

const PROJECT: &str = "proj-receipt";
const KEY: &str = "project:receipt";
const DRAFT: &str = "11111111-1111-4111-8111-111111111111";

fn register(store: &Store) {
    store
        .connection()
        .execute(
            "INSERT INTO device_project_ids VALUES (?1, ?2)",
            (KEY, PROJECT),
        )
        .unwrap();
}

fn request(method: TaskSecretMethod, fields: Value) -> TaskSecretRequest {
    TaskSecretRequest::new(
        crate::execution::CallContext::detached("receipt-fixture"),
        "device-fixture".into(),
        "device_user".into(),
        PROJECT.into(),
        KEY.into(),
        method,
        fields,
    )
    .unwrap()
}

fn fields(operation_id: uuid::Uuid, target: Value) -> Value {
    let mut fields = json!({
        "operation_id": operation_id.to_string(), "draft_id": DRAFT,
        "secret_ids": ["sec-fixture"], "body": "original",
    });
    if let Some(task_id) = target.as_str() {
        fields["task_id"] = json!(task_id);
    }
    fields
}

fn metadata() -> Vec<MessageSecret> {
    vec![MessageSecret {
        name: "Synthetic fixture".into(),
        secret_id: "sec-fixture".into(),
        scope: MessageSecretScope::Project,
        ttl_seconds: Some(3600),
        expires_at: Some("2026-12-03T01:00:00Z".into()),
    }]
}

fn prepare_create() -> ObservedTaskCreate<'static> {
    let mut draft = Task::drafted(KEY, "filed with a reference", Actor::User, NOW);
    draft.body = "original".into();
    let created = TaskEvent::new(
        &draft.id,
        Actor::User,
        TaskEventKind::Created,
        json!({}),
        NOW,
    );
    ObservedTaskCreate {
        draft,
        events: vec![created].into(),
        waiting_on: (&[][..]).into(),
    }
}

fn create_attempt(
    store: &Store,
    intent: &TaskSecretRequest,
) -> Result<(TaskSecretAcceptance, bool), StoreError> {
    let result = store.create_tracker_task_waiting_on_with_receipt(
        Some(intent),
        |_| Ok(prepare_create()),
        |_, _| Ok(metadata()),
    )?;
    Ok(accepted(result))
}

fn accepted<T>(result: TaskSecretMutation<T>) -> (TaskSecretAcceptance, bool) {
    match result {
        TaskSecretMutation::Applied { acceptance, .. } => (acceptance.unwrap(), true),
        TaskSecretMutation::Replayed(acceptance) => (acceptance, false),
    }
}

fn rows(store: &Store, table: &str) -> i64 {
    store
        .connection()
        .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
}

#[test]
fn task_secret_receipts_create_race_and_cold_replay() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    register(&store);
    let params = fields(uuid::Uuid::new_v4(), Value::Null);
    let intent = request(TaskSecretMethod::Create, params.clone());
    let gate = Arc::new(Barrier::new(2));
    let ((accepted_first, first_fresh), (accepted_second, second_fresh)) =
        std::thread::scope(|threads| {
            let first = threads.spawn(|| {
                gate.wait();
                create_attempt(&store, &intent).unwrap()
            });
            gate.wait();
            let second = create_attempt(&store, &intent).unwrap();
            (first.join().unwrap(), second)
        });
    assert_eq!(accepted_first, accepted_second);
    assert_ne!(
        first_fresh, second_fresh,
        "only the fresh filing can dispatch"
    );
    assert_eq!(accepted_first.secrets, metadata());
    assert_eq!(rows(&store, "tracker_tasks"), 1);
    assert_eq!(rows(&store, "tracker_events"), 1);
    assert_eq!(rows(&store, "task_secret_receipts"), 1);
    drop(store);

    let store = Store::new(dir.path()).unwrap();
    let retry = request(TaskSecretMethod::Create, params.clone());
    assert_eq!(
        create_attempt(&store, &retry).unwrap(),
        (accepted_first, false)
    );
    let mut changed = params;
    changed["assignee"] = json!({"kind": "user"});
    let changed = request(TaskSecretMethod::Create, changed);
    assert!(matches!(
        create_attempt(&store, &changed),
        Err(StoreError::OperationConflict { .. })
    ));
}

fn comment_for(task: &Task) -> TaskComment {
    TaskComment {
        id: crate::tracker::new_comment_id(),
        task_id: task.id.clone(),
        author: Actor::User,
        body: "fixture comment".into(),
        anchor: None,
        reply_to: None,
        opinion: None,
        mentions_user: false,
        notifies_user: false,
        refs: vec![],
        attachments: vec![],
        created_at: NOW.into(),
        author_context: None,
        review_notice: None,
    }
}

fn ordinary_create(store: &Store) -> Task {
    let ObservedTaskCreate {
        draft,
        events,
        waiting_on,
    } = prepare_create();
    store
        .create_tracker_task_waiting_on_observed(draft, &events, &waiting_on)
        .unwrap()
        .current
        .task
}

fn edit_or_comment(
    store: &Store,
    intent: &TaskSecretRequest,
    original: &Task,
    is_comment: bool,
) -> Result<(TaskSecretAcceptance, bool), StoreError> {
    let result = store.save_review_task_activity_with_receipt(
        Some(intent),
        |read| {
            let mut task = read.load_tracker_task(&original.id)?.unwrap();
            assert_eq!(
                task.body, original.body,
                "body precondition ran after acceptance"
            );
            let comments = if is_comment {
                vec![comment_for(&task)]
            } else {
                task.body = "updated".into();
                vec![]
            };
            Ok(ObservedTaskActivity {
                task: std::borrow::Cow::Owned(task),
                comments: comments.into(),
                events: (&[][..]).into(),
                actor: &Actor::User,
                expected_review_version: None,
                now: NOW,
            })
        },
        |_, _, _| Ok(if is_comment { metadata() } else { vec![] }),
    )?;
    Ok(accepted(result))
}

fn check_activity_replay(is_comment: bool) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    register(&store);
    let task = ordinary_create(&store);
    let mut params = fields(uuid::Uuid::new_v4(), json!(task.id));
    if !is_comment {
        use sha2::{Digest, Sha256};
        params["body"] = json!("updated");
        params["secret_ids"] = json!([]);
        params["expected_body_hash"] = json!(format!("{:x}", Sha256::digest(task.body.as_bytes())));
        params["expected_secret_ids"] = json!(["sec-fixture", "sec-second"]);
    }
    let method = if is_comment {
        TaskSecretMethod::Comment
    } else {
        TaskSecretMethod::Update
    };
    let intent = request(method, params.clone());
    let gate = Arc::new(Barrier::new(2));
    let (fresh, replay) = std::thread::scope(|threads| {
        let first = threads.spawn(|| {
            gate.wait();
            edit_or_comment(&store, &intent, &task, is_comment).unwrap()
        });
        gate.wait();
        let second = edit_or_comment(&store, &intent, &task, is_comment).unwrap();
        (first.join().unwrap(), second)
    });
    assert_eq!(fresh.0, replay.0);
    assert_ne!(fresh.1, replay.1);
    assert_eq!(fresh.0.task_id, task.id);
    assert_eq!(fresh.0.comment_id.is_some(), is_comment);
    assert_eq!(rows(&store, "tracker_comments"), i64::from(is_comment));
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(
        edit_or_comment(&store, &intent, &task, is_comment).unwrap(),
        (fresh.0, false)
    );
    if !is_comment {
        let mut changed = params.clone();
        changed["expected_secret_ids"] = json!(["sec-second", "sec-fixture"]);
        let changed = request(method, changed);
        assert!(matches!(
            store.replay_task_secret_write(&changed),
            Err(StoreError::OperationConflict { .. })
        ));
    }
    params["body"] = json!("different");
    let changed = request(method, params);
    assert!(matches!(
        edit_or_comment(&store, &changed, &task, is_comment),
        Err(StoreError::OperationConflict { .. })
    ));
}

#[test]
fn task_secret_receipts_edit_explicit_clear_race_and_cold_replay() {
    check_activity_replay(false);
}

#[test]
fn task_secret_receipts_comment_race_and_cold_replay() {
    check_activity_replay(true);
}

#[test]
fn task_secret_receipts_ordinary_writes_and_receipt_failure() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    register(&store);
    let task = ordinary_create(&store);
    store
        .save_review_task_activity_observed(
            &task,
            &[comment_for(&task)],
            &[],
            &Actor::User,
            None,
            NOW,
        )
        .unwrap();
    assert_eq!(rows(&store, "task_secret_receipts"), 0);

    store
        .connection()
        .execute_batch(
            "CREATE TEMP TABLE binding_witness (task_id TEXT NOT NULL);
             CREATE TRIGGER refuse_task_receipt BEFORE INSERT ON task_secret_receipts
         BEGIN SELECT RAISE(ABORT, 'injected task receipt failure'); END;",
        )
        .unwrap();
    let create = request(
        TaskSecretMethod::Create,
        fields(uuid::Uuid::new_v4(), Value::Null),
    );
    let comment = request(
        TaskSecretMethod::Comment,
        fields(uuid::Uuid::new_v4(), json!(task.id)),
    );
    let mut clear = fields(uuid::Uuid::new_v4(), json!(task.id));
    clear["secret_ids"] = json!([]);
    clear["expected_secret_ids"] = json!([]);
    let update = request(TaskSecretMethod::Update, clear);
    let failed_create = store
        .create_tracker_task_waiting_on_with_receipt(
            Some(&create),
            |_| Ok(prepare_create()),
            |tx, task| {
                tx.execute("INSERT INTO binding_witness VALUES (?1)", [&task.id])?;
                Ok(metadata())
            },
        )
        .map(accepted);
    for result in [
        failed_create,
        edit_or_comment(&store, &comment, &task, true),
        edit_or_comment(&store, &update, &task, false),
    ] {
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("injected task receipt failure"));
    }
    assert_eq!(rows(&store, "tracker_tasks"), 1);
    assert_eq!(rows(&store, "tracker_events"), 1);
    assert_eq!(rows(&store, "tracker_comments"), 1);
    assert_eq!(rows(&store, "binding_witness"), 0);
    assert_eq!(rows(&store, "task_secret_receipts"), 0);
    assert_eq!(
        store.load_tracker_task(&task.id).unwrap().unwrap().body,
        task.body
    );
    store
        .connection()
        .execute_batch("DROP TRIGGER refuse_task_receipt")
        .unwrap();
    assert_eq!(create_attempt(&store, &create).unwrap().0.task_number, 2);
}

#[test]
fn task_secret_receipts_publish_schema_28() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let version: String = store
        .connection()
        .query_row(
            "SELECT value FROM meta WHERE key='schema_version'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, "28");
}

#[test]
fn task_secret_receipts_conflict_checks_context_and_normalized_fields() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    register(&store);
    let mut params = fields(uuid::Uuid::new_v4(), Value::Null);
    params["placement"] = json!({"parent_task_id":"task-parent", "status":"ready"});
    let original = request(TaskSecretMethod::Create, params.clone());
    create_attempt(&store, &original).unwrap();

    let mut reordered = params.clone();
    reordered["placement"] = json!({"status":"ready", "parent_task_id":"task-parent"});
    assert_eq!(
        store
            .replay_task_secret_write(&request(TaskSecretMethod::Create, reordered))
            .unwrap(),
        store.replay_task_secret_write(&original).unwrap()
    );
    for (field, value) in [
        ("draft_id", json!("22222222-2222-4222-8222-222222222222")),
        ("body", json!("not the accepted body")),
        ("secret_ids", json!(["sec-second"])),
        ("note", json!("changed note")),
        ("waiting_on", json!(["task-new-edge"])),
    ] {
        let mut changed = params.clone();
        changed[field] = value;
        let changed = request(TaskSecretMethod::Create, changed);
        assert!(matches!(
            store.replay_task_secret_write(&changed),
            Err(StoreError::OperationConflict { .. })
        ));
    }
    let another = ordinary_create(&store);
    params["task_id"] = json!(another.id);
    let changed_method = request(TaskSecretMethod::Comment, params);
    assert!(matches!(
        store.replay_task_secret_write(&changed_method),
        Err(StoreError::OperationConflict { .. })
    ));

    store
        .connection()
        .execute(
            "UPDATE device_project_ids SET project_id='proj-replaced' WHERE path=?1",
            [KEY],
        )
        .unwrap();
    assert!(matches!(
        store.replay_task_secret_write(&original),
        Err(StoreError::TaskSecretUnavailable)
    ));
}

#[test]
fn task_secret_receipts_full_transaction() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    register(&store);
    let intent = request(
        TaskSecretMethod::Create,
        fields(uuid::Uuid::new_v4(), Value::Null),
    );
    let result = store
        .create_tracker_task_waiting_on_with_receipt(
            Some(&intent),
            |read| {
                let synchronous: i64 =
                    read.connection()
                        .pragma_query_value(None, "synchronous", |row| row.get(0))?;
                assert_eq!(synchronous, 2, "secret-bearing write must run at FULL");
                Ok(prepare_create())
            },
            |_, _| Ok(metadata()),
        )
        .unwrap();
    assert!(accepted(result).1);
    let synchronous: i64 = store
        .connection()
        .pragma_query_value(None, "synchronous", |row| row.get(0))
        .unwrap();
    assert_eq!(synchronous, 1, "normal writes should retain NORMAL");
}

#[test]
fn task_secret_receipts_schema_27_upgrade_is_atomic() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = ordinary_create(&store);
    store
        .connection()
        .execute_batch(
            "DROP TRIGGER task_secret_receipt_deleted_task;
         DROP TRIGGER task_secret_receipt_deleted_comment;
         DROP TABLE task_secret_receipts;
         UPDATE meta SET value='27' WHERE key='schema_version';
         CREATE TRIGGER refuse_schema_28 BEFORE UPDATE ON meta
         WHEN NEW.key='schema_version' AND NEW.value='28'
         BEGIN SELECT RAISE(ABORT, 'injected schema 28 failure'); END;",
        )
        .unwrap();
    drop(store);
    let error = Store::new(dir.path()).err().expect("migration must fail");
    assert!(error.to_string().contains("injected schema 28 failure"));
    let db = Connection::open(dir.path().join(DB_FILE)).unwrap();
    let version: String = db
        .query_row(
            "SELECT value FROM meta WHERE key='schema_version'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, "27");
    assert!(db.prepare("SELECT * FROM task_secret_receipts").is_err());
    db.execute_batch("DROP TRIGGER refuse_schema_28").unwrap();
    drop(db);
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(rows(&store, "task_secret_receipts"), 0);
    assert_eq!(store.load_tracker_task(&task.id).unwrap(), Some(task));
}

#[test]
fn task_secret_receipts_keep_terminal_identity_after_row_deletion() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    register(&store);
    let create = request(
        TaskSecretMethod::Create,
        fields(uuid::Uuid::new_v4(), Value::Null),
    );
    let acceptance = create_attempt(&store, &create).unwrap().0;
    let task = store
        .load_tracker_task(&acceptance.task_id)
        .unwrap()
        .unwrap();
    let comment = request(
        TaskSecretMethod::Comment,
        fields(uuid::Uuid::new_v4(), json!(task.id)),
    );
    let comment_id = edit_or_comment(&store, &comment, &task, true)
        .unwrap()
        .0
        .comment_id
        .unwrap();

    store
        .connection()
        .execute("DELETE FROM tracker_comments WHERE id=?1", [comment_id])
        .unwrap();
    assert!(matches!(
        store.replay_task_secret_write(&comment),
        Err(StoreError::TaskSecretUnavailable)
    ));
    assert!(store.replay_task_secret_write(&create).unwrap().is_some());
    store
        .delete_tracker_tasks_of_project(KEY, |_| Ok(()))
        .unwrap();
    assert!(matches!(
        create_attempt(&store, &create),
        Err(StoreError::TaskSecretUnavailable)
    ));
    assert_eq!(
        rows(&store, "task_secret_receipts WHERE descriptors IS NULL"),
        2
    );
}

#[test]
fn task_secret_receipts_recheck_live_caller_before_publication() {
    use crate::execution::CallContext;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    register(&store);
    let caller = CallContext::detached("receipt-fixture");
    let intent = TaskSecretRequest::new(
        caller.clone(),
        "device-fixture".into(),
        "device_user".into(),
        PROJECT.into(),
        KEY.into(),
        TaskSecretMethod::Create,
        fields(uuid::Uuid::new_v4(), Value::Null),
    )
    .unwrap();
    let result = store.create_tracker_task_waiting_on_with_receipt(
        Some(&intent),
        |_| Ok(prepare_create()),
        |_, _| {
            caller.opening_ended();
            Ok(metadata())
        },
    );
    assert!(matches!(result, Err(StoreError::TaskSecretUnauthorized)));
    assert_eq!(rows(&store, "tracker_tasks"), 0);
    assert_eq!(rows(&store, "task_secret_receipts"), 0);
    assert!(matches!(
        store.replay_task_secret_write(&intent),
        Err(StoreError::TaskSecretUnauthorized)
    ));
}

#[test]
fn task_secret_receipts_frozen_schema_28_replays() {
    let dir = tempfile::tempdir().unwrap();
    let connection = Connection::open(dir.path().join(DB_FILE)).unwrap();
    connection
        .execute_batch(include_str!(
            "../../../tests/fixtures/task-secret-receipts-schema-28.sql"
        ))
        .unwrap();
    drop(connection);

    let store = Store::new(dir.path()).unwrap();
    let operation = uuid::Uuid::parse_str("33333333-3333-4333-8333-333333333333").unwrap();
    let mut params = fields(operation, Value::Null);
    params["title"] = json!("Schema 28 accepted filing");
    params["project_id"] = json!(PROJECT);
    let intent = request(TaskSecretMethod::Create, params);

    let (acceptance, fresh) = create_attempt(&store, &intent).unwrap();
    assert!(!fresh);
    assert_eq!(acceptance.task_id, "task-00000000000000000000000001");
    assert_eq!(acceptance.secrets, metadata());
    assert_eq!(rows(&store, "tracker_tasks"), 1);
}
