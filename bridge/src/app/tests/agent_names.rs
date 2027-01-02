//! Agents have names (spec: Agents → Names).
//!
//! An agent was "Agent 1" in the rail, in every line it appeared in and in
//! every list of agents — an ordinal that says where it sits and nothing about
//! what it is. A name is short and meaningful, set when the agent is
//! made or chosen by the agent itself, and it is what all of those places say
//! instead.

use super::project_agent::{added_project, project_agent, workspace};
use super::project_coordinator::{add_worker, booted};
use super::tracker::{filed, tracked};
use super::*;
use crate::mcp::{BridgeAction, DoneServer};

fn task_id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

/// A workspace conversation with one agent on it, and the agent's own name for
/// itself left unset.
fn agent_on(state: &mut AppState, project_id: &str, workspace_name: &str) -> (String, String) {
    let workspace_id = workspace(state, project_id, workspace_name);
    let conversation = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace_id }),
    ));
    let entity_id = conversation["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let added = state.handle(req("agent.add", json!({ "entity_id": entity_id })));
    assert_eq!(added["ok"], true, "{added:?}");
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    (entity_id, agent_id)
}

/// The agent as its entity's roster lists it.
fn listed(state: &mut AppState, entity_id: &str, agent_id: &str) -> Value {
    let listed = agent_roster(state, json!({ "entity_id": entity_id }));
    listed["result"]["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["id"] == agent_id)
        .cloned()
        .unwrap_or_else(|| panic!("no such agent: {listed:?}"))
}

/// An agent names itself, and the name is on the wire where the ordinal was.
#[test]
fn an_agent_names_itself_and_every_reader_sees_it() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (entity_id, agent_id) = agent_on(&mut state, &project_id, "here");

    assert!(
        listed(&mut state, &entity_id, &agent_id)["name"].is_null(),
        "unnamed until it says otherwise"
    );

    let answered = state
        .on_agent_mcp_action(
            &entity_id,
            &agent_id,
            BridgeAction::SetName {
                name: "Rail scroll".into(),
            },
        )
        .expect("an agent may name itself");
    assert_eq!(answered, json!({ "name": "Rail scroll" }));
    assert_eq!(
        listed(&mut state, &entity_id, &agent_id)["name"],
        "Rail scroll"
    );
    assert_eq!(
        listed(&mut state, &entity_id, &agent_id)["ordinal"],
        1,
        "the ordinal is still there for a client that wants it"
    );
}

/// Two agents on one conversation cannot wear one name: the name exists to
/// tell them apart, and two of them would be worse than the ordinals.
#[test]
fn a_name_another_agent_has_is_refused_in_a_sentence() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (entity_id, first) = agent_on(&mut state, &project_id, "here");
    let added = state.handle(req("agent.add", json!({ "entity_id": entity_id })));
    let second = added["result"]["agent"]["id"].as_str().unwrap().to_string();

    state
        .on_agent_mcp_action(
            &entity_id,
            &first,
            BridgeAction::SetName {
                name: "Tracker".into(),
            },
        )
        .expect("the first may take it");
    let refused = state
        .on_agent_mcp_action(
            &entity_id,
            &second,
            // Case and spacing do not make it a different name.
            BridgeAction::SetName {
                name: "tracker".into(),
            },
        )
        .expect_err("the second may not");
    assert!(
        refused.contains("already called \"tracker\""),
        "says which name: {refused}"
    );
    assert!(refused.ends_with("Pick a different name."), "{refused}");
    assert!(
        listed(&mut state, &entity_id, &second)["name"].is_null(),
        "and nothing was written"
    );

    // An agent re-stating its own name is not a clash. It asked twice.
    state
        .on_agent_mcp_action(
            &entity_id,
            &first,
            BridgeAction::SetName {
                name: "Tracker".into(),
            },
        )
        .expect("its own name is its own");
}

