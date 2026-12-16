//! What the tracker pushes, and what it does without being asked (spec:
//! Tasks → Push, Automatic activity).

use super::project_agent::workspace;
use super::tracker::{filed, tracked, tracked_with_origin};
use super::*;
use crate::mcp::{DoneReport, DoneStatus};

fn task_id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

/// Simulate successful provider consumption, independently of queue settlement.
pub(super) fn consume_assignment_turns(state: &mut AppState) {
    let mut pending = state.take_pending_turns();
    while let Some((turn, mark)) = pending.next_turn() {
        if let Some(operation_id) = turn.operation_id.as_deref() {
            state.consume_task_completion_operation(&turn.owner, &turn.agent_id, operation_id);
        }
        mark.settle(state);
    }
}

/// The event kinds one task carries, in order.
fn event_kinds(state: &mut AppState, task_id: &str) -> Vec<String> {
    state.handle(req("tasks.get", json!({ "task_id": task_id })))["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["type"] == "event")
        .map(|entry| entry["kind"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// The comment bodies one task carries.
fn comment_bodies(state: &mut AppState, task_id: &str) -> Vec<String> {
    state.handle(req("tasks.get", json!({ "task_id": task_id })))["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["type"] == "comment")
        .map(|entry| entry["body"].as_str().unwrap_or_default().to_string())
        .collect()
}

fn report(status: DoneStatus, summary: &str) -> DoneReport {
    DoneReport {
        status,
        summary: summary.to_string(),
        message_id: None,
        failure_kind: None,
    }
}

fn complete_dispatched_task(state: &mut AppState, id: &str, workspace_id: &str) -> String {
    let handed = state.handle(req(
        "tasks.assign",
        json!({
            "task_id": id,
            "assignee": { "kind": "new_agent", "workspace_id": workspace_id }
        }),
    ));
    assert_eq!(handed["ok"], true, "{handed:?}");
    let dispatch = &handed["result"]["dispatch"];
    let entity_id = dispatch["entity_id"].as_str().unwrap();
    let agent_id = dispatch["agent_id"].as_str().unwrap();
    consume_assignment_turns(state);
    state.done_deferring_for_agent(
        entity_id,
        agent_id,
        report(DoneStatus::Completed, "My part is finished."),
    );
    agent_id.to_string()
}

fn subtask(state: &mut AppState, project: &str, parent: &str, title: &str, later: bool) -> String {
    let created = state.handle(req(
        "tasks.create",
        json!({ "project_id": project, "title": title, "parent_task_id": parent, "later": later }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    task_id(&created["result"]["task"])
}

fn start_review(state: &AppState, task_id: &str, workspace_id: &str) {
    state
        .tracker_store()
        .unwrap()
        .save_review_snapshot(
            task_id,
            workspace_id,
            0,
            crate::reviews::model::ReviewSnapshot {
                publication: None,
                id: format!("snapshot-{task_id}"),
                number: 0,
                created_at: crate::store::now_rfc3339(),
                author: crate::tracker::Actor::User,
                directories: Vec::new(),
            },
        )
        .unwrap();
}

// ------------------------------------------------------------------ push ---

/// A tracker write reaches a session subscribed to its project as a `changes`
/// frame naming the task that moved — the verb, the bus and the flusher wired
/// end to end.
#[tokio::test]
async fn a_tracker_write_is_pushed_to_a_subscription_on_its_project() {
    let (dir, repo) = init_repo();
    let (_state, handler, sender, mut rx, key) =
        super::push::greeted_push_session(&repo, dir.path());
    let board = handler.call(sender.clone(), req("board.list", json!({})));
    let project_id = board["result"]["projects"][0]["project_id"]
        .as_str()
        .expect("the QA daemon lists its repo as a project")
        .to_string();

    let subscribed = handler.call(
        sender.clone(),
        req(
            "changes.subscribe",
            json!({
                "subscription_id": "s-inbox",
                "scope": { "kind": "entity", "id": project_id },
                "kinds": ["tasks"],
            }),
        ),
    );
    assert_eq!(subscribed["ok"], true, "{subscribed:?}");
    assert_eq!(
        subscribed["result"]["watch"], "live",
        "tasks need no watcher, so a subscription for them is never polled"
    );
    super::push::settled_pushes(&mut rx, &key).await;

    let filed = handler.call(
        sender.clone(),
        req(
            "tasks.create",
            json!({ "project_id": project_id, "title": "pushed" }),
        ),
    );
    assert_eq!(filed["ok"], true, "{filed:?}");
    let id = filed["result"]["task"]["id"].as_str().unwrap().to_string();

    let pushed = super::push::settled_pushes(&mut rx, &key).await;
    let item = pushed
        .iter()
        .filter(|push| push["type"] == "changes")
        .flat_map(|push| push["items"].as_array().cloned().unwrap_or_default())
        .find(|item| item.get("tasks").is_some())
        .unwrap_or_else(|| panic!("no tasks item: {pushed:?}"));
    assert_eq!(
        item["entity_id"],
        project_id.as_str(),
        "a tasks item is about a project, not a work item"
    );
    assert_eq!(item["tasks"]["task_ids"], json!([id]));
    assert_eq!(item["tasks"]["truncated"], false);

    // And a comment on it pushes too, so a board follows the work.
    let said = handler.call(
        sender.clone(),
        req("tasks.comment", json!({ "task_id": id, "body": "a word" })),
    );
    assert_eq!(said["ok"], true, "{said:?}");
    let after = super::push::settled_pushes(&mut rx, &key).await;
    assert!(
        after
            .iter()
            .filter(|push| push["type"] == "changes")
            .flat_map(|push| push["items"].as_array().cloned().unwrap_or_default())
            .any(|item| item["tasks"]["task_ids"] == json!([id])),
        "{after:?}"
    );
}

// ----------------------------------------------------- automatic activity ---

/// An agent holding a dispatched task reports Complete: the task moves to In
/// review, and NOTHING is written on it as a comment.
#[test]
fn a_complete_from_the_agent_holding_a_task_moves_it_and_says_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let id = task_id(&filed(&mut state, &project_id, "Kanban drag"));
    let agent_id = complete_dispatched_task(&mut state, &id, &ws);

    assert_eq!(
        comment_bodies(&mut state, &id),
        Vec::<String>::new(),
        "a report is a message to the user, not a comment on the task"
    );
    let read = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(
        read["result"]["task"]["status"], "in_review",
        "Complete means ready to be looked at"
    );
    assert_eq!(
        read["result"]["task"]["state"], "open",
        "and not accepted — the agent does not close its own task"
    );
    let moved = state.handle(req("tasks.get", json!({ "task_id": id })))["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["kind"] == "moved" && entry["payload"]["by"] == "report")
        .cloned()
        .unwrap_or_else(|| panic!("no move by report"));
    assert_eq!(moved["payload"]["to"], "in_review");
    assert_eq!(
        moved["actor"],
        json!({ "kind": "agent", "agent_id": agent_id })
    );
}

#[test]
fn a_dispatched_complete_leaves_a_parent_in_progress_while_required_work_is_open() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&state_root);
    let ws = workspace(&mut state, &project, "here");
    let parent = task_id(&filed(&mut state, &project, "parent"));
    let child = subtask(&mut state, &project, &parent, "required work", false);
    let moved = state.handle(req(
        "tasks.update",
        json!({ "task_id": child, "status": "in_review" }),
    ));
    assert_eq!(moved["ok"], true, "{moved:?}");

    let agent_id = complete_dispatched_task(&mut state, &parent, &ws);

    let read = state.handle(req("tasks.get", json!({ "task_id": parent })));
    assert_eq!(read["result"]["task"]["subtasks"]["required"], 1);
    assert_eq!(read["result"]["task"]["subtasks"]["required_done"], 0);
    assert_eq!(read["result"]["task"]["status"], "in_progress");
    assert!(!read["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["kind"] == "moved" && entry["payload"]["by"] == "report"));
    assert!(!state.dispatched_task.contains_key(&agent_id));

    let explicit = state.handle(req(
        "tasks.update",
        json!({ "task_id": parent, "status": "in_review" }),
    ));
    assert_eq!(explicit["ok"], true, "{explicit:?}");
    assert_eq!(explicit["result"]["task"]["status"], "in_review");
}

#[test]
fn a_dispatched_complete_moves_a_parent_when_all_required_children_are_finished() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&state_root);
    let ws = workspace(&mut state, &project, "here");
    let parent = task_id(&filed(&mut state, &project, "parent"));
    let done = subtask(&mut state, &project, &parent, "finished work", false);
    let closed = subtask(&mut state, &project, &parent, "abandoned work", false);
    subtask(&mut state, &project, &parent, "optional work", true);
    let review = subtask(&mut state, &project, &parent, "review work", false);
    start_review(&state, &review, &ws);
    for (method, params) in [
        ("tasks.update", json!({ "task_id": done, "status": "done" })),
        ("tasks.close", json!({ "task_id": closed })),
    ] {
        let changed = state.handle(req(method, params));
        assert_eq!(changed["ok"], true, "{changed:?}");
    }

    complete_dispatched_task(&mut state, &parent, &ws);

    let read = state.handle(req("tasks.get", json!({ "task_id": parent })));
    assert_eq!(
        read["result"]["task"]["subtasks"],
        json!({ "required": 1, "required_done": 1, "later_open": 1, "reviews_open": 1, "asks_open": 0 })
    );
    assert_eq!(read["result"]["task"]["status"], "in_review");
    assert!(read["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["kind"] == "moved" && entry["payload"]["by"] == "report"));
}

#[test]
fn a_review_task_consumes_its_dispatch_marker_without_moving_on_report() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let reviewed = task_id(&filed(&mut state, &project_id, "reviewed"));
    let ordinary = task_id(&filed(&mut state, &project_id, "ordinary"));
    start_review(&state, &reviewed, &ws);

    for (id, expected) in [(&reviewed, "in_progress"), (&ordinary, "in_review")] {
        let handed = state.handle(req(
            "tasks.assign",
            json!({
                "task_id": id,
                "assignee": { "kind": "new_agent", "workspace_id": ws }
            }),
        ));
        assert_eq!(handed["ok"], true, "{handed:?}");
        let entity_id = handed["result"]["dispatch"]["entity_id"].as_str().unwrap();
        let agent_id = handed["result"]["dispatch"]["agent_id"].as_str().unwrap();
        let entity_id = entity_id.to_string();
        let agent_id = agent_id.to_string();
        consume_assignment_turns(&mut state);
        state.done_deferring_for_agent(
            &entity_id,
            &agent_id,
            report(DoneStatus::Completed, "done"),
        );
        let read = state.handle(req("tasks.get", json!({ "task_id": id })));
        assert_eq!(read["result"]["task"]["status"], expected);
        assert!(!state.dispatched_task.contains_key(&agent_id));
    }
    let timeline = state.handle(req("tasks.get", json!({ "task_id": reviewed })))["result"]
        ["timeline"]
        .as_array()
        .unwrap()
        .clone();
    assert!(!timeline
        .iter()
        .any(|entry| entry["kind"] == "moved" && entry["payload"]["by"] == "report"));
}

/// An agent whose turn stopped at a usage limit mid-task (#58) is still working
/// that task: through the hold, the lift and the resume turn, the marker the
/// dispatch set stays put, so the Complete the resumed turn reports moves the
/// card it was dispatched for. Pinned so a later change to WHEN the marker is
/// taken cannot drop it on the way through a limit.
#[test]
fn a_complete_after_a_usage_limit_still_moves_the_task_the_turn_was_dispatched_under() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let id = task_id(&filed(&mut state, &project_id, "Kanban drag"));
    let handed = state.handle(req(
        "tasks.assign",
        json!({
            "task_id": id,
            "assignee": { "kind": "new_agent", "workspace_id": ws }
        }),
    ));
    assert_eq!(handed["ok"], true, "{handed:?}");
    let dispatch = &handed["result"]["dispatch"];
    let entity_id = dispatch["entity_id"].as_str().unwrap().to_string();
    let agent_id = dispatch["agent_id"].as_str().unwrap().to_string();
    // The dispatch's own turn goes out and runs.
    consume_assignment_turns(&mut state);

    // It stops at the limit, then the human retries before the reported reset.
    let resets_at = time::OffsetDateTime::now_utc() + time::Duration::hours(1);
    let limited = crate::harness::SessionStatusSnapshot::new(crate::harness::AgentStatus::Waiting)
        .limited(crate::harness::usage_limit::UsageLimited {
            said: "You've hit your session limit · resets 6:20pm (America/New_York)".into(),
            resets_at: Some(resets_at),
        });
    let mut recorded = Default::default();
    state.record_usage_limit(&entity_id, &agent_id, &limited, &mut recorded);
    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": entity_id, "agent_id": agent_id, "body": "how is it going?" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let (_, mark) = state
        .take_pending_turns()
        .next_turn()
        .expect("retry goes before reset");
    mark.settle(&mut state);
    assert_eq!(
        state.dispatched_task.get(&agent_id),
        Some(&id),
        "through the retry"
    );

    // The limit lifts; the turn that resumes it runs.
    state.release_usage_limits_due_at(resets_at);
    let mut resumed = state.take_pending_turns();
    assert!(resumed.next_turn().is_some(), "the resumed turn goes");
    let running = crate::harness::SessionStatusSnapshot::new(crate::harness::AgentStatus::Working)
        .successful_response();
    state.record_usage_limit(&entity_id, &agent_id, &running, &mut recorded);
    assert_eq!(
        state.dispatched_task.get(&agent_id),
        Some(&id),
        "through the resume turn"
    );

    state.done_deferring_for_agent(
        &entity_id,
        &agent_id,
        report(DoneStatus::Completed, "Fixed the drop handler race."),
    );

    let read = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(
        read["result"]["task"]["status"], "in_review",
        "the Complete after the limit moves the dispatched task"
    );
}

/// Blocked leaves the card where it is: blocked is not ready to be looked at,
/// and a board that said it was would waste a reviewer's time. It writes no
/// comment either, so a Blocked report touches the task not at all.
#[test]
fn a_blocked_report_leaves_the_card_where_it_is_and_says_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let id = task_id(&filed(&mut state, &project_id, "one"));
    let handed = state.handle(req(
        "tasks.assign",
        json!({ "task_id": id, "assignee": { "kind": "new_agent", "workspace_id": ws } }),
    ));
    let dispatch = &handed["result"]["dispatch"];
    let entity_id = dispatch["entity_id"].as_str().unwrap().to_string();
    let agent_id = dispatch["agent_id"].as_str().unwrap().to_string();
    let before = event_kinds(&mut state, &id).len();

    state.done_deferring_for_agent(
        &entity_id,
        &agent_id,
        report(DoneStatus::Blocked, "The fixture will not build."),
    );

    assert_eq!(comment_bodies(&mut state, &id), Vec::<String>::new());
    let read = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(
        read["result"]["task"]["status"], "in_progress",
        "blocked is not ready to be looked at"
    );
    assert_eq!(
        event_kinds(&mut state, &id).len(),
        before,
        "and nothing claims it moved"
    );
}

/// An agent that holds no task reports as it always has, and nothing is
/// written anywhere.
#[test]
fn an_agent_holding_no_task_writes_on_none() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let id = task_id(&filed(&mut state, &project_id, "nobody holds this"));

    let conversation = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ));
    let entity_id = conversation["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let added = state.handle(req("agent.add", json!({ "entity_id": entity_id })));
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap().to_string();

    state.done_deferring_for_agent(
        &entity_id,
        &agent_id,
        report(DoneStatus::Completed, "Did something unrelated."),
    );

    assert!(
        comment_bodies(&mut state, &id).is_empty(),
        "an unassigned task hears nothing"
    );
    assert_eq!(event_kinds(&mut state, &id), vec!["created"]);
}

/// A merged branch finish completes active tasks that link its workspace.
#[test]
fn merged_branch_finish_completes_active_tasks_that_link_its_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let elsewhere = workspace(&mut state, &project_id, "elsewhere");
    let branch = state.handle(req("workspace.get", json!({ "workspace_id": ws })))["result"]
        ["directories"][0]["branch"]
        .as_str()
        .unwrap()
        .to_string();
    let run_id = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    state.runs.get_mut(&run_id).unwrap().run.state = crate::run::RunState::Merged;

    let worked = task_id(&filed(&mut state, &project_id, "worked here"));
    link_task(&mut state, json!({ "task_id": worked, "workspace_id": ws }));
    let reviewed = task_id(&filed(&mut state, &project_id, "reviewed here"));
    link_task(
        &mut state,
        json!({ "task_id": reviewed, "workspace_id": ws }),
    );
    start_review(&state, &reviewed, &ws);
    let other = task_id(&filed(&mut state, &project_id, "worked elsewhere"));
    link_task(
        &mut state,
        json!({ "task_id": other, "workspace_id": elsewhere }),
    );
    let unlinked = task_id(&filed(&mut state, &project_id, "nowhere"));

    let finished = state.handle(req(
        "branch.finish",
        json!({ "project_id": project_id, "branch": branch, "action": "delete" }),
    ));
    assert_eq!(finished["ok"], true, "{finished:?}");

    let read = |state: &mut AppState, id: &str| {
        state.handle(req("tasks.get", json!({ "task_id": id })))["result"]["task"].clone()
    };
    let done = read(&mut state, &worked);
    assert_eq!(done["state"], "open", "Done projects the legacy open state");
    assert_eq!(done["status"], "done");
    assert!(done["done_at"].is_string());
    assert_eq!(done["closed_at"], Value::Null);
    assert_eq!(
        read(&mut state, &other)["state"],
        "open",
        "another workspace's"
    );
    assert_eq!(read(&mut state, &reviewed)["state"], "open");
    assert!(
        !event_kinds(&mut state, &reviewed).contains(&"closed".into()),
        "branch deletion may still be recorded, but the review task stays open"
    );
    assert_eq!(
        read(&mut state, &unlinked)["state"],
        "open",
        "and an unlinked one"
    );

    let why = state.handle(req("tasks.get", json!({ "task_id": worked })))["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["kind"] == "moved" && entry["payload"]["to"] == "done")
        .cloned()
        .expect("workspace completion recorded a move to Done");
    assert_eq!(why["payload"]["reason"], "workspace_finished");
    assert_eq!(why["payload"]["workspace_id"], ws.as_str());
}

#[test]
fn merged_workspace_finish_closes_the_parent_after_the_child_clears_its_stall() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "merged parent and child");
    let ensured = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ));
    let run_id = ensured["result"]["run_id"].as_str().unwrap();
    state.runs.get_mut(run_id).unwrap().run.state = crate::run::RunState::Merged;

    let parent = task_id(&filed(&mut state, &project_id, "Stalled parent"));
    let child = subtask(&mut state, &project_id, &parent, "Newer child", false);
    for id in [&parent, &child] {
        let linked = link_task(&mut state, json!({ "task_id": id, "workspace_id": ws }));
        assert_eq!(linked["ok"], true, "{linked}");
    }
    let moved = state.handle(req(
        "tasks.update",
        json!({ "task_id": parent, "status": "in_progress" }),
    ));
    assert_eq!(moved["ok"], true, "{moved}");

    let store = state.tracker_store().unwrap().clone();
    let project_key = &state.projects.get(&project_id).unwrap().project_key;
    let marker = crate::store::now_rfc3339();
    assert!(store
        .apply_task_stall_sweep(
            project_key,
            &store.task_stall_facts(project_key).unwrap(),
            &[crate::store::TaskStallChange {
                task_id: parent.clone(),
                idle_secs: Some(3_600),
            }],
            &marker,
        )
        .unwrap());
    let load = |id| store.load_tracker_task(id).unwrap().unwrap();
    assert_eq!(load(&parent).stalled.as_deref(), Some(marker.as_str()));
    assert!(load(&child).number > load(&parent).number);

    let finished = state.handle(req("workspace.finish", json!({ "workspace_id": ws })));
    assert_eq!(finished["ok"], true, "{finished}");

    assert_eq!(load(&child).state, crate::tracker::TaskState::Closed);
    let parent = load(&parent);
    assert_eq!(parent.stalled, None);
    assert_eq!(parent.state, crate::tracker::TaskState::Closed);
}

