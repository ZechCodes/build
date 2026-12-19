//! Refuse destruction when the final probe no longer describes the checkout.

use super::*;
use crate::app::tests::{req, tracker_scoped::scoped_tracker_handler, SessionSender};
use std::path::{Path, PathBuf};

const RECLAIM: &str = "workspace.reclaim";
const EDIT: &str = "unsaved external edit\n";

fn start_routed_reclaim(fixture: &Fixture, params: &Value) -> Receiver<Value> {
    let handler = scoped_tracker_handler(&fixture.state);
    let frame = req(RECLAIM, params.clone());
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = send.send(handler.call(SessionSender::detached("reclaim-safety"), frame));
    });
    receive
}

fn reserve_sibling(fixture: &Fixture) -> crate::app::scopes::Reservation {
    let owner = OwnerChain {
        workspaces: vec![fixture.independent.clone()],
        ..OwnerChain::project(&fixture.project)
    };
    fixture
        .state
        .scopes()
        .reserve(
            "test.reclaim_sibling",
            ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Workspace)
                .build(),
            None,
        )
        .unwrap()
}

fn edit_checkout(checkout: &Path) -> PathBuf {
    let file = checkout.join("README.md");
    assert!(file.is_file());
    std::fs::write(&file, EDIT).unwrap();
    assert!(git2::Repository::open(checkout)
        .unwrap()
        .status_file(Path::new("README.md"))
        .unwrap()
        .contains(git2::Status::WT_MODIFIED));
    file
}

fn reclaim_events(fixture: &Fixture) -> usize {
    fixture.store.load_tracker_timeline(&fixture.first_task).unwrap()
        .iter().filter(|entry| matches!(
            entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::WorkspaceReclaimed
        )).count()
}

fn link_task(fixture: &Fixture, workspace: &str) {
    let linked = fixture
        .start_link(&fixture.first_task, workspace)
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap();
    assert_eq!(linked["ok"], true, "{linked}");
    assert_eq!(fixture.links(&fixture.first_task), [workspace]);
}

fn checked_probes(
    fixture: &Fixture,
    params: &Value,
) -> crate::app::runtime::deferred::DeferredDone {
    let (reply, measuring) = fixture
        .state
        .lock()
        .unwrap()
        .dispatch_deferring(RECLAIM, params);
    assert!(reply.is_ok(), "{reply:?}");
    next_reclaim_work(&fixture.state, params, measuring.unwrap()).run()
}

fn settle_reclaim(
    fixture: &Fixture,
    params: &Value,
    mut done: crate::app::runtime::deferred::DeferredDone,
) -> Result<Value, String> {
    loop {
        let next = fixture
            .state
            .lock()
            .unwrap()
            .apply_deferred_stage(RECLAIM, params, done);
        match next {
            DeferredNext::Again(job) => done = job.run(),
            DeferredNext::Answered(result) => return result,
        }
    }
}

#[test]
fn reclaim_keeps_an_edit_while_final_device_settlement_waits() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let params = json!({"workspace_id": fixture.root});
    let (gate, probe) = OffLockGate::new();
    fixture.state.lock().unwrap().reclaim_probe_gate = Some(gate);
    let reclaiming = start_routed_reclaim(&fixture, &params);
    probe.wait_for_arrival();
    probe.release();
    probe.wait_for_arrival();
    // Admission already ran, so the sibling blocks final settlement.
    let sibling = reserve_sibling(&fixture);
    probe.release();
    fixture.state.scopes().wait_for_queue_len(1);
    let edited = edit_checkout(&checkout);
    drop(sibling);

    let refusal = reclaiming.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(refusal["ok"], false, "{refusal}");
    assert!(refusal["error"]
        .as_str()
        .unwrap()
        .contains("uncommitted changes"));
    assert_eq!(std::fs::read_to_string(edited).unwrap(), EDIT);
}

#[test]
fn reclaim_keeps_an_edit_after_removal_handoff() {
    let fixture = Fixture::new();
    link_task(&fixture, &fixture.alias);
    super::super::finish(&fixture.state, &fixture.first_task);
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let lifecycle = crate::reclaim::LifecycleRecord {
        size_bytes: Some(1024),
        ..Default::default()
    };
    fixture
        .state
        .lock()
        .unwrap()
        .workspace_lifecycle
        .insert(fixture.root.clone(), lifecycle.clone());

    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let removing = fixture
        .state
        .lock()
        .unwrap()
        .apply_deferred_stage(RECLAIM, &params, measured);
    let DeferredNext::Again(removing) = removing else {
        panic!("expected the removal worker");
    };
    assert!(fixture
        .state
        .lock()
        .unwrap()
        .checkout_removal_blocks_writers(&checkout));
    let edited = edit_checkout(&checkout);

    let answer = settle_reclaim(&fixture, &params, removing.run());
    assert!(answer.unwrap_err().contains("uncommitted changes"));
    assert_eq!(std::fs::read_to_string(edited).unwrap(), EDIT);
    let app = fixture.state.lock().unwrap();
    assert_eq!(app.workspaces.get(&fixture.root).unwrap().root, root);
    assert_eq!(app.workspace_lifecycle.get(&fixture.root), Some(&lifecycle));
    assert!(!app.checkout_removal_blocks_writers(&checkout));
    assert_eq!(reclaim_events(&fixture), 0);
}

