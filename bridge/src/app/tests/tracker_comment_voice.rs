//! Who a user comment is for (Sub-tasks Plan 3.7, checklist row 13).
//!
//! When an agent holds the task, the user's comment is that agent's to
//! answer: it gets the full notice. Every other tracker is still woken, with
//! words saying the comment is not for it. A `reply_to` naming a tracker's own
//! comment makes it that tracker's. With no agent holding the task, every
//! tracker gets the full notice.

use super::project_agent::project_agent;
use super::tracker::{filed, tracked};
use super::tracker_tools::coding_agent;
use super::*;
use crate::mcp::BridgeAction;

const NOT_FOR_YOU_TAIL: &str = "Read it only if you need it; do not answer it.";
const FULL_TAIL: &str = "read_comment for their message, answer on the task with comment_task.";
const WATCHER_TAIL: &str = "read_comment for their message.";

fn task_id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

/// The newest notice on one agent's conversation, if any.
fn last_notice(state: &mut AppState, agent: &(String, String)) -> Option<String> {
    let page = state.handle(req(
        "thread.page",
        json!({ "entity_id": agent.0, "agent_id": agent.1, "limit": 50 }),
    ));
    page["result"]["items"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| item["type"] == "message")
        .map(|item| item["data"].clone())
        .rfind(|message| message["from_build"] == true && message["task_notice"].is_object())
        .and_then(|message| message["body"].as_str().map(str::to_string))
}

fn notice_count(state: &mut AppState, agent: &(String, String)) -> usize {
    let page = state.handle(req(
        "thread.page",
        json!({ "entity_id": agent.0, "agent_id": agent.1, "limit": 50 }),
    ));
    page["result"]["items"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| {
            item["type"] == "message"
                && item["data"]["from_build"] == true
                && item["data"]["task_notice"].is_object()
        })
        .count()
}

fn track(state: &mut AppState, task_id: &str, agent: &(String, String)) {
    let tracking = set_task_tracking(state, task_id, &agent.1, true);
    assert_eq!(tracking["ok"], true, "{tracking:?}");
}

fn assign(state: &mut AppState, task_id: &str, assignee: Value) {
    let assigned = state.handle(req(
        "tasks.assign",
        json!({ "task_id": task_id, "assignee": assignee }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned:?}");
}

fn user_comment(state: &mut AppState, task_id: &str, reply_to: Option<&str>) -> String {
    let mut params = json!({ "task_id": task_id, "body": "Which column wins?" });
    if let Some(reply_to) = reply_to {
        params["reply_to"] = reply_to.into();
    }
    let commented = state.handle(req("tasks.comment", params));
    assert_eq!(commented["ok"], true, "{commented:?}");
    commented["result"]["comment"]["id"]
        .as_str()
        .unwrap()
        .to_string()
}

fn agent_comment(state: &mut AppState, agent: &(String, String), task_id: &str) -> String {
    let commented = state
        .on_agent_mcp_action(
            &agent.0,
            &agent.1,
            BridgeAction::TrackerCommentTask {
                task_id: task_id.to_string(),
                body: "The drop handler races the column read.".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                notify_user: None,
                mention_user: None,
            },
        )
        .expect("an agent comments");
    commented["comment"]["id"].as_str().unwrap().to_string()
}

/// A task held by `holder`, tracked by `holder`, `watcher` and the project's
/// coordinator.
struct Held {
    state: AppState,
    _home: tempfile::TempDir,
    id: String,
    holder: (String, String),
    watcher: (String, String),
    coordinator: (String, String),
}

fn held(state_root: &std::path::Path) -> Held {
    let (home, mut state, project_id) = tracked(state_root);
    let holder = coding_agent(&mut state, &project_id, "holder");
    let watcher = coding_agent(&mut state, &project_id, "watcher");
    let coordinator = project_agent(&mut state, &project_id);
    let id = task_id(&filed(&mut state, &project_id, "one"));
    for agent in [&holder, &watcher, &coordinator] {
        track(&mut state, &id, agent);
    }
    assign(
        &mut state,
        &id,
        json!({ "kind": "agent", "agent_id": holder.1 }),
    );
    Held {
        state,
        _home: home,
        id,
        holder,
        watcher,
        coordinator,
    }
}

fn not_for_you(body: &str, comment_id: &str, addressee: &str) {
    assert!(
        body.starts_with(&format!(
            "The user commented {comment_id} on #1; it is for "
        )),
        "{body}"
    );
    assert!(body.contains(addressee), "names who it is for: {body}");
    assert!(
        body.ends_with(&format!(", not you. {NOT_FOR_YOU_TAIL}")),
        "{body}"
    );
}

fn full(body: &str, comment_id: &str) {
    assert_eq!(
        body,
        format!("New comment {comment_id} on #1 from the user — {FULL_TAIL}")
    );
}

#[test]
fn the_holder_gets_the_full_notice_and_other_trackers_are_told_it_is_not_theirs() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    let before = notice_count(&mut held.state, &held.watcher);

    let comment = user_comment(&mut held.state, &held.id, None);

    let holder = last_notice(&mut held.state, &held.holder).unwrap();
    full(&holder, &comment);
    for tracker in [held.watcher.clone(), held.coordinator.clone()] {
        let body = last_notice(&mut held.state, &tracker).unwrap();
        not_for_you(&body, &comment, "holder");
    }
    assert_eq!(
        notice_count(&mut held.state, &held.watcher),
        before + 1,
        "one notice per write"
    );
}

#[test]
fn the_not_for_you_notice_still_wakes_the_tracker() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    held.state.delivery_queue.lapse_settle_windows();
    held.state.delivery_queue.take_ready(|_| false);

    user_comment(&mut held.state, &held.id, None);
    held.state.delivery_queue.lapse_settle_windows();
    let woken: Vec<String> = held
        .state
        .delivery_queue
        .take_ready(|_| false)
        .into_iter()
        .map(|turn| turn.agent_id.clone())
        .collect();
    for agent in [&held.holder, &held.watcher, &held.coordinator] {
        assert!(woken.contains(&agent.1), "{} woken: {woken:?}", agent.1);
    }
}

