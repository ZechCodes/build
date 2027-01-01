//! Snoozing an inbox item (`inbox.snooze`) and ending a chat by hand
//! (`inbox.completeChat`), 3.62.0.
//!
//! A snooze stops the item's pushes at their source, for exactly as long as it
//! lasts. It touches nothing else, and what it held back is never sent later.

use super::project_agent::{added_project, rooted};
use super::web_push::{
    act, agent_comment_action, agent_comments, agent_moves, agent_on, agent_says, forget_debounce,
    listening, project_with_workspace, sent, watched_task, watched_task_in,
};
use super::*;
use crate::mcp::BridgeAction;
use crate::thread::SessionLoss;
use time::macros::datetime;
use time::{Duration, OffsetDateTime};

const NOON: OffsetDateTime = datetime!(2026-08-01 12:00 UTC);
const ONE: OffsetDateTime = datetime!(2026-08-01 13:00 UTC);
const UNTIL_ONE: &str = "2026-08-01T13:00:00Z";

/// A bridge started on `root`'s files, in the order `main` restores them.
pub(super) fn booted(root: &Path) -> AppState {
    listening(rooted(root))
        .with_config(root.join("config.json"))
        .unwrap()
        .with_task_store(root.join("store"))
        .unwrap()
}

fn clock(state: &AppState, at: OffsetDateTime) {
    state.device_signals.snoozes().freeze_at(at);
}

pub(super) fn ok(state: &mut AppState, method: &str, params: Value) -> Value {
    let reply = state.handle(req(method, params));
    assert_eq!(reply["ok"], true, "{method}: {reply:?}");
    reply["result"].clone()
}

pub(super) fn refused(state: &mut AppState, method: &str, params: Value) -> String {
    let reply = state.handle(req(method, params));
    assert_eq!(reply["ok"], false, "{method}: {reply:?}");
    reply["error_code"].as_str().unwrap_or("").to_string()
}

pub(super) fn listed(state: &mut AppState, owner: &str, agent: &str) -> Value {
    let roster = agent_roster(state, json!({ "entity_id": owner }));
    let agents = roster["result"]["agents"].as_array().unwrap();
    agents
        .iter()
        .find(|row| row["id"] == agent)
        .cloned()
        .unwrap()
}

fn pushed_about(state: &mut AppState, id: &str) -> bool {
    sent(state).iter().any(|(entity, _)| entity == id)
}

#[test]
fn a_snoozed_agent_is_silent_until_the_exact_end_and_sends_no_backlog() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, _project, owner) = project_with_workspace(tmp.path());
    let agent = agent_on(&mut state, &owner, true);
    clock(&state, NOON);
    let target = json!({ "entity_id": owner, "agent_id": agent, "until": UNTIL_ONE });
    let answer = ok(&mut state, "conversation.snooze", target);
    assert_eq!(
        answer,
        json!({ "agent_id": agent, "snooze": { "until": UNTIL_ONE } })
    );
    sent(&mut state);

    clock(&state, ONE - Duration::nanoseconds(1));
    agent_says(&mut state, &owner, &agent, "first");
    agent_says(&mut state, &owner, &agent, "second");
    assert_eq!(sent(&mut state), vec![]);
    let quiet = listed(&mut state, &owner, &agent);
    assert_eq!(quiet["unread_count"], 2, "unread stands: {quiet:?}");
    assert_eq!(quiet["watched"], true);

    clock(&state, ONE);
    state
        .edit_agent_conversation(&owner, &agent, |thread, _| {
            thread.post_user("still there?", None, now_rfc3339());
            Ok(())
        })
        .unwrap();
    assert_eq!(sent(&mut state), vec![], "nothing held back is sent");
    // The debounce window was never spent on the silence.
    agent_says(&mut state, &owner, &agent, "third");
    assert_eq!(sent(&mut state).len(), 1);
}

