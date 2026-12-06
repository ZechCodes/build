use super::*;

fn file_with_secrets(f: &mut Fixture, params: &Value) -> Result<Value, ApiError> {
    f.app.dispatch_api_with_context(
        "tasks.create",
        params,
        Some(&CallContext::detached("synthetic-filing")),
    )
}

fn stage(f: &mut Fixture, target: &str, task: Option<&str>, name: &str) -> Value {
    f.params = task_params(f, target, task);
    f.params["name"] = json!(name);
    f.params["sealed_payload"] = json!(seal(&f.params));
    create(f).unwrap()["secret_id"].clone()
}

fn filing(f: &mut Fixture) -> Value {
    let first = stage(f, "new_body", None, "FIRST");
    let second = stage(f, "new_body", None, "SECOND");
    json!({
        "project_id": f.params["grant"]["project_id"],
        "title": "Atomic filing",
        "secret_ids": [first, second],
        "draft_id": DRAFT,
        "operation_id": uuid::Uuid::new_v4().to_string()
    })
}

#[test]
fn task_secret_create_commits_two_refs_and_assigns_once_across_reopen() {
    let mut f = sealed_fixture();
    let mut params = filing(&mut f);
    let file = f
        .app
        .dispatch_api(
            "tasks.attach",
            &json!({
                "project_id":params["project_id"], "filename":"brief.txt", "content_b64":"YnJpZWY="
            }),
        )
        .unwrap();
    params["attachments"] = json!([{"path":file["path"]}]);
    params["assignee"] = json!({"kind":"user"});

    let accepted = file_with_secrets(&mut f, &params).unwrap();
    let task = &accepted["task"];
    assert_eq!(task["attachments"][0]["path"], file["path"]);
    assert_eq!(task["assignee"]["kind"], "user");
    assert_frozen_acceptance(&f, &params, task);
    assert_only_metadata_persisted(&f);

    let store_path = f.root.path().join("tasks");
    f.app.secret_service.take();
    f.app.store.take();
    f.app = f
        .app
        .with_task_store(store_path)
        .unwrap()
        .with_secret_vault(f.root.path(), "synthetic-device")
        .unwrap();
    let before = counts(&f);
    assert_eq!(before[0], 1);
    let replayed = file_with_secrets(&mut f, &params).unwrap();
    for key in ["id", "number", "assignee", "secrets"] {
        assert_eq!(replayed["task"][key], task[key]);
    }
    assert_eq!(counts(&f), before);
}