/// A name may be given when the agent is made, which is the usual case: the
/// caller cutting an agent for a piece of work knows what that work is.
#[test]
fn an_agent_can_be_made_with_a_name() {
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

    let added = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "name": "  Transport  " }),
    ));
    assert_eq!(added["ok"], true, "{added:?}");
    assert_eq!(
        added["result"]["agent"]["name"], "Transport",
        "stored as it will be read: {added:?}"
    );

    // The same name twice is refused before anything is made.
    let refused = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "name": "transport" }),
    ));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(
        refused["error"]
            .as_str()
            .unwrap()
            .contains("already called"),
        "{refused:?}"
    );

    // And a name that cannot fit is refused by the same words the tool uses.
    let long = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "name": "abcdefghijklmnopqrstuvwxy" }),
    ));
    assert_eq!(long["ok"], false, "{long:?}");
    assert!(
        long["error"]
            .as_str()
            .unwrap()
            .contains("at most 24 characters"),
        "{long:?}"
    );
}

/// Four words that fit are a name, whether the agent is made with it or takes
/// it later, and both store it with its whitespace collapsed.
#[test]
fn a_name_of_four_words_is_kept_on_creation_and_rename() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (entity_id, renamed) = agent_on(&mut state, &project_id, "here");

    let added = state.handle(req(
        "agent.add",
        json!({ "entity_id": entity_id, "name": " Prompt  &\u{a0}tool polish " }),
    ));
    assert_eq!(added["ok"], true, "{added:?}");
    assert_eq!(added["result"]["agent"]["name"], "Prompt & tool polish");

    let mut rename = |name: &str| {
        let frame = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "set_name", "arguments": { "name": name } }
        });
        let action = DoneServer::new(&entity_id)
            .handle_message(&frame.to_string())
            .action
            .expect("the MCP call produces an action");
        state.on_agent_mcp_action(&entity_id, &renamed, action)
    };
    let taken = rename("prompt & TOOL  polish").expect_err("another agent has it");
    assert!(taken.contains("already called"), "{taken}");
    rename(" Fix  a\tflaky test ").expect("four words fit");
    assert_eq!(
        listed(&mut state, &entity_id, &renamed)["name"],
        "Fix a flaky test"
    );
}

/// A real MCP tools/call frame is refused without a name; the named call goes
/// through the application and the new agent record keeps that name.
#[test]
fn mcp_agent_creation_wires_a_name_into_the_record() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let workspace_id = workspace(&mut state, &project_id, "test work");
    let (owner, project_agent_id) = project_agent(&mut state, &project_id);
    let server = DoneServer::for_owner(&project_agent_id);
    let call = |arguments: Value| {
        server.handle_message(
            &json!({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": "add_workspace_agent", "arguments": arguments }
            })
            .to_string(),
        )
    };

    let missing = call(json!({ "workspace_id": workspace_id }));
    assert!(missing.action.is_none());
    let refused: Value = serde_json::from_str(&missing.reply.unwrap()).unwrap();
    assert_eq!(refused["result"]["isError"], true);
    assert_eq!(
        refused["result"]["content"][0]["text"],
        "Build cannot start an agent without a name."
    );

    let named = call(json!({ "workspace_id": workspace_id, "name": "Flaky test fixer" }));
    let action = named.action.expect("the MCP call produces an action");
    let added = state
        .on_agent_mcp_action(&owner, &project_agent_id, action)
        .unwrap();
    let entity_id = added["entity_id"].as_str().unwrap();
    let agent_id = added["agent"]["id"].as_str().unwrap();
    assert_eq!(
        listed(&mut state, entity_id, agent_id)["name"],
        "Flaky test fixer"
    );
    // A delegating agent cannot lock a worker's name on the user's behalf.
    state
        .set_agent_name(entity_id, agent_id, "New focus")
        .unwrap();
}

#[test]
fn mcp_task_dispatch_names_the_agent_it_creates() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let workspace_id = workspace(&mut state, &project_id, "task work");
    let task = filed(&mut state, &project_id, "Fix flaky tests");
    let (owner, project_agent_id) = project_agent(&mut state, &project_id);
    let frame = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": "assign_task", "arguments": {
            "task_id": task_id(&task),
            "assignee": { "kind": "new_agent", "workspace_id": workspace_id,
                "agent_name": "Flaky test fixer" }
        }}
    });
    let parsed = DoneServer::for_owner(&project_agent_id).handle_message(&frame.to_string());
    let action = parsed
        .action
        .expect("named task dispatch is accepted by MCP");
    let assigned = state
        .on_agent_mcp_action(&owner, &project_agent_id, action)
        .unwrap();
    let entity_id = assigned["dispatch"]["entity_id"].as_str().unwrap();
    let agent_id = assigned["dispatch"]["agent_id"].as_str().unwrap();
    assert_eq!(
        listed(&mut state, entity_id, agent_id)["name"],
        "Flaky test fixer"
    );
}

