use super::*;
use crate::app::mcp::{
    handle_authenticated_mcp_frame, handle_done_stream, ControlPlane, Turn, MCP_CONTROL_METHOD,
};
use crate::app::AppMutex;
use crate::mcp::DoneServer;

const MCP: &str = "fixture-mcp-session";

fn install_mcp(f: &mut Fixture) {
    f.app.test_install_mcp_token(f.agent.clone(), MCP.into());
}

async fn stage_refs(
    plane: &Arc<Plane>,
    mut stage: Value,
    task: Option<&str>,
    operation: &str,
) -> Value {
    if let Some(task) = task {
        stage["destination"]["target"] = json!("comment");
        stage["destination"]["task_id"] = json!(task);
    }
    let staged = finish(ready(plane, &stage).await, MARKER).await;
    assert_eq!(staged["status"], "staged");
    json!({
        "secret_ids":[staged["secret"]["secret_id"]],
        "draft_id":stage["destination"]["draft_id"], "operation_id":operation,
    })
}

fn call(name: &str, args: &Value) -> String {
    json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
        "params":{"name":name,"arguments":args}})
    .to_string()
}

fn frame(agent: &str, name: &str, args: &Value) -> Value {
    let action = DoneServer::for_owner(agent)
        .handle_message(&call(name, args))
        .action
        .unwrap();
    json!({"task_id":agent,"session_token":MCP,"request":action})
}

async fn answer(state: &Arc<AppMutex>, request: &Value, enabled: bool) -> Value {
    let (plane, timer) = {
        let app = state.lock().unwrap();
        let plane = if enabled {
            ControlPlane::new(&app)
        } else {
            ControlPlane::legacy_task_secret_peer(&app)
        };
        (plane, app.frame_clock.frame(MCP_CONTROL_METHOD))
    };
    let mut turn = Turn::take(&plane, &timer).await;
    handle_authenticated_mcp_frame(state, request, &timer, &mut turn)
        .await
        .unwrap()
}

fn counts(store: &Store) -> [i64; 5] {
    let db = store.writer_for_test();
    [
        "tracker_tasks",
        "tracker_comments",
        "task_secret_receipts",
        "secret_task_bindings",
        "secret_audit",
    ]
    .map(|table| {
        db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    })
}

fn assert_value_free(payload: &Value) {
    let serialized = payload.to_string();
    assert!(!serialized
        .as_bytes()
        .windows(MARKER.len())
        .any(|bytes| bytes == MARKER));
}

async fn stdio_call(
    dir: &Path,
    adapter: DoneServer,
    state: &Arc<AppMutex>,
    input: String,
) -> Value {
    stdio_request(dir, adapter, state, input, true).await
}

