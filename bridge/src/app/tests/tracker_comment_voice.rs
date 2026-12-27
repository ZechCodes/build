//! Who a user comment is for (Sub-tasks Plan 3.7, checklist row 13).
//!
//! When an agent holds the task, the user's comment is that agent's to
//! answer: it gets the full notice. Every other tracker is still woken, with
//! words saying the comment is not for it. A `reply_to` naming a tracker's own
//! comment makes it that tracker's. With no agent holding the task, every
//! tracker gets the full notice.
//!
//! Another agent's comment tells every recipient who else was told of it
//! (#408): the user, the other agents, or both, so nobody passes it on again.

use super::project_agent::project_agent;
use super::tracker::{filed, tracked};
use super::tracker_tools::coding_agent;
use super::*;
use crate::app::alerts::AlertSender;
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

/// Everything Build told an agent, oldest first. An alert it was handed is not
/// a task notice, so [`notice_count`] does not see one.
fn told_by_build(state: &mut AppState, agent: &(String, String)) -> Vec<String> {
    let page = state.handle(req(
        "thread.page",
        json!({ "entity_id": agent.0, "agent_id": agent.1, "limit": 50 }),
    ));
    let items = page["result"]["items"].as_array().unwrap();
    items
        .iter()
        .filter(|item| item["type"] == "message" && item["data"]["from_build"] == true)
        .map(|item| item["data"]["body"].as_str().unwrap().to_string())
        .collect()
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
    agent_comment_asking(state, agent, task_id, Asks::default())
}

/// What an agent's comment asks of the user.
#[derive(Debug, Clone, Copy, Default)]
struct Asks {
    mention: bool,
    notify: bool,
}

impl Asks {
    fn alert(self) -> Option<crate::alert::AlertDraft> {
        if self.mention {
            return Some(crate::alert::AlertDraft::ask());
        }
        self.notify.then(crate::alert::AlertDraft::update)
    }
}

fn agent_comment_asking(
    state: &mut AppState,
    agent: &(String, String),
    task_id: &str,
    asks: Asks,
) -> String {
    let commented = agent_comment_reply(state, agent, task_id, asks);
    commented["comment"]["id"].as_str().unwrap().to_string()
}

/// All of what `comment_task` answers the agent that called it.
fn agent_comment_reply(
    state: &mut AppState,
    agent: &(String, String),
    task_id: &str,
    asks: Asks,
) -> Value {
    state
        .on_agent_mcp_action(
            &agent.0,
            &agent.1,
            BridgeAction::TrackerCommentTask {
                task_id: task_id.to_string(),
                body: "The drop handler races the column read.".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                alert: asks.alert(),
            },
        )
        .expect("an agent comments")
}

/// The agents a `comment_task` result lists, as (id, name), by id.
fn listed(reply: &Value) -> Vec<(String, String)> {
    let word = |agent: &Value, key: &str| agent[key].as_str().unwrap().to_string();
    let agents = reply["already_notified"]["agents"].as_array();
    let mut listed: Vec<_> = agents
        .unwrap_or_else(|| panic!("the result lists agents: {}", reply["already_notified"]))
        .iter()
        .map(|agent| (word(agent, "id"), word(agent, "name")))
        .collect();
    listed.sort();
    listed
}

/// What the result should list for `agents`.
fn named(state: &AppState, agents: &[&(String, String)]) -> Vec<(String, String)> {
    let mut named: Vec<_> = agents
        .iter()
        .map(|agent| (agent.1.clone(), called(state, agent)))
        .collect();
    named.sort();
    named
}

