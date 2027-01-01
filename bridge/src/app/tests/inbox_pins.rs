//! Inbox placement is independent of activity, level and snooze.
use super::inbox_snooze::{booted, listed, ok, on_the_board, refused};
use super::project_agent::added_project;
use super::web_push::{agent_says, sent, watched_task, watched_task_in};
use super::*;
use time::OffsetDateTime;

fn pin_time(row: &Value) -> OffsetDateTime {
    let stamp = row["inbox_pinned_at"].as_str().unwrap();
    assert_eq!(stamp.len(), 30);
    assert!(stamp.ends_with('Z'));
    OffsetDateTime::parse(stamp, &time::format_description::well_known::Rfc3339).unwrap()
}

#[test]
fn pins_keep_their_time_through_retries_and_restart_without_advancing_activity() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, repo) = init_repo();
    let mut state = booted(&root);
    let project = added_project(&mut state, &std::fs::canonicalize(&repo).unwrap());
    let ((owner, agent), id) = watched_task_in(&mut state, &project);
    agent_says(&mut state, &owner, &agent, "done");
    let agent_params = |pinned| json!({"entity_id": owner, "agent_id": agent, "pinned": pinned});
    let task_params = |pinned| json!({"task_id": id, "pinned": pinned});
    let get_task = |s: &mut AppState| ok(s, "tasks.get", json!({"task_id": id}));
    ok(&mut state, "tasks.unwatch", json!({"task_id": id}));
    sent(&mut state);
    let before_task = get_task(&mut state);
    let before_agent = listed(&mut state, &owner, &agent);
    let chat = ok(&mut state, "conversation.set_inbox_pin", agent_params(true));
    let task = ok(&mut state, "tasks.set_inbox_pin", task_params(true));
    let first = pin_time(&chat);
    let second = pin_time(&task["task"]);
    assert!(second > first);
    let mut pinned_task = before_task.clone();
    pinned_task["task"]["inbox_pinned_at"] = task["task"]["inbox_pinned_at"].clone();
    let mut pinned_agent = before_agent.clone();
    pinned_agent["inbox_pinned_at"] = chat["inbox_pinned_at"].clone();
    assert_eq!(
        ok(&mut state, "conversation.set_inbox_pin", agent_params(true)),
        chat
    );
    let answer = ok(&mut state, "tasks.set_inbox_pin", task_params(true));
    assert_eq!(pin_time(&answer["task"]), second);
    assert_eq!(get_task(&mut state), pinned_task);
    assert_eq!(listed(&mut state, &owner, &agent), pinned_agent);
    assert_eq!(pin_time(&on_the_board(&mut state, &agent)), first);
    let rows = state.watched_task_rows();
    let row = rows.iter().find(|row| row["task_id"] == id).unwrap();
    assert_eq!(pin_time(row), second);
    assert_eq!(row["muted"], true);
    assert!(sent(&mut state).is_empty());
    drop(state);

    let mut state = booted(&root);
    assert_eq!(get_task(&mut state), pinned_task);
    assert_eq!(pin_time(&on_the_board(&mut state, &agent)), first);
    let page = ok(
        &mut state,
        "tasks.list",
        json!({"project_id": project, "summary": true}),
    );
    assert_eq!(pin_time(&page["tasks"][0]), second);
    unpin_and_repin(&mut state, &owner, &agent, &id, before_task, second);
}

fn unpin_and_repin(
    state: &mut AppState,
    owner: &str,
    agent: &str,
    id: &str,
    before_task: Value,
    last_pin: OffsetDateTime,
) {
    let agent_params = |pinned| json!({"entity_id": owner, "agent_id": agent, "pinned": pinned});
    let task_params = |pinned| json!({"task_id": id, "pinned": pinned});
    assert_eq!(
        ok(state, "conversation.set_inbox_pin", agent_params(false)),
        json!({"agent_id": agent})
    );
    ok(state, "tasks.set_inbox_pin", task_params(false));
    assert_eq!(ok(state, "tasks.get", json!({"task_id": id})), before_task);
    assert!(listed(state, owner, agent).get("inbox_pinned_at").is_none());
    assert!(state.watched_task_rows().is_empty());
    let repinned = ok(state, "conversation.set_inbox_pin", agent_params(true));
    assert!(pin_time(&repinned) > last_pin);
    let repinned = ok(state, "tasks.set_inbox_pin", task_params(true));
    assert!(pin_time(&repinned["task"]) > last_pin);
}

