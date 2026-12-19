//! A move to Done and explicit completion share one atomic review writer.

use super::project_agent::workspace;
use super::tracker::{filed, tracked};
use super::tracker_tools::{call, coding_agent};
use super::*;
use crate::mcp::BridgeAction;
use crate::reviews::model::ReviewSnapshot;
use crate::tracker::Actor;

pub(super) fn save_review(state: &AppState, task_id: &str, workspace_id: &str) {
    state
        .tracker_store()
        .unwrap()
        .save_review_snapshot(
            task_id,
            workspace_id,
            0,
            ReviewSnapshot {
                publication: None,
                id: format!("snapshot-{task_id}"),
                number: 0,
                created_at: crate::store::now_rfc3339(),
                author: Actor::User,
                directories: Vec::new(),
            },
        )
        .unwrap();
}

fn read_task(state: &mut AppState, task_id: &str) -> Value {
    state.handle(req("tasks.get", json!({ "task_id": task_id })))["result"].clone()
}

#[test]
fn moving_review_tasks_to_done_completes_them_for_user_and_agent() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let workspace_id = workspace(&mut state, &project_id, "review");
    let task_id = filed(&mut state, &project_id, "user review")["id"]
        .as_str()
        .unwrap()
        .to_string();
    save_review(&state, &task_id, &workspace_id);

    let rpc = state.handle(req(
        "tasks.update",
        json!({ "task_id": task_id, "status": "done", "body": "also saved" }),
    ));
    assert_eq!(rpc["ok"], true, "{rpc}");
    assert_eq!(rpc["result"]["task"]["body"], "also saved");
    assert_eq!(rpc["result"]["task"]["status"], "done");
    let review = state
        .tracker_store()
        .unwrap()
        .load_review(&task_id)
        .unwrap()
        .unwrap();
    assert_eq!(review.version, 2);
    assert_eq!(
        review.state,
        crate::reviews::records::ReviewState::Completed
    );
    assert_eq!(
        review.completion.as_ref().unwrap().description,
        "Marked done"
    );
    assert_eq!(review.completion.as_ref().unwrap().actor, Actor::User);
    let user_read = read_task(&mut state, &task_id);
    assert_eq!(user_read["task"]["state"], "open");
    assert!(user_read["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| {
            entry["kind"] == "review_completed" && entry["payload"]["description"] == "Marked done"
        }));

    let agent = coding_agent(&mut state, &project_id, "agent");
    let agent_task = filed(&mut state, &project_id, "agent review")["id"]
        .as_str()
        .unwrap()
        .to_string();
    save_review(&state, &agent_task, &workspace_id);
    let mcp = call(
        &mut state,
        &agent,
        BridgeAction::TrackerMoveTask {
            task_id: agent_task.clone(),
            status: "done".into(),
            track: None,
        },
    )
    .unwrap();
    assert_eq!(mcp["task"]["status"], "done");
    let review = state
        .tracker_store()
        .unwrap()
        .load_review(&agent_task)
        .unwrap()
        .unwrap();
    assert_eq!(review.version, 2);
    assert_eq!(
        review.completion.as_ref().unwrap().description,
        "Marked done"
    );
    assert_eq!(
        review.completion.as_ref().unwrap().actor,
        Actor::Agent { agent_id: agent.1 }
    );
}

#[test]
fn legacy_review_allows_edits_and_refuses_comments_after_explicit_close() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let workspace_id = workspace(&mut state, &project_id, "review");
    let task_id = filed(&mut state, &project_id, "needs review")["id"]
        .as_str()
        .unwrap()
        .to_string();
    save_review(&state, &task_id, &workspace_id);

    let moved = state.handle(req(
        "tasks.update",
        json!({ "task_id": task_id, "status": "in_review" }),
    ));
    assert_eq!(moved["ok"], true, "{moved}");
    let closed = state.handle(req("tasks.close", json!({ "task_id": task_id })));
    assert_eq!(closed["ok"], true, "{closed}");
    let reopened = state.handle(req("tasks.reopen", json!({ "task_id": task_id })));
    assert_eq!(reopened["ok"], true, "{reopened}");

    let completed = state.handle(req(
        "tasks.review.complete",
        json!({
            "task_id": task_id,
            "expected_version": 1,
            "description": "merged and checked with my tools",
        }),
    ));
    assert_eq!(completed["ok"], true, "{completed}");
    let edited = state.handle(req(
        "tasks.update",
        json!({ "task_id": task_id, "body": "follow-up note" }),
    ));
    assert_eq!(edited["ok"], true, "{edited}");
    assert_eq!(edited["result"]["task"]["body"], "follow-up note");
    assert_eq!(edited["result"]["task"]["status"], "done");
    let comment = state.handle(req(
        "tasks.comment",
        json!({ "task_id": task_id, "body": "thanks" }),
    ));
    assert_eq!(comment["error_code"], "task_terminal", "{comment}");
}

