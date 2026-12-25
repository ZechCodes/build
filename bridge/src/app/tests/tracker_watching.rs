//! What the USER watches (spec: Tasks → Watching).
//!
//! Tracking is the agents' — `trackers`, and the notices a change delivers.
//! This is the person's: which tasks are in their inbox, how far they have
//! read one, and the row the inbox draws for it.

use super::project_agent::workspace;
use super::tracker::{filed, tracked};
use super::*;
use crate::mcp::BridgeAction;

fn task_id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

/// A coding agent on a workspace of this project, as `(entity_id, agent_id)`.
fn coding_agent(state: &mut AppState, project_id: &str, name: &str) -> (String, String) {
    let workspace_id = workspace(state, project_id, name);
    let conversation = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace_id }),
    ));
    let entity_id = conversation["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let added = state.handle(req("agent.add", json!({ "entity_id": entity_id })));
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    (entity_id, agent_id)
}

fn task(state: &mut AppState, task_id: &str) -> Value {
    state.handle(req("tasks.get", json!({ "task_id": task_id })))["result"]["task"].clone()
}

fn timeline(state: &mut AppState, task_id: &str) -> Vec<Value> {
    state.handle(req("tasks.get", json!({ "task_id": task_id })))["result"]["timeline"]
        .as_array()
        .unwrap()
        .clone()
}