fn summary(reply: &Value) -> &str {
    reply["already_notified"]["summary"].as_str().unwrap()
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
    let (line, quote) = watcher
        .split_once("\n\n")
        .expect("reply has a quoted comment");
    full(line, &comment);
    let author = called(&held.state, &held.watcher);
    assert_eq!(
        quote,
        format!("Quoted task comment {watchers} from {author}\n> The drop handler races the column read.")
    );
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
    let (line, quote) = holder
        .split_once("\n\n")
        .expect("reply has a quoted comment");
    full(line, &comment);
    assert_eq!(
        quote,
        format!("Quoted task comment {first} from the user\n> Which column wins?")
    );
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

fn watch(state: &mut AppState, task_id: &str, watching: bool) {
    let verb = if watching {
        "tasks.watch"
    } else {
        "tasks.unwatch"
    };
    let answer = state.handle(req(verb, json!({ "task_id": task_id })));
    assert_eq!(answer["ok"], true, "{answer:?}");
}

fn set_level(state: &mut AppState, task_id: &str, level: &str) {
    let set = state.handle(req(
        "tasks.set_level",
        json!({ "task_id": task_id, "level": level }),
    ));
    assert_eq!(set["ok"], true, "{set:?}");
}

/// How notices name an agent.
fn called(state: &AppState, agent: &(String, String)) -> String {
    state
        .actor_words(&crate::tracker::Actor::Agent {
            agent_id: agent.1.clone(),
        })
        .to_agent
}

/// The end of a line about a comment others were told of too.
fn notified(user: bool, agents: &[String]) -> String {
    let mut told = Vec::new();
    if user {
        told.push("user notified".to_string());
    }
    if !agents.is_empty() {
        told.push(format!("agents notified: {}", agents.join(", ")));
    }
    if told.is_empty() {
        return String::new();
    }
    format!(
        " ({}; do not announce or forward this comment to anyone notified)",
        told.join("; ")
    )
}

fn untrack(state: &mut AppState, task_id: &str, agent: &(String, String)) {
    let untracked = set_task_tracking(state, task_id, &agent.1, false);
    assert_eq!(untracked["ok"], true, "{untracked:?}");
}

const MENTION: Asks = Asks {
    mention: true,
    notify: false,
};
const NOTIFY: Asks = Asks {
    mention: false,
    notify: true,
};

/// Asked, following, both or neither, to the holder and to a tracker. A muted
/// task's comment does not reach the user, asked or not. The user is named
/// once or not at all, each reader sees the other agents, and everyone gets
/// one notice, none to its author. On a muted task the alert goes to the
/// coordinator as its owner, whose one notice is then the alert's own.
#[test]
fn an_agents_comment_says_once_who_else_was_notified() {
    for (level, asks, user) in [
        ("muted", Asks::default(), false),
        ("muted", MENTION, false),
        ("muted", NOTIFY, false),
        ("alerts", Asks::default(), false),
        ("alerts", MENTION, true),
        ("alerts", NOTIFY, true),
        ("messages", Asks::default(), true),
        ("messages", MENTION, true),
        ("messages", NOTIFY, true),
    ] {
        let case = format!("{level}, {asks:?}");
        let tmp = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(tmp.path()).unwrap();
        let mut held = held(&state_root);
        set_level(&mut held.state, &held.id, level);
        let agents = [&held.holder, &held.coordinator, &held.watcher].map(Clone::clone);
        let before = agents
            .each_ref()
            .map(|agent| told_by_build(&mut held.state, agent).len());

        let reply = agent_comment_reply(&mut held.state, &held.watcher, &held.id, asks);

        // The author is told of the same people as every reader is.
        let comment = reply["comment"]["id"].as_str().unwrap();
        let everyone = named(&held.state, &[&held.holder, &held.coordinator]);
        assert_eq!(reply["already_notified"]["user"], user, "{case}");
        assert_eq!(listed(&reply), everyone, "{case}");
        let from = called(&held.state, &held.watcher);
        let rerouted = level == "muted" && asks.alert().is_some();
        let mut told = vec![(&held.holder, &held.coordinator, FULL_TAIL)];
        if !rerouted {
            told.push((&held.coordinator, &held.holder, WATCHER_TAIL));
        }
        for (agent, other, tail) in told {
            let others = listed(&reply).into_iter().filter(|(id, _)| *id != agent.1);
            let others = others.map(|(_, name)| name).collect::<Vec<_>>();
            assert_eq!(others, [called(&held.state, other)], "{case}");
            let told = notified(user, &others);
            assert_eq!(
                last_notice(&mut held.state, agent).unwrap(),
                format!("New comment {comment} on #1 from {from} — {tail}{told}"),
                "{case}"
            );
        }
        let state = held.state.shared();
        AlertSender::new(&state).unwrap().step(&state);
        let mut state = state.lock().unwrap();
        let after = agents
            .each_ref()
            .map(|agent| told_by_build(&mut state, agent).len());
        assert_eq!(
            after,
            [before[0] + 1, before[1] + 1, before[2]],
            "{case}: one notice each, none to the author"
        );
        let owner_told = told_by_build(&mut state, &held.coordinator).pop().unwrap();
        assert_eq!(owner_told.contains("You hold this"), rerouted, "{case}");
    }
}

/// With one agent told there is no list of others, and with the user not told
/// either the line is the plain one. Below `messages` the task's owner hears a
/// plain comment though it does not track the task, so it is listed.
#[test]
fn a_comment_only_one_agent_hears_lists_no_other_agents() {
    for (level, user, owner) in [
        ("muted", false, true),
        ("alerts", false, true),
        ("messages", true, false),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(tmp.path()).unwrap();
        let mut held = held(&state_root);
        set_level(&mut held.state, &held.id, level);
        untrack(&mut held.state, &held.id, &held.coordinator);
        let before = told_by_build(&mut held.state, &held.coordinator).len();

        agent_comment(&mut held.state, &held.watcher.clone(), &held.id.clone());

        let body = last_notice(&mut held.state, &held.holder).unwrap();
        let others = owner.then(|| called(&held.state, &held.coordinator));
        let others: Vec<_> = others.into_iter().collect();
        let end = format!(" — {FULL_TAIL}{}", notified(user, &others));
        assert!(body.ends_with(&end), "{level}: {body}");
        let state = held.state.shared();
        AlertSender::new(&state).unwrap().step(&state);
        let told = told_by_build(&mut state.lock().unwrap(), &held.coordinator).len();
        assert_eq!(told, before + usize::from(owner), "{level}");
    }
}

/// Two agents of one workspace go by the same words, so each is told apart by
/// its id; an agent nobody shares words with keeps them.
#[test]
fn agents_that_go_by_the_same_name_are_told_apart() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    watch(&mut held.state, &held.id, false);
    let added = held
        .state
        .handle(req("agent.add", json!({ "entity_id": held.holder.0 })));
    let twin = (
        held.holder.0.clone(),
        added["result"]["agent"]["id"].as_str().unwrap().to_string(),
    );
    track(&mut held.state, &held.id, &twin);
    let shared = called(&held.state, &held.holder);
    assert_eq!(shared, called(&held.state, &twin), "the names collide");

    agent_comment(&mut held.state, &held.watcher.clone(), &held.id.clone());

    let named = |agent: &(String, String)| format!("{shared} ({})", agent.1);
    let coordinator = called(&held.state, &held.coordinator);
    let to_coordinator = last_notice(&mut held.state, &held.coordinator).unwrap();
    let both = [named(&held.holder), named(&twin)];
    assert!(
        both.iter()
            .all(|name| to_coordinator.matches(name).count() == 1),
        "{to_coordinator}"
    );
    // The reader's own namesake is told apart too.
    let to_twin = last_notice(&mut held.state, &twin).unwrap();
    assert!(to_twin.contains(&named(&held.holder)), "{to_twin}");
    assert!(!to_twin.contains(&twin.1), "never the reader: {to_twin}");
    assert!(to_twin.contains(&coordinator), "{to_twin}");
    assert!(!to_twin.contains(&format!("{coordinator} (")), "{to_twin}");
}