#[test]
fn mcp_workspace_message_refuses_to_create_an_unnamed_primary() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let workspace_id = workspace(&mut state, &project_id, "empty conversation");
    let ensured = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace_id }),
    ));
    assert_eq!(ensured["ok"], true, "{ensured:?}");
    let entity_id = ensured["result"]["run_id"].as_str().unwrap();
    let (owner, sender) = project_agent(&mut state, &project_id);
    let frame = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": "message_workspace_agent", "arguments": {
            "workspace_id": workspace_id, "body": "start here"
        }}
    });
    let parsed = DoneServer::for_owner(&sender).handle_message(&frame.to_string());
    let action = parsed.action.expect("the MCP message call is routed");
    let refusal = state
        .on_agent_mcp_action(&owner, &sender, action)
        .unwrap_err();
    assert!(
        refusal.contains("Call add_workspace_agent with a name"),
        "{refusal}"
    );
    assert!(state.entity_agents(entity_id).unwrap().is_empty());
}

/// Queuing a message does not mark the agent asked before the turn is sent.
#[test]
fn queued_messages_leave_the_name_request_for_delivery() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (entity_id, agent_id) = agent_on(&mut state, &project_id, "here");

    // With an operation id, so the turn carries the native delivery payload —
    // which is where the envelope's asks are written.
    let mut operation = 0;
    let mut said = |state: &mut AppState, body: &str| {
        operation += 1;
        let posted = state.handle(req(
            "thread.post",
            json!({
                "entity_id": entity_id,
                "agent_id": agent_id,
                "body": body,
                "operation_id": format!("op-name-{operation}"),
            }),
        ));
        assert_eq!(posted["ok"], true, "{posted:?}");
        state
            .delivery_queue
            .take_ready(|_| false)
            .into_iter()
            .filter_map(|turn| turn.say.map(|say| say.warm))
            .collect::<Vec<_>>()
    };

    let first = said(&mut state, "have a look at the retry path");
    assert_eq!(first.len(), 1, "{first:?}");
    assert!(!first[0].contains("You have no name yet"), "{}", first[0]);
    assert!(!listed(&mut state, &entity_id, &agent_id)["name_asked"]
        .as_bool()
        .unwrap_or(false));
    assert!(
        first[0].contains("have a look at the retry path"),
        "and the user's own words are still what it answers: {}",
        first[0]
    );

    let second = said(&mut state, "and the rail too");
    assert_eq!(second.len(), 1, "{second:?}");
    assert!(
        !second[0].contains("You have no name yet"),
        "still queued: {}",
        second[0]
    );
}

/// The PROJECT's agent is never asked. It is named by its project, it is
/// offered no `set_name`, and the ask would repeat on every message the user
/// sent it for the rest of its life — an instruction it cannot follow.
#[test]
fn the_projects_agent_is_never_asked_to_name_itself() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (owner, agent_id) = project_agent(&mut state, &project_id);

    for (operation, body) in [
        ("op-project-1", "how is the roll going?"),
        ("op-project-2", "and the second one?"),
    ] {
        let posted = state.handle(req(
            "thread.post",
            json!({
                "entity_id": owner,
                "agent_id": agent_id,
                "body": body,
                "operation_id": operation,
            }),
        ));
        assert_eq!(posted["ok"], true, "{posted:?}");
        for turn in state.delivery_queue.take_ready(|_| false) {
            let warm = turn.say.as_ref().map(|say| say.warm.as_str()).unwrap_or("");
            assert!(!warm.contains("You have no name yet"), "{warm}");
            assert!(
                warm.contains(body),
                "and it still carries what was said: {warm}"
            );
        }
    }
}

