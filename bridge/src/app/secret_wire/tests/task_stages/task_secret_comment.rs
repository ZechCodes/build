use super::*;

fn draft(f: &mut Fixture) -> Value {
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    let task = file_task(f, &project);
    f.params = task_params(f, "comment", Some(&task));
    let staged = create(f).unwrap();
    json!({
        "task_id": task, "body": "  ", "secret_ids": [staged["secret_id"]],
        "draft_id": DRAFT, "operation_id": uuid::Uuid::new_v4().to_string(),
    })
}

fn submit(f: &mut Fixture, params: &Value) -> Result<Value, ApiError> {
    f.app.dispatch_api_with_context(
        "tasks.comment",
        params,
        Some(&CallContext::detached("synthetic-comment")),
    )
}

fn counts(f: &Fixture) -> [i64; 5] {
    let db = database(f);
    [
        "tracker_comments",
        "tracker_events",
        "secret_task_bindings",
        "task_secret_receipts",
        "secret_audit",
    ]
    .map(|source| {
        db.query_row(&format!("SELECT count(*) FROM {source}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    })
}

#[test]
fn task_secret_comment_commits_blank_body_and_replays_original_expiry() {
    let mut f = sealed_fixture();
    let params = draft(&mut f);
    let before = counts(&f);
    let accepted = submit(&mut f, &params).unwrap();
    let comment = &accepted["comment"];
    assert_eq!(comment["body"], "");
    assert_eq!(comment["secrets"][0]["secret_id"], params["secret_ids"][0]);
    let bound: (String, i64, String, String, i64) = database(&f)
        .query_row(
            "SELECT b.comment_id,r.expires_at-r.attached_at,a.actor_kind,a.actor_id,r.expires_at
             FROM secret_task_bindings b JOIN secret_records r ON r.id=b.secret_id
             JOIN secret_audit a ON a.secret_id=b.secret_id AND a.task_id=b.task_id
               AND a.comment_id=b.comment_id WHERE a.outcome='attached'",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(bound.0, comment["id"]);
    assert_eq!(
        (bound.1, bound.2.as_str(), bound.3.as_str()),
        (60, "device_user", "device_user")
    );
    let after = counts(&f);
    assert_eq!(
        [
            after[0] - before[0],
            after[2],
            after[3],
            after[4] - before[4]
        ],
        [1; 4]
    );
    f.app.secret_service.take();
    f.app.store.take();
    f.app = f
        .app
        .with_task_store(f.root.path().join("tasks"))
        .unwrap()
        .with_secret_vault(f.root.path(), "synthetic-device")
        .unwrap();
    assert_eq!(submit(&mut f, &params).unwrap()["comment"], *comment);
    let expires_at: i64 = database(&f)
        .query_row(
            "SELECT expires_at FROM secret_records WHERE id=?1",
            [params["secret_ids"][0].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(expires_at, bound.4);
    let mut changed = params.clone();
    changed["body"] = json!("Changed after losing the reply");
    assert_eq!(submit(&mut f, &changed).unwrap_err().code(), "conflict");
    assert_eq!(counts(&f), after);
}

#[test]
fn task_secret_comment_refuses_unauthenticated_or_partial_mutations() {
    let mut f = sealed_fixture();
    let mut params = draft(&mut f);
    params["body"] = json!("Would otherwise post");
    let before = counts(&f);
    let ended = CallContext::detached("ended");
    ended.opening_ended();
    for caller in [None, Some(&ended)] {
        assert_eq!(
            f.app
                .dispatch_api_with_context("tasks.comment", &params, caller)
                .unwrap_err()
                .message(),
            "unauthorized",
        );
    }
    let mut raw = params.clone();
    raw["sealed_payload"] = json!("synthetic-upload");
    assert_eq!(submit(&mut f, &raw).unwrap_err().code(), "invalid_params");
    assert_eq!(f.app.tasks_comment(&params).unwrap_err(), "unauthorized");
    params["secret_ids"] = json!([]);
    assert_eq!(
        submit(&mut f, &params).unwrap_err().code(),
        "invalid_params"
    );
    assert_eq!(counts(&f), before);
}

#[test]
fn task_secret_comment_preserves_files_and_reply_ownership() {
    let mut f = sealed_fixture();
    let mut params = draft(&mut f);
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    let other = file_task(&mut f, &project);
    let comment_on = |f: &mut Fixture, task: &Value| {
        f.app
            .dispatch_api(
                "tasks.comment",
                &json!({"task_id":task,"body":"Reply here"}),
            )
            .unwrap()["comment"]["id"]
            .clone()
    };
    params["reply_to"] = comment_on(&mut f, &json!(other));
    let before = counts(&f);
    assert!(submit(&mut f, &params)
        .unwrap_err()
        .message()
        .contains("another task"));
    assert_eq!(counts(&f), before);

    params["reply_to"] = comment_on(&mut f, &params["task_id"]);
    let file = f
        .app
        .dispatch_api(
            "tasks.attach",
            &json!({"project_id":project,"filename":"brief.txt","content_b64":"YnJpZWY="}),
        )
        .unwrap();
    params["attachments"] = json!([{"path":file["path"]}]);
    let accepted = submit(&mut f, &params).unwrap();
    assert_eq!(accepted["comment"]["reply_to"], params["reply_to"]);
    assert_eq!(accepted["comment"]["attachments"][0]["path"], file["path"]);
}

fn review_anchor(f: &Fixture, task: &str) -> Value {
    let repo = crate::git_fixture::init_repo_named(f.root.path(), "comment-anchor-repo");
    let git = git2::Repository::open(&repo).unwrap();
    let base = git.head().unwrap().peel_to_commit().unwrap();
    let tree = base.tree().unwrap();
    let author = git2::Signature::now("Synthetic fixture", "fixture@example.invalid").unwrap();
    let head = git
        .commit(
            Some("HEAD"),
            &author,
            &author,
            "Anchor comment",
            &tree,
            &[&base],
        )
        .unwrap();
    let snapshot = serde_json::from_value(json!({
        "id":"comment-snapshot", "number":0, "created_at":crate::store::now_rfc3339(),
        "author":{"kind":"user"}, "directories":[{
            "id":"comment-directory", "source_id":"source", "name":"repo", "path":repo,
            "source_path":repo, "is_git":true, "status":"git", "common_git_dir":git.commondir(),
            "base":{"kind":"configured","name":"main","oid":base.id().to_string()},
            "head":head.to_string()
        }]
    }))
    .unwrap();
    f.app
        .tracker_store()
        .unwrap()
        .save_review_snapshot(task, "comment-workspace", 0, snapshot)
        .unwrap();
    json!({"snapshot_id":"comment-snapshot","directory_id":"comment-directory",
        "path":"README.md","side":"new","line":1,"commit":head.to_string()})
}

fn defer(f: &mut Fixture, params: &Value, caller: &CallContext) -> crate::app::DeferredGit {
    let reply = f.app.route("tasks.comment", params, Some(caller)).unwrap();
    let Ok(crate::app::DeferredWork::Git(work)) = reply.into_work() else {
        panic!("commit anchor should defer")
    };
    *work
}

#[test]
fn task_secret_comment_deferred_commit_replays_even_after_anchor_removal() {
    let mut f = sealed_fixture();
    let mut params = draft(&mut f);
    params["anchor"] = review_anchor(&f, params["task_id"].as_str().unwrap());
    let caller = CallContext::detached("comment-retry");
    let duplicate = defer(&mut f, &params, &caller);
    let validated = duplicate.run().unwrap();

    let accepted = submit(&mut f, &params).unwrap();
    assert_eq!(accepted["comment"]["anchor"], params["anchor"]);
    let before = counts(&f);
    remove_anchor(&f);

    let settled = duplicate
        .call
        .settle(&mut f.app, validated)
        .unwrap()
        .expect_answered("task.comment");
    assert_eq!(settled["comment"], accepted["comment"]);
    assert_eq!(
        submit(&mut f, &params).unwrap()["comment"],
        accepted["comment"]
    );
    assert_eq!(counts(&f), before);
}

fn remove_anchor(f: &Fixture) {
    database(f)
        .execute(
            "DELETE FROM review_snapshots WHERE id='comment-snapshot'",
            [],
        )
        .unwrap();
}

#[test]
fn task_secret_comment_deferred_settlement_refuses_stale_anchor_or_creator() {
    for stale in ["anchor", "opening", "stage creator"] {
        let mut f = sealed_fixture();
        let mut params = draft(&mut f);
        params["anchor"] = review_anchor(&f, params["task_id"].as_str().unwrap());
        if stale == "stage creator" {
            params["secret_ids"][0] = stage_for_another_user(&f, &params["secret_ids"][0]);
        }
        let caller = CallContext::detached("deferring-comment");
        let work = defer(&mut f, &params, &caller);
        let result = work.run().unwrap();
        let before = counts(&f);
        let expected = match stale {
            "anchor" => {
                remove_anchor(&f);
                "unknown snapshot_id"
            }
            "opening" => {
                caller.opening_ended();
                "unauthorized"
            }
            _ => "secret_unavailable",
        };
        let error = work.call.settle(&mut f.app, result).unwrap_err();
        assert!(error.contains(expected), "{stale}: {error}");
        assert_eq!(counts(&f), before, "{stale}");
    }
}

fn stage_for_another_user(f: &Fixture, original: &Value) -> Value {
    use crate::store::secrets::{stage_task_secret_in, TaskSecretCreator};

    let mut staged = f
        .app
        .tracker_store()
        .unwrap()
        .writer()
        .task_secret_record(original.as_str().unwrap())
        .unwrap()
        .unwrap();
    let id = format!("sec_{}", uuid::Uuid::new_v4());
    staged.record.context.id = id.clone();
    staged.record.context.creator = "another-user".into();
    staged.creator = TaskSecretCreator::DeviceUser {
        id: "another-user".into(),
    };
    staged.record.upload_request_id = uuid::Uuid::new_v4().to_string();
    let mut db = database(f);
    db.pragma_update(None, "synchronous", "FULL").unwrap();
    let tx = db.transaction().unwrap();
    stage_task_secret_in(&tx, &staged).unwrap();
    tx.commit().unwrap();
    json!(id)
}

#[test]
fn task_secret_comment_rejects_blank_rejecting_opinion() {
    let mut f = sealed_fixture();
    let mut params = draft(&mut f);
    review_anchor(&f, params["task_id"].as_str().unwrap());
    let metadata = json!({
        "status":"open","creator":{"kind":"user"},
        "originating_workspace_id":"comment-workspace",
        "latest_published_snapshot_id":"comment-snapshot","directories":[]
    });
    database(&f)
        .execute(
            "UPDATE reviews SET record=json_set(record,'$.mode','pull_request',
             '$.pull_request',json(?2)) WHERE task_id=?1",
            (params["task_id"].as_str().unwrap(), metadata.to_string()),
        )
        .unwrap();
    params["opinion"] = json!({"snapshot_id":"comment-snapshot","verdict":"reject"});
    let before = counts(&f);
    let err = submit(&mut f, &params).unwrap_err();
    assert!(
        err.message().contains("reject requires a nonempty reason"),
        "{err:?}"
    );
    assert_eq!(counts(&f), before);
}

/// Fails each insert the comment makes in turn; none may leave anything behind.
fn refuse_when_any_insert_fails(f: &mut Fixture, params: &Value) {
    let before = counts(f);
    let db = database(f);
    for (table, condition) in [
        ("tracker_comments", "1"),
        ("secret_task_bindings", "1"),
        ("secret_audit", "NEW.outcome='attached'"),
        ("task_secret_receipts", "1"),
    ] {
        db.execute_batch(&format!(
            "CREATE TRIGGER fail_comment BEFORE INSERT ON {table} WHEN {condition}
             BEGIN SELECT RAISE(ABORT,'injected comment failure'); END;"
        ))
        .unwrap();
        assert!(submit(f, params).is_err(), "{table}");
        assert_eq!(counts(f), before, "{table}");
        assert_eq!(f.app.changes.flush(), 0, "{table}");
        db.execute_batch("DROP TRIGGER fail_comment").unwrap();
    }
}

#[test]
fn task_secret_comment_audit_or_receipt_failure_rolls_back_everything() {
    use crate::carrier::SessionSender;
    use crate::changes::{ChangeBus, Kind, Scope, SubscriptionSpec};

    let mut f = sealed_fixture();
    let params = draft(&mut f);
    f.app
        .dispatch_api("tasks.unwatch", &json!({"task_id":params["task_id"]}))
        .unwrap();
    let project = f.params["grant"]["project_id"].as_str().unwrap().to_owned();
    f.app.changes = ChangeBus::new(std::time::Duration::ZERO);
    let (browser, mut hints, key) = SessionSender::observable("task-comment-project");
    f.app.changes.subscribe(
        &browser,
        SubscriptionSpec {
            id: "task-comment".into(),
            scope: Scope::Entity(project.clone()),
            kinds: [Kind::SecretsChanged].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );

    let before = counts(&f);
    refuse_when_any_insert_fails(&mut f, &params);

    let accepted = submit(&mut f, &params).unwrap();
    assert_ne!(
        accepted["task"]["watched"], true,
        "a comment follows nothing"
    );
    assert_eq!(counts(&f)[0], before[0] + 1);
    assert_eq!(counts(&f)[1], before[1], "nor is a follow recorded");
    assert_eq!(f.app.changes.flush(), 1);
    let hint = SessionSender::decrypt_push(&key, &hints.try_recv().unwrap());
    assert_eq!(hint["type"], "secrets.changed");
    assert_eq!(hint["project_id"], project);
    assert_eq!(hint["revision"], 2);
    assert_eq!(hint["secret_ids"], params["secret_ids"]);
    assert!(hint.get("name").is_none());
    assert_eq!(
        submit(&mut f, &params).unwrap()["comment"],
        accepted["comment"]
    );
    assert_eq!(f.app.changes.flush(), 0);
    assert_only_metadata_persisted(&f);
}