/// A tracker that no longer exists is told nothing, so nobody is told it was.
/// The muted task's owner is, and is named once.
#[test]
fn an_agent_the_notice_cannot_reach_is_not_listed() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    set_level(&mut held.state, &held.id, "muted");
    untrack(&mut held.state, &held.id, &held.coordinator);
    let store = held.state.tracker_store().unwrap().clone();
    let mut task = store.load_tracker_task(&held.id).unwrap().unwrap();
    task.trackers.push("agent-gone".into());
    let event = crate::tracker::TaskEvent::new(
        &held.id,
        crate::tracker::Actor::User,
        crate::tracker::TaskEventKind::Tracked,
        json!({ "agent_id": "agent-gone" }),
        &crate::store::now_rfc3339(),
    );
    store
        .save_tracker_task_activity(&task, &[], &[event])
        .unwrap();
    let saved = store.load_tracker_task(&held.id).unwrap().unwrap();
    assert!(saved.trackers.iter().any(|agent| agent == "agent-gone"));

    agent_comment(&mut held.state, &held.watcher.clone(), &held.id.clone());

    let body = last_notice(&mut held.state, &held.holder).unwrap();
    let owner = called(&held.state, &held.coordinator);
    let told = notified(false, &[owner]);
    assert!(body.ends_with(&format!("{FULL_TAIL}{told}")), "{body}");
    assert!(!body.contains("agent-gone"), "{body}");
}