/// A named agent never needs a request, and an agent-to-agent message leaves
/// an unnamed agent's request for delivery.
#[test]
fn an_agent_hand_off_leaves_the_name_request_for_delivery() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (entity_id, named) = agent_on(&mut state, &project_id, "named");
    state
        .on_agent_mcp_action(
            &entity_id,
            &named,
            BridgeAction::SetName {
                name: "Tracker".into(),
            },
        )
        .expect("it names itself");
    state.delivery_queue.take_ready(|_| false);

    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": entity_id, "agent_id": named, "body": "carry on" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let turns = state.delivery_queue.take_ready(|_| false);
    for turn in &turns {
        let warm = turn.say.as_ref().map(|say| say.warm.as_str()).unwrap_or("");
        assert!(!warm.contains("You have no name yet"), "{warm}");
    }

    // This agent was made by the user's agent.add flow, without a name. An
    // agent message will be its first turn, when the ask is attached.
    let (other_entity, unnamed) = agent_on(&mut state, &project_id, "unnamed");
    state
        .on_agent_mcp_action(
            &entity_id,
            &named,
            BridgeAction::MessageAgent {
                attachments: Vec::new(),
                agent_id: unnamed.clone(),
                body: "take the retry path".into(),
            },
        )
        .expect("an agent may write to a colleague");
    let handed = state.delivery_queue.take_ready(|_| false);
    assert_eq!(handed.len(), 1, "the hand-off starts one turn");
    for turn in &handed {
        let warm = turn.say.as_ref().map(|say| say.warm.as_str()).unwrap_or("");
        assert!(!warm.contains("You have no name yet"), "{warm}");
    }
    assert!(
        !other_entity.is_empty(),
        "the second conversation was made for this"
    );
}

/// The SPA may dispatch a task into an unnamed agent. The name request is
/// attached when the task turn is sent, not while it is queued.
#[test]
fn an_unnamed_task_agent_waits_for_delivery_to_be_asked() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let workspace_id = workspace(&mut state, &project_id, "task work");
    let task = filed(&mut state, &project_id, "Fix the rail");
    state.delivery_queue.take_ready(|_| false);
    let assigned = state.handle(req(
        "tasks.assign",
        json!({ "task_id": task_id(&task), "assignee": {
            "kind": "new_agent", "workspace_id": workspace_id
        }}),
    ));
    assert_eq!(assigned["ok"], true, "{assigned:?}");
    let turns = state.delivery_queue.take_ready(|_| false);
    let agent_id = assigned["result"]["dispatch"]["agent_id"].as_str().unwrap();
    let warm = turns
        .iter()
        .filter(|turn| turn.agent_id == agent_id)
        .filter_map(|turn| turn.say.as_ref().map(|say| say.warm.as_str()))
        .find(|warm| warm.contains("Fix the rail"))
        .expect("the task delivery starts a turn for its agent");
    assert!(!warm.contains("You have no name yet"), "{warm}");
    assert!(warm.contains("Fix the rail"), "{warm}");
}

/// A name rides every place an agent is named: the message it sent, and the
/// notice about what it did.
#[test]
fn the_name_travels_with_everything_the_agent_is_named_on() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (entity_id, agent_id) = agent_on(&mut state, &project_id, "here");
    let (watcher_entity, watcher) = agent_on(&mut state, &project_id, "watching");
    state
        .on_agent_mcp_action(
            &entity_id,
            &agent_id,
            BridgeAction::SetName {
                name: "Rail scroll".into(),
            },
        )
        .expect("it names itself");

    // On a message it sends to a colleague.
    state
        .on_agent_mcp_action(
            &entity_id,
            &agent_id,
            BridgeAction::MessageAgent {
                attachments: Vec::new(),
                agent_id: watcher.clone(),
                body: "take the retry path".into(),
            },
        )
        .expect("an agent may write to a colleague");
    let page = state.handle(req(
        "thread.page",
        json!({ "entity_id": watcher_entity, "agent_id": watcher, "limit": 20 }),
    ));
    let sent = page["result"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["data"]["from_agent"].as_object())
        .next()
        .cloned()
        .unwrap_or_else(|| panic!("no message wearing a sender: {page:?}"));
    assert_eq!(sent["name"], "Rail scroll", "{sent:?}");
    assert_eq!(sent["id"], agent_id.as_str(), "and the id is still there");

    // And on the notice about a task it changed.
    let id = task_id(&filed(&mut state, &project_id, "Kanban drag"));
    set_task_tracking(&mut state, &id, &watcher, true);
    state
        .on_agent_mcp_action(
            &entity_id,
            &agent_id,
            BridgeAction::TrackerMoveTask {
                task_id: id.clone(),
                status: "in_review".into(),
                track: None,
            },
        )
        .expect("the actor moves it");
    let page = state.handle(req(
        "thread.page",
        json!({ "entity_id": watcher_entity, "agent_id": watcher, "limit": 20 }),
    ));
    let notice = page["result"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["data"].clone())
        .find(|data| data["task_notice"].is_object())
        .unwrap_or_else(|| panic!("no notice: {page:?}"));
    assert_eq!(notice["task_notice"]["actor"]["name"], "Rail scroll");
    assert_eq!(
        notice["task_notice"]["actor"]["agent_id"],
        agent_id.as_str(),
        "beside the id, not instead of it"
    );
    assert_eq!(
        notice["body"], "#1 moved to In review by Rail scroll.",
        "and the one line a harness reads names it too"
    );
}

