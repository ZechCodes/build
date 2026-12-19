use super::scoped_tracker_handler;
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::tests::{project_agent, req, tracker, SessionSender};
use crate::app::AppState;
use serde_json::{json, Value};
use std::sync::mpsc;
use std::time::Duration;

fn task_id(app: &mut AppState, project: &str, title: &str) -> String {
    tracker::filed(app, project, title)["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn assert_independent_write(
    app: AppState,
    project: &str,
    held_task: String,
    method: &'static str,
    params: Value,
) -> Value {
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let held = OwnerChain {
        project: Some(project.into()),
        task: Some(held_task),
        ..OwnerChain::default()
    };
    let scope = ScopeSet::builder()
        .exclusive(&held, ScopeLevel::Task)
        .build();
    let grant = state
        .scopes()
        .reserve("test.independent", scope, None)
        .unwrap();
    let (send, receive) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let reply = handler.call(SessionSender::detached(method), req(method, params));
        send.send(reply).unwrap();
    });
    let completed = receive.recv_timeout(Duration::from_secs(5));
    drop(grant);
    worker.join().unwrap();

    let reply = completed.expect("an unrelated task grant blocked this write");
    assert_eq!(reply["ok"], true, "{reply}");
    reply
}

#[test]
fn linked_move_commits_beside_an_unrelated_task_grant() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let target = task_id(&mut app, &project, "Workspace work");
    let other = task_id(&mut app, &project, "Unrelated task");
    let workspace = project_agent::workspace(&mut app, &project, "Linked workspace");
    app.link_task_as_user(&json!({"task_id":target, "workspace_id":workspace}))
        .unwrap();
    let store = app.tracker_store().unwrap().clone();

    assert_independent_write(
        app,
        &project,
        other,
        "tasks.update",
        json!({"task_id":target, "status":"ready"}),
    );
    let saved = store.load_tracker_task(&target).unwrap().unwrap();
    assert_eq!(saved.status, "ready");
    assert_eq!(saved.links.workspace_ids, [workspace]);
}

#[test]
fn user_comment_commits_beside_an_unrelated_task_grant() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let target = task_id(&mut app, &project, "Comment target");
    let other = task_id(&mut app, &project, "Unrelated task");
    let store = app.tracker_store().unwrap().clone();

    let answer = assert_independent_write(
        app,
        &project,
        other,
        "tasks.comment",
        json!({"task_id":target, "body":"A durable comment"}),
    );
    let id = answer["result"]["comment"]["id"].as_str().unwrap();
    let saved = store.load_tracker_comment(id).unwrap().unwrap();
    assert_eq!(saved.task_id, target);
    assert_eq!(saved.body, "A durable comment");
}
