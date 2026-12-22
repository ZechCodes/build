//! Probe admission claims every workspace whose root or checkout overlaps the
//! managed boundary, and falls back to Device when the target's observation
//! disagrees with that boundary.

use super::*;
use crate::app::scopes::{ScopeKey, ScopeMode};
use crate::app::tests::{req, tracker_scoped::scoped_tracker_handler, SessionSender};
use std::path::{Path, PathBuf};

const RECLAIM: &str = "workspace.reclaim";

/// Builds the handler now, since that takes the legacy lock, and dispatches
/// the reclaim when the returned closure runs.
pub(super) fn routed_reclaim(fixture: &Fixture) -> impl FnOnce() -> Receiver<Value> {
    let handler = scoped_tracker_handler(&fixture.state);
    let frame = req(RECLAIM, json!({"workspace_id": fixture.root}));
    move || {
        let (send, receive) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(handler.call(SessionSender::detached("reclaim-grants"), frame));
        });
        receive
    }
}

fn probe_grant_covers(fixture: &Fixture, key: &ScopeKey, mode: ScopeMode) -> bool {
    let timer = fixture.clock.frame(RECLAIM);
    let params = json!({"workspace_id": fixture.root});
    let app = crate::app::rpc::route_guard(&fixture.state, &timer, RECLAIM, &params).unwrap();
    app.reservation().covers(key, mode)
}

fn assert_probe_workspace_grant(fixture: &Fixture, id: &str) {
    let workspace = ScopeKey::Workspace(id.into());
    assert!(probe_grant_covers(
        fixture,
        &workspace,
        ScopeMode::Exclusive
    ));
    let project = ScopeKey::Project(fixture.project.clone());
    assert!(probe_grant_covers(fixture, &project, ScopeMode::Shared));
    assert!(!probe_grant_covers(
        fixture,
        &ScopeKey::Device,
        ScopeMode::Exclusive
    ));
}

fn edit_readme(checkout: &Path) -> PathBuf {
    let file = checkout.join("README.md");
    std::fs::write(&file, "unsaved external edit\n").unwrap();
    assert!(git2::Repository::open(checkout)
        .unwrap()
        .status_file(Path::new("README.md"))
        .unwrap()
        .contains(git2::Status::WT_MODIFIED));
    file
}

#[test]
fn reclaim_keeps_an_edit_when_a_sibling_grant_is_held_from_before_dispatch() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (gate, probe) = OffLockGate::new();
    let (removal_gate, removal) = OffLockGate::new();
    {
        let mut app = fixture.state.lock().unwrap();
        app.reclaim_probe_gate = Some(gate);
        app.off_lock_gate = Some(removal_gate);
    }
    let dispatch = routed_reclaim(&fixture);
    let sibling = hold_workspace(&fixture, &fixture.independent);
    let reclaiming = dispatch();
    // Admission and both probe settlements do not wait for the unrelated sibling.
    probe.wait_for_arrival();
    probe.release();
    probe.wait_for_arrival();
    probe.release();
    removal.wait_for_arrival();
    let edited = edit_readme(&checkout);
    removal.release();
    drop(sibling);

    let refusal = reclaiming.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(refusal["ok"], false, "{refusal}");
    assert!(refusal["error"]
        .as_str()
        .unwrap()
        .contains("uncommitted changes"));
    assert_eq!(
        std::fs::read_to_string(edited).unwrap(),
        "unsaved external edit\n"
    );
    let timeline = fixture
        .store
        .load_tracker_timeline(&fixture.first_task)
        .unwrap();
    assert!(!timeline.iter().any(|entry| matches!(
        entry,
        TimelineEntry::Event(event) if event.kind == TaskEventKind::WorkspaceReclaimed
    )));
}

#[test]
fn reclaim_final_settlement_waits_for_a_grant_on_its_alias() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (gate, probe) = OffLockGate::new();
    let (removal_gate, removal) = OffLockGate::new();
    {
        let mut app = fixture.state.lock().unwrap();
        app.reclaim_probe_gate = Some(gate);
        app.off_lock_gate = Some(removal_gate);
    }
    let reclaiming = routed_reclaim(&fixture)();
    probe.wait_for_arrival();
    probe.release();
    probe.wait_for_arrival();
    let alias = hold_workspace(&fixture, &fixture.alias);
    probe.release();
    fixture.state.scopes().wait_for_queue_len(1);
    assert!(!removal.has_pending_arrival());
    assert!(checkout.is_dir());
    drop(alias);

    removal.wait_for_arrival();
    removal.release();
    let answer = reclaiming.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(!checkout.exists());
}

/// The published owner index still admits the probe's old claims, but the
/// guard sees an alias it has not published yet, so the final settlement must
/// fall back to Device rather than hand the shared checkout to removal.
#[test]
fn reclaim_final_settlement_uses_device_for_an_unpublished_alias() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (gate, probe) = OffLockGate::new();
    let (removal_gate, removal) = OffLockGate::new();
    {
        let mut app = fixture.state.lock().unwrap();
        app.reclaim_probe_gate = Some(gate);
        app.off_lock_gate = Some(removal_gate);
    }
    let reclaiming = routed_reclaim(&fixture)();
    probe.wait_for_arrival();
    probe.release();
    probe.wait_for_arrival();
    {
        let mut app = fixture.state.lock().unwrap();
        install_alias(
            &mut app,
            &fixture.root,
            "unpublished-alias",
            &fixture.project,
        );
        assert!(app.current_reclaim_probe_claims(&fixture.root).is_none());
    }
    let sibling = hold_workspace(&fixture, &fixture.independent);
    probe.release();
    fixture.state.scopes().wait_for_queue_len(1);
    assert!(!removal.has_pending_arrival());
    assert!(checkout.is_dir());
    drop(sibling);

    let answer = reclaiming.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], false, "{answer}");
    assert!(!removal.has_pending_arrival());
    assert!(checkout.is_dir());
}