fn rename(state: &mut AppState, owner: &str, agent: &str, name: &str) -> Value {
    state.handle(req(
        "agent.rename",
        json!({
            "entity_id": owner, "agent_id": agent, "name": name
        }),
    ))
}

#[test]
fn user_rename_survives_restart_and_reset_without_recording_activity() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let (_home, repo) = init_repo();
    let mut state = booted(&root);
    let project = added_project(&mut state, &repo);
    let (owner, id) = agent_on(&mut state, &project, "here");
    state.set_agent_name(&owner, &id, "Automatic").unwrap();
    let pin = state.handle(req(
        "conversation.set_inbox_pin",
        json!({"entity_id":owner,"agent_id":id,"pinned":true}),
    ));
    let pinned_at = &pin["result"]["inbox_pinned_at"];
    assert!(pinned_at.is_string(), "{pin}");
    let mut before = listed(&mut state, &owner, &id);
    state.store.as_ref().unwrap().fail_next_write();
    assert_eq!(rename(&mut state, &owner, &id, "Failed")["ok"], false);
    assert_eq!(listed(&mut state, &owner, &id), before);
    state.set_agent_name(&owner, &id, "Automatic").unwrap();
    let saved = rename(&mut state, &owner, &id, "  New  name ");
    assert_eq!(saved["ok"], true, "{saved}");
    assert_eq!(saved["result"], json!({"agent_id":id, "name":"New name"}));
    before["name"] = json!("New name");
    assert_eq!(listed(&mut state, &owner, &id), before);
    assert!(state.delivery_queue.take_ready(|_| false).is_empty());

    assert_eq!(rename(&mut state, &owner, &id, "Final")["ok"], true);
    drop(state);
    let mut state = booted(&root);
    let row = listed(&mut state, &owner, &id);
    assert_eq!(row["name"], "Final");
    assert_eq!(&row["inbox_pinned_at"], pinned_at);
    let reset = state.handle(req(
        "conversation.reset",
        json!({
            "project_id": project, "entity_id":owner, "agent_id":id,
            "conversation_id":row["conversation_id"], "expected_thread_id": row["thread_id"],
            "provider": "codex_app_server", "model": "gpt-5.4", "effort": "high"
        }),
    ));
    assert_eq!(reset["ok"], true, "{reset}");
    let refused = state
        .on_agent_mcp_action(
            &owner,
            &id,
            BridgeAction::SetName {
                name: "Ignore".into(),
            },
        )
        .unwrap_err();
    assert!(refused.contains("user chose"), "{refused}");
    assert_eq!(listed(&mut state, &owner, &id)["name"], "Final");
    let cleared = rename(&mut state, &owner, &id, " ");
    assert_eq!(cleared["result"]["name"], "Automatic", "{cleared}");
    state.set_agent_name(&owner, &id, "Again").unwrap();
}

fn assert_rename_refused(
    state: &mut AppState,
    owner: &str,
    agent: &str,
    name: &str,
    message: &str,
) {
    let original = state.agent_name(owner, agent);
    let refused = rename(state, owner, agent, name);
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(
        refused["error"].as_str().unwrap().contains(message),
        "{refused}"
    );
    assert_eq!(state.agent_name(owner, agent), original);
}