/// When no live run owns an adopted workspace, its merged history must agree
/// with the branch row and the linked task’s successful completion.
#[test]
fn merged_then_abandoned_runs_show_merged_and_close_linked_task() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "two finished runs");
    let branch = state.handle(req("workspace.get", json!({ "workspace_id": ws })))["result"]
        ["directories"][0]["branch"]
        .as_str()
        .unwrap()
        .to_string();

    let merged_id = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    state.runs.get_mut(&merged_id).unwrap().run.state = crate::run::RunState::Merged;
    let abandoned_id = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(merged_id, abandoned_id);
    state.runs.get_mut(&abandoned_id).unwrap().run.state = crate::run::RunState::Abandoned;
    let workspace = state.workspaces.get(&ws).unwrap();
    assert_eq!(state.workspace_conversation_owner(workspace), None);

    let linked = task_id(&filed(&mut state, &project_id, "implemented here"));
    let answer = link_task(&mut state, json!({ "task_id": linked, "workspace_id": ws }));
    assert_eq!(answer["ok"], true, "{answer:?}");

    let board = state.handle(req("board.list", json!({})));
    assert_eq!(board["ok"], true, "{board:?}");
    let rows = board["result"]["items"].as_array().unwrap();
    let matching: Vec<&Value> = rows
        .iter()
        .filter(|row| row["run_id"] == merged_id || row["run_id"] == abandoned_id)
        .collect();
    assert_eq!(matching.len(), 1, "{board:?}");
    assert_eq!(matching[0]["state"], "merged", "{board:?}");
    assert_eq!(matching[0]["run_id"], merged_id, "{board:?}");

    let finished = state.handle(req(
        "branch.finish",
        json!({ "project_id": project_id, "branch": branch, "action": "delete" }),
    ));
    assert_eq!(finished["ok"], true, "{finished:?}");
    let read = state.handle(req("tasks.get", json!({ "task_id": linked })));
    assert_eq!(read["result"]["task"]["status"], "done", "{read:?}");
    assert!(read["result"]["task"]["done_at"].is_string());
    assert!(event_kinds(&mut state, &linked).contains(&"moved".to_string()));
}