fn event_kinds(state: &mut AppState, task_id: &str) -> Vec<String> {
    timeline(state, task_id)
        .iter()
        .filter(|entry| entry["type"] == "event")
        .map(|entry| entry["kind"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// The inbox, as the board answers it.
fn rows(state: &mut AppState) -> Vec<Value> {
    state.handle(req("board.list", json!({})))["result"]["items"]
        .as_array()
        .expect("the board answers items")
        .clone()
}

fn task_rows(state: &mut AppState) -> Vec<Value> {
    rows(state)
        .into_iter()
        .filter(|row| row["kind"] == "tracker_task")
        .collect()
}

fn row_for(state: &mut AppState, task_id: &str) -> Value {
    task_rows(state)
        .into_iter()
        .find(|row| row["task_id"] == json!(task_id))
        .unwrap_or_else(|| panic!("{task_id} has an inbox row"))
}

fn assert_activity_session(
    state: &mut AppState,
    project_id: &str,
    task_id: &str,
    start: &str,
    last: &str,
) {
    let listed = state.handle(req("tasks.list", json!({ "project_id": project_id })));
    let listed_task = listed["result"]["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|task| task["id"] == task_id)
        .unwrap();
    let millis = crate::session_summary::message_millis;
    for value in [
        listed_task.clone(),
        task(state, task_id),
        row_for(state, task_id),
    ] {
        assert_eq!(
            value["session_started_ms"],
            millis(start).unwrap(),
            "{value:?}"
        );
        assert_eq!(
            value["last_activity_ms"],
            millis(last).unwrap(),
            "{value:?}"
        );
    }
}

#[test]
fn watched_task_sessions_share_eight_hour_boundaries_across_reads_and_restart() {
    use crate::tracker::{Actor, TaskComment, TaskEvent, TaskEventKind};
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, project_id) = tracked(tmp.path());
    let id = task_id(&filed(&mut state, &project_id, "activity streak"));
    let store = state.tracker_store().unwrap();
    let saved = store.load_tracker_task(&id).unwrap().unwrap();
    let comment: TaskComment = serde_json::from_value(json!({
        "id": crate::tracker::new_comment_id(), "task_id": id,
        "author": { "kind": "user" }, "body": "first words",
        "created_at": "2090-01-01T00:00:00Z",
    }))
    .unwrap();
    let continued = TaskEvent::new(
        &id,
        Actor::User,
        TaskEventKind::Moved,
        json!({"from": "backlog", "to": "in_progress"}),
        "2090-01-01T07:59:59.999Z",
    );
    store
        .save_tracker_task_activity(&saved, &[comment], &[continued])
        .unwrap();
    assert_activity_session(
        &mut state,
        &project_id,
        &id,
        "2090-01-01T00:00:00Z",
        "2090-01-01T07:59:59.999Z",
    );

    let ignored = TaskEvent::new(
        &id,
        Actor::Build,
        TaskEventKind::Dispatched,
        json!({}),
        "2090-01-01T12:00:00Z",
    );
    let restarted = TaskEvent::new(
        &id,
        Actor::User,
        TaskEventKind::Moved,
        json!({"from": "in_progress", "to": "in_review"}),
        "2090-01-01T15:59:59.999Z",
    );
    let store = state.tracker_store().unwrap();
    store
        .save_tracker_task_activity(&saved, &[], &[restarted, ignored])
        .unwrap();
    let quiet = [
        TaskEventKind::WorkspaceIdle,
        TaskEventKind::WorkspacePruned,
        TaskEventKind::WorkspaceReclaimed,
        TaskEventKind::BranchDeleted,
        TaskEventKind::BranchKept,
    ]
    .into_iter()
    .map(|kind| TaskEvent::new(&id, Actor::Build, kind, json!({}), "2090-01-01T21:00:00Z"))
    .collect::<Vec<_>>();
    store
        .save_tracker_task_activity(&saved, &[], &quiet)
        .unwrap();
    assert_activity_session(
        &mut state,
        &project_id,
        &id,
        "2090-01-01T15:59:59.999Z",
        "2090-01-01T15:59:59.999Z",
    );

    let project_path = saved.project_path;
    drop(state);
    let mut state = super::project_agent::rooted(tmp.path())
        .with_task_store(tmp.path().join("store"))
        .unwrap();
    let project_id = super::project_agent::added_project(&mut state, Path::new(&project_path));
    assert_activity_session(
        &mut state,
        &project_id,
        &id,
        "2090-01-01T15:59:59.999Z",
        "2090-01-01T15:59:59.999Z",
    );
}

#[test]
fn silent_task_edits_extend_activity_but_read_marks_do_not() {
    use crate::tracker::{Actor, Task, TaskEvent, TaskEventKind};
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, project_id) = tracked(tmp.path());
    let filed_id = task_id(&filed(&mut state, &project_id, "project path"));
    let store = state.tracker_store().unwrap();
    let project_path = store
        .load_tracker_task(&filed_id)
        .unwrap()
        .unwrap()
        .project_path;
    let mut draft = Task::drafted(
        &project_path,
        "old task",
        Actor::User,
        "2020-01-01T00:00:00Z",
    );
    draft.watched = true;
    let created = TaskEvent::new(
        &draft.id,
        Actor::User,
        TaskEventKind::Created,
        json!({}),
        &draft.created_at,
    );
    let id = store
        .create_tracker_task(draft, std::slice::from_ref(&created))
        .unwrap()
        .id;

    state.handle(req(
        "tasks.read_through",
        json!({"task_id": id, "event_id": created.id}),
    ));
    assert_activity_session(
        &mut state,
        &project_id,
        &id,
        "2020-01-01T00:00:00Z",
        "2020-01-01T00:00:00Z",
    );
    for (field, value, at) in [
        ("title", "new title", "2020-01-02T00:00:00Z"),
        ("body", "new body", "2020-01-02T07:00:00Z"),
        ("priority", "high", "2020-01-02T14:00:00Z"),
    ] {
        let mut params = json!({"task_id": id});
        params[field] = json!(value);
        let changed = state.update_task_at(&params, at).unwrap();
        assert_eq!(
            changed["task"]["last_activity_ms"],
            crate::session_summary::message_millis(at).unwrap()
        );
    }
    assert_activity_session(
        &mut state,
        &project_id,
        &id,
        "2020-01-02T00:00:00Z",
        "2020-01-02T14:00:00Z",
    );
    assert_eq!(
        timeline(&mut state, &id).len(),
        1,
        "silent edits add no visible news"
    );
    let moved = TaskEvent::new(
        &id,
        Actor::User,
        TaskEventKind::Moved,
        json!({"from": "backlog", "to": "in_progress"}),
        "2020-01-02T21:00:00Z",
    );
    let store = state.tracker_store().unwrap();
    let saved = store.load_tracker_task(&id).unwrap().unwrap();
    store
        .save_tracker_task_activity(&saved, &[], std::slice::from_ref(&moved))
        .unwrap();
    state.handle(req(
        "tasks.read_through",
        json!({"task_id": id, "event_id": moved.id}),
    ));

    drop(state);
    let mut state = super::project_agent::rooted(tmp.path())
        .with_task_store(tmp.path().join("store"))
        .unwrap();
    let project_id = super::project_agent::added_project(&mut state, Path::new(&project_path));
    assert_activity_session(
        &mut state,
        &project_id,
        &id,
        "2020-01-02T00:00:00Z",
        "2020-01-02T21:00:00Z",
    );
    state
        .update_task_at(
            &json!({"task_id": id, "title": "after eight hours"}),
            "2020-01-03T05:00:00Z",
        )
        .unwrap();
    assert_activity_session(
        &mut state,
        &project_id,
        &id,
        "2020-01-03T05:00:00Z",
        "2020-01-03T05:00:00Z",
    );
    let no_op = state.handle(req("tasks.watch", json!({"task_id": id})));
    assert_eq!(
        no_op["result"]["task"]["session_started_ms"],
        crate::session_summary::message_millis("2020-01-03T05:00:00Z").unwrap()
    );
    assert_eq!(
        timeline(&mut state, &id).len(),
        2,
        "silent edits add no visible news"
    );
    assert_eq!(task(&mut state, &id)["unread_count"], 0);
}

/// An agent files a task, with whatever it asked for.
fn agent_files(
    state: &mut AppState,
    who: &(String, String),
    title: &str,
    level: Option<crate::alert::AttentionLevel>,
) -> String {
    let filed = state
        .on_agent_mcp_action(
            &who.0,
            &who.1,
            BridgeAction::TrackerCreateTask {
                title: title.into(),
                body: None,
                status: None,
                labels: Vec::new(),
                priority: None,
                track: None,
                attachments: Vec::new(),
                level,
                placement: Default::default(),
            },
        )
        .expect("an agent may file a task");
    filed["task"]["id"].as_str().unwrap().to_string()
}

/// The user files a task, so the user watches it: it is in the inbox before
/// anybody asks. Unwatching takes the row away and watching brings it back,
/// each saying so once on the timeline.
#[test]
fn a_task_the_user_filed_is_watched_and_unwatching_takes_the_row_away() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "Kanban drag"));

    assert_eq!(task(&mut state, &id)["watched"], true, "the user filed it");
    assert_eq!(row_for(&mut state, &id)["number"], 1);

    let put_down = state.handle(req("tasks.unwatch", json!({ "task_id": id })));
    assert_eq!(put_down["ok"], true, "{put_down:?}");
    assert!(
        put_down["result"]["task"]["watched"].as_bool() != Some(true),
        "{put_down:?}"
    );
    assert!(
        task_rows(&mut state).is_empty(),
        "an unwatched task has no row"
    );

    let picked_up = state.handle(req("tasks.watch", json!({ "task_id": id })));
    assert_eq!(picked_up["ok"], true, "{picked_up:?}");
    assert_eq!(picked_up["result"]["task"]["watched"], true);
    assert_eq!(row_for(&mut state, &id)["task_id"], json!(id));
    assert_eq!(
        event_kinds(&mut state, &id),
        vec!["created", "unwatched", "watched"],
        "each change said once"
    );
}

