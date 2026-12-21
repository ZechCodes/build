use super::*;
use crate::app::AppMutex;
use crate::changes::ChangeBus;
use crate::carrier::OutboundEnvelope;
use tokio::sync::mpsc::UnboundedReceiver;

/// How long the drain waits for the secrets push. Generous on purpose: the
/// test asserts that the push arrives, never how fast, so the deadline only
/// has to outlast a loaded machine.
const SECRETS_PUSH_PATIENCE: std::time::Duration = std::time::Duration::from_secs(10);

/// The pushes a session has received once the secrets change reached it.
///
/// One flush is not enough: the realtime window can still hold the change,
/// or the background flusher can have taken it and still be gathering facts.
/// Either way the flusher sends it later, so wait for it, bounded.
pub(super) async fn pushes_through_secrets(
    changes: &ChangeBus,
    pushes: &mut UnboundedReceiver<OutboundEnvelope>,
    key: &str,
) -> Vec<Value> {
    changes.flush();
    let deadline = tokio::time::Instant::now() + SECRETS_PUSH_PATIENCE;
    let mut delivered = Vec::new();
    while !delivered.iter().any(carries_secrets) {
        let frame = tokio::time::timeout_at(deadline, pushes.recv())
            .await
            .expect("a secrets push arrives within the deadline")
            .expect("the session channel is open");
        delivered.push(SessionSender::decrypt_push(key, &frame));
    }
    while let Ok(frame) = pushes.try_recv() {
        delivered.push(SessionSender::decrypt_push(key, &frame));
    }
    delivered
}

fn carries_secrets(push: &Value) -> bool {
    push["type"] == "secrets.changed"
        || push["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["kind"] == "secrets"))
}

pub(super) async fn scoped_reads(
    repo: &Path,
    agent: &str,
    state: &Arc<AppMutex>,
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
    let timeline_comment = detail["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["type"] == "comment" && entry["id"] == comment)
        .unwrap();
    commit_task_files(repo, [body, timeline_comment]);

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

pub(super) fn revoke(state: &Arc<AppMutex>, project: &str, id: &str) {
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
    state: &Arc<AppMutex>,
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

fn commit_task_files(repo: &Path, records: [&Value; 2]) {
    // Commit the copies that came back from task storage after MCP intake.
    for (record, (name, _)) in records.into_iter().zip([TASK_FILE, COMMENT_FILE]) {
        let attachment = &record["attachments"][0];
        assert_eq!(attachment["name"], name);
        let stored = attachment["path"].as_str().unwrap();
        std::fs::copy(stored, repo.join(name)).unwrap();
    }
    git(repo, &["add", "--", TASK_FILE.0, COMMENT_FILE.0]);
    git(
        repo,
        &["commit", "--quiet", "-m", "Archive filed task attachments"],
    );
}

fn git_contains_marker(repo: &Path) -> bool {
    scan(&git(repo, &["cat-file", "--batch-all-objects", "--batch"]))
}

fn check_git_negative_control(repo: &Path) {
    let path = repo.join(COMMENT_FILE.0);
    std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(MARKER)
        .unwrap();
    git(repo, &["add", "--", COMMENT_FILE.0]);
    // The marker is found in the staged blob with the working copy removed.
    std::fs::remove_file(&path).unwrap();
    assert!(
        git_contains_marker(repo),
        "Git sweep missed a synthetic marker in the project repo"
    );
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
    assert!(pushes.iter().any(carries_secrets));
    assert_clean(&serde_json::to_vec(pushes).unwrap());

    assert!(
        !git_contains_marker(repo),
        "synthetic stage marker reached project Git objects"
    );
    for (name, contents) in [TASK_FILE, COMMENT_FILE] {
        let blob = git(repo, &["show", &format!("HEAD:{name}")]);
        assert!(
            blob == contents.as_bytes(),
            "filed attachment changed in Git"
        );
    }
    check_git_negative_control(repo);
    let negative = tempfile::tempdir().unwrap();
    reversible_database_control(negative.path());
    let contaminated = json!({"payload": std::str::from_utf8(RETRY).unwrap()});
    assert!(scan(contaminated.to_string().as_bytes()));
}