fn assert_workspace_run_row(
    state: &mut AppState,
    visible_run_id: &str,
    other_run_id: &str,
    expected_state: &str,
) {
    let direct_row = state
        .branch_candidate_from_run(visible_run_id, &Value::Null)
        .row;
    assert_eq!(direct_row["state"], expected_state, "{direct_row:?}");
    let board = state.handle(req("board.list", json!({})));
    assert_eq!(board["ok"], true, "{board:?}");
    let rows: Vec<&Value> = board["result"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["run_id"] == visible_run_id || row["run_id"] == other_run_id)
        .collect();
    assert_eq!(rows.len(), 1, "{board:?}");
    assert_eq!(rows[0]["run_id"], visible_run_id, "{board:?}");
    assert_eq!(rows[0]["state"], expected_state, "{board:?}");
}

fn assert_hidden_merged_run_agrees_with_finish(merged_first: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "hidden merged run");
    let branch = state.handle(req("workspace.get", json!({ "workspace_id": ws })))["result"]
        ["directories"][0]["branch"]
        .as_str()
        .unwrap()
        .to_string();

    let mut run_ids = Vec::new();
    for _ in 0..2 {
        let run_id = state.handle(req(
            "workspace.ensure_conversation",
            json!({ "workspace_id": ws }),
        ))["result"]["run_id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(!run_ids.contains(&run_id));
        let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
        assert_eq!(added["ok"], true, "{added:?}");
        let run_state = if run_ids.is_empty() == merged_first {
            crate::run::RunState::Merged
        } else {
            crate::run::RunState::Abandoned
        };
        state.runs.get_mut(&run_id).unwrap().run.state = run_state;
        if run_state == crate::run::RunState::Merged {
            for agent in state.runs.get_mut(&run_id).unwrap().agents.iter_mut() {
                agent.watched = false;
            }
        }
        run_ids.push(run_id);
    }
    let merged_id = run_ids
        .iter()
        .find(|run_id| state.runs.get(*run_id).unwrap().run.state == crate::run::RunState::Merged)
        .unwrap();
    let abandoned_id = run_ids
        .iter()
        .find(|run_id| {
            state.runs.get(*run_id).unwrap().run.state == crate::run::RunState::Abandoned
        })
        .unwrap();
    let workspace = state.workspaces.get(&ws).unwrap();
    assert_eq!(state.workspace_conversation_owner(workspace), None);
    assert_eq!(
        state.preferred_workspace_run_state(&project_id, &workspace.root, None),
        Some(crate::run::RunState::Merged),
        "the root/project fallback works before workspace registration"
    );

    let linked = task_id(&filed(&mut state, &project_id, "implemented here"));
    let answer = link_task(&mut state, json!({ "task_id": linked, "workspace_id": ws }));
    assert_eq!(answer["ok"], true, "{answer:?}");

    assert_workspace_run_row(&mut state, abandoned_id, merged_id, "merged");

    let finished = state.handle(req(
        "branch.finish",
        json!({ "project_id": project_id, "branch": branch, "action": "delete" }),
    ));
    assert_eq!(finished["ok"], true, "{finished:?}");
    let read = state.handle(req("tasks.get", json!({ "task_id": linked })));
    assert_eq!(read["result"]["task"]["status"], "done", "{read:?}");
}

