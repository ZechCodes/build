//! A child's changes on its parent (#1222 S3): `subtask_added` and
//! `subtask_finished` on the parent's timeline, quiet and not unread; one
//! notice to the parent's agent assignee when its last required child is
//! Done; and the inbox row's parent digest.

use super::tracker::{filed, tracked};
use super::tracker_tools::coding_agent;
use super::*;
use crate::mcp::BridgeAction;

const ALL_DONE: &str = "All required sub-tasks of #1 are done — move it on when it is.";

fn id_of(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

fn child(state: &mut AppState, project: &str, parent: &str, title: &str, later: bool) -> String {
    let created = state.handle(req(
        "tasks.create",
        json!({ "project_id": project, "title": title, "parent_task_id": parent, "later": later }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    id_of(&created["result"]["task"])
}

fn parent_events(state: &mut AppState, task_id: &str) -> Vec<Value> {
    state.handle(req("tasks.get", json!({ "task_id": task_id })))["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| {
            entry["type"] == "event"
                && matches!(
                    entry["kind"].as_str(),
                    Some("subtask_added" | "subtask_finished")
                )
        })
        .cloned()
        .collect()
}

fn move_to(state: &mut AppState, task_id: &str, status: &str) {
    let moved = state.handle(req(
        "tasks.update",
        json!({ "task_id": task_id, "status": status }),
    ));
    assert_eq!(moved["ok"], true, "{moved:?}");
}

fn inbox_row(state: &mut AppState, task_id: &str) -> Value {
    state.handle(req("board.list", json!({})))["result"]["items"]
        .as_array()
        .expect("the board answers items")
        .iter()
        .find(|row| row["kind"] == "tracker_task" && row["task_id"] == json!(task_id))
        .cloned()
        .unwrap_or_else(|| panic!("{task_id} has an inbox row"))
}

fn build_lines(state: &mut AppState, agent: &(String, String)) -> Vec<String> {
    let page = state.handle(req(
        "thread.page",
        json!({ "entity_id": agent.0, "agent_id": agent.1, "limit": 50 }),
    ));
    page["result"]["items"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item["type"] == "message" && item["data"]["from_build"] == true)
        .filter_map(|item| item["data"]["body"].as_str().map(str::to_string))
        .collect()
}

fn all_done_count(state: &mut AppState, agent: &(String, String)) -> usize {
    build_lines(state, agent)
        .iter()
        .filter(|line| line.as_str() == ALL_DONE)
        .count()
}

#[test]
fn a_child_says_it_was_added_and_finished_on_its_parent_without_making_it_unread() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    assert_eq!(
        state.handle(req("tasks.watch", json!({ "task_id": parent })))["ok"],
        true
    );
    let unread_before = inbox_row(&mut state, &parent)["unread"].clone();

    let piece = child(&mut state, &project, &parent, "piece", false);
    let someday = child(&mut state, &project, &parent, "someday", true);
    move_to(&mut state, &piece, "done");
    let closed = state.handle(req("tasks.close", json!({ "task_id": someday })));
    assert_eq!(closed["ok"], true, "{closed:?}");
    // Moving a finished child again is not a second finish.
    move_to(&mut state, &piece, "done");

    let events = parent_events(&mut state, &parent);
    let said: Vec<(String, Value)> = events
        .iter()
        .map(|event| {
            (
                event["kind"].as_str().unwrap().to_string(),
                event["payload"].clone(),
            )
        })
        .collect();
    assert_eq!(
        said,
        vec![
            (
                "subtask_added".into(),
                json!({ "task_id": piece, "number": 2, "later": false })
            ),
            (
                "subtask_added".into(),
                json!({ "task_id": someday, "number": 3, "later": true })
            ),
            (
                "subtask_finished".into(),
                json!({ "task_id": piece, "number": 2, "outcome": "done" })
            ),
            (
                "subtask_finished".into(),
                json!({ "task_id": someday, "number": 3, "outcome": "closed" })
            ),
        ]
    );
    assert!(
        events
            .iter()
            .all(|event| event["actor"] == json!({ "kind": "build" })),
        "{events:?}"
    );
    assert_eq!(
        inbox_row(&mut state, &parent)["unread"],
        unread_before,
        "a child's events do not light up its parent"
    );
}

#[test]
fn placing_an_existing_task_under_a_parent_adds_it_there() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    let loose = id_of(&filed(&mut state, &project, "loose"));
    move_to(&mut state, &loose, "done");

    let placed = state.handle(req(
        "tasks.update",
        json!({ "task_id": loose, "parent_task_id": parent }),
    ));
    assert_eq!(placed["ok"], true, "{placed:?}");

    let kinds: Vec<Value> = parent_events(&mut state, &parent)
        .iter()
        .map(|event| event["kind"].clone())
        .collect();
    assert_eq!(
        kinds,
        vec![json!("subtask_added")],
        "added, not finished again"
    );
}

#[test]
fn the_last_required_child_done_tells_the_parents_agent_once() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let holder = coding_agent(&mut state, &project, "holder");
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    let assigned = state.handle(req(
        "tasks.assign",
        json!({ "task_id": parent, "assignee": { "kind": "agent", "agent_id": holder.1 } }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned:?}");
    let first = child(&mut state, &project, &parent, "first", false);
    let second = child(&mut state, &project, &parent, "second", false);
    child(&mut state, &project, &parent, "someday", true);

    move_to(&mut state, &first, "done");
    assert_eq!(all_done_count(&mut state, &holder), 0, "one is still open");

    move_to(&mut state, &second, "done");
    assert_eq!(
        all_done_count(&mut state, &holder),
        1,
        "{:?}",
        build_lines(&mut state, &holder)
    );

    // A later child finishing, or a done child moved again, is not news.
    move_to(&mut state, &second, "done");
    assert_eq!(all_done_count(&mut state, &holder), 1);
}

#[test]
fn the_parents_agent_is_not_told_what_it_did_itself() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let holder = coding_agent(&mut state, &project, "holder");
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    let assigned = state.handle(req(
        "tasks.assign",
        json!({ "task_id": parent, "assignee": { "kind": "agent", "agent_id": holder.1 } }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned:?}");
    let only = child(&mut state, &project, &parent, "only", false);

    state
        .on_agent_mcp_action(
            &holder.0,
            &holder.1,
            BridgeAction::TrackerMoveTask {
                task_id: only,
                status: "done".into(),
                track: None,
            },
        )
        .expect("the holder finishes its own sub-task");

    assert_eq!(all_done_count(&mut state, &holder), 0);
}

#[test]
fn a_childs_inbox_row_names_its_parent() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    let piece = child(&mut state, &project, &parent, "piece", false);
    for task in [&parent, &piece] {
        assert_eq!(
            state.handle(req("tasks.watch", json!({ "task_id": task })))["ok"],
            true
        );
    }

    assert_eq!(
        inbox_row(&mut state, &piece)["parent"],
        json!({ "id": parent, "number": 1, "title": "the ask" })
    );
    let top = inbox_row(&mut state, &parent);
    assert!(
        top.get("parent").is_none() || top["parent"].is_null(),
        "{top:?}"
    );
}

#[test]
fn a_childs_events_leave_a_cleared_parent_row_where_it_was() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&root);
    let parent = id_of(&filed(&mut state, &project, "the ask"));
    assert_eq!(
        state.handle(req("tasks.watch", json!({ "task_id": parent })))["ok"],
        true
    );
    let store = state.tracker_store().unwrap();
    let mut saved = store.load_tracker_task(&parent).unwrap().unwrap();
    let last = match store
        .load_tracker_timeline(&parent)
        .unwrap()
        .last()
        .unwrap()
    {
        crate::tracker::TimelineEntry::Comment(comment) => comment.id.clone(),
        crate::tracker::TimelineEntry::Event(event) => event.id.clone(),
    };
    saved.read_through = Some(last.clone());
    saved.dismissed_through = Some(last);
    store.save_tracker_task_activity(&saved, &[], &[]).unwrap();
    let before = inbox_row(&mut state, &parent);
    assert_eq!(before["done_until_next"], true, "{before:?}");

    let piece = child(&mut state, &project, &parent, "piece", false);
    move_to(&mut state, &piece, "done");

    assert_eq!(parent_events(&mut state, &parent).len(), 2);
    let after = inbox_row(&mut state, &parent);
    for field in ["done_until_next", "anchor", "last_event"] {
        assert_eq!(after[field], before[field], "{field}: {after:?}");
    }
}