/// Watching what is already watched is not a second fact.
#[test]
fn watching_twice_writes_nothing_the_second_time() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "one"));

    let again = state.handle(req("tasks.watch", json!({ "task_id": id })));
    assert_eq!(again["ok"], true, "{again:?}");
    assert_eq!(again["result"]["task"]["watched"], true);
    assert_eq!(event_kinds(&mut state, &id), vec!["created"]);
}

/// A level the user picked is theirs: neither saying something on a task they
/// muted nor being handed it changes that.
#[test]
fn commenting_or_being_handed_a_task_leaves_the_level_the_user_picked() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let who = coding_agent(&mut state, &project_id, "here");

    let spoken = agent_files(
        &mut state,
        &who,
        "spoken on",
        Some(crate::alert::AttentionLevel::Muted),
    );
    state.handle(req("tasks.unwatch", json!({ "task_id": spoken })));
    let said = state.handle(req(
        "tasks.comment",
        json!({ "task_id": spoken, "body": "which name did you want?" }),
    ));
    assert_eq!(said["ok"], true, "{said:?}");
    assert_ne!(said["result"]["task"]["watched"], true, "{said:?}");
    assert_eq!(said["result"]["task"]["level"], "muted", "{said:?}");

    let handed = agent_files(
        &mut state,
        &who,
        "handed over",
        Some(crate::alert::AttentionLevel::Muted),
    );
    state.handle(req("tasks.unwatch", json!({ "task_id": handed })));
    let assigned = state.handle(req(
        "tasks.assign",
        json!({ "task_id": handed, "assignee": { "kind": "user" } }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned:?}");
    assert_ne!(assigned["result"]["task"]["watched"], true, "{assigned:?}");
    assert_eq!(assigned["result"]["task"]["level"], "muted", "{assigned:?}");
}

/// An agent's task reaches the user because the device says so, or because
/// the agent asked — and reaches nobody when neither is true.
#[test]
fn an_agents_task_reaches_the_user_by_the_setting_or_by_asking() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let who = coding_agent(&mut state, &project_id, "here");

    let by_default = agent_files(&mut state, &who, "by default", None);
    assert_ne!(task(&mut state, &by_default)["watched"], true);

    let enabled = state.handle(req(
        "settings.set",
        json!({ "watch_agent_filed_tasks": true }),
    ));
    assert_eq!(enabled["ok"], true, "{enabled:?}");
    assert_eq!(enabled["result"]["watch_agent_filed_tasks"], true);

    let watched = agent_files(&mut state, &who, "saved setting", None);
    assert_eq!(task(&mut state, &watched)["watched"], true);

    let quieted = state.handle(req(
        "settings.set",
        json!({ "watch_agent_filed_tasks": false }),
    ));
    assert_eq!(quieted["ok"], true, "{quieted:?}");

    let quiet = agent_files(&mut state, &who, "for another agent", None);
    assert!(
        task(&mut state, &quiet)["watched"].as_bool() != Some(true),
        "not the user's business until somebody says it is"
    );

    let asked = agent_files(
        &mut state,
        &who,
        "the user asked for this",
        Some(crate::alert::AttentionLevel::Messages),
    );
    assert_eq!(
        task(&mut state, &asked)["watched"],
        true,
        "the agent named the level outright"
    );
}