/// Admission grants the published probe claims, but an alias the guard can see
/// and the owner index has not published yet means that grant no longer
/// covers the boundary, so the reclaim is refused before it captures any work.
#[test]
fn reclaim_admission_refuses_a_grant_that_misses_an_unpublished_alias() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let timer = fixture.clock.frame(RECLAIM);
    let params = json!({"workspace_id": fixture.root});
    let mut app = crate::app::rpc::route_guard(&fixture.state, &timer, RECLAIM, &params).unwrap();
    assert!(!app
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive));
    install_alias(
        &mut app,
        &fixture.root,
        "unpublished-alias",
        &fixture.project,
    );
    assert!(app.current_reclaim_probe_claims(&fixture.root).is_none());

    let route = crate::app::workspaces::scoped::route(RECLAIM).unwrap();
    let context = crate::execution::CallContext::detached("reclaim-admission");
    let (result, deferred) = route(&fixture.state, &timer, app, RECLAIM, &params, &context);
    assert!(deferred.is_none());
    let refusal = result.unwrap_err();
    assert!(
        refusal
            .message()
            .contains("workspace ownership changed during admission"),
        "{}",
        refusal.message()
    );
    assert!(checkout.is_dir());
}

/// Publishes an observation of the target root that points elsewhere, then
/// puts the real directory back, so only the cached observation is stale.
fn observe_target_elsewhere(fixture: &Fixture) {
    let (root, _) = root_and_checkout(&fixture.state, &fixture.root);
    let elsewhere = fixture._home.path().join("observed-elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    let mut app = fixture.state.lock().unwrap();
    let saved = fixture._home.path().join("original-root");
    std::fs::rename(&root, &saved).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &root).unwrap();
    app.record_snapshot_root_observation(&root, &root.canonicalize().unwrap());
    std::fs::remove_file(&root).unwrap();
    std::fs::rename(saved, &root).unwrap();
    app.publish_read_metadata();
    assert_ne!(app.cached_snapshot_root(&root), root);
}

#[test]
fn reclaim_uses_device_when_the_target_observation_disagrees_with_the_boundary() {
    let fixture = Fixture::new();
    observe_target_elsewhere(&fixture);
    assert!(probe_grant_covers(
        &fixture,
        &ScopeKey::Device,
        ScopeMode::Exclusive
    ));
}

fn give_alias_a_distinct_root(fixture: &Fixture) {
    let mut app = fixture.state.lock().unwrap();
    let mut alias = app.workspaces.get(&fixture.alias).unwrap().clone();
    alias.root = fixture._home.path().join("distinct-workspace-root");
    std::fs::create_dir(&alias.root).unwrap();
    app.record_snapshot_root_observation(&alias.root, &alias.root);
    app.workspaces.install_shared_workspace(Arc::new(alias));
    app.publish_read_metadata();
}

#[test]
fn reclaim_claims_a_workspace_with_a_distinct_root_and_a_shared_checkout() {
    let fixture = Fixture::new();
    give_alias_a_distinct_root(&fixture);
    assert_probe_workspace_grant(&fixture, &fixture.alias);
}

#[test]
fn reclaim_claims_a_cross_project_symlink_checkout() {
    let fixture = Fixture::new();
    let (_, target) = root_and_checkout(&fixture.state, &fixture.root);
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.independent);
    std::fs::rename(&checkout, fixture._home.path().join("parked-checkout")).unwrap();
    std::os::unix::fs::symlink(&target, &checkout).unwrap();
    {
        let mut app = fixture.state.lock().unwrap();
        app.record_snapshot_root_observation(&checkout, &checkout.canonicalize().unwrap());
        app.publish_read_metadata();
    }
    assert_probe_workspace_grant(&fixture, &fixture.independent);
}

#[test]
fn reclaim_recomputes_grants_for_an_alias_added_while_queued() {
    let fixture = Fixture::new();
    let mut app = fixture.state.lock().unwrap();
    let state = Arc::clone(&fixture.state);
    let timer = fixture.clock.frame(RECLAIM);
    let params = json!({"workspace_id": fixture.root});
    let caller = std::thread::spawn(move || {
        let guard = crate::app::rpc::route_guard(&state, &timer, RECLAIM, &params).unwrap();
        let grant = guard.reservation();
        grant.covers(
            &ScopeKey::Workspace("late-alias".into()),
            ScopeMode::Exclusive,
        ) || grant.covers(&ScopeKey::Device, ScopeMode::Exclusive)
    });
    fixture.state.scopes().wait_for_queue_len(1);
    install_alias(&mut app, &fixture.root, "late-alias", &fixture.project);
    app.publish_read_metadata();
    drop(app);
    assert!(caller.join().unwrap());
}

#[test]
fn reclaim_settlement_uses_device_when_the_target_goes_stale_mid_probe() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (gate, probe) = OffLockGate::new();
    fixture.state.lock().unwrap().reclaim_probe_gate = Some(gate);
    let reclaiming = routed_reclaim(&fixture)();
    probe.wait_for_arrival();
    observe_target_elsewhere(&fixture);
    let sibling = hold_workspace(&fixture, &fixture.independent);
    probe.release();
    fixture.state.scopes().wait_for_queue_len(1);
    assert!(!probe.has_pending_arrival());
    drop(sibling);

    let answer = reclaiming.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], false, "{answer}");
    assert_eq!(answer["error_code"], "conflict", "{answer}");
    assert!(!probe.has_pending_arrival());
    assert!(checkout.is_dir());
}