#[test]
fn a_reply_to_a_trackers_comment_is_that_trackers_to_answer() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    let watchers = agent_comment(&mut held.state, &held.watcher.clone(), &held.id.clone());

    let comment = user_comment(&mut held.state, &held.id, Some(&watchers));

    let watcher = last_notice(&mut held.state, &held.watcher).unwrap();
    full(&watcher, &comment);
    let holder = last_notice(&mut held.state, &held.holder).unwrap();
    not_for_you(&holder, &comment, "watcher");
    let coordinator = last_notice(&mut held.state, &held.coordinator).unwrap();
    not_for_you(&coordinator, &comment, "watcher");
}

#[test]
fn a_reply_to_the_users_own_comment_is_still_the_holders() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    let first = user_comment(&mut held.state, &held.id, None);

    let comment = user_comment(&mut held.state, &held.id, Some(&first));

    let holder = last_notice(&mut held.state, &held.holder).unwrap();
    full(&holder, &comment);
    let watcher = last_notice(&mut held.state, &held.watcher).unwrap();
    not_for_you(&watcher, &comment, "holder");
}

/// Row 13: the per-recipient words keep the session-generation check. After a
/// reset the not-for-you notice lands on the tracker's current conversation.
#[test]
fn a_reset_tracker_gets_the_not_for_you_notice_on_its_current_conversation() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    let (entity, agent) = held.watcher.clone();
    let thread = held
        .state
        .agent_conversation(&entity, Some(&agent))
        .unwrap();
    let project_id = held.state.projects.project_id_of(&entity).unwrap();
    let reset = held.state.handle(req(
        "conversation.reset",
        json!({ "entity_id": entity, "agent_id": agent, "conversation_id": agent,
            "project_id": project_id, "expected_thread_id": thread.id }),
    ));
    assert_eq!(reset["ok"], true, "{reset:?}");
    assert_eq!(
        notice_count(&mut held.state, &held.watcher),
        0,
        "a fresh conversation"
    );

    let comment = user_comment(&mut held.state, &held.id, None);

    assert_eq!(notice_count(&mut held.state, &held.watcher), 1);
    let body = last_notice(&mut held.state, &held.watcher).unwrap();
    not_for_you(&body, &comment, "holder");
    full(
        &last_notice(&mut held.state, &held.holder).unwrap(),
        &comment,
    );
}

#[test]
fn with_no_agent_holding_it_every_tracker_gets_the_full_notice() {
    for assignee in [json!({ "kind": "user" }), Value::Null] {
        let tmp = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(tmp.path()).unwrap();
        let (_home, mut state, project_id) = tracked(&state_root);
        let watcher = coding_agent(&mut state, &project_id, "watcher");
        let coordinator = project_agent(&mut state, &project_id);
        let id = task_id(&filed(&mut state, &project_id, "one"));
        track(&mut state, &id, &watcher);
        track(&mut state, &id, &coordinator);
        if !assignee.is_null() {
            assign(&mut state, &id, assignee.clone());
        }

        let comment = user_comment(&mut state, &id, None);

        for tracker in [&watcher, &coordinator] {
            let body = last_notice(&mut state, tracker).unwrap();
            assert_eq!(
                body,
                format!("New comment {comment} on #1 from the user — {WATCHER_TAIL}"),
                "{assignee:?}"
            );
        }
    }
}

#[test]
fn an_agents_comment_keeps_todays_words() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);

    let comment = agent_comment(&mut held.state, &held.watcher.clone(), &held.id.clone());

    let holder = last_notice(&mut held.state, &held.holder).unwrap();
    assert!(
        holder.starts_with(&format!("New comment {comment} on #1 from ")),
        "{holder}"
    );
    assert!(holder.ends_with(FULL_TAIL), "{holder}");
    let coordinator = last_notice(&mut held.state, &held.coordinator).unwrap();
    assert!(coordinator.ends_with(WATCHER_TAIL), "{coordinator}");
    assert!(!coordinator.contains("not you"), "{coordinator}");
}

#[test]
fn a_holder_that_stopped_tracking_leaves_every_tracker_the_full_notice() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    let untracked = set_task_tracking(&mut held.state, &held.id, &held.holder.1, false);
    assert_eq!(untracked["ok"], true, "{untracked:?}");

    let comment = user_comment(&mut held.state, &held.id, None);

    for tracker in [held.watcher.clone(), held.coordinator.clone()] {
        let body = last_notice(&mut held.state, &tracker).unwrap();
        assert_eq!(
            body,
            format!("New comment {comment} on #1 from the user — {WATCHER_TAIL}"),
            "nobody tracking holds it, so nobody is told it is someone else's"
        );
    }
}