#[test]
fn done_keeps_the_task_and_other_recipients_when_one_tracker_save_fails() {
    use crate::thread::ThreadItem;
    use std::cell::Cell;
    use std::rc::Rc;

    let tmp = tempfile::tempdir().unwrap();
    let (_repo, mut state, project) = tracked(tmp.path());
    let actor = coding_agent(&mut state, &project, "actor");
    let holder = coding_agent(&mut state, &project, "parent holder");
    let tracker = coding_agent(&mut state, &project, "tracker");
    let failed = coding_agent(&mut state, &project, "failed tracker");

    let parent = id_of(&filed(&mut state, &project, "the ask"));
    let assigned = state.handle(req(
        "tasks.assign",
        json!({ "task_id": parent, "assignee": { "kind": "agent", "agent_id": holder.1 } }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned}");
    let task = child(&mut state, &project, &parent, "only required piece", false);
    for recipient in [&tracker, &failed] {
        state
            .on_agent_mcp_action(
                &recipient.0,
                &recipient.1,
                BridgeAction::TrackerTrackTask {
                    task_id: task.clone(),
                },
            )
            .unwrap();
    }

    let injected = Rc::new(Cell::new(false));
    let store = state.tracker_store().unwrap().clone();
    state.before_tracker_notice_save_for_test(&failed.1, {
        let injected = Rc::clone(&injected);
        let store = store.clone();
        move || {
            injected.set(true);
            store.fail_next_write();
        }
    });
    state
        .on_agent_mcp_action(
            &actor.0,
            &actor.1,
            BridgeAction::TrackerMoveTask {
                task_id: task.clone(),
                status: "done".into(),
                track: None,
            },
        )
        .unwrap();

    assert!(injected.get());
    assert_eq!(
        store.load_tracker_task(&task).unwrap().unwrap().status,
        "done"
    );
    assert_eq!(all_done_count(&mut state, &holder), 1);
    let messages = |recipient: &(String, String)| {
        state
            .agent_conversation(&recipient.0, Some(&recipient.1))
            .unwrap()
            .items
            .iter()
            .filter_map(|item| match item {
                ThreadItem::Message(message) => Some(message),
                _ => None,
            })
    };
    for (recipient, count) in [(&tracker, 1), (&failed, 0)] {
        assert_eq!(
            messages(recipient)
                .filter(|message| {
                    message
                        .task_notice
                        .as_ref()
                        .is_some_and(|notice| notice.action == "moved")
                        && message
                            .from_task
                            .as_ref()
                            .is_some_and(|source| source.task_id == task)
                })
                .count(),
            count
        );
    }
    let actions = messages(&actor)
        .filter(|message| {
            message
                .task_action
                .as_ref()
                .is_some_and(|action| action.task_id == task && action.action == "moved")
        })
        .count();
    assert_eq!(actions, 1);
}