#[test]
fn hidden_merged_run_and_visible_abandoned_run_agree_with_finish_in_both_orders() {
    for merged_first in [true, false] {
        assert_hidden_merged_run_agrees_with_finish(merged_first);
    }
}

/// The workspace selector may see two states with the same finish outcome.
/// Whichever one supplies the row must keep its own more specific state.
fn assert_visible_run_state_with_hidden_peer(
    state: &mut AppState,
    ordered: &[String],
    visible_index: usize,
    visible_state: crate::run::RunState,
    hidden_state: crate::run::RunState,
    expected: &str,
) {
    let hidden_index = 1 - visible_index;
    state
        .runs
        .get_mut(&ordered[visible_index])
        .unwrap()
        .run
        .state = visible_state;
    state
        .runs
        .get_mut(&ordered[hidden_index])
        .unwrap()
        .run
        .state = hidden_state;
    for (index, run_id) in ordered.iter().enumerate() {
        for agent in state.runs.get_mut(run_id).unwrap().agents.iter_mut() {
            agent.watched = index == visible_index;
        }
    }
    assert_workspace_run_row(
        state,
        &ordered[visible_index],
        &ordered[hidden_index],
        expected,
    );
}

#[test]
fn a_run_row_keeps_its_state_when_workspace_outcome_ties() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "same outcome class");
    let first_id = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let added = state.handle(req("agent.add", json!({ "entity_id": first_id })));
    assert_eq!(added["ok"], true, "{added:?}");
    state.runs.get_mut(&first_id).unwrap().run.state = crate::run::RunState::Merged;
    let second_id = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(first_id, second_id);
    let added = state.handle(req("agent.add", json!({ "entity_id": second_id })));
    assert_eq!(added["ok"], true, "{added:?}");

    // Read the real HashMap iterator order, then place the visible run at
    // both positions. The hidden peer must not rename the visible row.
    let ordered: Vec<String> = state
        .runs
        .keys()
        .filter(|id| **id == first_id || **id == second_id)
        .cloned()
        .collect();
    assert_eq!(ordered.len(), 2);
    for (visible, hidden, expected) in [
        (
            crate::run::RunState::Building,
            crate::run::RunState::Review,
            "building",
        ),
        (
            crate::run::RunState::Abandoned,
            crate::run::RunState::Archived,
            "abandoned",
        ),
    ] {
        for visible_index in [0, 1] {
            assert_visible_run_state_with_hidden_peer(
                &mut state,
                &ordered,
                visible_index,
                visible,
                hidden,
                expected,
            );
        }
    }
}

