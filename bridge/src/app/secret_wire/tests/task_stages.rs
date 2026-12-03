use super::*;
use crate::secrets::upload::{SealedUploadOpener, PADDED_BYTES};
use crate::secrets::vault::Vault;
use base64::{engine::general_purpose::STANDARD_NO_PAD as BASE64, Engine};
use dryoc::classic::{crypto_box::crypto_box_seal, crypto_core::crypto_scalarmult_base};

const TRANSPORT_KEY: [u8; 32] = [7; 32];
const STAGE_VALUE: &[u8] = b"synthetic task-stage fixture with newline\n";
const DRAFT: &str = "22222222-2222-4222-8222-222222222222";

fn sealed_fixture() -> Fixture {
    let mut f = fixture();
    f.app = f.app.with_sealed_upload_opener(Arc::new(
        SealedUploadOpener::new(&BASE64.encode(TRANSPORT_KEY)).unwrap(),
    ));
    f
}

fn seal(params: &Value) -> String {
    let body = serde_json::to_vec(&json!({
        "domain":"build.secrets.upload", "version":1,
        "context":{
            "device_id":params["device_id"], "creator":params["creator"],
            "request_id":params["request_id"], "name":params["name"],
            "ttl_seconds":params["ttl_seconds"], "grant":params["grant"], "stage":params["scope"],
        },
        "value_b64":BASE64.encode(STAGE_VALUE)
    }))
    .unwrap();
    let mut padded = vec![0; PADDED_BYTES];
    padded[..4].copy_from_slice(&(body.len() as u32).to_be_bytes());
    padded[4..4 + body.len()].copy_from_slice(&body);
    let mut public = [0; 32];
    crypto_scalarmult_base(&mut public, &TRANSPORT_KEY);
    let mut ciphertext = vec![0; PADDED_BYTES + 48];
    crypto_box_seal(&mut ciphertext, &padded, &public).unwrap();
    BASE64.encode(ciphertext)
}

fn task_params(f: &Fixture, target: &str, task: Option<&str>) -> Value {
    let mut params = f.params.clone();
    params["request_id"] = json!(uuid::Uuid::new_v4().to_string());
    params["scope"] = json!({
        "kind":"task", "target":target, "project_id":f.params["grant"]["project_id"], "draft_id":DRAFT,
    });
    if let Some(id) = task {
        params["scope"]["task_id"] = json!(id);
    }
    params["ttl_seconds"] = json!(60);
    params["sealed_payload"] = json!(seal(&params));
    params
}

fn file_task(f: &mut Fixture, project: &str) -> String {
    let result = f
        .app
        .dispatch_api(
            "tasks.create",
            &json!({
                "project_id":project,"title":"Task stage target"
            }),
        )
        .unwrap();
    result["task"]["id"].as_str().unwrap().to_owned()
}

fn database(f: &Fixture) -> rusqlite::Connection {
    rusqlite::Connection::open(f.root.path().join("tasks/build.db")).unwrap()
}