/// Who was notified is decided when the comment is made: watching the task
/// later does not rewrite a notice, and unwatching stops the next one.
#[test]
fn who_was_notified_is_decided_when_the_comment_is_made() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    watch(&mut held.state, &held.id, false);
    for watching in [false, true, false] {
        watch(&mut held.state, &held.id, watching);
        agent_comment(&mut held.state, &held.watcher.clone(), &held.id.clone());
        watch(&mut held.state, &held.id, !watching);
        let body = last_notice(&mut held.state, &held.holder).unwrap();
        assert_eq!(body.contains("user notified"), watching, "{body}");
    }
}

/// An update alone starts nobody watching: on a muted sub-task the user is
/// not told, and neither it nor the task above it changes level.
#[test]
fn an_update_on_a_muted_sub_task_tells_nobody_and_watches_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    let project_id = held
        .state
        .projects
        .project_id_of(&held.holder.0)
        .unwrap()
        .to_string();
    let ask = task_id(&filed(&mut held.state, &project_id, "ask"));
    held.state
        .link_task_as_user(&json!({ "task_id": held.id, "parent_task_id": ask }))
        .unwrap();
    for task in [&ask, &held.id] {
        watch(&mut held.state, task, false);
    }

    super::tracker_placement::mcp(
        &mut held.state,
        &held.watcher,
        "comment_task",
        json!({ "task_id": held.id, "body": "Ready to look at.", "alert": { "kind": "update" } }),
    )
    .unwrap();

    for task in [&ask, &held.id] {
        let got = held
            .state
            .handle(req("tasks.get", json!({ "task_id": task })));
        assert_ne!(got["result"]["task"]["watched"], true, "{got:?}");
    }
    let body = last_notice(&mut held.state, &held.holder).unwrap();
    assert!(!body.contains("user notified"), "{body}");
}

/// The user's own comment, and a change that is not a comment, list nobody,
/// watched or not.
#[test]
fn user_comments_and_other_changes_do_not_say_who_was_notified() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    watch(&mut held.state, &held.id, true);

    user_comment(&mut held.state, &held.id, None);
    for agent in [&held.holder, &held.coordinator] {
        let body = last_notice(&mut held.state, agent).unwrap();
        assert!(!body.contains("notified"), "{body}");
    }

    held.state
        .on_agent_mcp_action(
            &held.watcher.0,
            &held.watcher.1,
            BridgeAction::TrackerMoveTask {
                task_id: held.id.clone(),
                status: "in_review".into(),
                track: None,
            },
        )
        .unwrap();
    for agent in [&held.holder, &held.coordinator] {
        let body = last_notice(&mut held.state, agent).unwrap();
        assert!(body.starts_with("#1 moved to In review"), "{body}");
        assert!(!body.contains("notified"), "{body}");
    }
}

/// The result says in words why the user was not notified, and which agent
/// got the comment or holds its alert instead.
#[test]
fn the_result_says_who_has_the_comment_when_the_user_was_not_notified() {
    for (level, asks, expected) in [
        ("messages", Asks::default(), "The user was notified."),
        ("alerts", MENTION, "The user was notified."),
        (
            "alerts",
            Asks::default(),
            "The user was not notified: this task sends them alerts only. {owner} got the comment instead.",
        ),
        (
            "muted",
            Asks::default(),
            "The user was not notified: this task is muted. {owner} got the comment instead.",
        ),
        (
            "muted",
            MENTION,
            "The user was not notified: this task is muted. {owner} holds its ask instead.",
        ),
        (
            "muted",
            NOTIFY,
            "The user was not notified: this task is muted. {owner} holds its alert instead.",
        ),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(tmp.path()).unwrap();
        let mut held = held(&state_root);
        set_level(&mut held.state, &held.id, level);
        untrack(&mut held.state, &held.id, &held.coordinator);

        let reply = agent_comment_reply(&mut held.state, &held.watcher, &held.id, asks);

        let owner = called(&held.state, &held.coordinator);
        let expected = expected.replace("{owner}", &owner);
        assert_eq!(summary(&reply), expected, "{level}, {asks:?}");
        let rerouted = expected.contains(&owner);
        let mut told = vec![&held.holder];
        told.extend(rerouted.then_some(&held.coordinator));
        assert_eq!(listed(&reply), named(&held.state, &told), "{level}");
    }
}