#[test]
fn an_early_unsnooze_resumes_new_alerts_only() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, _project, owner) = project_with_workspace(tmp.path());
    let agent = agent_on(&mut state, &owner, true);
    let target = json!({ "entity_id": owner, "agent_id": agent });
    let mut forever = target.clone();
    forever["until"] = Value::Null;
    let answer = ok(&mut state, "conversation.snooze", forever);
    assert_eq!(answer["snooze"], json!({ "until": null }));
    agent_says(&mut state, &owner, &agent, "missed");
    sent(&mut state);

    let answer = ok(&mut state, "conversation.unsnooze", target.clone());
    assert_eq!(answer, json!({ "agent_id": agent }));
    assert_eq!(sent(&mut state), vec![], "no backlog");
    assert!(listed(&mut state, &owner, &agent).get("snooze").is_none());
    agent_says(&mut state, &owner, &agent, "new");
    assert_eq!(sent(&mut state).len(), 1);
    ok(&mut state, "conversation.unsnooze", target);
}

#[test]
fn a_snooze_quiets_one_agent_and_stays_on_it_after_unwatching() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, _project, owner) = project_with_workspace(tmp.path());
    let quiet = agent_on(&mut state, &owner, true);
    let loud = agent_on(&mut state, &owner, true);
    let target = json!({ "entity_id": owner, "agent_id": quiet, "until": null });
    ok(&mut state, "conversation.snooze", target);
    sent(&mut state);

    agent_says(&mut state, &owner, &quiet, "hush");
    assert_eq!(sent(&mut state), vec![]);
    agent_says(&mut state, &owner, &loud, "hello");
    assert_eq!(sent(&mut state).len(), 1);

    let target = json!({ "entity_id": owner, "agent_id": quiet });
    ok(&mut state, "conversation.unwatch", target);
    let row = listed(&mut state, &owner, &quiet);
    assert_eq!(row["watched"], false);
    assert_eq!(row["snooze"], json!({ "until": null }));
    assert!(listed(&mut state, &owner, &loud).get("snooze").is_none());
}

#[test]
fn an_agent_dying_mid_turn_is_silent_while_snoozed() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, _project, owner) = project_with_workspace(tmp.path());
    let agent = agent_on(&mut state, &owner, true);
    state.record_agent_working_since(&owner, &agent, Some(now_rfc3339()));
    let target = json!({ "entity_id": owner, "agent_id": agent, "until": null });
    ok(&mut state, "conversation.snooze", target);
    sent(&mut state);

    state.close_turn_of_dead_agent(&owner, &agent, SessionLoss::Died);

    assert_eq!(sent(&mut state), vec![]);
    assert_eq!(listed(&mut state, &owner, &agent)["unread_count"], 1);
}

#[test]
fn every_way_a_snoozed_task_makes_news_is_silent() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, who, id) = watched_task(&root);
    clock(&state, NOON);
    let snoozed = ok(
        &mut state,
        "tasks.snooze",
        json!({ "task_id": id, "until": "2026-08-01T09:00:00-04:00" }),
    );
    assert_eq!(snoozed["task"]["snooze"], json!({ "until": UNTIL_ONE }));
    assert_eq!(snoozed["task"]["watched"], true);
    sent(&mut state);

    agent_comments(&mut state, &who, &id);
    act(
        &mut state,
        &who,
        agent_comment_action(&id, Some(crate::alert::AlertDraft::ask())),
    );
    agent_moves(&mut state, &who, &id, "in_progress");
    act(
        &mut state,
        &who,
        BridgeAction::TrackerAssignTask {
            assignee: json!({ "kind": "user" }),
            task_id: id.clone(),
            note: None,
            track: Some(false),
        },
    );
    assert!(!pushed_about(&mut state, &id));

    clock(&state, ONE);
    agent_moves(&mut state, &who, &id, "ready");
    assert!(pushed_about(&mut state, &id), "the end resumes new news");
}