fn assert_no_stage_rows(f: &Fixture) {
    let db = database(f);
    let counts: (i64, i64, i64) = db
        .query_row(
            "SELECT (SELECT count(*) FROM secret_records),
         (SELECT count(*) FROM secret_audit), (SELECT count(*) FROM secret_task_bindings)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(counts, (0, 0, 0));
}

fn blob_count(f: &Fixture) -> usize {
    std::fs::read_dir(f.root.path().join("secrets"))
        .unwrap()
        .filter(|entry| {
            entry
                .as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with("sec_")
        })
        .count()
}

fn assert_no_admission(f: &Fixture) {
    assert_no_stage_rows(f);
    assert_eq!(blob_count(f), 0);
}

fn assert_only_metadata_persisted(f: &Fixture) {
    let sealed = f.params["sealed_payload"].as_str().unwrap().as_bytes();
    for path in ["tasks/build.db", "tasks/build.db-wal"] {
        let bytes = std::fs::read(f.root.path().join(path)).unwrap();
        for needle in [STAGE_VALUE, sealed] {
            assert!(!bytes.windows(needle.len()).any(|window| window == needle));
        }
    }
}

fn assert_staged_task_upload(f: &Fixture, metadata: &Value, id: &str) {
    assert_eq!(metadata["status"], "staged");
    assert_eq!(metadata["scope"], f.params["scope"]);
    assert_eq!(metadata["grant"], f.params["grant"]);
    assert_eq!(metadata["ttl_seconds"], 60);
    assert!(metadata["attached_at"].is_null());
    assert!(metadata["expires_at"].is_null());
    assert!(metadata.get("sealed_payload").is_none());
    assert!(metadata.get("upload_digest").is_none());
    let store = f.app.store.as_ref().unwrap().writer();
    let record = store.task_secret_record(id).unwrap().unwrap();
    assert_eq!(record.creator.key(), "device_user");
    assert!(store.secret_record(id).unwrap().is_none());
    let vault = Vault::open(f.root.path(), true).unwrap();
    assert_eq!(
        vault.read(&record.record.context).unwrap().as_bytes(),
        STAGE_VALUE
    );
}

#[test]
fn task_stage_user_upload_round_trips_each_sealed_target_and_replays_exactly() {
    let mut f = sealed_fixture();
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    let task = file_task(&mut f, &project);
    for (target, destination) in [
        ("new_body", None),
        ("body", Some(task.as_str())),
        ("comment", Some(task.as_str())),
    ] {
        f.params = task_params(&f, target, destination);
        let metadata = create(&mut f).unwrap();
        let id = metadata["secret_id"].as_str().unwrap();
        assert_staged_task_upload(&f, &metadata, id);
        assert_only_metadata_persisted(&f);
        f.app = f
            .app
            .with_secret_vault(f.root.path(), "synthetic-device")
            .unwrap();
        assert_eq!(create(&mut f).unwrap(), metadata);
        f.params["sealed_payload"] = json!(seal(&f.params));
        assert_eq!(create(&mut f).err().unwrap().message(), "secret_conflict");
        let db = database(&f);
        let audit: (i64, String, Option<String>, String) = db.query_row(
            "SELECT count(*),project_id,task_id,actor_kind FROM secret_audit
             WHERE secret_id=?1 AND stage_kind='task' AND outcome='created' AND actor_id='device_user'",
            [id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).unwrap();
        assert_eq!(
            audit,
            (
                1,
                project.clone(),
                destination.map(str::to_owned),
                "device_user".into()
            )
        );
    }
    assert_eq!(blob_count(&f), 3);
    let legacy = f
        .app
        .dispatch_api_with_context(
            "secrets.list",
            &json!({"scope":{"project_id":project}}),
            Some(&CallContext::detached("legacy-reader")),
        )
        .unwrap();
    assert_eq!(legacy["secrets"], json!([]));
}

#[test]
fn task_stage_user_upload_refuses_wrong_principal_scope_draft_and_seal() {
    let mut f = sealed_fixture();
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    let task = file_task(&mut f, &project);
    let sibling_path = f.root.path().join("sibling");
    std::fs::create_dir(&sibling_path).unwrap();
    let sibling = f.app.add_project(sibling_path, "main".into());
    let original = task_params(&f, "body", Some(&task));
    let error = f
        .app
        .dispatch_api("secrets.create", &original)
        .err()
        .unwrap();
    assert_eq!(error.code(), "unavailable");
    let ended = CallContext::detached("ended");
    ended.opening_ended();
    let error = f
        .app
        .dispatch_api_with_context("secrets.create", &original, Some(&ended))
        .err()
        .unwrap();
    assert_eq!(error.message(), "unauthorized");

    for (pointer, value, reseal, error) in [
        (
            "/creator",
            json!("forged-device-user"),
            true,
            "unauthorized",
        ),
        ("/device_id", json!("other-device"), true, "unauthorized"),
        ("/grant/project_id", json!(sibling), true, "secret_invalid"),
        (
            "/grant",
            json!({"scope":"environment","environment_id":"env-1"}),
            true,
            "secret_invalid",
        ),
        (
            "/grant",
            json!({"scope":"agent","agent_id":"a","conversation_id":"c","generation":"g"}),
            true,
            "secret_invalid",
        ),
        (
            "/scope/task_id",
            json!("task-00000000000000000000000001"),
            true,
            "secret_unavailable",
        ),
        (
            "/scope/draft_id",
            json!("not-a-uuid"),
            true,
            "secret_invalid",
        ),
        (
            "/scope/draft_id",
            json!("44444444-4444-4444-8444-444444444444"),
            false,
            "secret_invalid",
        ),
        ("/scope/target", json!("comment"), false, "secret_invalid"),
    ] {
        f.params = original.clone();
        *f.params.pointer_mut(pointer).unwrap() = value;
        if reseal {
            f.params["sealed_payload"] = json!(seal(&f.params));
        }
        assert_eq!(create(&mut f).err().unwrap().message(), error, "{pointer}");
    }
    for claimed_project in [sibling.as_str(), "nonexistent-project"] {
        f.params = original.clone();
        f.params["scope"]["project_id"] = json!(claimed_project);
        f.params["grant"]["project_id"] = json!(claimed_project);
        f.params["sealed_payload"] = json!(seal(&f.params));
        assert_eq!(
            create(&mut f).err().unwrap().message(),
            "secret_unavailable"
        );
    }
    assert_no_admission(&f);
}

struct ChangeAfterOpen<F> {
    opener: SealedUploadOpener,
    change: F,
}

impl<F: Fn() + Send + Sync> UploadOpener<TaskStageContext> for ChangeAfterOpen<F> {
    fn open(
        &self,
        sealed: &str,
        expected: &UploadContext<TaskStageContext>,
    ) -> crate::secrets::Result<SecretValue> {
        let value = self.opener.open(sealed, expected)?;
        (self.change)();
        Ok(value)
    }
}

#[test]
fn task_stage_user_upload_rechecks_registry_and_destination_in_full_writer() {
    for (statement, project_selected) in [
        ("DELETE FROM tracker_tasks WHERE id=?1", false),
        ("DELETE FROM device_project_ids WHERE project_id=?1", true),
        (
            "UPDATE secret_project_membership SET archived=1 WHERE project_id=?1",
            true,
        ),
    ] {
        let mut f = sealed_fixture();
        let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
        let task = file_task(&mut f, &project);
        f.params = task_params(&f, "comment", Some(&task));
        let db_path = f.root.path().join("tasks/build.db");
        f.app.task_secret_upload_opener = Some(Arc::new(ChangeAfterOpen {
            opener: SealedUploadOpener::new(&BASE64.encode(TRANSPORT_KEY)).unwrap(),
            change: move || {
                let db = rusqlite::Connection::open(&db_path).unwrap();
                let selected = if project_selected { &project } else { &task };
                assert_eq!(db.execute(statement, [selected]).unwrap(), 1);
            },
        }));
        assert_eq!(
            create(&mut f).err().unwrap().message(),
            "secret_unavailable"
        );
        assert_no_stage_rows(&f);
        assert_eq!(blob_count(&f), 1);
        assert_eq!(f.app.secret_service().unwrap().sweep().unwrap().deleted, 1);
        assert_no_admission(&f);
    }
}

#[test]
fn task_stage_user_upload_refuses_session_ended_while_opening() {
    let mut f = sealed_fixture();
    let caller = CallContext::detached("closing-owner");
    let opening = caller.clone();
    f.params = task_params(&f, "new_body", None);
    f.app.task_secret_upload_opener = Some(Arc::new(ChangeAfterOpen {
        opener: SealedUploadOpener::new(&BASE64.encode(TRANSPORT_KEY)).unwrap(),
        change: move || opening.opening_ended(),
    }));
    let result = f
        .app
        .dispatch_api_with_context("secrets.create", &f.params, Some(&caller));
    assert_eq!(result.err().unwrap().message(), "unauthorized");
    assert_no_admission(&f);
}

fn assert_project_stage_hint(hint: &Value, project: &str, secret_id: &Value) {
    assert_eq!(hint["type"], "secrets.changed");
    assert_eq!(hint["project_id"], project);
    assert_eq!(hint["revision"], 1);
    assert_eq!(hint["secret_ids"], json!([secret_id]));
    for field in [
        "name",
        "creator",
        "grant",
        "sealed_payload",
        "request_id",
        "task_id",
    ] {
        assert!(hint.get(field).is_none(), "{field}");
    }
}

#[test]
fn task_stage_user_upload_publishes_project_hint_only_after_atomic_metadata_and_audit() {
    use crate::carrier::SessionSender;
    use crate::changes::{ChangeBus, Kind, Scope, SubscriptionSpec};

    let mut f = sealed_fixture();
    f.params = task_params(&f, "new_body", None);
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    f.app.changes = ChangeBus::new(std::time::Duration::ZERO);
    let (browser, mut updates, key) = SessionSender::observable("task-stage-project");
    let (other, mut sibling_updates, _) = SessionSender::observable("task-stage-other");
    for (sender, scope) in [(&browser, project.as_str()), (&other, "unrelated-project")] {
        f.app.changes.subscribe(
            sender,
            SubscriptionSpec {
                id: "task-stage".into(),
                scope: Scope::Entity(scope.into()),
                kinds: [Kind::SecretsChanged].into_iter().collect(),
                mode: Default::default(),
                priority: Default::default(),
            },
        );
    }

    let db = database(&f);
    db.execute_batch(
        "CREATE TRIGGER fail_task_stage_audit BEFORE INSERT ON secret_audit
        WHEN NEW.stage_kind='task' BEGIN SELECT RAISE(ABORT,'test stage audit failure'); END;",
    )
    .unwrap();
    assert_eq!(create(&mut f).err().unwrap().message(), "secret_database");
    assert_no_stage_rows(&f);
    assert_eq!(blob_count(&f), 1);
    assert_eq!(f.app.changes.flush(), 0);
    assert_eq!(f.app.secret_service().unwrap().sweep().unwrap().deleted, 1);

    db.execute_batch("DROP TRIGGER fail_task_stage_audit")
        .unwrap();
    let accepted = create(&mut f).unwrap();
    assert_eq!(f.app.changes.flush(), 1);
    let hint = SessionSender::decrypt_push(&key, &updates.try_recv().unwrap());
    assert_project_stage_hint(&hint, &project, &accepted["secret_id"]);
    assert!(sibling_updates.try_recv().is_err());
    assert_eq!(create(&mut f).unwrap(), accepted);
    assert_eq!(f.app.changes.flush(), 0);
}

#[test]
fn task_secret_guard_typed_handlers_require_device_opening_and_refuse_secret_writes() {
    let mut f = fixture();
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    let task = file_task(&mut f, &project);
    let ended = CallContext::detached("ended");
    ended.opening_ended();
    let live = CallContext::detached("live");
    for (method, params) in [
        (
            "tasks.create",
            json!({"project_id":project,"title":"Protected","secret_ids":[]}),
        ),
        (
            "tasks.update",
            json!({"task_id":task,"body":"Protected","secret_ids":[]}),
        ),
        (
            "tasks.comment",
            json!({"task_id":task,"body":"Protected","secret_ids":[]}),
        ),
    ] {
        for (caller, code) in [
            (None, "unavailable"),
            (Some(&ended), "unavailable"),
            (Some(&live), "unsupported_feature"),
        ] {
            let reply = f.app.dispatch_api_with_context(method, &params, caller);
            let expected = if matches!(method, "tasks.create" | "tasks.comment")
                && code == "unsupported_feature"
            {
                "invalid_params"
            } else {
                code
            };
            assert_eq!(reply.err().unwrap().code(), expected, "{method}");
        }
    }
    let db = database(&f);
    let counts: (i64, i64, i64) = db
        .query_row(
            "SELECT (SELECT count(*) FROM tracker_tasks), (SELECT count(*) FROM tracker_comments),
                (SELECT count(*) FROM task_secret_receipts)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(counts, (1, 0, 0));
}

mod task_secret_create;

#[test]
fn task_secret_guard_refuses_each_lone_write_marker_on_typed_handlers() {
    let mut f = fixture();
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    let task = file_task(&mut f, &project);
    let live = CallContext::detached("live");
    for (method, ordinary, expected) in [
        (
            "tasks.create",
            json!({"project_id":project,"title":"Protected"}),
            "invalid_params",
        ),
        (
            "tasks.update",
            json!({"task_id":task,"body":"Protected"}),
            "unsupported_feature",
        ),
        (
            "tasks.comment",
            json!({"task_id":task,"body":"Protected"}),
            "invalid_params",
        ),
    ] {
        for (field, value) in [
            ("secret_ids", json!([])),
            ("draft_id", json!(DRAFT)),
            (
                "operation_id",
                json!("33333333-3333-4333-8333-333333333333"),
            ),
        ] {
            assert_lone_typed_marker(&mut f, &live, method, &ordinary, field, value, expected);
        }
    }
    assert_lone_typed_marker(
        &mut f,
        &live,
        "tasks.update",
        &json!({"task_id":task,"body":"Protected"}),
        "expected_secret_ids",
        json!([]),
        "unsupported_feature",
    );
}

fn assert_lone_typed_marker(
    f: &mut Fixture,
    caller: &CallContext,
    method: &str,
    ordinary: &Value,
    field: &str,
    value: Value,
    expected: &str,
) {
    let mut params = ordinary.clone();
    params[field] = value;
    let reply = f
        .app
        .dispatch_api_with_context(method, &params, Some(caller));
    assert_eq!(reply.unwrap_err().code(), expected, "{method} {field}");
}

#[test]
fn task_metadata_recovers_lost_browser_upload_by_exact_stage_and_request() {
    use crate::api::v1::secrets::ListParams;
    let mut f = sealed_fixture();
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    let task = file_task(&mut f, &project);
    f.params = task_params(&f, "body", Some(&task));
    let expected = create(&mut f).unwrap();
    f.app = f
        .app
        .with_secret_vault(f.root.path(), "synthetic-device")
        .unwrap();
    let store = f.app.store.as_ref().unwrap().writer();
    let mut query = json!({
        "scope":{"project_id":f.params["grant"]["project_id"],"task_attachments":true,
                 "task_stage":f.params["scope"]},
        "request_ids":[f.params["request_id"]]
    });
    let list = |query: &Value, creator| {
        let query: ListParams = serde_json::from_value(query.clone()).unwrap();
        serde_json::to_value(
            store
                .secret_metadata_page("synthetic-device", creator, &query)
                .unwrap(),
        )
        .unwrap()
    };
    assert_eq!(list(&query, "device_user")["secrets"], json!([expected]));
    assert_eq!(list(&query, "other-creator")["secrets"], json!([]));
    for (field, value) in [
        ("draft_id", json!(uuid::Uuid::new_v4().to_string())),
        ("target", json!("comment")),
        ("task_id", json!("task-00000000000000000000000001")),
    ] {
        let mut changed = query.clone();
        changed["scope"]["task_stage"][field] = value;
        assert_eq!(list(&changed, "device_user")["secrets"], json!([]));
    }
    query["scope"].as_object_mut().unwrap().remove("task_stage");
    let no_stage: ListParams = serde_json::from_value(query).unwrap();
    assert!(matches!(
        store.secret_metadata_page("synthetic-device", "device_user", &no_stage),
        Err(SecretError::Invalid)
    ));
    assert_eq!(blob_count(&f), 1);
}

#[test]
fn task_metadata_revoke_commits_receipt_and_audit_before_unlink_and_hint() {
    use crate::carrier::SessionSender;
    use crate::changes::{ChangeBus, Kind, Scope, SubscriptionSpec};

    let mut f = sealed_fixture();
    f.params = task_params(&f, "new_body", None);
    let accepted = create(&mut f).unwrap();
    let project = &f.params["scope"]["project_id"];
    let id = &accepted["secret_id"];
    f.app.changes = ChangeBus::new(std::time::Duration::ZERO);
    let (browser, mut updates, key) = SessionSender::observable("task-revoke-project");
    f.app.changes.subscribe(
        &browser,
        SubscriptionSpec {
            id: "task-revoke".into(),
            scope: Scope::Entity(project.as_str().unwrap().into()),
            kinds: [Kind::SecretsChanged].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    let caller = CallContext::detached("live");
    let params = json!({
        "scope":{"project_id":project,"task_attachments":true},
        "secret_id":id,
        "operation_id":uuid::Uuid::new_v4().to_string(),
    });
    let db = database(&f);
    db.execute_batch(
        "CREATE TRIGGER fail_task_revoke_receipt BEFORE INSERT ON secret_revocations
         BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END;",
    )
    .unwrap();
    let failed = f
        .app
        .dispatch_api_with_context("secrets.revoke", &params, Some(&caller));
    assert_eq!(failed.unwrap_err().message(), "secret_database");
    assert_eq!(blob_count(&f), 1);
    assert_eq!(f.app.changes.flush(), 0);
    let facts: i64 = db
        .query_row("SELECT count(*) FROM secret_audit", [], |row| row.get(0))
        .unwrap();
    assert_eq!(facts, 1);

    db.execute_batch("DROP TRIGGER fail_task_revoke_receipt")
        .unwrap();
    let result = f
        .app
        .dispatch_api_with_context("secrets.revoke", &params, Some(&caller))
        .unwrap();
    assert_eq!(result["status"], "revoked");
    assert_eq!(blob_count(&f), 0);
    assert_eq!(f.app.changes.flush(), 1);
    let hint = SessionSender::decrypt_push(&key, &updates.try_recv().unwrap());
    assert_project_revoke_hint(&hint, project, id, &result["revision"]);
    assert_eq!(
        f.app
            .dispatch_api_with_context("secrets.revoke", &params, Some(&caller))
            .unwrap(),
        result
    );
    assert_eq!(f.app.changes.flush(), 0);
}

fn assert_project_revoke_hint(hint: &Value, project: &Value, id: &Value, revision: &Value) {
    assert_eq!(hint["type"], "secrets.changed");
    assert_eq!(hint["scope"], "project");
    assert_eq!(&hint["project_id"], project);
    assert_eq!(&hint["revision"], revision);
    assert_eq!(hint["secret_ids"], json!([id]));
    assert!(hint.get("task_attachments").is_none());
}

mod task_secret_comment;