/// The task's owner comments on it while it is muted and nobody else follows.
#[test]
fn a_comment_nobody_else_hears_says_so() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    set_level(&mut held.state, &held.id, "muted");
    for agent in [&held.holder, &held.watcher] {
        untrack(&mut held.state, &held.id, agent);
    }

    let reply = agent_comment_reply(
        &mut held.state,
        &held.coordinator,
        &held.id,
        Asks::default(),
    );

    assert_eq!(reply["already_notified"]["user"], false);
    assert_eq!(listed(&reply), []);
    assert_eq!(
        summary(&reply),
        "The user was not notified: this task is muted. No agent was notified either."
    );
}

/// An ask the owner of a muted task raises on it counts in the owner's own
/// thread, so it reaches the user unless that thread is muted too. The result
/// and the notices both say so.
#[test]
fn an_owners_ask_on_its_muted_task_reaches_the_user_through_its_thread() {
    for (level, user, expected) in [
        ("messages", true, "The user was notified."),
        (
            "muted",
            false,
            "The user was not notified: this task is muted. They hold its ask, and nothing announced it.",
        ),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(tmp.path()).unwrap();
        let mut held = held(&state_root);
        set_level(&mut held.state, &held.id, "muted");
        let set = held.state.handle(req(
            "conversation.set_level",
            json!({ "entity_id": held.coordinator.0, "agent_id": held.coordinator.1,
                "level": level }),
        ));
        assert_eq!(set["ok"], true, "{set:?}");

        let reply = agent_comment_reply(&mut held.state, &held.coordinator, &held.id, MENTION);

        assert_eq!(reply["already_notified"]["user"], user, "{level}");
        assert_eq!(summary(&reply), expected, "{level}");
        let watcher = called(&held.state, &held.watcher);
        let body = last_notice(&mut held.state, &held.holder).unwrap();
        assert!(body.ends_with(&notified(user, &[watcher])), "{level}: {body}");
    }
}

/// Only a notice that was accepted counts, and the user's own comment lists
/// nobody.
#[test]
fn the_result_lists_nobody_the_notice_could_not_reach() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut held = held(&state_root);
    let store = held.state.tracker_store().unwrap().clone();
    held.state
        .before_tracker_notice_save_for_test(&held.holder.1, move || store.fail_next_write());

    let reply = agent_comment_reply(&mut held.state, &held.watcher, &held.id, Asks::default());
    assert_eq!(
        listed(&reply),
        named(&held.state, &[&held.coordinator]),
        "{reply}"
    );

    let users = held.state.handle(req(
        "tasks.comment",
        json!({ "task_id": held.id, "body": "Which column wins?" }),
    ));
    assert!(users["result"].get("already_notified").is_none(), "{users}");
}

fn read_by_agent(state: &AppState, comment: &str, agent: &str) -> bool {
    state.comment_reads.flush_for_test();
    state
        .store
        .as_ref()
        .unwrap()
        .comment_readers(&[comment])
        .unwrap()[comment]
        .iter()
        .any(|reader| reader.agent_id == agent && reader.read_at.is_some())
}

#[test]
fn comment_reads_only_count_the_delivered_complete_quote() {
    use crate::thread::MessageDeliveryStatus;
    let tmp = tempfile::tempdir().unwrap();
    let mut h = held(tmp.path());
    let first = user_comment(&mut h.state, &h.id, None);
    let reply = user_comment(&mut h.state, &h.id, Some(&first));
    let long = h.state.handle(req(
        "tasks.comment",
        json!({"task_id": h.id, "body":"Words ".repeat(60)}),
    ));
    let excerpted = long["result"]["comment"]["id"].as_str().unwrap();
    user_comment(&mut h.state, &h.id, Some(excerpted));
    let (owner, agent) = &h.holder;
    let frozen = h
        .state
        .freeze_legacy_delivery(owner, agent)
        .unwrap()
        .unwrap();
    h.state
        .record_legacy_delivery_status(owner, agent, &frozen, MessageDeliveryStatus::Submitted)
        .unwrap();
    assert!(!read_by_agent(&h.state, &first, agent));
    h.state
        .record_legacy_delivery_status(owner, agent, &frozen, MessageDeliveryStatus::Sent)
        .unwrap();
    assert!(read_by_agent(&h.state, &first, agent));
    assert!(!read_by_agent(&h.state, &reply, agent));
    assert!(!read_by_agent(&h.state, excerpted, agent));
    let (owner, agent) = &h.watcher;
    let frozen = h
        .state
        .freeze_legacy_delivery(owner, agent)
        .unwrap()
        .unwrap();
    let sequences = frozen
        .payload
        .messages
        .iter()
        .map(|m| m.sequence.to_string())
        .collect::<Vec<_>>()
        .join(",");
    h.state
        .record_native_delivery_receipt(
            owner,
            agent,
            &format!("@legacy/{sequences}"),
            MessageDeliveryStatus::Seen,
        )
        .unwrap();
    assert!(!read_by_agent(&h.state, &first, agent));
}