#[test]
fn reclaim_keeps_a_late_link_to_a_distinct_root_sharing_the_checkout() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    {
        let mut app = fixture.state.lock().unwrap();
        let mut alias = app.workspaces.get(&fixture.alias).unwrap().clone();
        alias.root = fixture._home.path().join("distinct-workspace-root");
        std::fs::create_dir(&alias.root).unwrap();
        app.record_snapshot_root_observation(&alias.root, &alias.root);
        assert_eq!(alias.directories[0].path, checkout);
        app.workspaces.install_shared_workspace(Arc::new(alias));
        app.publish_read_metadata();
    }

    assert_late_link_preserved(&fixture, &fixture.alias, &checkout);
}

fn assert_late_link_preserved(fixture: &Fixture, alias: &str, checkout: &Path) {
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(fixture, &params);
    link_task(fixture, alias);
    let answer = settle_reclaim(fixture, &params, measured);
    assert!(answer.is_err(), "{answer:?}");
    assert!(checkout.join("README.md").is_file());
    assert_eq!(fixture.links(&fixture.first_task), [alias]);
    let app = fixture.state.lock().unwrap();
    assert!(app.workspaces.get(&fixture.root).is_some());
    assert!(app.workspaces.get(alias).is_some());
    assert!(!app.checkout_removal_blocks_writers(checkout));
    assert_eq!(reclaim_events(fixture), 0);
}

fn assert_symlink_link_preserved(observed: bool) {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (_, outside_checkout) = root_and_checkout(&fixture.state, &fixture.independent);
    std::fs::rename(
        &outside_checkout,
        fixture._home.path().join("parked-checkout"),
    )
    .unwrap();
    std::os::unix::fs::symlink(&checkout, &outside_checkout).unwrap();
    {
        let mut app = fixture.state.lock().unwrap();
        if observed {
            app.record_snapshot_root_observation(
                &outside_checkout,
                &outside_checkout.canonicalize().unwrap(),
            );
            app.publish_read_metadata();
            assert_eq!(app.cached_snapshot_root(&outside_checkout), checkout);
        } else {
            assert_eq!(
                app.cached_snapshot_root(&outside_checkout),
                outside_checkout
            );
        }
    }
    assert_late_link_preserved(&fixture, &fixture.independent, &outside_checkout);
}

#[test]
fn reclaim_keeps_a_late_link_through_an_observed_checkout_symlink() {
    assert_symlink_link_preserved(true);
}

#[test]
fn reclaim_keeps_a_late_link_through_an_unobserved_checkout_symlink() {
    assert_symlink_link_preserved(false);
}

#[test]
fn reclaim_removes_an_unchanged_checkout_and_records_success_once() {
    let fixture = Fixture::new();
    link_task(&fixture, &fixture.alias);
    super::super::finish(&fixture.state, &fixture.first_task);
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let answer = settle_reclaim(&fixture, &params, measured).unwrap();
    assert_eq!(answer["deleted"], true);
    assert!(!root.exists() && !checkout.exists());
    assert_eq!(reclaim_events(&fixture), 1);
}

#[test]
fn reclaim_keeps_a_contained_root_with_a_checkout_outside_the_boundary() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (_, outside) = root_and_checkout(&fixture.state, &fixture.independent);
    {
        let mut app = fixture.state.lock().unwrap();
        let mut alias = app.workspaces.get(&fixture.alias).unwrap().clone();
        let mut external = alias.directories[0].clone();
        external.id = "external-checkout".into();
        external.path = outside.clone();
        alias.directories.push(external);
        app.workspaces.install_shared_workspace(Arc::new(alias));
        app.publish_read_metadata();
    }
    assert_late_link_preserved(&fixture, &fixture.alias, &checkout);
    assert!(outside.join(".git").exists());
}

#[test]
fn reclaim_keeps_an_unpushed_commit_after_the_final_read() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);

    std::fs::write(checkout.join("late.txt"), "late\n").unwrap();
    super::super::git_in(&checkout, &["add", "late.txt"]);
    super::super::git_in(&checkout, &["commit", "-m", "late work"]);

    let answer = settle_reclaim(&fixture, &params, measured);
    assert!(answer.unwrap_err().contains("commits no remote has"));
    assert_eq!(
        std::fs::read_to_string(checkout.join("late.txt")).unwrap(),
        "late\n"
    );
}