fn assert_frozen_acceptance(f: &Fixture, params: &Value, task: &Value) {
    let db = database(f);
    let mut query = db
        .prepare(
            "SELECT b.descriptor, r.expires_at-r.attached_at, a.actor_kind, a.actor_id
         FROM secret_task_bindings b JOIN secret_records r ON r.id=b.secret_id
         JOIN secret_audit a ON a.secret_id=b.secret_id AND a.task_id=b.task_id
         WHERE b.task_id=?1 AND a.outcome='attached' ORDER BY b.ordinal",
        )
        .unwrap();
    let rows = query
        .query_map([task["id"].as_str().unwrap()], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(rows.len(), 2);
    for (index, (descriptor, seconds, kind, actor)) in rows.into_iter().enumerate() {
        let descriptor: Value = serde_json::from_str(&descriptor).unwrap();
        assert_eq!(descriptor, task["secrets"][index]);
        assert_eq!(descriptor["secret_id"], params["secret_ids"][index]);
        assert_eq!(
            (seconds, kind.as_str(), actor.as_str()),
            (60, "device_user", "device_user")
        );
    }
}

fn counts(f: &Fixture) -> [i64; 9] {
    let db = database(f);
    [
        "tracker_tasks",
        "tracker_events",
        "tracker_delivery_intents",
        "secret_task_bindings",
        "secret_bindings",
        "task_secret_receipts",
        "secret_audit",
        // The RPC layer can stamp user activity even when it replays a filing.
        "sync_journal WHERE entity_kind IN ('task','inbox_task')",
        "tracker_task_summaries",
    ]
    .map(|source| {
        db.query_row(&format!("SELECT count(*) FROM {source}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    })
}

#[test]
fn task_secret_create_rolls_back_row_last_claim_audit_and_receipt_failures() {
    let mut f = sealed_fixture();
    let mut params = filing(&mut f);
    params["assignee"] = json!({"kind":"new_workspace"});
    f.app.changes = crate::changes::ChangeBus::new(std::time::Duration::ZERO);
    let (browser, mut updates, _) = crate::carrier::SessionSender::observable("rollback-project");
    subscribe(&mut f, &browser, params["project_id"].as_str().unwrap());
    let before = counts(&f);
    for (table, condition) in [
        ("tracker_tasks", "1"),
        ("secret_task_bindings", "NEW.ordinal=1"),
        ("secret_audit", "NEW.outcome='attached'"),
        ("task_secret_receipts", "1"),
    ] {
        let db = database(&f);
        db.execute_batch(&format!(
            "CREATE TRIGGER fail_create BEFORE INSERT ON {table} WHEN {condition}
             BEGIN SELECT RAISE(ABORT,'injected create failure'); END;"
        ))
        .unwrap();
        let error = file_with_secrets(&mut f, &params).err().unwrap();
        assert_eq!(error.message(), "secret_database");
        assert_eq!(counts(&f), before);
        let attached: i64 = db
            .query_row(
                "SELECT count(*) FROM secret_records WHERE attached_at IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(attached, 0);
        assert_eq!(f.app.changes.flush(), 0);
        assert!(updates.try_recv().is_err());
        db.execute_batch("DROP TRIGGER fail_create").unwrap();
    }
}

#[test]
fn task_secret_create_rejects_duplicate_ids_and_reused_or_wrong_draft_stages() {
    let mut f = sealed_fixture();
    let params = filing(&mut f);
    let mut invalid = params.clone();
    invalid["secret_ids"][1] = invalid["secret_ids"][0].clone();
    assert_eq!(
        file_with_secrets(&mut f, &invalid).err().unwrap().code(),
        "invalid_params"
    );
    invalid = params.clone();
    invalid["draft_id"] = json!(uuid::Uuid::new_v4().to_string());
    assert_eq!(
        file_with_secrets(&mut f, &invalid).err().unwrap().message(),
        "secret_unavailable"
    );
    file_with_secrets(&mut f, &params).unwrap();
    invalid = params;
    invalid["operation_id"] = json!(uuid::Uuid::new_v4().to_string());
    assert_eq!(
        file_with_secrets(&mut f, &invalid).err().unwrap().message(),
        "secret_unavailable"
    );
    assert_eq!(counts(&f)[0], 1);
}

fn subscribe(f: &mut Fixture, browser: &crate::carrier::SessionSender, project: &str) {
    use crate::changes::{Kind, Scope, SubscriptionSpec};

    f.app.changes.subscribe(
        browser,
        SubscriptionSpec {
            id: "atomic-create".into(),
            scope: Scope::Entity(project.into()),
            kinds: [Kind::Tasks, Kind::SecretsChanged].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
}

#[test]
fn task_secret_create_emits_scoped_metadata_and_task_hints_after_commit_once() {
    use crate::carrier::SessionSender;
    use crate::changes::ChangeBus;

    let mut f = sealed_fixture();
    let params = filing(&mut f);
    f.app.changes = ChangeBus::new(std::time::Duration::ZERO);
    let (browser, mut updates, key) = SessionSender::observable("atomic-create-project");
    let (other, mut sibling_updates, _) = SessionSender::observable("atomic-create-other");
    let project = params["project_id"].as_str().unwrap();
    subscribe(&mut f, &browser, project);
    subscribe(&mut f, &other, "unrelated-project");

    let accepted = file_with_secrets(&mut f, &params).unwrap();
    assert_frozen_acceptance(&f, &params, &accepted["task"]);
    f.app.changes.flush();
    let hints: Vec<_> = std::iter::from_fn(|| updates.try_recv().ok())
        .map(|envelope| SessionSender::decrypt_push(&key, &envelope))
        .collect();
    assert_create_hints(&hints, &params, &accepted["task"]["id"]);
    assert!(sibling_updates.try_recv().is_err());

    file_with_secrets(&mut f, &params).unwrap();
    assert_eq!(f.app.changes.flush(), 0);
}

fn assert_create_hints(hints: &[Value], params: &Value, task_id: &Value) {
    let metadata = hints
        .iter()
        .find(|hint| hint["type"] == "secrets.changed")
        .unwrap();
    assert_eq!(metadata["project_id"], params["project_id"]);
    assert_eq!(metadata["revision"], 2);
    for secret in params["secret_ids"].as_array().unwrap() {
        assert!(metadata["secret_ids"].as_array().unwrap().contains(secret));
    }
    for field in ["name", "creator", "sealed_payload", "task_id", "secrets"] {
        assert!(metadata.get(field).is_none(), "{field}");
    }
    assert!(hints.iter().any(|hint| {
        hint["type"] == "changes" && hint.to_string().contains(task_id.as_str().unwrap())
    }));
}

#[test]
fn task_secret_create_rejects_duplicate_names_and_wrong_task_target() {
    let mut f = sealed_fixture();
    let mut params = filing(&mut f);
    params["secret_ids"][1] = stage(&mut f, "new_body", None, "FIRST");
    assert_eq!(
        file_with_secrets(&mut f, &params).err().unwrap().code(),
        "invalid_params"
    );

    let project = params["project_id"].as_str().unwrap();
    let target = file_task(&mut f, project);
    params["secret_ids"][1] = stage(&mut f, "body", Some(&target), "OTHER_BODY");
    assert_eq!(
        file_with_secrets(&mut f, &params).err().unwrap().message(),
        "secret_unavailable"
    );
    assert_eq!(counts(&f)[0], 1);
}

#[test]
fn task_secret_create_off_lock_replay_and_existing_task_preflight_bypass_writer() {
    use crate::store::TaskSecretMethod;
    use std::{sync::mpsc, time::Duration};

    let mut f = sealed_fixture();
    let params = filing(&mut f);
    let accepted = file_with_secrets(&mut f, &params).unwrap();
    let caller = CallContext::detached("retry-filing");
    let (outcome, job) =
        f.app
            .dispatch_deferring_with_context("tasks.create", &params, Some(&caller));
    outcome.unwrap();
    let job = job.expect("receipt lookup runs off-lock");
    let store = f.app.store.as_ref().unwrap().clone();
    let writer = store.writer_for_test();
    let (sent, received) = mpsc::channel();
    let task_id = accepted["task"]["id"].clone();
    let worker = std::thread::spawn(move || {
        let done = job.run();
        let update = f.app.prepare_task_secret_write(
            &caller,
            TaskSecretMethod::Update,
            json!({
                "task_id":task_id, "body":"new text", "secret_ids":[],
                "operation_id":uuid::Uuid::new_v4().to_string(), "draft_id":DRAFT
            }),
        );
        sent.send((f, done, update.is_ok()))
            .unwrap_or_else(|_| panic!("preflight result was not collected"));
    });
    let reply = received.recv_timeout(Duration::from_secs(5));
    drop(writer);
    worker.join().unwrap();
    let (mut f, done, update_ok) = reply.expect("preflights did not wait for the writer");
    assert!(update_ok);
    let replayed = f.app.apply_deferred("tasks.create", &params, done).unwrap();
    assert_eq!(replayed["task"]["secrets"], accepted["task"]["secrets"]);
}

#[test]
fn task_secret_create_defers_assignment_once_with_prerequisites() {
    let mut f = sealed_fixture();
    let mut params = filing(&mut f);
    let prerequisite = file_task(&mut f, params["project_id"].as_str().unwrap());
    params["assignee"] = json!({"kind":"new_workspace"});
    params["waiting_on"] = json!([prerequisite]);

    let first = file_with_secrets(&mut f, &params).unwrap();
    let intent = &first["task"]["deferred_assignment"];
    assert_eq!(intent["state"], "waiting");
    assert_eq!(counts(&f)[2], 1);
    let replay = file_with_secrets(&mut f, &params).unwrap();
    assert_eq!(replay["task"]["deferred_assignment"], *intent);
    assert_eq!(counts(&f)[2], 1);

    params["title"] = json!("Conflicting title");
    let error = file_with_secrets(&mut f, &params).err().unwrap();
    assert_eq!(error.code(), "conflict");
    assert_eq!(counts(&f)[0], 2);
}
