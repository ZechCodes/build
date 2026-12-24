//! Nothing an agent writes on a sub-task changes what the user follows (#424):
//! neither the piece nor the ask above it. Asking raises an alert instead.

use super::project_agent::project_agent;
use super::tracker::tracked;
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
        worker,
        ask,
        piece,
    }
}

/// Each write that used to follow the ask above the piece, or the piece.
#[test]
fn no_agent_write_on_a_sub_task_follows_it_or_the_ask() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut tree = tree(&root);
    let worker = tree.worker.1.clone();
    let piece = tree.piece.clone();

    for (tool, params) in [
        (
            "comment_task",
            json!({ "task_id": piece, "body": "a finding", "notify_user": true }),
        ),
        (
            "comment_task",
            json!({ "task_id": piece, "body": "which one?", "mention_user": true }),
        ),
        (
            "assign_task",
            json!({ "task_id": piece, "assignee": { "kind": "agent", "agent_id": worker },
                "notify_user": true }),
        ),
        (
            "place_task",
            json!({ "task_id": piece, "later": true, "notify_user": true }),
        ),
    ] {
        let said = mcp(&mut tree.state, &tree.worker, tool, params.clone())
            .unwrap_or_else(|error| panic!("{params}: {error}"));
        assert!(said.get("watched_task_id").is_none(), "{params}: {said}");
        assert!(!watched(&mut tree.state, &tree.ask), "{params}: the ask");
        assert!(
            !watched(&mut tree.state, &tree.piece),
            "{params}: the piece"
        );
    }
}

/// The question is on the piece it asks about, and only there.
#[test]
fn a_question_on_a_sub_task_is_pending_on_that_task() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut tree = tree(&root);
    mcp(
        &mut tree.state,
        &tree.worker,
        "comment_task",
        json!({ "task_id": tree.piece, "body": "which one?", "mention_user": true }),
    )
    .unwrap();

    let mut pending = |id: &str| {
        let got = tree
            .state
            .handle(req("tasks.get", json!({ "task_id": id })));
        got["result"]["task"]["has_pending_asks"].clone()
    };
    assert_eq!(pending(&tree.piece), true);
    assert_ne!(pending(&tree.ask), true);
}

/// Filing is the one write that sets a level, and it is the new task's own.
#[test]
fn a_sub_task_filed_for_the_user_to_follow_leaves_the_ask_alone() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut tree = tree(&root);

    let filed = mcp(
        &mut tree.state,
        &tree.worker,
        "create_task",
        json!({ "title": "follow this", "parent_task_id": tree.ask, "notify_user": true }),
    )
    .unwrap();

    assert!(filed.get("watched_task_id").is_none(), "{filed}");
    assert!(watched(&mut tree.state, &id_of(&filed["task"])));
    assert!(!watched(&mut tree.state, &tree.ask));
}
