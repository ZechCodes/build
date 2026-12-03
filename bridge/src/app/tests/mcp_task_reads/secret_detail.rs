use super::*;
use crate::store::secrets::{
    seed_current_project_for_test, task_detail_testing::seed_bindings, TaskSecretOwner,
};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn task_secret_detail_mcp_sql_and_fallback_share_only_the_callers_project() {
    let f = Fixture::new();
    let comment = history_reviews::comment(&f);
    let (body_secret, comment_secret) = bind(&f, &comment);
    let actions = [
        f.get(),
        BridgeAction::TrackerReadComment {
            comment_id: comment.clone(),
        },
    ];
    let expected = actions.clone().map(|action| f.legacy(action));
    assert_eq!(
        expected[0]["result"]["task"]["secrets"][0]["secret_id"],
        body_secret
    );
    let entries = expected[0]["result"]["timeline"].as_array().unwrap();
    let entry = entries.iter().find(|entry| entry["id"] == comment).unwrap();
    assert_eq!(entry["secrets"][0]["secret_id"], comment_secret);
    assert_eq!(expected[1]["result"]["secrets"], entry["secrets"]);
    assert_elsewhere_absent(&f, &[body_secret, comment_secret]).await;

    let (owner, agent) = another_project(&f);
    let turns = f.held_turns().await;
    for (action, expected) in actions.into_iter().zip(expected) {
        let answer = f.reply(f.frame(action.clone())).await;
        assert_eq!(answer, expected);
        let foreign_sql = f
            .reply(json!({
                "task_id":agent,"session_token":"other-task-detail-token","request":action,
            }))
            .await;
        let foreign_fallback = crate::app::mcp::mcp_action_response(
            f.state
                .lock()
                .unwrap()
                .on_agent_mcp_action(&owner, &agent, action),
        );
        assert_eq!(foreign_sql, foreign_fallback);
        assert_eq!(foreign_sql["ok"], false);
        assert!(foreign_sql.get("result").is_none());
    }
    drop(turns);
}

fn bind(f: &Fixture, comment: &str) -> (String, String) {
    seed_current_project_for_test(f.state.lock().unwrap().store.as_ref().unwrap(), &f.project);
    let mut db = rusqlite::Connection::open(f._root.path().join("store/build.db")).unwrap();
    let owner = TaskSecretOwner {
        project_id: &f.project,
        task_id: &f.task,
        comment_id: None,
    };
    let body = seed_bindings(&mut db, owner, 1).remove(0);
    let comment = seed_bindings(
        &mut db,
        TaskSecretOwner {
            comment_id: Some(comment),
            ..owner
        },
        1,
    )
    .remove(0);
    (body, comment)
}

fn another_project(f: &Fixture) -> (String, String) {
    let repo = crate::git_fixture::init_repo_named(f._root.path(), "foreign-secret-reader");
    let mut app = f.state.lock().unwrap();
    let project = super::super::project_agent::added_project(&mut app, &repo);
    let (owner, agent) = super::super::project_agent::project_agent(&mut app, &project);
    app.test_install_mcp_token(agent.clone(), "other-task-detail-token".into());
    (owner, agent)
}

async fn assert_elsewhere_absent(f: &Fixture, ids: &[String]) {
    let (reads, pool) = {
        let mut app = f.state.lock().unwrap();
        for (method, params) in [
            ("tasks.get", json!({"task_id":f.task})),
            ("tasks.get", json!({"task_id":f.task,"timeline_paged":true})),
            ("tasks.list", json!({"project_id":f.project})),
            ("tasks.list", json!({"project_id":f.project,"summary":true})),
        ] {
            assert_no_descriptors(method, &app.handle(req(method, params)), ids);
        }
        let response = app.handle(req("tasks.secretDetail", json!({"task_id":f.task})));
        assert_eq!(response["ok"], false, "{response}");
        assert!(response.get("result").is_none());
        (app.read_service(), app.store.as_ref().unwrap().read_pool())
    };

    let frame = req(
        "sync.snapshot",
        json!({"scope":{"kind":"task","task_id":f.task}}),
    );
    let connection = pool.acquire_sync_connection().await;
    let response = reads.call(frame, Some(connection));
    assert_eq!(response["result"]["status"], "ok", "{response}");
    assert!(
        response.to_string().contains("history reader comment body"),
        "{response}"
    );
    assert_no_descriptors("sync.snapshot", &response, ids);
}

fn assert_no_descriptors(method: &str, response: &Value, ids: &[String]) {
    assert_eq!(response["ok"], true, "{response}");
    let wire = response.to_string();
    assert!(!wire.contains("SYNTHETIC_DETAIL_METADATA"), "{method}");
    assert!(ids.iter().all(|id| !wire.contains(id)), "{method}");
}