#[test]
fn user_rename_on_project_agents_checks_both_chosen_and_derived_names() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, repo) = init_repo();
    let mut state = booted(tmp.path());
    let project = added_project(&mut state, &repo);
    let (owner, pin) = project_agent(&mut state, &project);
    let worker = add_worker(&mut state, &owner, json!({ "name": "Original" }));
    state.edit_agent_record("end_worker", &owner, &worker, |agent| {
        agent.state = crate::agent::AgentLifecycle::Ended;
    });
    assert!(state.set_agent_name(&owner, &worker, "Attempt").is_err());
    let saved = state.handle(req(
        "project.rename",
        json!({"project_id":project, "name":"Example"}),
    ));
    assert_eq!(saved["ok"], true, "{saved}");
    assert_eq!(
        state.agent_name(&owner, &worker).as_deref(),
        Some("Original")
    );
    for (name, message) in [
        ("Example  BUILDER", "already called"),
        (" x ", "at least 2"),
        ("abcdefghijklmnopqrstuvwxyz", "at most 24"),
    ] {
        assert_rename_refused(&mut state, &owner, &worker, name, message);
    }
    assert_eq!(
        rename(&mut state, &owner, &worker, "Test worker")["ok"],
        true
    );
    assert_eq!(
        rename(&mut state, &owner, &pin, "test worker")["error_code"],
        "conflict"
    );
    assert_eq!(
        rename(&mut state, &owner, "missing", "Other")["error_code"],
        "not_found"
    );
    assert_eq!(
        rename(&mut state, &owner, &pin, "Lead")["result"]["name"],
        "Lead"
    );
    assert_eq!(
        state.sender_identity(&owner, &pin).name.as_deref(),
        Some("Lead")
    );
    assert_eq!(
        rename(&mut state, &owner, &pin, "")["result"]["name"],
        "Example Builder"
    );
    let cleared = rename(&mut state, &owner, &worker, "");
    assert_eq!(cleared["result"], json!({"agent_id":worker, "name":null}));
    assert_eq!(
        state
            .entity_agents(&owner)
            .unwrap()
            .by_id(&worker)
            .unwrap()
            .state,
        crate::agent::AgentLifecycle::Ended
    );
    assert!(state.claim_agent_name_request(&owner, &worker));
    state.set_agent_name(&owner, &worker, "Recovered").unwrap();
}

#[test]
fn user_rename_does_not_reclaim_a_name_taken_while_overridden() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut state, project) = tracked(tmp.path());
    let (owner, first) = agent_on(&mut state, &project, "here");
    state.set_agent_name(&owner, &first, "Second").unwrap();
    assert_eq!(rename(&mut state, &owner, &first, "First")["ok"], true);
    let second = state.handle(req("agent.add", json!({"entity_id":owner,"name":"second"})));
    assert_eq!(second["ok"], true, "{second}");
    assert_eq!(
        rename(&mut state, &owner, &first, "")["result"],
        json!({"agent_id":first, "name":null})
    );
    assert!(state.claim_agent_name_request(&owner, &first));
}

#[test]
fn user_rename_leaves_a_suspended_workspace_asleep() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, repo) = init_repo();
    let mut state = super::project_agent::rooted(tmp.path());
    let project = added_project(&mut state, &repo);
    let id = workspace(&mut state, &project, "parked");
    let checkout = state.workspaces.get(&id).unwrap().directories[0]
        .path
        .clone();
    let params = json!({ "workspace_id": id });
    let ensured = state.handle(req("workspace.ensure_conversation", params.clone()));
    let owner = ensured["result"]["run_id"].as_str().unwrap();
    let added = state.handle(req("agent.add", json!({ "entity_id": owner })));
    let agent = added["result"]["agent"]["id"].as_str().unwrap();
    let suspended = state.handle(req("workspace.suspend", params.clone()));
    assert_eq!(suspended["ok"], true, "{suspended}");
    assert!(!checkout.exists());

    let mut expected = listed(&mut state, owner, agent);
    let saved = rename(&mut state, owner, agent, "Parked work");
    assert_eq!(saved["ok"], true, "{saved}");
    expected["name"] = json!("Parked work");
    assert_eq!(listed(&mut state, owner, agent), expected);
    assert!(state.workspaces.get(&id).unwrap().suspension.is_some());
    assert!(!checkout.exists());
    assert!(state.take_pending_turns().is_empty());

    let resumed = state.handle(req("workspace.resume", params));
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert_eq!(listed(&mut state, owner, agent)["name"], "Parked work");
}