/// An alert on a task that already exists changes nothing the user follows.
#[test]
fn an_update_on_a_comment_leaves_the_task_as_the_user_has_it() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let who = coding_agent(&mut state, &project_id, "here");
    // With the device setting on, everything an agent files is watched
    // already; turn it off so what the alert does is the only thing
    // moving.
    state.handle(req(
        "settings.set",
        json!({ "watch_agent_filed_tasks": false }),
    ));
    let quiet = agent_files(&mut state, &who, "quiet", None);
    let loud = agent_files(&mut state, &who, "loud", None);

    state
        .on_agent_mcp_action(
            &who.0,
            &who.1,
            BridgeAction::TrackerCommentTask {
                task_id: quiet.clone(),
                body: "noted".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                alert: None,
            },
        )
        .expect("an agent comments");
    assert!(
        task(&mut state, &quiet)["watched"].as_bool() != Some(true),
        "a comment is not an ask"
    );

    let told = state
        .on_agent_mcp_action(
            &who.0,
            &who.1,
            BridgeAction::TrackerCommentTask {
                task_id: loud.clone(),
                body: "which name did you want?".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                alert: Some(crate::alert::AlertDraft::update()),
            },
        )
        .expect("an agent asks the user");
    assert_ne!(told["task"]["watched"], true, "{told:?}");
    assert!(task_rows(&mut state).is_empty());
}

