use super::*;
use crate::execution::CallContext;
use crate::secrets::{TaskStageContext, TaskStageTarget};
use crate::store::secrets::{
    attach_task_secrets_in, TaskSecretClaim, TaskSecretCreator, TaskSecretOwner,
};
use sha2::{Digest, Sha256};

const TOOL: &str = "attach_task_secrets";

fn file(app: &mut AppState, project: &str) -> Value {
    app.dispatch_api(
        "tasks.create",
        &json!({"project_id":project, "title":"Append fixture", "body":"Original body"}),
    )
    .unwrap()["task"]
        .clone()
}

async fn stage_body(f: &Fixture, task: &str, name: &str, draft: &str) -> String {
    let mut stage = f.stage(MARKER.len());
    stage["destination"] = json!({"target":"body", "task_id":task, "draft_id":draft});
    stage["name"] = json!(name);
    let staged = finish(ready(&f.plane, &stage).await, MARKER).await;
    assert_eq!(staged["status"], "staged", "{staged}");
    staged["secret"]["secret_id"].as_str().unwrap().into()
}

async fn seed_retained(f: &Fixture, task: &str) -> Vec<String> {
    let draft = new_uuid();
    let ids = vec![
        stage_body(f, task, "FIRST", &draft).await,
        stage_body(f, task, "SECOND", &draft).await,
    ];
    let issued = f.app.live_mcp_issued_address(&f.owner, &f.agent).unwrap();
    let principal = f
        .app
        .secret_release_authority()
        .stage_principal(&issued)
        .unwrap();
    let creator = TaskSecretCreator::from_agent(&principal);
    let mut db = f.store().writer_for_test();
    db.pragma_update(None, "synchronous", "FULL").unwrap();
    let tx = db.transaction().unwrap();
    attach_task_secrets_in(
        &tx,
        &ids,
        &TaskSecretClaim {
            device_id: DEVICE,
            creator: &creator,
            operation_id: &new_uuid(),
            owner: TaskSecretOwner {
                project_id: &f.project,
                task_id: task,
                comment_id: None,
            },
            stage: TaskStageContext::Task(TaskStageTarget::Body {
                project_id: f.project.clone(),
                draft_id: draft,
                task_id: task.into(),
            }),
            first_ordinal: 0,
        },
        time::OffsetDateTime::now_utc().unix_timestamp(),
    )
    .unwrap();
    tx.commit().unwrap();
    ids
}

async fn args(f: &Fixture, task: &str, name: &str, expected: &[String]) -> Value {
    let draft = new_uuid();
    json!({
        "task_id": task,
        "secret_ids": [stage_body(f, task, name, &draft).await],
        "expected_secret_ids": expected,
        "draft_id": draft,
        "operation_id": new_uuid(),
    })
}

fn saved_task(store: &Store, task: &str) -> crate::tracker::Task {
    store.load_tracker_task(task).unwrap().unwrap()
}

fn revision(store: &Store, task: &str) -> i64 {
    store
        .writer_for_test()
        .query_row(
            "SELECT seq FROM sync_revisions WHERE entity_kind='task' AND entity_key=?1",
            [task],
            |row| row.get(0),
        )
        .unwrap()
}

fn descriptors(store: &Store, task: &str) -> Vec<Value> {
    let db = store.writer_for_test();
    let mut statement = db
        .prepare("SELECT descriptor FROM secret_task_bindings WHERE task_id=?1 ORDER BY ordinal")
        .unwrap();
    let rows = statement
        .query_map([task], |row| row.get::<_, String>(0))
        .unwrap();
    rows.map(|row| serde_json::from_str(&row.unwrap()).unwrap())
        .collect()
}