#[test]
fn a_task_snooze_outlives_a_restart_and_unwatching() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, repo) = init_repo();
    let mut state = booted(&root);
    let project = added_project(&mut state, &std::fs::canonicalize(&repo).unwrap());
    let (who, id) = watched_task_in(&mut state, &project);
    let agent = json!({ "entity_id": who.0, "agent_id": who.1, "until": null });
    ok(&mut state, "conversation.snooze", agent);
    let forever = json!({ "task_id": id, "until": null });
    ok(&mut state, "tasks.snooze", forever);
    drop(state);

    let mut state = booted(&root);
    sent(&mut state);
    agent_comments(&mut state, &who, &id);
    agent_says(&mut state, &who.0, &who.1, "after the restart");
    assert_eq!(sent(&mut state), vec![]);

    // Refreshes of the summary around it must not lose a snooze without an end.
    ok(&mut state, "tasks.unwatch", json!({ "task_id": id }));
    let task = ok(&mut state, "tasks.get", json!({ "task_id": id }));
    assert_eq!(task["task"]["snooze"], json!({ "until": null }));
    let page = ok(
        &mut state,
        "tasks.list",
        json!({ "project_id": project, "summary": true }),
    );
    let page = page.to_string();
    assert!(page.contains(r#""snooze":{"until":null}"#), "{page}");

    let cleared = ok(&mut state, "tasks.unsnooze", json!({ "task_id": id }));
    assert!(cleared["task"].get("snooze").is_none());
    ok(&mut state, "tasks.watch", json!({ "task_id": id }));
    forget_debounce(&mut state);
    agent_comments(&mut state, &who, &id);
    assert!(pushed_about(&mut state, &id));
}

#[test]
fn counts_say_how_much_unread_is_snoozed_and_until_when() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, who, id) = watched_task(&root);
    clock(&state, NOON);
    let project = ok(&mut state, "tasks.get", json!({ "task_id": id }))["task"]["project_id"]
        .as_str()
        .unwrap()
        .to_string();
    let counts = |state: &mut AppState| {
        let answer = ok(state, "tasks.counts", json!({ "project_id": project }));
        (answer["snoozed_unread"].clone(), answer)
    };
    agent_comments(&mut state, &who, &id);
    let (none, raw) = counts(&mut state);
    let unread = raw["watched_unread_total"].clone();
    assert!(unread.as_u64().unwrap() > 0);
    assert_eq!(none, json!([]));

    let until_one = json!({ "task_id": id, "until": UNTIL_ONE });
    ok(&mut state, "tasks.snooze", until_one);
    let (quiet, answer) = counts(&mut state);
    assert_eq!(quiet, json!([{ "until": UNTIL_ONE, "unread": unread }]));
    assert_eq!(answer["watched_unread_total"], unread, "the total is raw");
    assert_ne!(answer["basis"], raw["basis"], "a snooze is a new basis");
    clock(&state, ONE);
    assert_eq!(counts(&mut state).0, json!([]), "over at its end");

    let forever = json!({ "task_id": id, "until": null });
    ok(&mut state, "tasks.snooze", forever);
    let endless = json!([{ "until": null, "unread": unread }]);
    assert_eq!(counts(&mut state).0, endless);
    ok(&mut state, "tasks.unwatch", json!({ "task_id": id }));
    assert_eq!(counts(&mut state).0, json!([]), "unwatched is not counted");
    ok(&mut state, "tasks.unsnooze", json!({ "task_id": id }));
    assert_eq!(counts(&mut state).0, json!([]));
}

#[test]
fn an_end_must_be_named_and_ahead() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, who, id) = watched_task(&root);
    clock(&state, NOON);
    for bad in [
        json!({}),
        json!({ "until": "later" }),
        json!({ "until": 5 }),
        json!({ "until": "2026-08-01T12:00:00Z" }),
    ] {
        let mut task = json!({ "task_id": id });
        let mut chat = json!({ "entity_id": who.0, "agent_id": who.1 });
        for (key, value) in bad.as_object().unwrap() {
            task[key] = value.clone();
            chat[key] = value.clone();
        }
        assert_eq!(refused(&mut state, "tasks.snooze", task), "invalid_params");
        assert_eq!(
            refused(&mut state, "conversation.snooze", chat),
            "invalid_params"
        );
    }
    let unknown = json!({ "entity_id": who.0, "agent_id": "agent-nobody", "until": null });
    assert_eq!(
        refused(&mut state, "conversation.snooze", unknown),
        "not_found"
    );
}