/// The read mark is how far the user has read, and it never moves backwards —
/// a late `read_through` for an older event leaves the newer one read.
#[test]
fn the_read_mark_never_moves_backwards_and_clears_the_count() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let who = coding_agent(&mut state, &project_id, "here");
    let id = agent_files(
        &mut state,
        &who,
        "unread",
        Some(crate::alert::AttentionLevel::Messages),
    );
    for body in ["one", "two"] {
        state
            .on_agent_mcp_action(
                &who.0,
                &who.1,
                BridgeAction::TrackerCommentTask {
                    task_id: id.clone(),
                    body: body.into(),
                    refs: Vec::new(),
                    track: None,
                    attachments: Vec::new(),
                    alert: None,
                },
            )
            .expect("an agent says something");
    }
    let entries = timeline(&mut state, &id);
    let oldest = entries.first().unwrap()["id"].as_str().unwrap().to_string();
    let newest = entries.last().unwrap()["id"].as_str().unwrap().to_string();
    assert_eq!(
        row_for(&mut state, &id)["unread"],
        json!(2),
        "everything said is unread until it is read; filing is not news (#183)"
    );

    let read = state.handle(req(
        "tasks.read_through",
        json!({ "task_id": id, "event_id": newest }),
    ));
    assert_eq!(read["ok"], true, "{read:?}");
    assert_eq!(read["result"]["task"]["read_through"], json!(newest));
    assert_eq!(row_for(&mut state, &id)["unread"], json!(0));

    let stale = state.handle(req(
        "tasks.read_through",
        json!({ "task_id": id, "event_id": oldest }),
    ));
    assert_eq!(stale["ok"], true, "{stale:?}");
    assert_eq!(
        stale["result"]["task"]["read_through"],
        json!(newest),
        "reading the top of the page again does not unread the bottom"
    );
    assert_eq!(row_for(&mut state, &id)["unread"], json!(0));
}

#[test]
fn dismiss_ask_acknowledges_one_comment_and_is_idempotent() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, project_id) = tracked(tmp.path());
    let who = coding_agent(&mut state, &project_id, "ask");
    let id = task_id(&filed(&mut state, &project_id, "Review the proposal"));
    state
        .on_agent_mcp_action(
            &who.0,
            &who.1,
            BridgeAction::TrackerCommentTask {
                task_id: id.clone(),
                body: "Can you confirm?".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                alert: Some(crate::alert::AlertDraft::ask()),
            },
        )
        .unwrap();
    let before = timeline(&mut state, &id);
    let ask = before
        .iter()
        .find(|entry| entry["type"] == "comment")
        .unwrap();
    assert_eq!(ask["ask_pending"], true);
    let comment = &ask["id"];

    let invalid = state.handle(req(
        "tasks.dismiss_ask",
        json!({ "task_id": id, "comment_id": before[0]["id"] }),
    ));
    assert_eq!(invalid["error_code"], "not_found");
    let params = json!({ "task_id": id, "comment_id": comment });
    let dismissed = state.handle(req("tasks.dismiss_ask", params.clone()));
    assert_eq!(dismissed["ok"], true, "{dismissed:?}");
    assert_eq!(dismissed["result"]["comment_id"], *comment);
    assert_eq!(dismissed["result"]["task"]["has_pending_asks"], false);
    let resolution = &dismissed["result"]["task"]["ask_resolution"];
    assert!(resolution.is_string(), "{dismissed:?}");
    let retry = state.handle(req("tasks.dismiss_ask", params));
    assert_eq!(retry["ok"], true, "{retry:?}");
    assert_eq!(retry["result"]["task"]["ask_resolution"], *resolution);

    let after = timeline(&mut state, &id);
    assert_eq!(after.len(), before.len());
    let ask = after.iter().find(|entry| entry["id"] == *comment).unwrap();
    assert!(ask.get("ask_pending").is_none());
}

/// The count is what is asking for the user's attention, so it leaves out
/// what the user did themselves.
#[test]
fn the_unread_count_leaves_out_the_users_own_words() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let who = coding_agent(&mut state, &project_id, "here");
    let id = agent_files(
        &mut state,
        &who,
        "mine",
        Some(crate::alert::AttentionLevel::Messages),
    );
    let entries = timeline(&mut state, &id);
    let newest = entries.last().unwrap()["id"].as_str().unwrap().to_string();
    state.handle(req(
        "tasks.read_through",
        json!({ "task_id": id, "event_id": newest }),
    ));

    state.handle(req(
        "tasks.comment",
        json!({ "task_id": id, "body": "do this one first" }),
    ));
    assert_eq!(
        row_for(&mut state, &id)["unread"],
        json!(0),
        "the user's own comment is not news to the user"
    );

    state
        .on_agent_mcp_action(
            &who.0,
            &who.1,
            BridgeAction::TrackerCommentTask {
                task_id: id.clone(),
                body: "on it".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                alert: None,
            },
        )
        .expect("an agent answers");
    assert_eq!(row_for(&mut state, &id)["unread"], json!(1));
}