/// Finishing before merge removes the branch but keeps its linked tasks live.
#[test]
fn unmerged_branch_finish_leaves_linked_tasks_open() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "unmerged");
    let branch = state.handle(req("workspace.get", json!({ "workspace_id": ws })))["result"]
        ["directories"][0]["branch"]
        .as_str()
        .unwrap()
        .to_string();
    let earlier_run_id = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    state.runs.get_mut(&earlier_run_id).unwrap().run.state = crate::run::RunState::Merged;
    let run_id = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(run_id, earlier_run_id, "a new review owns this workspace");
    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    assert_eq!(added["ok"], true, "{added:?}");
    state.runs.get_mut(&run_id).unwrap().run.state = crate::run::RunState::Review;
    assert_workspace_run_row(&mut state, &run_id, &earlier_run_id, "review");

    for agent in state.runs.get_mut(&run_id).unwrap().agents.iter_mut() {
        agent.watched = false;
    }
    let root = &state.workspaces.get(&ws).unwrap().root;
    assert_eq!(
        state.preferred_workspace_run_state(&project_id, root, None),
        Some(crate::run::RunState::Review),
    );

    assert_workspace_run_row(&mut state, &earlier_run_id, &run_id, "review");

    let linked = ["first linked task", "second linked task"]
        .map(|title| task_id(&filed(&mut state, &project_id, title)));
    for id in &linked {
        let answer = link_task(&mut state, json!({ "task_id": id, "workspace_id": ws }));
        assert_eq!(answer["ok"], true, "{answer:?}");
    }

    let finished = state.handle(req(
        "branch.finish",
        json!({ "project_id": project_id, "branch": branch, "action": "delete" }),
    ));
    assert_eq!(finished["ok"], true, "{finished:?}");
    assert_eq!(finished["result"]["branch_deleted"], true, "{finished:?}");

    for id in linked {
        let read = state.handle(req("tasks.get", json!({ "task_id": id })));
        assert_eq!(read["result"]["task"]["state"], "open", "{read:?}");
        assert_eq!(read["result"]["task"]["closed_at"], Value::Null);
        assert!(!event_kinds(&mut state, &id).contains(&"closed".to_string()));
    }
}

/// The task keeps an author's harness and name after Done removes the
/// workspace and the conversation that originally supplied them.
fn assert_historian_identity(identity: &Value, workspace_id: &str, available: bool) {
    assert_eq!(identity["name"], "Historian");
    assert_eq!(identity["ordinal"], 1);
    assert_eq!(identity["provider"], "pi");
    assert_eq!(identity["workspace_id"], workspace_id);
    assert_eq!(identity["workspace_name"], "identity checkout");
    assert_eq!(identity["available"], available);
}

#[test]
fn task_identity_survives_workspace_finish() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "identity checkout");
    let id = task_id(&filed(&mut state, &project_id, "identity in history"));
    let linked = link_task(&mut state, json!({ "task_id": id, "workspace_id": ws }));
    assert_eq!(linked["ok"], true, "{linked:?}");
    let ensured = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ));
    let entity_id = ensured["result"]["entity_id"].as_str().unwrap().to_string();
    let added = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "provider": "pi" }),
    ));
    assert_eq!(added["ok"], true, "{added:?}");
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    state
        .set_agent_name(&entity_id, &agent_id, "Historian")
        .unwrap();
    state
        .on_agent_mcp_action(
            &entity_id,
            &agent_id,
            crate::mcp::BridgeAction::TrackerCommentTask {
                task_id: id.clone(),
                body: "The fix is here.".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                notify_user: None,
                mention_user: None,
            },
        )
        .expect("agent comments");
    // This record predates identity snapshots: the timeline still knows the
    // author. Reads derive it; startup/removal preparation persists it.
    let mut old = state
        .tracker_store()
        .unwrap()
        .load_tracker_task(&id)
        .unwrap()
        .unwrap();
    old.identities.clear();
    state
        .tracker_store()
        .unwrap()
        .save_tracker_task_activity(&old, &[], &[])
        .unwrap();
    let before = state.handle(req("tasks.get", json!({ "task_id": id })));
    let identity = &before["result"]["task"]["identities"][&agent_id];
    assert_historian_identity(identity, &ws, true);
    assert!(
        state
            .tracker_store()
            .unwrap()
            .load_tracker_task(&id)
            .unwrap()
            .unwrap()
            .identities
            .is_empty(),
        "read does not backfill the legacy record"
    );
    state.migrate_task_read_fields().unwrap();
    assert_eq!(
        state
            .tracker_store()
            .unwrap()
            .load_tracker_task(&id)
            .unwrap()
            .unwrap()
            .identities[&agent_id]
            .name
            .as_deref(),
        Some("Historian"),
        "the old author's backfill is durable"
    );

    let reassigned = state.handle(req(
        "tasks.assign",
        json!({ "task_id": id, "assignee": { "kind": "user" } }),
    ));
    assert_eq!(reassigned["ok"], true, "{reassigned:?}");
    assert_eq!(
        reassigned["result"]["task"]["identities"][&agent_id]["name"], "Historian",
        "reassignment retains the earlier author"
    );

    let finished = state.handle(req("workspace.finish", json!({ "workspace_id": ws })));
    assert_eq!(finished["ok"], true, "{finished:?}");
    let after = state.handle(req("tasks.get", json!({ "task_id": id })));
    let identity = &after["result"]["task"]["identities"][&agent_id];
    assert_historian_identity(identity, &ws, false);
    let listed = state.handle(req("tasks.list", json!({ "project_id": project_id })));
    assert_eq!(
        listed["result"]["tasks"][0]["identities"][&agent_id],
        *identity
    );
}

