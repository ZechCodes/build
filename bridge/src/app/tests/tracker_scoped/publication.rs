use super::{add_pending_ask, ask_pending, scoped_tracker_handler};
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::tests::{project_agent, req, review_done, tracker, FrameHandler, SessionSender};
use crate::test_support::off_lock::OffLockGate;
use serde_json::{json, Value};

fn call(handler: &FrameHandler, method: &str, params: Value) -> Value {
    handler.call(SessionSender::detached(method), req(method, params))
}

#[test]
fn parent_rename_survives_a_committed_child_ask_dismissal() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let parent = tracker::filed(&mut app, &project, "Old parent title");
    let child = app.handle(req(
        "tasks.create",
        json!({"project_id":project, "title":"Watched child", "parent_task_id":parent["id"]}),
    ));
    assert_eq!(child["ok"], true, "{child}");
    let child = child["result"]["task"]["id"].as_str().unwrap();
    let store = app.tracker_store().unwrap().clone();
    let ask = add_pending_ask(&store, &store.load_tracker_task(child).unwrap().unwrap());
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let (gate, parked) = OffLockGate::new();
    std::thread::scope(|scope| {
        let parked = parked;
        let dismiss = scope.spawn(|| {
            crate::app::tracker::scoped::pause_before_ask_publication(gate);
            call(
                &handler,
                "tasks.dismiss_ask",
                json!({"task_id":child, "comment_id":ask}),
            )
        });
        parked.wait_for_arrival();
        let dismissed_before_release = !ask_pending(&store, &ask);

        let rename = scope.spawn(|| {
            call(
                &handler,
                "tasks.update",
                json!({
                    "task_id":parent["id"], "title":"New parent title"
                }),
            )
        });
        state.scopes().wait_for_queue_len(1);
        let parent_before_release = store
            .load_tracker_task(parent["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        parked.release();
        assert_eq!(parent_before_release.title, "Old parent title");

        assert!(dismissed_before_release);
        let dismissal = dismiss.join().unwrap();
        assert_eq!(dismissal["ok"], true, "{dismissal}");
        let renamed = rename.join().unwrap();
        assert_eq!(renamed["ok"], true, "{renamed}");
    });

    let snapshot = call(&handler, "board.list", json!({}));
    let row = snapshot["result"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["task_id"] == child)
        .expect("watched child is published");
    assert_eq!(row["parent"]["title"], "New parent title");
    assert_eq!(row["has_pending_asks"], false);
    assert!(!ask_pending(&store, &ask));
}

#[test]
fn legacy_review_combined_done_waits_for_its_workspace_but_not_other_tasks() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let workspace = project_agent::workspace(&mut app, &project, "Legacy review workspace");
    let review = tracker::filed(&mut app, &project, "Legacy review");
    let review = review["id"].as_str().unwrap();
    review_done::save_review(&app, review, &workspace);
    let peer = tracker::filed(&mut app, &project, "Unrelated question");
    let store = app.tracker_store().unwrap().clone();
    let peer = store
        .load_tracker_task(peer["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let ask = add_pending_ask(&store, &peer);
    assert!(store
        .load_tracker_task(review)
        .unwrap()
        .unwrap()
        .links
        .workspace_ids
        .is_empty());

    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let workspace = OwnerChain {
        project: Some(project),
        workspaces: vec![workspace],
        ..OwnerChain::default()
    };
    let claim = ScopeSet::builder()
        .exclusive(&workspace, ScopeLevel::Workspace)
        .build();
    let grant = state
        .scopes()
        .reserve("test.review_workspace", claim, None)
        .unwrap();
    std::thread::scope(|scope| {
        let grant = grant;
        let change = scope.spawn(|| {
            call(
                &handler,
                "tasks.update",
                json!({
                    "task_id":review, "status":"done", "body":"Finished reviewing"
                }),
            )
        });
        state.scopes().wait_for_queue_len(1);
        let (send, receive) = std::sync::mpsc::channel();
        let handler = &handler;
        let params = json!({"task_id":peer.id,"comment_id":ask});
        let dismiss = scope.spawn(move || {
            let _ = send.send(call(handler, "tasks.dismiss_ask", params));
        });
        let independent = receive.recv_timeout(std::time::Duration::from_secs(5));
        let before = store.load_review(review).unwrap().unwrap();
        let dismissed_before_release = !ask_pending(&store, &ask);
        drop(grant);

        let result = change.join().unwrap();
        dismiss.join().unwrap();
        assert_eq!(independent.expect("another task was blocked")["ok"], true);
        assert!(dismissed_before_release);
        assert_eq!(result["ok"], true, "{result}");
        assert!(before.completion.is_none());
    });
    let saved = store.load_tracker_task(review).unwrap().unwrap();
    assert_eq!(saved.status, "done");
    assert_eq!(saved.body, "Finished reviewing");
    assert!(store
        .load_review(review)
        .unwrap()
        .unwrap()
        .completion
        .is_some());
}