/// The row carries what the inbox draws, and its subtitle is the reader's
/// voice of the same line an agent would be sent — no comment ids and no tool
/// names in front of a person.
#[test]
fn an_inbox_row_says_what_last_happened_in_the_readers_voice() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let who = coding_agent(&mut state, &project_id, "here");
    let id = agent_files(
        &mut state,
        &who,
        "Kanban drag does not persist",
        Some(crate::alert::AttentionLevel::Messages),
    );
    state
        .on_agent_mcp_action(
            &who.0,
            &who.1,
            BridgeAction::TrackerMoveTask {
                task_id: id.clone(),
                status: "in_review".into(),
                track: None,
            },
        )
        .expect("an agent moves what it holds");

    let row = row_for(&mut state, &id);
    assert_eq!(row["kind"], "tracker_task", "{row:?}");
    assert_eq!(row["project_id"], json!(project_id), "{row:?}");
    assert_eq!(row["title"], "Kanban drag does not persist", "{row:?}");
    assert_eq!(row["status"], "in_review", "{row:?}");
    assert_eq!(row["muted"], false, "unwatch is the only mute here");
    assert_eq!(row["anchor"], row["last_activity"], "{row:?}");
    assert_eq!(row["last_event"]["at"], row["anchor"], "{row:?}");
    let said = row["last_event"]["text"].as_str().unwrap();
    assert!(said.starts_with("Moved to In review"), "{row:?}");
    assert!(
        !said.contains("read_comment") && !said.contains("tc-"),
        "a person is reading this: {row:?}"
    );
}

/// Task rows land in the same list as the conversations and are interleaved
/// with them by `anchor`, which is what the inbox reads — so a task that
/// moved after a conversation sits after it, and the client needs no special
/// case for the kind.
#[test]
fn task_rows_interleave_with_the_conversations_by_anchor() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let _conversation = coding_agent(&mut state, &project_id, "here");
    let older = task_id(&filed(&mut state, &project_id, "older"));
    let newer = task_id(&filed(&mut state, &project_id, "newer"));
    state.handle(req(
        "tasks.comment",
        json!({ "task_id": newer, "body": "and one more thing" }),
    ));

    let all = rows(&mut state);
    let anchors: Vec<&str> = all
        .iter()
        .filter_map(|row| row["anchor"].as_str())
        .collect();
    assert!(
        anchors.windows(2).all(|pair| pair[0] <= pair[1]),
        "one list, in anchor order: {anchors:?}"
    );
    assert!(
        all.iter().any(|row| row["kind"] == "branch"),
        "a conversation is in it too: {all:?}"
    );

    let tasks: Vec<String> = task_rows(&mut state)
        .iter()
        .map(|row| row["task_id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        tasks,
        vec![older, newer],
        "each task is anchored to when it last moved"
    );
}

/// A conversation is in the inbox until the user puts it down, and the run
/// whose every agent has been put down is not a row at all.
#[test]
fn unwatching_every_agent_takes_the_conversation_off_the_board() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (entity_id, agent_id) = coding_agent(&mut state, &project_id, "here");
    assert!(
        rows(&mut state)
            .iter()
            .any(|row| row["run_id"] == json!(entity_id)),
        "a conversation the user made is theirs"
    );

    let put_down = state.handle(req(
        "conversation.unwatch",
        json!({ "entity_id": entity_id, "agent_id": agent_id }),
    ));
    assert_eq!(put_down["ok"], true, "{put_down:?}");
    assert_eq!(put_down["result"]["watched"], false, "{put_down:?}");
    assert!(
        !rows(&mut state)
            .iter()
            .any(|row| row["run_id"] == json!(entity_id)),
        "nobody is watching it"
    );

    let picked_up = state.handle(req(
        "conversation.watch",
        json!({ "entity_id": entity_id, "agent_id": agent_id }),
    ));
    assert_eq!(picked_up["result"]["watched"], true, "{picked_up:?}");
    assert!(
        rows(&mut state)
            .iter()
            .any(|row| row["run_id"] == json!(entity_id)),
        "and back"
    );
}