#[test]
fn user_create_captures_prose_agent_before_workspace_finish() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "prose checkout");
    let ensured = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ));
    let entity_id = ensured["result"]["entity_id"].as_str().unwrap();
    let added = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "provider": "pi" }),
    ));
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap();
    state
        .set_agent_name(entity_id, agent_id, "Prose agent")
        .unwrap();
    let created = state.handle(req(
        "tasks.create",
        json!({ "project_id": project_id, "title": "Prose reference", "body": format!("Ask @agent:{agent_id}.") }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    let id = created["result"]["task"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        state
            .tracker_store()
            .unwrap()
            .load_tracker_task(&id)
            .unwrap()
            .unwrap()
            .identities[agent_id]
            .name
            .as_deref(),
        Some("Prose agent")
    );
    let finished = state.handle(req("workspace.finish", json!({ "workspace_id": ws })));
    assert_eq!(finished["ok"], true, "{finished:?}");
    let after = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(
        after["result"]["task"]["identities"][agent_id]["name"],
        "Prose agent"
    );
    assert_eq!(
        after["result"]["task"]["identities"][agent_id]["available"],
        false
    );
}

/// A failed migration must leave both the roster and automatic task state
/// untouched, before deferred filesystem work starts.
fn refuse_removal_if_identity_save_fails(
    state: &mut AppState,
    state_root: &Path,
    removal: &str,
    params: &Value,
    roster: &Value,
    linked_task_id: &str,
) {
    let store = state.tracker_store().unwrap();
    let linked_before = store.load_tracker_task(linked_task_id).unwrap().unwrap();
    let history_before = store.load_tracker_timeline(linked_task_id).unwrap();
    let connection = rusqlite::Connection::open(state_root.join("store/build.db")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER refuse_identity_save BEFORE UPDATE ON tracker_tasks
         WHEN json_extract(OLD.record, '$.title') = 'Unread history'
         BEGIN SELECT RAISE(FAIL, 'identity snapshot refused'); END;",
        )
        .unwrap();
    let refused = state.handle(req(removal, params.clone()));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(
        refused["error"]
            .to_string()
            .contains("identity snapshot refused"),
        "{refused:?}"
    );
    let workspace = state
        .workspaces
        .get(roster["workspace_id"].as_str().unwrap())
        .unwrap();
    assert!(workspace.root.exists());
    assert!(state
        .entity_agents(roster["entity_id"].as_str().unwrap())
        .unwrap()
        .by_id(roster["agent_id"].as_str().unwrap())
        .is_some());
    assert!(state.deferred_work.is_none());
    let store = state.tracker_store().unwrap();
    assert_eq!(
        store
            .load_tracker_task(linked_task_id)
            .unwrap()
            .unwrap()
            .closed_at,
        linked_before.closed_at
    );
    assert_eq!(
        store.load_tracker_timeline(linked_task_id).unwrap(),
        history_before
    );
    connection
        .execute_batch("DROP TRIGGER refuse_identity_save")
        .unwrap();
}

/// The upgrade must not require visiting a task before its actor leaves.
/// Neither workspace links nor open state determine which history we retain.
#[test]
fn unread_legacy_identities_survive_roster_removal() {
    for removal in ["workspace.finish", "workspace.delete", "agent.remove"] {
        for closed in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let state_root = std::fs::canonicalize(tmp.path()).unwrap();
            let (mut state, project_id) = tracked_with_origin(&state_root);
            let ws = workspace(&mut state, &project_id, "identity checkout");
            let ensured = state.handle(req(
                "workspace.ensure_conversation",
                json!({ "workspace_id": ws }),
            ));
            let entity_id = ensured["result"]["entity_id"].as_str().unwrap().to_string();
            let added = state.handle(req(
                "agent.add",
                json!({ "entity_id": entity_id, "provider": "pi" }),
            ));
            let agent_id = added["result"]["agent"]["id"].as_str().unwrap().to_string();
            state
                .set_agent_name(&entity_id, &agent_id, "Historian")
                .unwrap();
            let id = task_id(&filed(&mut state, &project_id, "Unread history"));
            state
                .on_agent_mcp_action(
                    &entity_id,
                    &agent_id,
                    crate::mcp::BridgeAction::TrackerCommentTask {
                        task_id: id.clone(),
                        body: "The fix is here.".into(),
                        refs: Vec::new(),
                        track: Some(false),
                        attachments: Vec::new(),
                        notify_user: None,
                        mention_user: None,
                    },
                )
                .unwrap();
            if closed {
                let result = state.handle(req("tasks.close", json!({ "task_id": id })));
                assert_eq!(result["ok"], true, "{result:?}");
            }
            let linked_id = task_id(&filed(&mut state, &project_id, "Linked work"));
            let linked = link_task(
                &mut state,
                json!({
                    "task_id": linked_id, "workspace_id": ws,
                }),
            );
            assert_eq!(linked["ok"], true, "{linked:?}");
            let store = state.tracker_store().unwrap();
            let mut old = store.load_tracker_task(&id).unwrap().unwrap();
            assert!(old.links.workspace_ids.is_empty());
            old.identities.clear();
            store.save_tracker_task_activity(&old, &[], &[]).unwrap();
            let timeline_before = store.load_tracker_timeline(&id).unwrap();
            // No task read/write between the simulated upgrade and removal.
            let roster = json!({
                "workspace_id": ws, "entity_id": entity_id, "agent_id": agent_id,
            });
            let params = match removal {
                "agent.remove" => json!({ "entity_id": entity_id, "agent_id": agent_id }),
                _ => json!({ "workspace_id": ws }),
            };
            refuse_removal_if_identity_save_fails(
                &mut state,
                &state_root,
                removal,
                &params,
                &roster,
                &linked_id,
            );
            let removed = state.handle(req(removal, params));
            assert_eq!(
                removed["ok"], true,
                "{removal}, closed={closed}: {removed:?}"
            );
            let saved = state
                .tracker_store()
                .unwrap()
                .load_tracker_task(&id)
                .unwrap()
                .unwrap();
            assert_eq!(
                saved
                    .identities
                    .get(&agent_id)
                    .and_then(|actor| actor.name.as_deref()),
                Some("Historian"),
                "{removal}, closed={closed}: backfill must precede removal"
            );
            assert_eq!(saved.updated_at, old.updated_at);
            assert_eq!(saved.closed_at, old.closed_at);
            assert_eq!(
                state
                    .tracker_store()
                    .unwrap()
                    .load_tracker_timeline(&id)
                    .unwrap(),
                timeline_before
            );
            let after = state.handle(req("tasks.get", json!({ "task_id": id })));
            assert_historian_identity(
                &after["result"]["task"]["identities"][&agent_id],
                &ws,
                false,
            );
            let listed = state.handle(req("tasks.list", json!({ "project_id": project_id })));
            let row = listed["result"]["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .find(|task| task["id"] == id)
                .unwrap();
            assert_historian_identity(&row["identities"][&agent_id], &ws, false);
        }
    }
}

#[test]
fn old_actor_falls_back_to_stored_agent_without_live_roster() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "stored checkout");
    let ensured = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    ));
    let entity_id = ensured["result"]["entity_id"].as_str().unwrap().to_string();
    let added = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "provider": "pi" }),
    ));
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    state
        .set_agent_name(&entity_id, &agent_id, "Stored agent")
        .unwrap();
    let id = task_id(&filed(&mut state, &project_id, "Old actor"));
    let mut old = state
        .tracker_store()
        .unwrap()
        .load_tracker_task(&id)
        .unwrap()
        .unwrap();
    old.body = format!("Ask @agent:{agent_id}.");
    old.identities.clear();
    state
        .tracker_store()
        .unwrap()
        .save_tracker_task_activity(&old, &[], &[])
        .unwrap();
    let old = state
        .tracker_store()
        .unwrap()
        .load_tracker_task(&id)
        .unwrap()
        .unwrap();
    state.runs.remove(&entity_id);
    let answer = state.handle(req("tasks.get", json!({ "task_id": id })));
    let identity = &answer["result"]["task"]["identities"][&agent_id];
    assert_eq!(identity["name"], "Stored agent");
    assert_eq!(identity["provider"], "pi");
    assert_eq!(identity["workspace_name"], "stored checkout");
    assert_eq!(identity["available"], false);
    assert_eq!(
        state
            .tracker_store()
            .unwrap()
            .load_tracker_task(&id)
            .unwrap()
            .unwrap(),
        old,
        "reading a legacy actor leaves its durable task unchanged"
    );
    state.migrate_task_read_fields().unwrap();
    assert_eq!(
        state
            .tracker_store()
            .unwrap()
            .load_tracker_task(&id)
            .unwrap()
            .unwrap()
            .identities[&agent_id]
            .name
            .as_deref(),
        Some("Stored agent")
    );
}

