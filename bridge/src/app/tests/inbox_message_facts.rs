//! The inbox's chat facts on the agent roster (`inbox.messageFacts`, 3.56.0):
//! when a chat was last sent a word, and when the agent's Complete ended it.

use super::project_agent::workspace;
use super::tracker::tracked;
use super::*;
use crate::thread::{MessageOutcome, Thread};

fn agent_on(state: &mut AppState, project_id: &str) -> (String, String) {
    let workspace_id = workspace(state, project_id, "inbox");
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

fn say(state: &mut AppState, entity_id: &str, agent_id: &str, words: impl FnOnce(&mut Thread)) {
    state
        .edit_agent_conversation(entity_id, agent_id, |thread, _| {
            words(thread);
            Ok(json!({}))
        })
        .unwrap();
}

#[test]
fn the_roster_dates_the_last_sent_message_and_the_complete_that_ended_the_chat() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let (entity_id, agent_id) = agent_on(&mut state, &project_id);

    let quiet = listed(&mut state, &entity_id, &agent_id);
    assert!(quiet.get("last_message_at").is_none(), "{quiet:?}");
    assert!(quiet.get("ended_at").is_none(), "{quiet:?}");

    say(&mut state, &entity_id, &agent_id, |thread| {
        thread.post_user("do it", None, "2026-12-14T10:00:00Z");
        thread.post_outcome(
            MessageOutcome::Completed,
            "done",
            None,
            "2026-12-14T11:00:00Z",
        );
        thread.wear_thread_post(crate::thread::NewPost::Said);
        thread.post_user_from_build("Build restarted", "2026-12-14T12:00:00Z");
    });
    let ended = listed(&mut state, &entity_id, &agent_id);
    assert_eq!(
        ended["last_message_at"], "2026-12-14T11:00:00Z",
        "{ended:?}"
    );
    assert_eq!(ended["ended_at"], "2026-12-14T11:00:00Z", "{ended:?}");
    assert_ne!(ended["state"], "ended", "a Complete does not end the agent");

    say(&mut state, &entity_id, &agent_id, |thread| {
        thread.post_user_from_agent(
            "another request",
            crate::thread::AgentIdentity::new("other"),
            "2026-12-14T12:30:00Z",
        );
    });
    let handed_off = listed(&mut state, &entity_id, &agent_id);
    assert_eq!(handed_off["last_message_at"], ended["last_message_at"]);
    assert!(handed_off.get("ended_at").is_none(), "{handed_off:?}");

    say(&mut state, &entity_id, &agent_id, |thread| {
        thread.post_user("one more thing", None, "2026-12-14T13:00:00Z");
    });
    let resumed = listed(&mut state, &entity_id, &agent_id);
    assert_eq!(
        resumed["last_message_at"], "2026-12-14T13:00:00Z",
        "{resumed:?}"
    );
    assert!(resumed.get("ended_at").is_none(), "{resumed:?}");
}
