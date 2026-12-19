//! Who the user ends up watching when an agent asks on a sub-task (#1217
//! S1 carry-forwards m2–m4): the top-level ask, and the piece too when the
//! piece itself asks; never newly a finished ask.

use super::project_agent::project_agent;
use super::tracker::{filed, tracked};
use super::tracker_placement::{mcp, quiet_device, Who};
use super::tracker_tools::coding_agent;
use super::*;

fn id_of(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

fn watched(state: &mut AppState, id: &str) -> bool {
    let got = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(got["ok"], true, "{got:?}");
    got["result"]["task"]["watched"] == true
}

struct Tree {
    state: AppState,
    _home: tempfile::TempDir,
    project: String,
    worker: Who,
    ask: String,
    piece: String,
}

/// A coordinator's top-level ask with one sub-task under it, filed quietly so
/// neither is watched yet.
fn tree(root: &std::path::Path) -> Tree {
    let (home, mut state, project) = tracked(root);
    quiet_device(&mut state);
    let coordinator = project_agent(&mut state, &project);
    let worker = coding_agent(&mut state, &project, "worker");
    let ask = id_of(
        &mcp(
            &mut state,
            &coordinator,
            "create_task",
            json!({ "title": "ask" }),
        )
        .unwrap()["task"],
    );
    let piece = id_of(
        &mcp(
            &mut state,
            &worker,
            "create_task",
            json!({ "title": "piece", "parent_task_id": ask }),
        )
        .unwrap()["task"],
    );
    assert!(!watched(&mut state, &ask) && !watched(&mut state, &piece));
    Tree {
        state,
        _home: home,
        project,
        worker,
        ask,
        piece,
    }
}

/// m2: a comment that both tells and asks the user watches the ask (the
/// tell) and the piece (the question), as a filing that asks does.
#[test]
fn a_sub_task_comment_that_tells_and_asks_watches_the_ask_and_the_piece() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut tree = tree(&root);

    let said = mcp(
        &mut tree.state,
        &tree.worker,
        "comment_task",
        json!({ "task_id": tree.piece, "body": "which one?", "notify_user": true, "mention_user": true }),
    )
    .unwrap();

    assert_eq!(said["watched_task_id"], tree.ask.as_str(), "{said}");
    assert!(watched(&mut tree.state, &tree.ask), "the ask");
    assert!(
        watched(&mut tree.state, &tree.piece),
        "the question's own task"
    );
}

/// m4: `assign_task` with `notify_user` on a sub-task watches the ask.
#[test]
fn assigning_a_sub_task_with_notify_user_watches_the_ask() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut tree = tree(&root);
    let worker = tree.worker.1.clone();

    let assigned = mcp(
        &mut tree.state,
        &tree.worker,
        "assign_task",
        json!({ "task_id": tree.piece, "assignee": { "kind": "agent", "agent_id": worker }, "notify_user": true }),
    )
    .unwrap();

    assert_eq!(assigned["watched_task_id"], tree.ask.as_str(), "{assigned}");
    assert!(watched(&mut tree.state, &tree.ask));
    assert!(!watched(&mut tree.state, &tree.piece));
}

/// m4: retrying a failed deferred assignment with `notify_user` on a
/// sub-task watches the ask.
#[test]
fn retrying_a_sub_tasks_delivery_with_notify_user_watches_the_ask() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut tree = tree(&root);
    let blocker = filed(&mut tree.state, &tree.project, "blocker");
    let held = tree.state.handle(req(
        "tasks.create",
        json!({ "project_id": tree.project, "title": "held", "parent_task_id": tree.ask,
            "waiting_on": [blocker["id"]],
            "assignee": { "kind": "new_project_agent", "agent_name": "later worker" } }),
    ));
    assert_eq!(held["ok"], true, "{held:?}");
    let held_id = id_of(&held["result"]["task"]);
    let intent = held["result"]["task"]["deferred_assignment"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let store = tree.state.tracker_store().unwrap().clone();
    let change_blocker = |status: &str| {
        use crate::tracker::{Actor, TaskEvent, TaskEventKind};

        let id = blocker["id"].as_str().unwrap();
        let mut task = store.load_tracker_task(id).unwrap().unwrap();
        let event = TaskEvent::new(
            id,
            Actor::User,
            TaskEventKind::Moved,
            json!({"from": task.status, "to": status}),
            &crate::store::now_rfc3339(),
        );
        task.status = status.into();
        store
            .save_tracker_task_activity(&task, &[], &[event])
            .unwrap();
    };
    // Make the intent ready without running the app delivery pump.
    change_blocker("done");
    while store.reconcile_waiting_on(100).unwrap().pending {}
    let saved = store.load_delivery_intent(&intent).unwrap().unwrap();
    assert!(
        store
            .fail_delivery_intent(&intent, saved.generation, "injected failure")
            .unwrap(),
        "{saved:?}"
    );
    change_blocker("ready");
    assert!(!watched(&mut tree.state, &tree.ask));

    let retried = mcp(
        &mut tree.state,
        &tree.worker,
        "assign_task",
        json!({ "task_id": held_id, "retry_deferred_id": intent, "notify_user": true }),
    )
    .unwrap();

    assert_eq!(retried["watched_task_id"], tree.ask.as_str(), "{retried}");
    assert!(watched(&mut tree.state, &tree.ask));
}

/// m4: a sub-task filed with `mention_user` is watched itself (the question)
/// and watches the ask (Sub-tasks Plan 3.6.4).
#[test]
fn a_sub_task_filed_with_mention_user_watches_itself_and_the_ask() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut tree = tree(&root);

    let filed = mcp(
        &mut tree.state,
        &tree.worker,
        "create_task",
        json!({ "title": "question", "parent_task_id": tree.ask, "mention_user": true }),
    )
    .unwrap();

    assert_eq!(filed["watched_task_id"], tree.ask.as_str(), "{filed}");
    assert!(watched(&mut tree.state, &tree.ask));
    assert!(watched(&mut tree.state, &id_of(&filed["task"])));
}

/// m3: a finished ask is not newly watched for a piece's news; the user
/// hears on the piece instead. An ask they already watch keeps its watch.
#[test]
fn notify_user_under_a_finished_ask_watches_the_piece_instead() {
    for finish in ["done", "closed"] {
        let tmp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(tmp.path()).unwrap();
        let mut tree = tree(&root);
        let finished = match finish {
            "done" => tree.state.handle(req(
                "tasks.update",
                json!({ "task_id": tree.ask, "status": "done" }),
            )),
            _ => tree
                .state
                .handle(req("tasks.close", json!({ "task_id": tree.ask }))),
        };
        assert_eq!(finished["ok"], true, "{finished:?}");
        if watched(&mut tree.state, &tree.ask) {
            let off = tree
                .state
                .handle(req("tasks.unwatch", json!({ "task_id": tree.ask })));
            assert_eq!(off["ok"], true, "{off:?}");
        }

        let said = mcp(
            &mut tree.state,
            &tree.worker,
            "comment_task",
            json!({ "task_id": tree.piece, "body": "one more thing", "notify_user": true }),
        )
        .unwrap();

        assert!(said.get("watched_task_id").is_none(), "{finish}: {said}");
        assert!(
            !watched(&mut tree.state, &tree.ask),
            "{finish}: not the finished ask"
        );
        assert!(watched(&mut tree.state, &tree.piece), "{finish}: the piece");
    }
}