/// A task already closed is left alone by a finish, so its `closed_at` and
/// its reason are not rewritten by a workspace going away later.
#[test]
fn a_finish_does_not_reclose_a_task_that_was_already_closed() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let id = task_id(&filed(&mut state, &project_id, "closed by hand"));
    link_task(&mut state, json!({ "task_id": id, "workspace_id": ws }));
    state.handle(req(
        "tasks.close",
        json!({ "task_id": id, "reason": "not doing this" }),
    ));
    let before = event_kinds(&mut state, &id);

    let finished = state.handle(req("workspace.finish", json!({ "workspace_id": ws })));
    assert_eq!(finished["ok"], true, "{finished:?}");

    assert_eq!(
        event_kinds(&mut state, &id),
        before,
        "a closed task is not closed twice"
    );
    let closed = state.handle(req("tasks.get", json!({ "task_id": id })));
    let reason = closed["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["kind"] == "closed")
        .unwrap()["payload"]["reason"]
        .clone();
    assert_eq!(reason, "not doing this", "the first reason stands");
}

/// Nothing an agent SAYS becomes a comment on a task — not a report, not a
/// message to another agent, not a message that names the task, and not one
/// sent while looking at it.
///
/// This is the whole of the rule that #35 exists for. A conversation message
/// is a conversation message; `comment_task` and `tasks.comment` are the two
/// things that write a comment, and they are the only two.
#[test]
fn nothing_an_agent_says_lands_on_the_task_as_a_comment() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let id = task_id(&filed(&mut state, &project_id, "Kanban drag"));
    let handed = state.handle(req(
        "tasks.assign",
        json!({ "task_id": id, "assignee": { "kind": "new_agent", "workspace_id": ws } }),
    ));
    let dispatch = &handed["result"]["dispatch"].clone();
    let entity_id = dispatch["entity_id"].as_str().unwrap().to_string();
    let agent_id = dispatch["agent_id"].as_str().unwrap().to_string();

    // A second agent of the project, to be written to.
    let (_owner, colleague) = super::project_agent::project_agent(&mut state, &project_id);

    // 1. A message naming the task by number, posted into the conversation.
    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": entity_id,
            "agent_id": agent_id,
            "body": "#1 Kanban drag is the one I am on; the drop handler races.",
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");

    // 2. A message sent while looking at that task.
    let looking = state.handle(req(
        "thread.post",
        json!({
            "entity_id": entity_id,
            "agent_id": agent_id,
            "body": "is this one done?",
            "viewing_context": {
                "version": 1,
                "items": [{
                    "kind": "task",
                    "task_id": id,
                    "number": 1,
                    "title": "Kanban drag"
                }]
            },
        }),
    ));
    assert_eq!(looking["ok"], true, "{looking:?}");

    // 3. The agent's outgoing message to another agent — the case seen on #32,
    //    where a report sent on with `message_agent` appeared as a comment.
    state
        .on_agent_mcp_action(
            &entity_id,
            &agent_id,
            crate::mcp::BridgeAction::MessageAgent {
                attachments: Vec::new(),
                agent_id: colleague.clone(),
                body: "Fixed the drop handler race on #1; nothing is blocked on me.".into(),
            },
        )
        .expect("an agent may write to a colleague");

    // 4. And its own end-of-turn report.
    state.done_deferring_for_agent(
        &entity_id,
        &agent_id,
        report(DoneStatus::Completed, "Fixed the drop handler race."),
    );

    assert_eq!(
        comment_bodies(&mut state, &id),
        Vec::<String>::new(),
        "only comment_task writes a comment"
    );

    // And the one thing that DOES write one still does.
    state
        .on_agent_mcp_action(
            &entity_id,
            &agent_id,
            crate::mcp::BridgeAction::TrackerCommentTask {
                task_id: id.clone(),
                body: "Said deliberately.".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                notify_user: None,
                mention_user: None,
            },
        )
        .expect("comment_task writes a comment");
    assert_eq!(
        comment_bodies(&mut state, &id),
        vec!["Said deliberately.".to_string()]
    );
}

