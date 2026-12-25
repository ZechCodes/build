//! Removing a workspace ends the sessions of its idle agents, which writes the
//! record each conversation is kept on. Admission claims those records.

use super::super::agent_in;
use super::*;
use crate::app::scopes::{ScopeKey, ScopeMode};
use crate::app::tests::{
    dictated_agent_tab, req, tracker_scoped::scoped_tracker_handler, DictatedSession, SessionSender,
};
use crate::app::TabKey;

struct LiveAgent {
    owner: String,
    agent: String,
    session: TabKey,
}

/// An agent that has finished its turn and whose process is still running.
fn idle_agent(fixture: &Fixture, workspace: &str) -> LiveAgent {
    let (owner, agent) = agent_in(&fixture.state, workspace);
    let mut app = fixture.state.lock().unwrap();
    let root = app.workspaces.get(workspace).unwrap().root.clone();
    let session = TabKey::agent(&root, &agent);
    let tab = dictated_agent_tab(
        &root,
        &owner,
        &agent,
        DictatedSession::reporting(crate::harness::AgentStatus::Waiting),
    );
    app.session_registry.test_insert_tab(session.clone(), tab);
    app.publish_read_metadata();
    LiveAgent {
        owner,
        agent,
        session,
    }
}

/// `speaker` answers in the conversation that `keeper`'s record holds.
fn share_conversation(fixture: &Fixture, speaker: &LiveAgent, keeper: &LiveAgent) {
    let mut app = fixture.state.lock().unwrap();
    app.edit_agent_record("share", &speaker.owner, &speaker.agent, |agent| {
        agent.bind_conversation(&keeper.agent);
    });
    app.publish_read_metadata();
}

/// Goes through scoped admission. `AppMutex::lock` would hold the device.
fn routed(fixture: &Fixture, method: &'static str) -> Receiver<Value> {
    let handler = scoped_tracker_handler(&fixture.state);
    let frame = req(method, json!({"workspace_id": fixture.root}));
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = send.send(handler.call(SessionSender::detached("live-agent"), frame));
    });
    receive
}

fn removal_ends_an_idle_agent(method: &'static str) {
    let fixture = Fixture::new();
    let live = idle_agent(&fixture, &fixture.root);
    let (root, _) = root_and_checkout(&fixture.state, &fixture.root);

    let answer = routed(&fixture, method)
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(!root.exists());
    let app = fixture.state.lock().unwrap();
    assert!(!app.runs.contains_key(&live.owner));
    assert!(!app.session_registry.tab_keys().contains(&live.session));
}

#[test]
fn reclaim_ends_an_idle_agent() {
    removal_ends_an_idle_agent("workspace.reclaim");
}

#[test]
fn delete_ends_an_idle_agent() {
    removal_ends_an_idle_agent("workspace.delete");
}

#[test]
fn finish_ends_an_idle_agent() {
    removal_ends_an_idle_agent("workspace.finish");
}

fn admission_covers(fixture: &Fixture, method: &'static str, key: &ScopeKey) -> bool {
    let timer = fixture.clock.frame(method);
    let params = json!({"workspace_id": fixture.root});
    let app = crate::app::rpc::route_guard(&fixture.state, &timer, method, &params).unwrap();
    app.reservation().covers(key, ScopeMode::Exclusive)
}

#[test]
fn admission_claims_the_workspaces_conversations_and_no_others() {
    let fixture = Fixture::new();
    let inside = ScopeKey::Run(idle_agent(&fixture, &fixture.root).owner);
    let outside = ScopeKey::Run(idle_agent(&fixture, &fixture.independent).owner);
    for method in ["workspace.reclaim", "workspace.delete", "workspace.finish"] {
        assert!(admission_covers(&fixture, method, &inside), "{method}");
        assert!(!admission_covers(&fixture, method, &outside), "{method}");
    }
}

/// The conversation is written when the session ends, wherever it is kept.
#[test]
fn delete_ends_an_idle_agent_whose_conversation_is_kept_elsewhere() {
    let fixture = Fixture::new();
    let live = idle_agent(&fixture, &fixture.root);
    let keeper = idle_agent(&fixture, &fixture.independent);
    share_conversation(&fixture, &live, &keeper);
    let kept = ScopeKey::Run(keeper.owner.clone());
    for method in ["workspace.reclaim", "workspace.delete", "workspace.finish"] {
        assert!(admission_covers(&fixture, method, &kept), "{method}");
    }

    let answer = routed(&fixture, "workspace.delete")
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    let app = fixture.state.lock().unwrap();
    assert!(!app.runs.contains_key(&live.owner));
    assert!(app.runs.contains_key(&keeper.owner));
}