#[tokio::test]
async fn task_secret_mcp_attach_preserves_concurrent_text_and_replays_frozen_acceptance() {
    let mut f = Fixture::new();
    install_mcp(&mut f);
    let project = f.project.clone();
    let filed = file(&mut f.app, &project);
    let task = filed["id"].as_str().unwrap();
    let existing = seed_retained(&f, task).await;
    let retained = descriptors(f.store(), task);
    let first = args(&f, task, "ADDED", &existing).await;
    let mut expected = existing.clone();
    expected.push(first["secret_ids"][0].as_str().unwrap().into());
    let second = args(&f, task, "LATER", &expected).await;
    let request = frame(&f.agent, TOOL, &first);

    // The user saves a text edit after the agent prepares its append.
    f.app
        .dispatch_api(
            "tasks.update",
            &json!({"task_id":task, "body":"Newer body",
            "expected_body_hash":format!("{:x}", Sha256::digest(b"Original body"))}),
        )
        .unwrap();
    let store = f.store().clone();
    let before_task = serde_json::to_value(saved_task(&store, task)).unwrap();
    assert_eq!(before_task["body"], "Newer body");
    let before_rev = revision(&store, task);
    let before_counts = counts(&store);
    let Fixture {
        app, root, agent, ..
    } = f;
    let state = app.shared();
    let accepted = stdio_call(
        root.path(),
        DoneServer::for_owner(&agent),
        &state,
        call(TOOL, &first),
    )
    .await;
    assert_eq!(accepted["task_id"], task);
    assert_eq!(accepted["task_number"], filed["number"]);
    assert_eq!(accepted["secrets"].as_array().unwrap()[..2], retained);
    assert_eq!(accepted["secrets"][2]["secret_id"], first["secret_ids"][0]);
    assert_eq!(accepted["secrets"], json!(descriptors(&store, task)));
    assert_eq!(
        serde_json::to_value(saved_task(&store, task)).unwrap(),
        before_task
    );
    assert!(revision(&store, task) > before_rev);
    assert_eq!(
        counts(&store),
        [
            before_counts[0],
            before_counts[1],
            before_counts[2] + 1,
            before_counts[3] + 1,
            before_counts[4] + 1
        ]
    );

    let next = answer(&state, &frame(&agent, TOOL, &second), true).await;
    assert_eq!(next["ok"], true, "{next}");
    assert_eq!(next["result"]["secrets"].as_array().unwrap().len(), 4);
    let all_refs = descriptors(&store, task);
    state
        .lock()
        .unwrap()
        .dispatch_api(
            "tasks.update",
            &json!({"task_id":task, "body":"Text saved after an append",
                "expected_body_hash":format!("{:x}", Sha256::digest(b"Newer body"))}),
        )
        .unwrap();
    assert_eq!(saved_task(&store, task).body, "Text saved after an append");
    assert_eq!(descriptors(&store, task), all_refs);
    let after = (counts(&store), revision(&store, task));
    assert_eq!(answer(&state, &request, true).await["result"], accepted);
    assert_eq!((counts(&store), revision(&store, task)), after);

    let mut changed = first;
    changed["expected_secret_ids"] = json!(expected);
    assert_eq!(
        answer(&state, &frame(&agent, TOOL, &changed), true).await["error"],
        "secret_conflict"
    );
    assert_no_marker(&store, MARKER);
}

#[tokio::test]
async fn task_secret_mcp_attach_refuses_stale_refs_foreign_tasks_and_forged_actions_atomically() {
    let mut f = Fixture::new();
    install_mcp(&mut f);
    let worker = f
        .app
        .agent_add(&json!({"entity_id":f.owner,"project_role":"worker"}))
        .unwrap()["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    f.app.test_install_mcp_token(worker.clone(), MCP.into());
    mint(&mut f.app, &f.project, &f.owner, &worker);
    let project = f.project.clone();
    let filed = file(&mut f.app, &project);
    let task = filed["id"].as_str().unwrap();
    let other_dir = f.root.path().join("another-project");
    std::fs::create_dir(&other_dir).unwrap();
    let other = f.app.add_project(other_dir, "main".into());
    let foreign = file(&mut f.app, &other);
    let existing = seed_retained(&f, task).await;
    let valid = args(&f, task, "ADDED", &existing).await;
    let store = f.store().clone();
    let before = (
        counts(&store),
        revision(&store, task),
        descriptors(&store, task),
    );
    let Fixture { app, agent, .. } = f;
    let state = app.shared();

    let request = frame(&agent, TOOL, &valid);
    let mut forged_policy = request.clone();
    forged_policy["capabilities"] = json!(["tasks.secretAttachments"]);
    assert_eq!(
        answer(&state, &forged_policy, false).await["error"],
        crate::mcp::TASK_SECRET_MCP_UNAVAILABLE
    );
    assert_eq!(
        answer(&state, &frame(&worker, TOOL, &valid), true).await["error"],
        "secret_unavailable"
    );
    for (key, value, error) in [
        (
            "expected_secret_ids",
            json!([existing[1], existing[0]]),
            "stale_secret_refs",
        ),
        (
            "expected_secret_ids",
            json!([existing[0]]),
            "stale_secret_refs",
        ),
        ("task_id", foreign["id"].clone(), "secret_unavailable"),
        ("task_id", json!("task-absent"), "secret_unavailable"),
        ("draft_id", json!(new_uuid()), "secret_unavailable"),
    ] {
        let mut changed = valid.clone();
        changed[key] = value;
        assert_eq!(
            answer(&state, &frame(&agent, TOOL, &changed), true).await["error"],
            error,
            "{key}"
        );
    }
    for (field, value) in [
        ("body", json!("Untrusted replacement")),
        ("expected_body_hash", json!("hash")),
        ("remove_secret_ids", json!([existing[0]])),
        ("actor", json!({"kind":"user"})),
        ("project_id", json!(other)),
    ] {
        let mut forged = request.clone();
        forged["request"][field] = value;
        assert_eq!(
            answer(&state, &forged, true).await["error"],
            "invalid MCP action request",
            "{field}"
        );
    }

    store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER refuse_append_receipt BEFORE INSERT ON task_secret_receipts
         BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;",
        )
        .unwrap();
    assert_eq!(
        answer(&state, &request, true).await["error"],
        "secret_database"
    );
    assert_eq!(
        (
            counts(&store),
            revision(&store, task),
            descriptors(&store, task)
        ),
        before
    );
    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER refuse_append_receipt;")
        .unwrap();
    assert_eq!(answer(&state, &request, true).await["ok"], true);
}