#[test]
fn pins_require_an_explicit_boolean_and_an_existing_agent() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, who, id) = watched_task(&root);
    let mut task = json!({ "task_id": id });
    let mut agent = json!({ "entity_id": who.0, "agent_id": who.1 });
    for bad in [
        None,
        Some(Value::Null),
        Some(json!("false")),
        Some(json!(1)),
    ] {
        if let Some(bad) = bad {
            task["pinned"] = bad.clone();
            agent["pinned"] = bad;
        }
        assert_eq!(
            refused(&mut state, "tasks.set_inbox_pin", task.clone()),
            "invalid_params"
        );
        assert_eq!(
            refused(&mut state, "conversation.set_inbox_pin", agent.clone()),
            "invalid_params"
        );
    }
    agent["agent_id"] = json!("missing");
    agent["pinned"] = json!(true);
    assert_eq!(
        refused(&mut state, "conversation.set_inbox_pin", agent),
        "not_found"
    );
}

#[test]
fn a_muted_agent_and_a_closed_snoozed_task_keep_their_pins() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, (owner, agent), id) = watched_task(&root);
    let chat = ok(
        &mut state,
        "conversation.set_inbox_pin",
        json!({"entity_id": owner, "agent_id": agent, "pinned": true}),
    );
    ok(
        &mut state,
        "conversation.unwatch",
        json!({"entity_id": owner, "agent_id": agent}),
    );
    let conversation = on_the_board(&mut state, &agent);
    assert_eq!(conversation["watched"], false);
    assert_eq!(pin_time(&conversation), pin_time(&chat));

    let task = ok(
        &mut state,
        "tasks.set_inbox_pin",
        json!({"task_id": id, "pinned": true}),
    );
    ok(
        &mut state,
        "tasks.snooze",
        json!({"task_id": id, "until": null}),
    );
    ok(
        &mut state,
        "tasks.close",
        json!({"task_id": id, "reason":"finished"}),
    );
    let rows = state.watched_task_rows();
    let row = rows.iter().find(|row| row["task_id"] == id).unwrap();
    assert_eq!(row["status"], "closed");
    assert_eq!(row["snooze"], json!({"until": null}));
    assert_eq!(pin_time(row), pin_time(&task["task"]));
}

#[test]
fn pinning_and_unpinning_leave_the_workspace_suspended() {
    let (_tmp, state, _project, id, task) = super::workspace_reclaim::linked_workspace();
    let mut app = state.lock().unwrap();
    let params = json!({ "workspace_id": id });
    let ensured = ok(&mut app, "workspace.ensure_conversation", params.clone());
    let owner = ensured["run_id"].as_str().unwrap();
    let agent = super::web_push::agent_on(&mut app, owner, false);
    let checkout = app.workspaces.get(&id).unwrap().directories[0].path.clone();
    ok(&mut app, "workspace.suspend", params);
    for pinned in [true, false] {
        ok(
            &mut app,
            "conversation.set_inbox_pin",
            json!({"entity_id": owner, "agent_id": agent, "pinned": pinned}),
        );
        ok(
            &mut app,
            "tasks.set_inbox_pin",
            json!({"task_id": task, "pinned": pinned}),
        );
        let roster = listed(&mut app, owner, &agent);
        let detail = ok(&mut app, "tasks.get", json!({"task_id": task}));
        for row in [&roster, &detail["task"]] {
            assert_eq!(row.get("inbox_pinned_at").is_some(), pinned, "{row}");
        }
        let list = ok(&mut app, "workspace.list", json!({}));
        assert_eq!(list["workspaces"][0]["status"], "suspended");
        assert!(!checkout.exists());
        assert!(app.take_pending_turns().is_empty());
    }
}