async fn stdio_request(
    dir: &Path,
    adapter: DoneServer,
    state: &Arc<AppMutex>,
    input: String,
    protected: bool,
) -> Value {
    let socket = dir.join(format!("binding-{}.sock", new_uuid()));
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    let plane = ControlPlane::new(&state.lock().unwrap());
    let state = Arc::clone(state);
    let daemon = tokio::spawn(async move {
        // Protected tools connect once for discovery and again for the action.
        for _ in 0..(1 + usize::from(protected)) {
            let (stream, _) =
                tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
            handle_done_stream(Arc::clone(&state), stream, Arc::clone(&plane)).await;
        }
    });
    let reply = tokio::task::spawn_blocking(move || {
        let mut result = Vec::new();
        adapter
            .run_stdio_with_daemon(
                input.as_bytes(),
                &mut result,
                |_| panic!("a task tool is not a completion"),
                Some(socket.to_str().unwrap()),
                Some(MCP),
            )
            .unwrap();
        serde_json::from_slice::<Value>(&result).unwrap()
    })
    .await
    .unwrap();
    daemon.await.unwrap();
    assert_value_free(&reply);
    assert_eq!(reply["result"]["isError"], false, "{reply}");
    serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn task_secret_mcp_create_comment_replay_uses_original_ids_and_authentic_audit() {
    let mut f = Fixture::new();
    install_mcp(&mut f);
    let mut create = stage_refs(&f.plane, f.stage(MARKER.len()), None, &new_uuid()).await;
    create["title"] = json!("File a staged attachment");
    let store = f.store().clone();
    let comment_stage = f.stage(MARKER.len());
    let Fixture {
        app,
        root,
        agent,
        plane,
        ..
    } = f;
    let state = app.shared();
    let create_frame = frame(&agent, "create_task", &create);
    let before = counts(&store);
    assert_eq!(
        answer(&state, &create_frame, false).await["error"],
        crate::mcp::TASK_SECRET_MCP_UNAVAILABLE
    );
    assert_eq!(counts(&store), before);
    let result = stdio_call(
        root.path(),
        DoneServer::for_owner(&agent),
        &state,
        call("create_task", &create),
    )
    .await;
    let task = result["task"]["id"].as_str().unwrap();
    assert_eq!(
        result["task"]["secrets"][0]["secret_id"],
        create["secret_ids"][0]
    );
    let after = counts(&store);
    let replay = answer(&state, &create_frame, true).await;
    assert_eq!(replay["result"]["task"]["id"], result["task"]["id"]);
    assert_eq!(
        replay["result"]["task"]["secrets"],
        result["task"]["secrets"]
    );
    assert_eq!(replay["result"]["placed"], result["placed"]);
    assert_eq!(counts(&store), after);

    let mut comment = stage_refs(&plane, comment_stage, Some(task), &new_uuid()).await;
    comment["task_id"] = json!(task);
    let request = frame(&agent, "comment_task", &comment);
    let before = counts(&store);
    store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER fail_secret_receipt BEFORE INSERT ON task_secret_receipts
         BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;",
        )
        .unwrap();
    assert_eq!(
        answer(&state, &request, true).await["error"],
        "secret_database"
    );
    assert_eq!(counts(&store), before);
    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER fail_secret_receipt;")
        .unwrap();
    assert_value_free(&request);
    let accepted = stdio_call(
        root.path(),
        DoneServer::for_owner(&agent),
        &state,
        call("comment_task", &comment),
    )
    .await;
    let posted = &accepted["comment"];
    assert_eq!(posted["body"], "");
    assert_eq!(posted["secrets"][0]["secret_id"], comment["secret_ids"][0]);
    assert_eq!(posted["author"]["agent_id"], agent);
    assert!(posted.get("readers").is_none());
    let after = counts(&store);
    assert_eq!(&after[..4], &[1, 1, 2, 2]);
    // An agent filed the task, so it starts muted and nobody hears of this.
    assert_eq!(accepted["already_notified"]["user"], false);
    assert_eq!(accepted["already_notified"]["agents"], json!([]));
    // Who the first call notified is not kept, so a repeat names nobody.
    let mut repeated = answer(&state, &request, true).await["result"].take();
    assert!(repeated["comment"].get("readers").is_none());
    let notified = repeated["already_notified"].take();
    assert_eq!(
        notified,
        json!({ "summary": "An earlier call saved this comment and notified whoever it was for. \
            Who that was is not kept, so do not message anyone only to announce it." })
    );
    repeated["already_notified"] = accepted["already_notified"].clone();
    assert_eq!(repeated, accepted);
    assert_eq!(counts(&store), after);
    comment["body"] = json!("A different mutation");
    assert_eq!(
        answer(&state, &frame(&agent, "comment_task", &comment), true).await["error"],
        "secret_conflict"
    );
    assert_eq!(counts(&store), after);
    let db = store.writer_for_test();
    let audit: i64 = db.query_row(
        "SELECT count(*) FROM secret_audit attached JOIN secret_audit staged USING (secret_id)
         WHERE attached.outcome='attached' AND staged.outcome='created' AND attached.actor_kind='agent'
           AND attached.actor_id=?1 AND attached.actor_id=staged.actor_id
           AND attached.actor_generation=staged.actor_generation
           AND attached.actor_incarnation=staged.actor_incarnation",
        [&agent], |row| row.get(0),
    ).unwrap();
    assert_eq!(audit, 2);
    drop(db);
    assert_no_marker(&store, MARKER);
}