#[test]
fn comment_reads_follow_sent_alert_text_only_for_the_complete_comment() {
    use crate::thread::MessageDeliveryStatus;
    let tmp = tempfile::tempdir().unwrap();
    let mut h = held(tmp.path());
    set_level(&mut h.state, &h.id, "muted");
    let post = |app: &mut AppState, body: &str| {
        let result = super::tracker_placement::mcp(
            app,
            &h.watcher,
            "comment_task",
            json!({"task_id": h.id, "body": body, "alert": {"kind":"ask"}}),
        )
        .unwrap();
        result["comment"]["id"].as_str().unwrap().to_owned()
    };
    let full = post(&mut h.state, "Which one?");
    let cut = post(&mut h.state, "Which one?\nHere are the options.");
    let state = h.state.shared();
    AlertSender::new(&state).unwrap().step(&state);
    let mut app = state.lock().unwrap();
    let (owner, agent) = &h.coordinator;
    assert!(!read_by_agent(&app, &full, agent));
    let frozen = app.freeze_legacy_delivery(owner, agent).unwrap().unwrap();
    let ids = frozen
        .payload
        .messages
        .iter()
        .map(|m| m.sequence.to_string())
        .collect::<Vec<_>>()
        .join(",");
    app.record_native_delivery_receipt(
        owner,
        agent,
        &format!("@legacy/{ids}"),
        MessageDeliveryStatus::Seen,
    )
    .unwrap();
    assert!(read_by_agent(&app, &full, agent));
    assert!(!read_by_agent(&app, &cut, agent));
}

#[test]
fn comment_reads_use_the_quote_span_even_when_the_notice_contains_the_same_word() {
    let tmp = tempfile::tempdir().unwrap();
    let mut h = held(tmp.path());
    let result = h.state.handle(req(
        "tasks.comment",
        json!({"task_id": h.id, "body":"comment"}),
    ));
    let id = result["result"]["comment"]["id"].as_str().unwrap();
    user_comment(&mut h.state, &h.id, Some(id));
    let (owner, agent) = &h.holder;
    let frozen = h
        .state
        .freeze_legacy_delivery(owner, agent)
        .unwrap()
        .unwrap();
    let message = frozen
        .payload
        .messages
        .iter()
        .find(|m| {
            m.comment_sources
                .iter()
                .any(|source| source.comment_id == id)
        })
        .unwrap();
    let bytes = &message.comment_sources[0].bytes;
    assert_eq!(bytes.end, message.body.len());
    assert_eq!(&message.body[bytes.clone()], "comment");
}

#[test]
fn comment_reads_count_a_sent_operationless_native_message() {
    use crate::thread::MessageDeliveryStatus;
    let tmp = tempfile::tempdir().unwrap();
    let mut h = held(tmp.path());
    let first = user_comment(&mut h.state, &h.id, None);
    user_comment(&mut h.state, &h.id, Some(&first));
    let (owner, agent) = &h.holder;
    let frozen = h
        .state
        .freeze_legacy_delivery(owner, agent)
        .unwrap()
        .unwrap();
    let message = frozen
        .payload
        .messages
        .iter()
        .find(|m| {
            m.comment_sources
                .iter()
                .any(|source| source.comment_id == first)
        })
        .unwrap();
    h.state
        .record_native_delivery_receipt(
            owner,
            agent,
            &format!("@legacy/{}", message.sequence),
            MessageDeliveryStatus::Sent,
        )
        .unwrap();
    assert!(read_by_agent(&h.state, &first, agent));
}
