use super::*;
use sha2::{Digest, Sha256};

mod rescope;

fn stage(f: &mut Fixture, target: &str, task: Option<&str>, name: &str) -> Value {
    f.params = task_params(f, target, task);
    f.params["name"] = json!(name);
    f.params["sealed_payload"] = json!(seal(&f.params));
    create(f).unwrap()["secret_id"].clone()
}

fn file(f: &mut Fixture, refs: usize) -> Value {
    let ids: Vec<_> = (0..refs)
        .map(|index| stage(f, "new_body", None, &format!("REF_{index}")))
        .collect();
    f.app
        .dispatch_api_with_context(
            "tasks.create",
            &json!({
                "project_id":f.params["grant"]["project_id"],
                "title":"Attachment edit fixture", "body":"original",
                "secret_ids":ids, "draft_id":DRAFT,
                "operation_id":uuid::Uuid::new_v4().to_string(),
            }),
            Some(&CallContext::detached("body-fixture")),
        )
        .unwrap()["task"]
        .clone()
}

fn edit(task: &Value, body: &str, ids: &[Value]) -> Value {
    let saved = task["body"].as_str().unwrap();
    let observed: Vec<_> = task["secrets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|secret| secret["secret_id"].clone())
        .collect();
    json!({
        "task_id":task["id"],"body":body,"secret_ids":ids,
        "expected_body_hash":format!("{:x}", Sha256::digest(saved.as_bytes())),
        "expected_secret_ids":observed,"draft_id":DRAFT,
        "operation_id":uuid::Uuid::new_v4().to_string(),
    })
}

fn update(f: &mut Fixture, params: &Value) -> Result<Value, ApiError> {
    f.app.dispatch_api_with_context(
        "tasks.update",
        params,
        Some(&CallContext::detached("body-fixture")),
    )
}

fn refs(f: &Fixture, task: &Value) -> Vec<String> {
    database(f)
        .prepare("SELECT secret_id FROM secret_task_bindings WHERE task_id=?1 ORDER BY ordinal")
        .unwrap()
        .query_map([task["id"].as_str().unwrap()], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn revision(f: &Fixture, task: &Value) -> i64 {
    database(f)
        .query_row(
            "SELECT seq FROM sync_revisions WHERE entity_kind='task' AND entity_key=?1",
            [task["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn task_secret_body_replacement_retains_reorders_removes_and_replays() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 3);
    let task_id = task["id"].as_str().unwrap();
    let added = stage(&mut f, "body", Some(task_id), "REF_1");
    let first = &task["secrets"][0];
    let removed = &task["secrets"][1]["secret_id"];
    let third = &task["secrets"][2];
    let before = revision(&f, &task);
    let request = edit(
        &task,
        "original",
        &[
            third["secret_id"].clone(),
            added.clone(),
            first["secret_id"].clone(),
        ],
    );
    let accepted = update(&mut f, &request).unwrap()["task"].clone();
    assert!(revision(&f, &task) > before);
    assert_eq!(accepted["secrets"][0], *third);
    assert_eq!(accepted["secrets"][1]["secret_id"], added);
    assert_eq!(accepted["secrets"][2], *first);
    assert_eq!(json!(refs(&f, &task)), request["secret_ids"]);
    assert!(!f
        .root
        .path()
        .join("secrets")
        .join(removed.as_str().unwrap())
        .exists());

    let accepted_revision = revision(&f, &task);
    f.app.secret_service.take();
    f.app.store.take();
    f.app = f
        .app
        .with_task_store(f.root.path().join("tasks"))
        .unwrap()
        .with_secret_vault(f.root.path(), "synthetic-device")
        .unwrap();
    let replayed = update(&mut f, &request).unwrap();
    assert_eq!(replayed["task"]["secrets"], accepted["secrets"]);
    assert_eq!(revision(&f, &task), accepted_revision);
    let mut changed = request.clone();
    changed["body"] = json!("changed retry");
    assert_eq!(update(&mut f, &changed).unwrap_err().code(), "conflict");
    assert_eq!(
        update(&mut f, &edit(&task, "original", &[]))
            .unwrap_err()
            .code(),
        "stale_secret_refs"
    );
    let cleared = update(&mut f, &edit(&accepted, "", &[])).unwrap();
    assert_eq!(cleared["task"]["secrets"], json!([]));
    assert_eq!(cleared["task"]["body"], "");
    assert!(refs(&f, &task).is_empty());
}

#[test]
fn task_secret_body_legacy_edits_preserve_refs_and_stale_body_refuses_clear() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let before = refs(&f, &task);
    f.app
        .dispatch_api(
            "tasks.update",
            &json!({"task_id":task["id"],"body":"legacy edit"}),
        )
        .unwrap();
    let conflict = update(&mut f, &edit(&task, "stale edit", &[])).unwrap_err();
    assert_eq!(conflict.code(), "stale_body");
    assert!(!conflict.retryable());
    assert_eq!(refs(&f, &task), before);
}

#[test]
fn task_secret_body_accepts_ten_and_rejects_eleven_without_any_mutation() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let task_id = task["id"].as_str().unwrap();
    let mut desired = vec![task["secrets"][0]["secret_id"].clone()];
    desired
        .extend((1..11).map(|index| stage(&mut f, "body", Some(task_id), &format!("REF_{index}"))));
    let before = revision(&f, &task);
    let oversized = edit(&task, "would change", &desired);
    assert_eq!(
        update(&mut f, &oversized).unwrap_err().code(),
        "invalid_params"
    );
    assert_eq!(revision(&f, &task), before);
    assert_eq!(refs(&f, &task).len(), 1);
    let accepted = update(&mut f, &edit(&task, "original", &desired[..10])).unwrap();
    assert_eq!(accepted["task"]["secrets"].as_array().unwrap().len(), 10);
}

#[test]
fn task_secret_body_refuses_untrusted_incomplete_and_raw_inputs() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let valid = edit(&task, "edit", &[]);
    assert_eq!(
        f.app
            .dispatch_api("tasks.update", &valid)
            .unwrap_err()
            .message(),
        "unauthorized"
    );
    let ended = CallContext::detached("ended-opening");
    ended.opening_ended();
    assert_eq!(
        f.app
            .dispatch_api_with_context("tasks.update", &valid, Some(&ended))
            .unwrap_err()
            .message(),
        "unauthorized"
    );
    for field in [
        "body",
        "expected_body_hash",
        "expected_secret_ids",
        "draft_id",
        "operation_id",
        "secret_ids",
    ] {
        let mut missing = valid.clone();
        missing.as_object_mut().unwrap().remove(field);
        assert_eq!(
            update(&mut f, &missing).unwrap_err().code(),
            "invalid_params",
            "{field}"
        );
    }
    let mut raw = valid.clone();
    raw["sealed_payload"] = json!("synthetic-disallowed-field");
    assert_eq!(update(&mut f, &raw).unwrap_err().code(), "invalid_params");
    assert_eq!(refs(&f, &task).len(), 1);
}

#[test]
fn task_secret_body_receipt_failure_rolls_back_body_claim_revocation_and_publication() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let removed = task["secrets"][0]["secret_id"].as_str().unwrap();
    let next = stage(&mut f, "body", task["id"].as_str(), "NEW");
    let request = edit(&task, "edited", std::slice::from_ref(&next));
    let db = database(&f);
    let before = revision(&f, &task);
    db.execute_batch(
        "CREATE TRIGGER fail_body_receipt BEFORE INSERT ON task_secret_receipts
         WHEN NEW.method='tasks.update' BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END;",
    )
    .unwrap();
    assert_eq!(
        update(&mut f, &request).unwrap_err().message(),
        "secret_database"
    );
    assert_eq!(revision(&f, &task), before);
    assert_eq!(refs(&f, &task), [removed]);
    assert_eq!(
        grant_lifecycle(&db, removed),
        (
            "attached".into(),
            "device_user".into(),
            "device_user".into()
        )
    );
    assert_eq!(grant_lifecycle(&db, next.as_str().unwrap()).0, "created");
    assert!(f.root.path().join("secrets").join(removed).exists());
    db.execute_batch("DROP TRIGGER fail_body_receipt").unwrap();
    let accepted = update(&mut f, &request).unwrap();
    assert_eq!(accepted["task"]["body"], "edited");
    assert_eq!(grant_lifecycle(&db, removed).0, "revoked");
}

fn grant_lifecycle(db: &rusqlite::Connection, id: &str) -> (String, String, String) {
    db.query_row(
        "SELECT outcome,actor_kind,actor_id FROM secret_audit WHERE secret_id=?1
         ORDER BY sequence DESC LIMIT 1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap()
}

#[test]
fn task_secret_body_concurrent_revoke_and_clear_have_one_retirement() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let id = task["secrets"][0]["secret_id"].as_str().unwrap();
    let service = f.app.secret_service.clone().unwrap();
    let revoke = serde_json::from_value(json!({
        "scope":{"project_id":task["project_id"],"task_attachments":true},
        "secret_id":id,"operation_id":uuid::Uuid::new_v4().to_string(),
    }))
    .unwrap();
    let request = edit(&task, "edited", &[]);
    let start = Arc::new(std::sync::Barrier::new(2));
    let barrier = start.clone();
    let revoke = std::thread::spawn(move || {
        barrier.wait();
        service.revoke_operation("device_user", &revoke).unwrap();
    });
    start.wait();
    let cleared = update(&mut f, &request).unwrap();
    revoke.join().unwrap();
    assert_eq!(cleared["task"]["secrets"], json!([]));
    let db = database(&f);
    let facts: i64 = db
        .query_row(
            "SELECT count(*) FROM secret_audit WHERE secret_id=?1 AND outcome='revoked'",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(facts, 1);
    assert!(refs(&f, &task).is_empty());
    assert!(!f.root.path().join("secrets").join(id).exists());
}

#[test]
fn task_secret_body_competing_identical_text_edits_conflict_on_refs() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let a = stage(&mut f, "body", task["id"].as_str(), "EDIT_A");
    let b = stage(&mut f, "body", task["id"].as_str(), "EDIT_B");
    let requests = [edit(&task, "original", &[a]), edit(&task, "original", &[b])];
    let (first, second) = {
        let fixture = std::sync::Mutex::new(&mut f);
        let ready = std::sync::Barrier::new(2);
        let race = |request| {
            ready.wait();
            update(&mut fixture.lock().unwrap(), request)
        };
        std::thread::scope(|scope| {
            let first = scope.spawn(|| race(&requests[0]));
            let second = race(&requests[1]);
            (first.join().unwrap(), second)
        })
    };
    let (accepted, refused) = match (first, second) {
        (Ok(accepted), Err(refused)) | (Err(refused), Ok(accepted)) => (accepted, refused),
        results => panic!("expected one accepted edit and one conflict, got {results:?}"),
    };
    assert_eq!(refused.code(), "stale_secret_refs");
    assert!(!refused.retryable());
    assert_eq!(
        json!(refs(&f, &task)),
        json!([accepted["task"]["secrets"][0]["secret_id"]])
    );
    assert_eq!(accepted["task"]["body"], "original");
}

#[test]
fn task_secret_body_same_timestamp_and_text_force_revision() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let initial = revision(&f, &task);
    let addition = stage(&mut f, "body", task["id"].as_str(), "ATTACH_ONLY");
    let request = edit(
        &task,
        "original",
        &[addition, task["secrets"][0]["secret_id"].clone()],
    );
    let accepted = f
        .app
        .tasks_update_with_secrets(
            Some(&CallContext::detached("body-fixture")),
            request,
            task["updated_at"].as_str().unwrap(),
        )
        .unwrap()
        .expect_answered("tasks.update");
    assert_eq!(accepted["task"]["updated_at"], task["updated_at"]);
    assert_eq!(accepted["task"]["body"], task["body"]);
    assert!(revision(&f, &task) > initial);
}

#[test]
fn task_secret_body_reorders_already_revoked_refs_without_resurrecting_them() {
    let mut f = sealed_fixture();
    let task = file(&mut f, 2);
    let first = &task["secrets"][0]["secret_id"];
    let second = &task["secrets"][1]["secret_id"];
    let service = f.app.secret_service.clone().unwrap();
    let revoke = serde_json::from_value(json!({
        "scope":{"project_id":task["project_id"],"task_attachments":true},
        "secret_id":first,"operation_id":uuid::Uuid::new_v4().to_string(),
    }))
    .unwrap();
    service.revoke_operation("device_user", &revoke).unwrap();
    let reply = update(
        &mut f,
        &edit(&task, "original", &[second.clone(), first.clone()]),
    )
    .unwrap();
    assert_eq!(
        reply["task"]["secrets"],
        json!([task["secrets"][1], task["secrets"][0]])
    );
    assert_eq!(
        grant_lifecycle(&database(&f), first.as_str().unwrap()).0,
        "revoked"
    );
    assert!(!f
        .root
        .path()
        .join("secrets")
        .join(first.as_str().unwrap())
        .exists());
}

mod agent;

#[test]
fn task_secret_body_publishes_project_invalidation_after_commit_only() {
    use crate::carrier::SessionSender;
    use crate::changes::{ChangeBus, Kind, Scope, SubscriptionSpec};

    let mut f = sealed_fixture();
    let task = file(&mut f, 1);
    let id = &task["secrets"][0]["secret_id"];
    let project = &task["project_id"];
    f.app.changes = ChangeBus::new(std::time::Duration::ZERO);
    let (browser, mut updates, key) = SessionSender::observable("fixture-body-edit");
    f.app.changes.subscribe(
        &browser,
        SubscriptionSpec {
            id: "fixture-body-project".into(),
            scope: Scope::Entity(project.as_str().unwrap().into()),
            kinds: [Kind::SecretsChanged].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    let mut stale = edit(&task, "changed", &[]);
    stale["expected_secret_ids"] = json!([]);
    assert_eq!(
        update(&mut f, &stale).unwrap_err().code(),
        "stale_secret_refs"
    );
    assert_eq!(f.app.changes.flush(), 0);

    let request = edit(&task, "changed", &[]);
    update(&mut f, &request).unwrap();
    assert_eq!(f.app.changes.flush(), 1);
    let hint = SessionSender::decrypt_push(&key, &updates.try_recv().unwrap());
    assert_project_revoke_hint(&hint, project, id, &json!(3));
    update(&mut f, &request).unwrap();
    assert_eq!(f.app.changes.flush(), 0);
}