#[test]
fn failed_done_move_leaves_review_task_and_timeline_unchanged() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let workspace_id = workspace(&mut state, &project_id, "review");
    let task_id = filed(&mut state, &project_id, "atomic review")["id"]
        .as_str()
        .unwrap()
        .to_string();
    save_review(&state, &task_id, &workspace_id);
    let before = read_task(&mut state, &task_id);
    state.tracker_store().unwrap().fail_next_write();
    let failed = state.handle(req(
        "tasks.update",
        json!({ "task_id": task_id, "status": "done", "body": "do not save" }),
    ));
    assert_eq!(failed["ok"], false, "{failed}");
    assert_eq!(read_task(&mut state, &task_id), before);
    let review = state
        .tracker_store()
        .unwrap()
        .load_review(&task_id)
        .unwrap()
        .unwrap();
    assert_eq!(review.version, 1);
    assert_eq!(review.state, crate::reviews::records::ReviewState::Open);
}

#[test]
fn ordinary_tasks_still_move_to_done_from_rpc_and_mcp() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let rpc_task = filed(&mut state, &project_id, "ordinary rpc")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let rpc = state.handle(req(
        "tasks.update",
        json!({ "task_id": rpc_task, "status": "done" }),
    ));
    assert_eq!(rpc["ok"], true, "{rpc}");

    let agent = coding_agent(&mut state, &project_id, "agent");
    let mcp_task = filed(&mut state, &project_id, "ordinary mcp")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let mcp = call(
        &mut state,
        &agent,
        BridgeAction::TrackerMoveTask {
            task_id: mcp_task.clone(),
            status: "done".into(),
            track: None,
        },
    )
    .unwrap();
    assert_eq!(mcp["task"]["status"], "done");
}

#[test]
fn review_comment_anchor_accepts_only_commits_in_its_saved_directory_range() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, project_id) = tracked(tmp.path());
    let (_repo_home, repo_path) = init_repo();
    let repo = git2::Repository::open(&repo_path).unwrap();
    let base = repo.head().unwrap().target().unwrap();
    std::fs::write(repo_path.join("file.txt"), "new line\n").unwrap();
    git_in(&repo_path, &["add", "."]);
    git_in(&repo_path, &["commit", "-m", "anchored change"]);
    let head = repo.head().unwrap().target().unwrap();
    let task_id = filed(&mut state, &project_id, "commit anchors")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let snapshot: ReviewSnapshot = serde_json::from_value(json!({
        "id":"anchor-snapshot", "number":0, "created_at":crate::store::now_rfc3339(),
        "author":{"kind":"user"}, "directories":[{
            "id":"anchor-directory", "source_id":"source", "name":"repo", "path":repo_path,
            "source_path":repo_path, "is_git":true, "status":"git", "common_git_dir":repo.commondir(),
            "base":{"kind":"configured", "name":"main", "oid":base.to_string()}, "head":head.to_string()
        }]
    })).unwrap();
    state
        .tracker_store()
        .unwrap()
        .save_review_snapshot(&task_id, "anchor-workspace", 0, snapshot)
        .unwrap();
    let mut anchor = json!({"snapshot_id":"anchor-snapshot", "directory_id":"anchor-directory", "path":"file.txt", "side":"new", "line":1});
    for commit in [
        None,
        Some(head.to_string()),
        Some(base.to_string()),
        Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into()),
    ] {
        anchor.as_object_mut().unwrap().remove("commit");
        if let Some(commit) = &commit {
            anchor["commit"] = json!(commit);
        }
        let response = state.handle(req(
            "tasks.comment",
            json!({"task_id":task_id,"body":"line comment","anchor":anchor}),
        ));
        let valid = commit.is_none() || commit.as_deref() == Some(head.to_string().as_str());
        assert_eq!(response["ok"], valid, "{response}");
        if valid {
            assert_eq!(
                response["result"]["comment"]["anchor"]["commit"],
                json!(commit)
            );
        }
    }
}
