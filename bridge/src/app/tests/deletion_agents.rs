//! Confirmed deletion stops registered project and workspace processes by owner.
use super::environment_deletion::call;
use super::project_agent::{project_agent, workspace};
use super::tracker::tracked;
use super::*;

fn working(app: &mut AppState, root: &Path, owner: &str, id: &str) -> (TabKey, SessionLog) {
    let log = SessionLog::default();
    let key = TabKey::agent(root, id);
    let session =
        DictatedSession::reporting(crate::harness::AgentStatus::Working).recording_into(&log);
    let tab = dictated_agent_tab(root, owner, id, session);
    app.session_registry.test_insert_tab(key.clone(), tab);
    (key, log)
}

fn preview(app: &mut AppState, id: &str) -> Value {
    call(app, "project.delete_preview", json!({"project_id": id}))
}

fn confirm(id: &str, preview: &Value) -> Value {
    assert!(preview["confirmation"].is_string(), "{preview}");
    json!({"project_id":id, "confirm":true, "tasks":"delete",
        "confirmation":preview["confirmation"]})
}

#[test]
fn confirmed_project_deletion_checks_agent_identity_and_spares_shared_source_siblings() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, id) = tracked(root.path());
    let sibling = app.add_environment_sibling_for_test(&id);
    let source = app.projects.get(&id).unwrap().repo_path.clone();
    let workspace = workspace(&mut app, &id, "Agent workspace");
    let checkout = app.workspaces.get(&workspace).unwrap().root.clone();
    let (owner, agent) = project_agent(&mut app, &id);
    let (other, other_log) = working(&mut app, &source, &sibling, "neighbor");
    let (own, own_log) = working(&mut app, &source, &owner, &agent);
    let before = preview(&mut app, &id);
    assert_eq!(before["agents"].as_array().unwrap().len(), 1);
    assert_eq!(before["agents"][0]["id"], agent);

    let (late, late_log) = working(&mut app, &checkout, &workspace, "late");
    let stale = app.handle(req("project.delete", confirm(&id, &before)));
    assert_eq!(stale["ok"], false, "{stale}");
    assert!(
        stale["error"]
            .as_str()
            .unwrap()
            .contains("changed since preview"),
        "{stale}"
    );
    assert!(app.session_registry.contains(&own));
    assert!(app.session_registry.contains(&late));
    assert!(checkout.exists());

    let fresh = preview(&mut app, &id);
    assert_eq!(fresh["agents"].as_array().unwrap().len(), 2);
    call(&mut app, "project.delete", confirm(&id, &fresh));
    assert!(own_log.ended() && late_log.ended());
    assert!(!checkout.exists());
    assert!(source.exists());
    assert!(app.projects.get(&sibling).is_some());
    assert!(app.session_registry.contains(&other));
    assert!(!other_log.ended());
}

#[test]
fn confirmed_project_deletion_waits_for_an_agent_still_starting() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, id) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &id);
    let key = TabKey::agent(&app.runs[&owner].worktree.path, &agent);
    let claim = app.session_registry.take_spawn_claim(key);
    let blocked = preview(&mut app, &id);
    assert!(blocked["confirmation"].is_null(), "{blocked}");
    assert!(
        blocked["blockers"].to_string().contains("agent"),
        "{blocked}"
    );
    app.session_registry.settle_spawn_claim(claim);
    let fresh = preview(&mut app, &id);
    call(&mut app, "project.delete", confirm(&id, &fresh));
}

#[test]
fn confirmed_project_deletion_stops_an_agent_with_an_in_flight_turn() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, id) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &id);
    let scratch = app.runs[&owner].worktree.path.clone();
    call(
        &mut app,
        "thread.post",
        json!({"entity_id":owner,"agent_id":agent,"body":"Work now"}),
    );
    let turn = app
        .delivery_queue
        .take_ready(|_| false)
        .into_iter()
        .find(|turn| turn.agent_id == agent)
        .unwrap();
    let ticket = app.delivery_queue.start(&turn);
    let (key, log) = working(&mut app, &scratch, &owner, &agent);
    app.test_install_mcp_token(agent.clone(), "active".into());
    let params = confirm(&id, &preview(&mut app, &id));
    let (admitted, pending) = app.dispatch_deferring("project.delete", &params);
    assert!(admitted.is_ok(), "{admitted:?}");
    let mut job = pending.expect("deferred retirement");
    while app.session_registry.contains(&key) {
        match app.apply_deferred_stage("project.delete", &params, job.run()) {
            crate::app::runtime::deferred::DeferredNext::Again(next) => job = next,
            crate::app::runtime::deferred::DeferredNext::Answered(result) => panic!("{result:?}"),
        }
    }
    assert!(!app.session_registry.token_matches(&agent, "active"));
    assert!(app.projects.get(&id).is_some());
    // A send deferred by the deletion fence requeues before returning its ticket.
    app.delivery_queue.enqueue(turn);
    app.delivery_queue.settle(ticket);
    app.apply_deferred("project.delete", &params, job.run())
        .unwrap();
    assert!(log.ended());
    assert!(!app.delivery_queue.archive_holds_owner(&owner));
    assert!(app.projects.get(&id).is_none());
}