#[tokio::test]
async fn task_secret_mcp_receipts_isolate_coordinator_and_worker_and_refuse_foreign_drafts() {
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
    assert_eq!(
        f.app.agent_mcp_surface(&f.owner, &worker),
        crate::mcp::McpSurface::Coding
    );
    let (_, worker_stage_token) = mint(&mut f.app, &f.project, &f.owner, &worker);
    let op = new_uuid();
    let mut first = stage_refs(&f.plane, f.stage(MARKER.len()), None, &op).await;
    first["title"] = json!("Coordinator's filing");
    let mut worker_stage = f.stage(MARKER.len());
    worker_stage["agent_id"] = json!(worker);
    worker_stage["capability"] = json!(worker_stage_token);
    let mut second = stage_refs(&f.plane, worker_stage, None, &op).await;
    second["title"] = json!("Worker's filing");
    let store = f.store().clone();
    let comment_stage = f.stage(MARKER.len());
    let Fixture {
        app,
        root,
        agent,
        owner,
        plane,
        ..
    } = f;
    let state = app.shared();
    let before = counts(&store);

    let foreign = frame(&worker, "create_task", &first);
    assert_eq!(
        answer(&state, &foreign, true).await["error"],
        "secret_unavailable"
    );
    let mut forged = frame(&agent, "create_task", &first);
    forged["request"]["mutation"]["actor"] = json!({"kind":"user"});
    assert_eq!(
        answer(&state, &forged, true).await["error"],
        "invalid MCP action request"
    );
    let mut wrong_draft = first.clone();
    wrong_draft["draft_id"] = json!(new_uuid());
    assert_eq!(
        answer(&state, &frame(&agent, "create_task", &wrong_draft), true).await["error"],
        "secret_unavailable"
    );
    assert_eq!(counts(&store), before);

    let one = answer(&state, &frame(&agent, "create_task", &first), true).await;
    assert_value_free(&one);
    assert_eq!(one["ok"], true, "{one}");
    let two = stdio_call(
        root.path(),
        DoneServer::launched(&worker, Some("coding")),
        &state,
        call("create_task", &second),
    )
    .await;
    assert_ne!(one["result"]["task"]["id"], two["task"]["id"]);
    assert_eq!(&counts(&store)[..4], &[2, 0, 2, 2]);
    assert_eq!(
        answer(&state, &foreign, true).await["error"],
        "secret_conflict"
    );
    let keys: i64 = store
        .writer_for_test()
        .query_row(
            "SELECT count(DISTINCT creator) FROM task_secret_receipts WHERE operation_id=?1",
            [&op],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(keys, 2);

    let task = two["task"]["id"].as_str().unwrap();
    let mut comment = stage_refs(&plane, comment_stage, Some(task), &new_uuid()).await;
    let before = counts(&store);
    comment["task_id"] = one["result"]["task"]["id"].clone();
    let wrong_target = answer(&state, &frame(&agent, "comment_task", &comment), true).await;
    assert_eq!(wrong_target["error"], "secret_unavailable");
    assert_eq!(counts(&store), before);
    comment["task_id"] = json!(task);
    let posted = answer(&state, &frame(&agent, "comment_task", &comment), true).await;
    let comment_id = posted["result"]["comment"]["id"].as_str().unwrap();
    let state = state.lock().unwrap();
    let recipient = state.agent_conversation(&owner, Some(&worker)).unwrap();
    let notice = recipient
        .items
        .iter()
        .map(|item| serde_json::to_value(item).unwrap())
        .find(|item| item["data"]["task_notice"]["comment_id"] == comment_id)
        .expect("tracker receives a notice identifying the comment");
    assert_value_free(&notice);
    let secret_id = comment["secret_ids"][0].as_str().unwrap();
    assert!(!notice.to_string().contains(secret_id));
}

fn anchor(f: &Fixture, task: &str) -> Value {
    let repo = crate::git_fixture::init_repo_named(f.root.path(), "binding-anchor");
    let git = git2::Repository::open(&repo).unwrap();
    let base = git.head().unwrap().peel_to_commit().unwrap();
    let tree = base.tree().unwrap();
    let signature = git2::Signature::now("Synthetic fixture", "fixture@example.invalid").unwrap();
    let head = git
        .commit(
            Some("HEAD"),
            &signature,
            &signature,
            "Anchored",
            &tree,
            &[&base],
        )
        .unwrap();
    let snapshot = serde_json::from_value(json!({
        "id":"binding-snapshot","number":0,"created_at":crate::store::now_rfc3339(),
        "author":{"kind":"user"},"directories":[{
            "id":"binding-source","source_id":"source","name":"repo","path":repo,"source_path":repo,
            "is_git":true,"status":"git","common_git_dir":git.commondir(),
            "base":{"kind":"configured","name":"main","oid":base.id().to_string()},
            "head":head.to_string(),
        }],
    }))
    .unwrap();
    f.store()
        .save_review_snapshot(task, "binding-workspace", 0, snapshot)
        .unwrap();
    json!({"snapshot_id":"binding-snapshot","directory_id":"binding-source",
        "path":"README.md","side":"new","line":1,"commit":head.to_string()})
}

#[tokio::test(start_paused = true)]
async fn task_secret_mcp_deferred_comment_rechecks_mcp_rotation_and_saved_generation() {
    use crate::app::mcp::AddressedSession;
    let _clock = hold_socket_clock();
    for rotate in [true, false] {
        let mut f = Fixture::new();
        install_mcp(&mut f);
        let filed = f
            .app
            .dispatch_api(
                "tasks.create",
                &json!({
                    "project_id":f.project,"title":"Anchored target",
                }),
            )
            .unwrap();
        let task = filed["task"]["id"].as_str().unwrap();
        let mut args = stage_refs(&f.plane, f.stage(MARKER.len()), Some(task), &new_uuid()).await;
        args["task_id"] = json!(task);
        args["anchor"] = anchor(&f, task);
        let request = frame(&f.agent, "comment_task", &args);
        let action = serde_json::from_value(request["request"].clone()).unwrap();
        let AddressedSession::Coding(generation) =
            f.app.addressed_session(f.agent.clone()).unwrap()
        else {
            panic!("working conversation expected");
        };
        let plane = ControlPlane::new(&f.app);
        let (answer, job) = f
            .app
            .authorized_agent_action(&request, &generation, action, &plane)
            .unwrap();
        answer.unwrap();
        let work = job.expect("anchor validation is deferred").run();
        let before = counts(f.store());
        if rotate {
            // Reinstalling identical bytes still replaces the live MCP incarnation.
            install_mcp(&mut f);
        } else {
            f.store()
                .writer_for_test()
                .execute(
                    "UPDATE agents SET record=json_set(record,'$.thread.generation_revision',100)
                 WHERE id=?1",
                    [&f.agent],
                )
                .unwrap();
        }
        let outcome = f
            .app
            .apply_deferred_stage(MCP_CONTROL_METHOD, &Value::Null, work);
        assert!(
            matches!(outcome, crate::app::DeferredNext::Answered(Err(error)) if error == "unauthorized")
        );
        assert_eq!(counts(f.store()), before);
    }
}

mod attach;

mod release;