/// A Complete moves the task the turn was dispatched under, and no other.
///
/// #48: an agent commonly holds a queue. The transport agent was assigned #30,
/// #31 and #41, worked the first two, and its report moved #41 — which nobody
/// had touched — to In review. It had to be moved back by hand.
#[test]
fn a_complete_moves_only_the_task_the_turn_was_dispatched_under() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let worked = task_id(&filed(&mut state, &project_id, "the one it was given"));
    let untouched = task_id(&filed(&mut state, &project_id, "still in its queue"));

    // Dispatched the first, which makes the agent.
    let handed = state.handle(req(
        "tasks.assign",
        json!({ "task_id": worked, "assignee": { "kind": "new_agent", "workspace_id": ws } }),
    ));
    let dispatch = &handed["result"]["dispatch"].clone();
    let entity_id = dispatch["entity_id"].as_str().unwrap().to_string();
    let agent_id = dispatch["agent_id"].as_str().unwrap().to_string();

    // And the second, which queues behind it. This is the last dispatch, so
    // the turn now running is the one it started.
    state.handle(req(
        "tasks.assign",
        json!({ "task_id": untouched, "assignee": { "kind": "agent", "agent_id": agent_id } }),
    ));

    let column = |state: &mut AppState, id: &str| {
        state.handle(req("tasks.get", json!({ "task_id": id })))["result"]["task"]["status"]
            .as_str()
            .unwrap()
            .to_string()
    };

    consume_assignment_turns(&mut state);
    state.done_deferring_for_agent(
        &entity_id,
        &agent_id,
        report(DoneStatus::Completed, "Did the second one."),
    );

    assert_eq!(
        column(&mut state, &untouched),
        "in_review",
        "the task this turn was dispatched under"
    );
    assert_eq!(
        column(&mut state, &worked),
        "in_progress",
        "and the one still in its queue is left exactly where it was"
    );

    // A second Complete in the same turn moves nothing more: the marker
    // belonged to that turn and the report was the end of it.
    state.done_deferring_for_agent(
        &entity_id,
        &agent_id,
        report(DoneStatus::Completed, "Still done."),
    );
    assert_eq!(column(&mut state, &worked), "in_progress");
}

/// A turn nobody dispatched moves nothing. A reviewer message, a notice, a
/// restart: a report on one of those says nothing about any task.
#[test]
fn a_report_on_a_turn_no_assignment_started_moves_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let ws = workspace(&mut state, &project_id, "here");
    let id = task_id(&filed(
        &mut state,
        &project_id,
        "assigned, not dispatched into this turn",
    ));
    let handed = state.handle(req(
        "tasks.assign",
        json!({ "task_id": id, "assignee": { "kind": "new_agent", "workspace_id": ws } }),
    ));
    let dispatch = &handed["result"]["dispatch"].clone();
    let entity_id = dispatch["entity_id"].as_str().unwrap().to_string();
    let agent_id = dispatch["agent_id"].as_str().unwrap().to_string();

    // The dispatch's own turn is reported and the card moves.
    consume_assignment_turns(&mut state);
    state.done_deferring_for_agent(
        &entity_id,
        &agent_id,
        report(DoneStatus::Completed, "Done."),
    );
    let read = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(read["result"]["task"]["status"], "in_review");

    // The user then says something and the agent answers. It still HOLDS the
    // task, but this turn was not about it.
    state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "status": "in_progress" }),
    ));
    state.handle(req(
        "thread.post",
        json!({ "entity_id": entity_id, "agent_id": agent_id, "body": "and what about the rail?" }),
    ));
    state.done_deferring_for_agent(
        &entity_id,
        &agent_id,
        report(DoneStatus::Completed, "The rail is fine."),
    );

    let read = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(
        read["result"]["task"]["status"], "in_progress",
        "no assignment started that turn, so nothing moved: {read:?}"
    );
}

/// Done that deleted an unmerged branch records the deletion while the linked
/// task stays open for more work.
#[test]
fn done_with_delete_logs_the_deleted_branch_on_the_linked_task() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = tracked_with_origin(&state_root);
    let ws = workspace(&mut state, &project_id, "delete branch");
    let branch = state.handle(req("workspace.get", json!({ "workspace_id": ws })))["result"]
        ["directories"][0]["branch"]
        .as_str()
        .unwrap()
        .to_string();
    let id = task_id(&filed(&mut state, &project_id, "implemented on a branch"));
    let untouched = task_id(&filed(&mut state, &project_id, "somewhere else"));
    let linked = link_task(&mut state, json!({ "task_id": id, "workspace_id": ws }));
    assert_eq!(linked["ok"], true, "{linked:?}");

    let finished = state.handle(req(
        "branch.finish",
        json!({ "project_id": project_id, "branch": branch, "action": "delete" }),
    ));
    assert_eq!(finished["ok"], true, "{finished:?}");
    assert_eq!(finished["result"]["branch_deleted"], true, "{finished:?}");

    let timeline =
        state.handle(req("tasks.get", json!({ "task_id": id })))["result"]["timeline"].clone();
    let logged = timeline
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["kind"] == "branch_deleted")
        .unwrap_or_else(|| panic!("the deletion is on the task: {timeline:?}"));
    assert_eq!(logged["payload"]["branch"], branch.as_str());
    assert_eq!(logged["payload"]["workspace_id"], ws.as_str());
    assert_eq!(
        state.handle(req("tasks.get", json!({ "task_id": id })))["result"]["task"]["state"],
        "open"
    );
    assert!(!event_kinds(&mut state, &id).contains(&"closed".to_string()));
    assert!(!event_kinds(&mut state, &untouched).contains(&"branch_deleted".to_string()));
}