#[tokio::test]
async fn task_secret_mcp_attach_grant_can_only_be_revoked_by_device_user() {
    let mut f = Fixture::new();
    install_mcp(&mut f);
    let project = f.project.clone();
    let task = file(&mut f.app, &project);
    let id = task["id"].as_str().unwrap();
    let existing = seed_retained(&f, id).await;
    let mut append = args(&f, id, "ADDED", &existing).await;
    let removed = stage_body(&f, id, "REMOVED", append["draft_id"].as_str().unwrap()).await;
    append["secret_ids"]
        .as_array_mut()
        .unwrap()
        .push(json!(removed));
    let secret = append["secret_ids"][0].as_str().unwrap();
    let store = f.store().clone();
    let Fixture { app, agent, .. } = f;
    let state = app.shared();
    let accepted = answer(&state, &frame(&agent, TOOL, &append), true).await;
    assert_eq!(accepted["ok"], true, "{accepted}");
    let before = (
        counts(&store),
        revision(&store, id),
        descriptors(&store, id),
    );
    let revoke = json!({"scope":{"project_id":project,"task_attachments":true},
        "secret_id":secret,"operation_id":new_uuid()});
    assert!(DoneServer::for_owner(&agent)
        .handle_message(&call("revoke_secret", &revoke))
        .action
        .is_none());
    let raw = json!({"task_id":agent, "session_token":MCP, "request":{"action":"revoke_secret","secret_id":secret}});
    assert_eq!(
        answer(&state, &raw, true).await["error"],
        "invalid MCP action request"
    );
    assert_eq!(
        (
            counts(&store),
            revision(&store, id),
            descriptors(&store, id)
        ),
        before
    );

    let app = &mut *state.lock().unwrap();
    let caller = CallContext::detached("device-user");
    let revoked = app
        .dispatch_api_with_context("secrets.revoke", &revoke, Some(&caller))
        .unwrap();
    assert_eq!(revoked["status"], "revoked");
    let retained = [&existing[..], &[secret.to_owned()]].concat();
    let after_removal = app.dispatch_api_with_context("tasks.update", &json!({
        "task_id":id, "body":"Original body",
        "expected_body_hash":format!("{:x}", Sha256::digest(b"Original body")),
        "secret_ids":retained, "expected_secret_ids":[existing[0], existing[1], secret, removed],
        "draft_id":new_uuid(), "operation_id":new_uuid(),
    }), Some(&caller)).unwrap();
    assert_eq!(after_removal["task"]["secrets"], json!(before.2[..3]));
    let db = store.writer_for_test();
    for id_of_secret in [secret, &removed] {
        let retired: (bool, bool) = db
            .query_row(
                "SELECT revoked_at IS NOT NULL, blob_present FROM secret_records WHERE id=?1",
                [id_of_secret],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(retired, (true, false));
        assert_agent_attachment_and_user_retirement(&db, id_of_secret, id, &project, &agent);
    }
}

fn assert_agent_attachment_and_user_retirement(
    db: &rusqlite::Connection,
    secret: &str,
    task: &str,
    project: &str,
    agent: &str,
) {
    let audit = db
        .query_row(
            "SELECT attached.actor_id, attached.actor_kind,
                attached.actor_generation=staged.actor_generation
                AND attached.actor_incarnation=staged.actor_incarnation,
                revoked.actor_id, revoked.actor_kind
         FROM secret_audit attached JOIN secret_audit staged USING (secret_id)
         JOIN secret_audit revoked USING (secret_id)
         WHERE attached.secret_id=?1 AND attached.outcome='attached'
           AND staged.outcome='created' AND revoked.outcome='revoked'
           AND attached.task_id=?2 AND attached.project_id=?3",
            (secret, task, project),
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        audit,
        (
            agent.into(),
            "agent".into(),
            true,
            "device_user".into(),
            "device_user".into()
        )
    );
}