#[test]
fn ending_a_chat_dates_it_until_the_next_message_and_leaves_the_rest_alone() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, _project, owner) = project_with_workspace(tmp.path());
    let agent = agent_on(&mut state, &owner, true);
    agent_says(&mut state, &owner, &agent, "which one?");
    let target = json!({ "entity_id": owner, "agent_id": agent });
    let mut forever = target.clone();
    forever["until"] = Value::Null;
    ok(&mut state, "conversation.snooze", forever);
    let before = listed(&mut state, &owner, &agent);
    sent(&mut state);

    let answer = ok(&mut state, "conversation.complete", target.clone());
    let mut expected = before.clone();
    expected["ended_at"] = answer["ended_at"].clone();
    assert_eq!(listed(&mut state, &owner, &agent), expected);
    assert_eq!(
        ok(&mut state, "conversation.complete", target),
        answer,
        "an ended chat keeps its time"
    );
    assert_eq!(sent(&mut state), vec![]);

    agent_says(&mut state, &owner, &agent, "one more thing");
    let resumed = listed(&mut state, &owner, &agent);
    assert!(resumed.get("ended_at").is_none(), "{resumed:?}");
}

/// `agent` as a client with an empty cache first reads it, from the board.
pub(super) fn on_the_board(state: &mut AppState, agent: &str) -> Value {
    let board = ok(state, "board.list", json!({}));
    let rows = board["items"].as_array().unwrap();
    rows.iter()
        .filter_map(|row| row["agents"].as_array())
        .flatten()
        .find(|row| row["id"] == agent)
        .cloned()
        .unwrap_or_else(|| panic!("no such agent: {board:?}"))
}

#[test]
fn an_ended_chat_reads_the_same_on_a_fresh_sync_after_a_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, repo) = init_repo();
    let mut state = booted(&root);
    let project = added_project(&mut state, &std::fs::canonicalize(&repo).unwrap());
    let ((owner, agent), _task) = watched_task_in(&mut state, &project);
    agent_says(&mut state, &owner, &agent, "which one?");
    let target = json!({ "entity_id": owner, "agent_id": agent });
    let ended = ok(&mut state, "conversation.complete", target.clone())["ended_at"].clone();
    assert!(ended.is_string());
    assert_eq!(on_the_board(&mut state, &agent)["ended_at"], ended);
    drop(state);

    let mut state = booted(&root);
    assert_eq!(on_the_board(&mut state, &agent)["ended_at"], ended);
    assert_eq!(listed(&mut state, &owner, &agent)["ended_at"], ended);
    assert_eq!(
        ok(&mut state, "conversation.complete", target)["ended_at"],
        ended
    );

    agent_says(&mut state, &owner, &agent, "one more thing");
    let resumed = on_the_board(&mut state, &agent);
    assert!(resumed.get("ended_at").is_none(), "{resumed:?}");
}

#[tokio::test]
async fn a_chat_cannot_be_ended_while_its_agent_works() {
    let (dir, repo) = init_repo();
    let (state, _handler, root) = agent_tab_fixture(&repo, dir.path(), "run-busy");
    let agent = crate::agent::derived_agent_id("run-busy");
    ensure_agent_tab(
        &state,
        &root,
        "run-busy",
        &agent,
        &ModelChoice::default(),
        "start",
    )
    .unwrap();
    let mut state = state.lock().unwrap();
    let target = json!({ "entity_id": "run-busy", "agent_id": agent });

    assert_eq!(
        refused(&mut state, "conversation.complete", target.clone()),
        "conflict"
    );

    let key = derived_agent_key(&AppState::canonical_root(&root), "run-busy");
    state
        .session_registry
        .test_tab_mut(&key)
        .unwrap()
        .session
        .backdate_last_output(std::time::Duration::from_secs(600));
    let ended = ok(&mut state, "conversation.complete", target);
    assert!(ended["ended_at"].is_string());
}