/// An agent an agent made is its own business until it asks for the user.
#[test]
fn an_agent_made_agent_is_not_in_the_inbox_unless_it_asks() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let workspace_id = workspace(&mut state, &project_id, "here");
    let conversation = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace_id }),
    ));
    let entity_id = conversation["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();

    let made = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "made_by_agent": true }),
    ));
    assert_eq!(made["ok"], true, "{made:?}");
    assert!(
        !rows(&mut state)
            .iter()
            .any(|row| row["run_id"] == json!(entity_id)),
        "an agent's own helper is not the user's inbox"
    );

    let asked = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "made_by_agent": true, "notify_user": true }),
    ));
    assert_eq!(asked["ok"], true, "{asked:?}");
    assert!(
        rows(&mut state)
            .iter()
            .any(|row| row["run_id"] == json!(entity_id)),
        "one that asks for the user is seen"
    );
}

/// `tasks.list` and `tasks.get` say how much of a watched task is unread
/// (#104), by the same count the task's inbox row carries: what the list holds is what the
/// Tasks tab and the rail badges read, and an `tasks` push re-reads it.
/// An unwatched task says nothing at all, not zero.
#[test]
fn the_list_carries_each_watched_tasks_unread_count() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let who = coding_agent(&mut state, &project_id, "here");
    let id = agent_files(
        &mut state,
        &who,
        "watched",
        Some(crate::alert::AttentionLevel::Messages),
    );
    let quiet = task_id(&filed(&mut state, &project_id, "put down"));
    state.handle(req("tasks.unwatch", json!({ "task_id": quiet })));
    let listed = |state: &mut AppState, task_id: &str| -> Value {
        let list = state.handle(req("tasks.list", json!({ "project_id": project_id })));
        list["result"]["tasks"]
            .as_array()
            .expect("the list answers tasks")
            .iter()
            .find(|task| task["id"] == json!(task_id))
            .cloned()
            .unwrap_or_else(|| panic!("{task_id} is listed"))
    };

    let unread = row_for(&mut state, &id)["unread"].clone();
    assert_eq!(
        unread,
        json!(0),
        "filing and watching are bookkeeping, not news (#183)"
    );
    assert_eq!(listed(&mut state, &id)["unread_count"], unread);
    assert!(
        listed(&mut state, &quiet).get("unread_count").is_none(),
        "an unwatched task carries no count"
    );

    let newest = timeline(&mut state, &id).last().unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    state.handle(req(
        "tasks.read_through",
        json!({ "task_id": id, "event_id": newest }),
    ));
    assert_eq!(listed(&mut state, &id)["unread_count"], json!(0));

    state.handle(req(
        "tasks.comment",
        json!({ "task_id": id, "body": "my own words" }),
    ));
    assert_eq!(listed(&mut state, &id)["unread_count"], json!(0));

    state
        .on_agent_mcp_action(
            &who.0,
            &who.1,
            BridgeAction::TrackerCommentTask {
                task_id: id.clone(),
                body: "on it".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                alert: None,
            },
        )
        .expect("an agent answers");
    assert_eq!(listed(&mut state, &id)["unread_count"], json!(1));
    assert_eq!(
        task(&mut state, &id)["unread_count"],
        json!(1),
        "reading the task alone says the same"
    );
    assert!(task(&mut state, &quiet).get("unread_count").is_none());
    let paged = state.handle(req(
        "tasks.list",
        json!({ "project_id": project_id, "limit": 10 }),
    ));
    let paged_row = paged["result"]["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|task| task["id"] == json!(id))
        .cloned()
        .unwrap();
    assert_eq!(paged_row["unread_count"], json!(1), "a page says it too");
}
