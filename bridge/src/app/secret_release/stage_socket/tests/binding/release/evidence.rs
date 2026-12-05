use super::*;

pub(super) async fn scoped_reads(
    agent: &str,
    state: &Arc<Mutex<AppState>>,
    task: &str,
    comment: &str,
    ids: &[String; 3],
) {
    let root = tempfile::tempdir().unwrap();
    let detail = invoke(
        root.path(),
        agent,
        state,
        "get_task",
        &json!({"task_id":task}),
    )
    .await;
    let body = &detail["task"];
    assert_eq!(body["body"], "Original task body");
    assert_eq!(body["secrets"][0]["secret_id"], ids[0]);
    assert_eq!(body["secrets"][1]["secret_id"], ids[1]);
    let reply = invoke(
        root.path(),
        agent,
        state,
        "read_comment",
        &json!({"comment_id":comment}),
    )
    .await;
    assert_eq!(reply["secrets"][0]["secret_id"], ids[2]);

    let (reads, pool) = {
        let app = state.lock().unwrap();
        (
            app.read_service(),
            app.attached_store_for_test().unwrap().read_pool(),
        )
    };
    let frame = crate::transport::Frame {
        session_id: "fixture".into(),
        message_id: "release-sync".into(),
        frame_type: "data".into(),
        sender: "client".into(),
        created_at: "2026-12-05T00:00:00Z".into(),
        payload: json!({"method":"sync.snapshot","id":"release-sync",
            "params":{"scope":{"kind":"task","task_id":task}}}),
    };
    let connection = pool.acquire_sync_connection().await;
    let snapshot = reads.call(frame, Some(connection));
    assert_eq!(snapshot["result"]["status"], "ok");
    let wire = snapshot.to_string();
    assert_clean(wire.as_bytes());
    assert!(wire.contains(task));
    assert!(wire.contains(comment));
    assert!(ids.iter().all(|id| !wire.contains(id)));
}

pub(super) fn revoke(state: &Arc<Mutex<AppState>>, project: &str, id: &str) {
    let reply = state
        .lock()
        .unwrap()
        .dispatch_api_with_context(
            "secrets.revoke",
            &json!({"scope":{"project_id":project,"task_attachments":true},
            "secret_id":id,"operation_id":new_uuid()}),
            Some(&CallContext::detached("qualified-device-user")),
        )
        .unwrap();
    assert_clean(reply.to_string().as_bytes());
    assert_eq!(reply["status"], "revoked");
}

pub(super) fn notice(
    state: &Arc<Mutex<AppState>>,
    owner: &str,
    worker: &str,
    comment: &str,
    secret: &str,
) {
    let app = state.lock().unwrap();
    let thread = app.agent_conversation(owner, Some(worker)).unwrap();
    let notice = thread
        .items
        .iter()
        .map(|item| serde_json::to_value(item).unwrap())
        .find(|item| item["data"]["task_notice"]["comment_id"] == comment)
        .expect("project worker gets the ordinary comment notice");
    let wire = notice.to_string();
    assert_clean(wire.as_bytes());
    assert!(!wire.contains(secret));
}

pub(super) fn git(repo: &Path, args: &[&str]) -> Vec<u8> {
    let output = crate::git_fixture::git_command(repo, args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "isolated git fixture command failed"
    );
    output.stdout
}

fn git_objects(repo: &Path) -> Vec<u8> {
    git(repo, &["cat-file", "--batch-all-objects", "--batch"])
}

fn reversible_git_control(root: &Path) {
    let negative = crate::git_fixture::init_repo_named(root, "negative-git");
    assert_clean(&git_objects(&negative));
    let path = negative.join("qualification-control");
    std::fs::write(&path, MARKER).unwrap();
    git(&negative, &["hash-object", "-w", "qualification-control"]);
    std::fs::remove_file(&path).unwrap();
    assert!(scan(&git_objects(&negative)));
    std::fs::remove_dir_all(negative).unwrap();
}

fn reversible_database_control(root: &Path) {
    let path = root.join("negative.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.pragma_update(None, "journal_mode", "WAL").unwrap();
    db.execute("CREATE TABLE probe (payload BLOB)", []).unwrap();
    let wal_path = root.join("negative.db-wal");
    assert_clean(&std::fs::read(&wal_path).unwrap());
    db.execute("INSERT INTO probe VALUES (?1)", [MARKER])
        .unwrap();
    assert!(scan(&std::fs::read(wal_path).unwrap()));
    db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
    assert!(scan(&std::fs::read(path).unwrap()));
}

pub(super) fn sweep(store: &Store, repo: &Path, pushes: &[Value]) {
    for marker in [MARKER, RETRY] {
        assert_no_marker(store, marker);
    }
    assert_eq!(counts(store)[..4], [1, 1, 3, 3]);
    assert!(pushes.iter().any(|push| push["type"] == "secrets.changed"
        || push["items"]
            .as_array()
            .is_some_and(|items| { items.iter().any(|item| item["kind"] == "secrets") })));
    assert_clean(&serde_json::to_vec(pushes).unwrap());

    assert_clean(&git_objects(repo));
    let negative = tempfile::tempdir().unwrap();
    reversible_git_control(negative.path());
    reversible_database_control(negative.path());
    let contaminated = json!({"payload": std::str::from_utf8(RETRY).unwrap()});
    assert!(scan(contaminated.to_string().as_bytes()));
}
