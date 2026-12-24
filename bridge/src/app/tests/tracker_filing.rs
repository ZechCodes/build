use super::tracker::tracked;
use super::*;
use crate::api::ApiError;
use crate::execution::CallContext;
use crate::store::Store;

const DEVICE: &str = "filing-device";

fn caller(opening: &str) -> CallContext {
    CallContext::detached(opening).with_verified_relay_device(Some(DEVICE.into()))
}

fn file(app: &mut AppState, context: &CallContext, params: &Value) -> Result<Value, ApiError> {
    app.route("tasks.file", params, Some(context))
        .map(|reply| match reply.into_work() {
            Err(value) => value,
            Ok(_) => panic!("filing returned deferred work"),
        })
}

fn request(project: &str) -> Value {
    json!({
        "project_id": project,
        "operation_id": uuid::Uuid::new_v4().to_string(),
        "title": "  Check the board  ",
        "body": "  Write down the result.  ",
    })
}

fn lookup(params: &Value) -> Value {
    json!({
        "project_id": params["project_id"],
        "operation_id": params["operation_id"],
        "receipt_only": true,
    })
}

fn row_count(app: &AppState, table: &str) -> i64 {
    app.store
        .as_ref()
        .unwrap()
        .writer_for_test()
        .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
}

#[test]
fn lost_reply_and_restart_return_the_original_voice_filing() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let params = request(&project);
    let query = lookup(&params);
    let first = caller("old-opening");
    let absent = file(&mut app, &first, &query).unwrap();
    assert_eq!(absent["task"], Value::Null);
    assert!(absent["receipt_incarnation"].is_string());

    // Commit the original call and drop the reply with its opening.
    drop(file(&mut app, &first, &params).unwrap());
    first.opening_ended();
    app.store = None;
    app.store = Some(Store::new(root.path().join("store")).unwrap());

    let retry = caller("new-opening");
    let recovered = file(&mut app, &retry, &query).unwrap();
    let mut same = params.clone();
    same["title"] = json!("Check the board");
    same["body"] = json!("Write down the result.");
    assert_eq!(file(&mut app, &retry, &same).unwrap(), recovered);
    assert_eq!(
        recovered["receipt_incarnation"],
        absent["receipt_incarnation"]
    );
    assert_eq!(recovered["task"]["number"], 1);

    let id = recovered["task"]["id"].as_str().unwrap();
    let detail = app.handle(req("tasks.get", json!({"task_id":id})));
    assert_eq!(detail["result"]["task"]["status"], "backlog", "{detail}");
    assert_eq!(detail["result"]["task"]["assignee"], Value::Null);
    assert_eq!(detail["result"]["task"]["body"], "Write down the result.");
    assert_eq!(
        detail["result"]["timeline"][0]["payload"]["source"],
        "voice"
    );
    assert_eq!(row_count(&app, "tracker_tasks"), 1);
    assert_eq!(row_count(&app, "tracker_events"), 1);
    assert_eq!(row_count(&app, "tracker_delivery_intents"), 0);
}

#[test]
fn restart_after_receipt_insert_failure_leaves_no_task_or_receipt() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let params = request(&project);
    app.store
        .as_ref()
        .unwrap()
        .writer_for_test()
        .execute_batch(
            "CREATE TEMP TRIGGER fail_filing_receipt BEFORE INSERT ON task_filing_receipts
             BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END;",
        )
        .unwrap();

    assert!(file(&mut app, &caller("interrupted"), &params).is_err());
    app.store = None;
    app.store = Some(Store::new(root.path().join("store")).unwrap());
    let retry = caller("after-rollback");
    assert_eq!(
        file(&mut app, &retry, &lookup(&params)).unwrap()["task"],
        Value::Null
    );
    assert_eq!(row_count(&app, "tracker_tasks"), 0);
    assert_eq!(row_count(&app, "tracker_events"), 0);

    let recovered = file(&mut app, &retry, &params).unwrap();
    assert_eq!(recovered["task"]["number"], 1);
    assert_eq!(row_count(&app, "task_filing_receipts"), 1);
}

#[test]
fn simultaneous_filings_return_one_receipt_and_refuse_changed_fields() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(root.path());
    let app = std::sync::Mutex::new(app);
    let params = request(&project);
    let gate = std::sync::Barrier::new(2);
    let submit = |opening| {
        gate.wait();
        file(&mut app.lock().unwrap(), &caller(opening), &params).unwrap()
    };
    let (first, second) = std::thread::scope(|scope| {
        let one = scope.spawn(|| submit("one"));
        let other = submit("two");
        (one.join().unwrap(), other)
    });
    assert_eq!(first, second);

    let mut app = app.into_inner().unwrap();
    for (key, value) in [("title", "Different title"), ("body", "Different body")] {
        let mut changed = params.clone();
        changed[key] = json!(value);
        let error = file(&mut app, &caller("changed"), &changed).unwrap_err();
        assert_eq!(error.code(), "conflict");
    }
    assert_eq!(row_count(&app, "tracker_tasks"), 1);
    assert_eq!(row_count(&app, "tracker_events"), 1);
    assert_eq!(row_count(&app, "task_filing_receipts"), 1);
}

#[test]
fn receipts_require_live_verified_scope_and_can_fence_a_store_restore() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let params = request(&project);
    let query = lookup(&params);
    let verified = caller("verified");
    let unverified = CallContext::detached("no-device-identity");
    assert_eq!(
        file(&mut app, &unverified, &params).unwrap_err().message(),
        "unauthorized"
    );
    assert_eq!(
        file(&mut app, &unverified, &query).unwrap_err().message(),
        "unauthorized"
    );
    let saved = file(&mut app, &verified, &params).unwrap();
    let other = CallContext::detached("other-device")
        .with_verified_relay_device(Some("other-device".into()));
    assert_eq!(file(&mut app, &other, &query).unwrap()["task"], Value::Null);

    let (_second, repo) = init_repo();
    let another = super::project_agent::added_project(&mut app, &repo);
    let mut moved = params.clone();
    moved["project_id"] = json!(another);
    assert_eq!(
        file(&mut app, &verified, &moved).unwrap_err().code(),
        "conflict"
    );

    let mut assigned = request(&project);
    assigned["assignee"] = json!({"kind":"user"});
    assert_eq!(
        file(&mut app, &verified, &assigned).unwrap_err().code(),
        "invalid_params"
    );
    verified.opening_ended();
    assert_eq!(
        file(&mut app, &verified, &query).unwrap_err().message(),
        "unauthorized"
    );

    app.store = None;
    app.store = Some(Store::new_after_restore(root.path().join("store")).unwrap());
    let mut fenced = query.clone();
    fenced["receipt_incarnation"] = saved["receipt_incarnation"].clone();
    let retry = caller("after-restore");
    assert_eq!(
        file(&mut app, &retry, &fenced).unwrap_err().code(),
        "conflict"
    );
    let restored = file(&mut app, &retry, &query).unwrap();
    assert_eq!(restored["task"], saved["task"]);
    assert_ne!(
        restored["receipt_incarnation"],
        saved["receipt_incarnation"]
    );
    assert_eq!(row_count(&app, "tracker_tasks"), 1);
}
