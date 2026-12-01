//! Where a task sits (#1217 S1): under a parent, top-level, or Later.
//!
//! One rule set reached four ways — `tasks.create`, `tasks.update`, MCP
//! `create_task` and MCP `place_task` (with `link_task.parent_task_id` as the
//! older spelling) — so each test drives the entries side by side and holds
//! them to the same answer.

use super::project_agent::{added_project, project_agent};
use super::tracker::{filed, refused, tracked};
use super::tracker_tools::{call, coding_agent};
use super::*;
use crate::mcp::DoneServer;

pub(super) type Who = (String, String);

/// One MCP tool call as a harness frames it, parsed by the server the agent
/// is shown and run against the app. A frame the parser refuses answers its
/// reply text as the error.
pub(super) fn mcp(
    state: &mut AppState,
    who: &Who,
    tool: &str,
    arguments: Value,
) -> Result<Value, String> {
    let frame = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": tool, "arguments": arguments }
    });
    let handled = DoneServer::for_owner(&who.1).handle_message(&frame.to_string());
    match handled.action {
        Some(action) => call(state, who, action),
        None => Err(handled.reply.unwrap_or_default()),
    }
}

fn id_of(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

fn detail(state: &mut AppState, task_id: &str) -> Value {
    let got = state.handle(req("tasks.get", json!({ "task_id": task_id })));
    assert_eq!(got["ok"], true, "{got:?}");
    got["result"].clone()
}

/// The payloads of a task's `placed` events, oldest first.
fn placed(state: &mut AppState, task_id: &str) -> Vec<Value> {
    detail(state, task_id)["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["kind"] == "placed")
        .map(|entry| entry["payload"].clone())
        .collect()
}

fn update(state: &mut AppState, params: Value) -> Value {
    let answered = state.handle(req("tasks.update", params));
    assert_eq!(answered["ok"], true, "{answered:?}");
    answered["result"]["task"].clone()
}

pub(super) fn quiet_device(state: &mut AppState) {
    let set = state.handle(req(
        "settings.set",
        json!({ "watch_agent_filed_tasks": false }),
    ));
    assert_eq!(set["ok"], true, "{set:?}");
}

/// A record written before `later` existed reads as required, and a required
/// task writes no `later` key, so old readers see the record they always did.
#[test]
fn an_old_record_without_later_reads_false() {
    let old = r#"{"id":"task-1","project_path":"/p","number":1,"title":"kept","body":"","state":"open","status":"ready","labels":[],"priority":"none","assignee":null,"links":{"workspace_ids":[],"branches":[],"commits":[],"conversation_ids":[],"parent_task_id":null},"trackers":[],"identities":{},"attachments":[],"created_by":{"kind":"user"},"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-02T00:00:00Z","closed_at":null}"#;
    let mut task: crate::tracker::Task = serde_json::from_str(old).expect("an old record reads");
    assert!(!task.later);
    let written = serde_json::to_value(&task).unwrap();
    assert!(written.get("later").is_none(), "{written}");
    task.later = true;
    let written = serde_json::to_value(&task).unwrap();
    assert_eq!(written["later"], true);
    let back: crate::tracker::Task = serde_json::from_value(written).unwrap();
    assert!(back.later);
}

/// `tasks.create` files a sub-task, a Later item, or both, and its timeline
/// says where it was put. A plain filing says nothing about placement.
#[test]
fn rpc_create_files_a_sub_task_and_a_later_item() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let parent = id_of(&filed(&mut state, &project_id, "the ask"));

    let created = state.handle(req(
        "tasks.create",
        json!({ "project_id": project_id, "title": "a piece",
                "parent_task_id": parent, "later": true }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    let child = &created["result"]["task"];
    assert_eq!(child["links"]["parent_task_id"], parent.as_str());
    assert_eq!(child["later"], true);
    let child = id_of(child);
    let kinds: Vec<Value> = detail(&mut state, &child)["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["kind"].clone())
        .collect();
    assert_eq!(kinds, vec![json!("created"), json!("placed")]);
    assert_eq!(
        placed(&mut state, &child),
        vec![json!({ "parent_task_id": parent, "later": true })]
    );

    let plain = state.handle(req(
        "tasks.create",
        json!({ "project_id": project_id, "title": "required", "later": false,
                "parent_task_id": null }),
    ));
    assert_eq!(plain["ok"], true, "{plain:?}");
    assert_ne!(plain["result"]["task"]["later"], true);
    assert!(placed(&mut state, &id_of(&plain["result"]["task"])).is_empty());
}

/// `tasks.update` places, moves, detaches and marks Later, one `placed`
/// event per change, and an update that changes nothing says nothing.
#[test]
fn rpc_update_places_moves_detaches_and_marks_later() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let first = id_of(&filed(&mut state, &project_id, "first"));
    let second = id_of(&filed(&mut state, &project_id, "second"));
    let piece = id_of(&filed(&mut state, &project_id, "piece"));

    let under = update(
        &mut state,
        json!({ "task_id": piece, "parent_task_id": first }),
    );
    assert_eq!(under["links"]["parent_task_id"], first.as_str());
    update(
        &mut state,
        json!({ "task_id": piece, "parent_task_id": second }),
    );
    let detached = update(
        &mut state,
        json!({ "task_id": piece, "parent_task_id": null }),
    );
    assert_eq!(detached["links"]["parent_task_id"], Value::Null);
    let later = update(&mut state, json!({ "task_id": piece, "later": true }));
    assert_eq!(later["later"], true);
    // Asking again, or editing something else, moves nothing.
    update(
        &mut state,
        json!({ "task_id": piece, "later": true, "parent_task_id": null }),
    );
    let retitled = update(&mut state, json!({ "task_id": piece, "title": "renamed" }));
    assert_eq!(retitled["later"], true);
    assert_eq!(retitled["links"]["parent_task_id"], Value::Null);

    assert_eq!(
        placed(&mut state, &piece),
        vec![
            json!({ "parent_task_id": first }),
            json!({ "parent_task_id": second, "from_parent_task_id": first }),
            json!({ "parent_task_id": null, "from_parent_task_id": second }),
            json!({ "later": true }),
        ]
    );
    // The old parent reads the detach as well as the new one the attach.
    let promoted = update(&mut state, json!({ "task_id": piece, "later": false }));
    assert_ne!(promoted["later"], true);
}

/// A parent is checked the same way whichever entry names it: never the task
/// itself, never a loop, never another project's task, never an unknown id.
/// A refused placement changes nothing.
#[test]
fn every_entry_refuses_self_cycle_foreign_and_unknown_parents() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let elsewhere = tempfile::tempdir().unwrap();
    let other_repo = init_repo_named(elsewhere.path(), "other");
    let other = added_project(&mut state, &std::fs::canonicalize(&other_repo).unwrap());
    let top = id_of(&filed(&mut state, &project_id, "top"));
    let below = id_of(&filed(&mut state, &project_id, "below"));
    update(
        &mut state,
        json!({ "task_id": below, "parent_task_id": top }),
    );
    let foreign = id_of(&filed(&mut state, &other, "foreign"));
    let worker = coding_agent(&mut state, &project_id, "placer");

    let rpc_create = |state: &mut AppState, parent: &str| {
        refused(
            state,
            "tasks.create",
            json!({ "project_id": project_id, "title": "x", "parent_task_id": parent }),
        )
    };
    assert!(rpc_create(&mut state, &foreign).contains("not in this task's project"));
    assert!(rpc_create(&mut state, "task-nobody").contains("unknown parent_task_id"));

    let rpc_update = |state: &mut AppState, parent: &str| {
        refused(
            state,
            "tasks.update",
            json!({ "task_id": top, "parent_task_id": parent }),
        )
    };
    assert!(rpc_update(&mut state, &top).contains("its own parent"));
    assert!(rpc_update(&mut state, &below).contains("close a loop"));
    assert!(rpc_update(&mut state, &foreign).contains("not in this task's project"));

    let made = mcp(
        &mut state,
        &worker,
        "create_task",
        json!({ "title": "x", "parent_task_id": foreign }),
    );
    assert!(made.unwrap_err().contains("not in this task's project"));
    for tool in ["place_task", "link_task"] {
        let to = |state: &mut AppState, parent: &str| {
            mcp(
                state,
                &worker,
                tool,
                json!({ "task_id": top, "parent_task_id": parent }),
            )
            .unwrap_err()
        };
        assert!(to(&mut state, &top).contains("its own parent"), "{tool}");
        assert!(to(&mut state, &below).contains("close a loop"), "{tool}");
        assert!(
            to(&mut state, &foreign).contains("not in this task's project"),
            "{tool}"
        );
    }
    // Another project's task is not this agent's to move at all.
    let moved = mcp(
        &mut state,
        &worker,
        "place_task",
        json!({ "task_id": foreign, "parent_task_id": null }),
    );
    assert!(moved.unwrap_err().contains("unknown task_id"));

    assert_eq!(
        detail(&mut state, &top)["task"]["links"]["parent_task_id"],
        Value::Null
    );
    assert!(placed(&mut state, &top).is_empty());
    assert_eq!(
        detail(&mut state, &foreign)["task"]["links"]["parent_task_id"],
        Value::Null
    );
}

/// With no parent, the coordinator files top-level work and any other agent
/// files Later unless it says otherwise; the answer says where it went.
#[test]
fn default_placement_follows_who_filed_it() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    quiet_device(&mut state);
    let coordinator = project_agent(&mut state, &project_id);
    let worker = coding_agent(&mut state, &project_id, "worker");

    let asked = mcp(
        &mut state,
        &coordinator,
        "create_task",
        json!({ "title": "an ask" }),
    )
    .unwrap();
    assert_eq!(asked["placed"], "top_level");
    assert_ne!(asked["task"]["later"], true);
    let ask = id_of(&asked["task"]);
    assert!(placed(&mut state, &ask).is_empty());

    let noticed = mcp(
        &mut state,
        &worker,
        "create_task",
        json!({ "title": "noticed" }),
    )
    .unwrap();
    assert_eq!(noticed["placed"], "later");
    assert_eq!(noticed["task"]["later"], true);
    assert_eq!(
        placed(&mut state, &id_of(&noticed["task"])),
        vec![json!({ "later": true })]
    );

    let direct = mcp(
        &mut state,
        &worker,
        "create_task",
        json!({ "title": "asked directly", "later": false }),
    )
    .unwrap();
    assert_eq!(direct["placed"], "top_level");
    assert_ne!(direct["task"]["later"], true);

    let piece = mcp(
        &mut state,
        &worker,
        "create_task",
        json!({ "title": "a piece", "parent_task_id": ask }),
    )
    .unwrap();
    assert_eq!(piece["placed"], "sub_task");
    assert_eq!(piece["task"]["links"]["parent_task_id"], ask.as_str());
    assert_ne!(
        piece["task"]["later"], true,
        "a sub-task is required by default"
    );

    let coordinator_later = mcp(
        &mut state,
        &coordinator,
        "create_task",
        json!({ "title": "someday", "later": true }),
    )
    .unwrap();
    assert_eq!(coordinator_later["placed"], "later");

    // The user's own filing is top-level, as it always was.
    let users = filed(&mut state, &project_id, "the user's");
    assert_ne!(users["later"], true);
}

/// `place_task` moves a task under another, back to the top, and in and out
/// of Later; `link_task.parent_task_id` writes the same `placed` event.
#[test]
fn place_task_moves_a_task_and_link_task_is_its_older_spelling() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let worker = coding_agent(&mut state, &project_id, "placer");
    let ask = id_of(&filed(&mut state, &project_id, "ask"));
    let piece = id_of(&filed(&mut state, &project_id, "piece"));

    let under = mcp(
        &mut state,
        &worker,
        "place_task",
        json!({ "task_id": piece, "parent_task_id": ask, "later": true }),
    )
    .unwrap();
    assert_eq!(under["task"]["links"]["parent_task_id"], ask.as_str());
    assert_eq!(under["task"]["later"], true);
    let top = mcp(
        &mut state,
        &worker,
        "place_task",
        json!({ "task_id": piece, "parent_task_id": null, "later": false }),
    )
    .unwrap();
    assert_eq!(top["task"]["links"]["parent_task_id"], Value::Null);
    assert_ne!(top["task"]["later"], true);
    let linked = mcp(
        &mut state,
        &worker,
        "link_task",
        json!({ "task_id": piece, "parent_task_id": ask }),
    )
    .unwrap();
    assert_eq!(linked["task"]["links"]["parent_task_id"], ask.as_str());

    assert_eq!(
        placed(&mut state, &piece),
        vec![
            json!({ "parent_task_id": ask, "later": true }),
            json!({ "parent_task_id": null, "from_parent_task_id": ask, "later": false }),
            json!({ "parent_task_id": ask }),
        ]
    );

    let nothing = mcp(
        &mut state,
        &worker,
        "place_task",
        json!({ "task_id": piece }),
    );
    assert!(nothing.unwrap_err().contains("Name at least one"));
    let extra = mcp(
        &mut state,
        &worker,
        "place_task",
        json!({ "task_id": piece, "status": "done" }),
    );
    assert!(extra.unwrap_err().contains("status is not a caller field"));
}

/// An agent's `notify_user` on a sub-task watches the top-level task it is
/// part of instead, and the answer names which; on a top-level task it
/// watches that task, and `mention_user` still watches the task it is on.
#[test]
fn notify_user_on_a_sub_task_watches_the_top_level_ancestor() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    quiet_device(&mut state);
    let coordinator = project_agent(&mut state, &project_id);
    let worker = coding_agent(&mut state, &project_id, "worker");
    let watched = |state: &mut AppState, id: &str| detail(state, id)["task"]["watched"] == true;
    let unwatch = |state: &mut AppState, id: &str| {
        let off = state.handle(req("tasks.unwatch", json!({ "task_id": id })));
        assert_eq!(off["ok"], true, "{off:?}");
    };

    let ask = id_of(
        &mcp(
            &mut state,
            &coordinator,
            "create_task",
            json!({ "title": "ask" }),
        )
        .unwrap()["task"],
    );
    let middle = mcp(
        &mut state,
        &worker,
        "create_task",
        json!({ "title": "middle", "parent_task_id": ask }),
    )
    .unwrap();
    let middle = id_of(&middle["task"]);
    assert!(!watched(&mut state, &ask));

    let leaf = mcp(
        &mut state,
        &worker,
        "create_task",
        json!({ "title": "leaf", "parent_task_id": middle, "notify_user": true }),
    )
    .unwrap();
    assert_eq!(leaf["watched_task_id"], ask.as_str());
    let leaf = id_of(&leaf["task"]);
    assert!(watched(&mut state, &ask), "the top-level ask is watched");
    assert!(!watched(&mut state, &leaf), "the sub-task is not");

    unwatch(&mut state, &ask);
    let said = mcp(
        &mut state,
        &worker,
        "comment_task",
        json!({ "task_id": leaf, "body": "done with the leaf", "notify_user": true }),
    )
    .unwrap();
    assert_eq!(said["watched_task_id"], ask.as_str());
    assert!(watched(&mut state, &ask));
    assert!(!watched(&mut state, &leaf));

    unwatch(&mut state, &ask);
    let moved = mcp(
        &mut state,
        &worker,
        "place_task",
        json!({ "task_id": leaf, "later": true, "notify_user": true }),
    )
    .unwrap();
    assert_eq!(moved["watched_task_id"], ask.as_str());
    assert!(watched(&mut state, &ask));

    // On the top-level task itself the watch is where it always was.
    unwatch(&mut state, &ask);
    let own = mcp(
        &mut state,
        &worker,
        "comment_task",
        json!({ "task_id": ask, "body": "on the ask", "notify_user": true }),
    )
    .unwrap();
    assert!(own.get("watched_task_id").is_none(), "{own}");
    assert!(watched(&mut state, &ask));

    // A question stays on the sub-task it asks about.
    let question = mcp(
        &mut state,
        &worker,
        "comment_task",
        json!({ "task_id": middle, "body": "which one?", "mention_user": true }),
    )
    .unwrap();
    assert!(question.get("watched_task_id").is_none(), "{question}");
    assert!(watched(&mut state, &middle));
}
