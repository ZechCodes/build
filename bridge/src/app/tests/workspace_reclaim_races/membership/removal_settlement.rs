//! The removal worker settles under the reclaim grant: it waits for a grant
//! on any workspace the reclaim covers, and never for an unrelated one.

use super::probe_grants::routed_reclaim;
use super::revalidation::{link_task, reclaim_events};
use super::*;

#[test]
fn reclaim_removal_settles_while_a_sibling_grant_is_held() {
    let fixture = Fixture::new();
    link_task(&fixture, &fixture.alias);
    super::super::finish(&fixture.state, &fixture.first_task);
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let reclaiming = routed_reclaim(&fixture);
    let sibling = hold_workspace(&fixture, &fixture.independent);

    let answer = reclaiming().recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["result"]["deleted"], true, "{answer}");
    assert!(!root.exists() && !checkout.exists());
    assert_eq!(reclaim_events(&fixture), 1);
    // Later bookkeeping may still queue for the device behind the sibling.
    drop(sibling);
    let app = fixture.state.lock().unwrap();
    assert!(app.workspaces.get(&fixture.root).is_none());
    assert!(app.workspaces.get(&fixture.alias).is_none());
}

#[test]
fn delete_removal_settles_while_a_sibling_grant_is_held() {
    removal_settles_while_a_sibling_grant_is_held("workspace.delete");
}

#[test]
fn finish_removal_settles_while_a_sibling_grant_is_held() {
    removal_settles_while_a_sibling_grant_is_held("workspace.finish");
}

fn removal_settles_while_a_sibling_grant_is_held(method: &'static str) {
    let fixture = Fixture::new();
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (gate, parked) = OffLockGate::new();
    fixture.state.lock().unwrap().off_lock_gate = Some(gate);
    let deleting = frame_on_a_thread(
        &fixture.state,
        "remove-root",
        method,
        json!({"workspace_id": fixture.root}),
    );
    parked.wait_for_arrival();
    let sibling = hold_workspace(&fixture, &fixture.independent);
    parked.release();

    let answer = deleting.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(!root.exists() && !checkout.exists());
    drop(sibling);
    let app = fixture.state.lock().unwrap();
    assert!(app.workspaces.get(&fixture.root).is_none());
    assert!(app.workspaces.get(&fixture.alias).is_none());
}

#[test]
fn removal_settlement_waits_for_a_grant_on_its_alias() {
    let fixture = Fixture::new();
    let (root, _) = root_and_checkout(&fixture.state, &fixture.root);
    let (gate, parked) = OffLockGate::new();
    fixture.state.lock().unwrap().off_lock_gate = Some(gate);
    let deleting = frame_on_a_thread(
        &fixture.state,
        "remove-root",
        "workspace.delete",
        json!({"workspace_id": fixture.root}),
    );
    parked.wait_for_arrival();
    let alias = hold_workspace(&fixture, &fixture.alias);
    parked.release();
    fixture.state.scopes().wait_for_queue_len(1);

    assert!(deleting.recv_timeout(Duration::from_millis(200)).is_err());
    drop(alias);
    let answer = deleting.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(!root.exists());
    let app = fixture.state.lock().unwrap();
    assert!(app.workspaces.get(&fixture.alias).is_none());
}

fn registry_marked(fixture: &Fixture) -> bool {
    let markers = fixture.store.writer().device_registry_markers().unwrap();
    markers
        .iter()
        .any(|(kind, key, _)| kind == "registry" && key == "lifecycle")
}

fn workspace_row_live(fixture: &Fixture, id: &str) -> bool {
    let live: i64 = fixture
        .store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*) FROM sync_projection WHERE kind='workspace' AND key=?1 AND deleted=0",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    live > 0
}

/// Secret membership is rebuilt from config by the device reconcile, so a
/// stale environment row shows whether that rebuild has run.
fn seed_stale_secret_environment(fixture: &Fixture) {
    fixture
        .store
        .writer_for_test()
        .execute_batch("INSERT INTO secret_environments VALUES ('stale-environment')")
        .unwrap();
}

fn stale_secret_environment(fixture: &Fixture) -> bool {
    let rows: i64 = fixture
        .store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*) FROM secret_environments WHERE environment_id='stale-environment'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    rows > 0
}

fn lifecycle_dirty(fixture: &Fixture) -> bool {
    fixture.state.lock().unwrap().device_lifecycle_dirty.get()
}

/// Delete the root while a sibling grant is held, and return that grant.
fn delete_root_beside_a_sibling(fixture: &Fixture) -> crate::app::scopes::Reservation {
    assert!(workspace_row_live(fixture, &fixture.root));
    seed_stale_secret_environment(fixture);
    let (gate, parked) = OffLockGate::new();
    fixture.state.lock().unwrap().off_lock_gate = Some(gate);
    let deleting = frame_on_a_thread(
        &fixture.state,
        "remove-root",
        "workspace.delete",
        json!({"workspace_id": fixture.root}),
    );
    parked.wait_for_arrival();
    let sibling = hold_workspace(fixture, &fixture.independent);
    parked.release();
    let answer = deleting.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    sibling
}

/// The device reconcile reads and rewrites every registry row, so a narrow
/// grant must leave it dirty rather than reconcile beside the sibling.
#[test]
fn narrow_removal_settlement_leaves_the_device_lifecycle_dirty() {
    let fixture = Fixture::new();
    let sibling = delete_root_beside_a_sibling(&fixture);
    assert!(registry_marked(&fixture));
    assert!(workspace_row_live(&fixture, &fixture.root));
    drop(sibling);
}

/// No verb follows the removal: the Device settle scheduled after the narrow
/// grant is released reconciles once the sibling lets go.
#[test]
fn scheduled_device_settle_reconciles_an_idle_device_after_a_narrow_removal() {
    let fixture = Fixture::new();
    let sibling = delete_root_beside_a_sibling(&fixture);
    drop(sibling);
    let deadline = std::time::Instant::now() + ANSWER_TIMEOUT;
    while registry_marked(&fixture) {
        assert!(
            std::time::Instant::now() < deadline,
            "the scheduled Device settle never reconciled"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(!lifecycle_dirty(&fixture));
    assert!(!workspace_row_live(&fixture, &fixture.root));
    assert!(!stale_secret_environment(&fixture));
}

/// A routed verb that reaches a dirty lifecycle first reconciles it under
/// Device through `route_guard`.
#[test]
fn next_routed_verb_reconciles_a_dirty_device_lifecycle() {
    let fixture = Fixture::new();
    seed_stale_secret_environment(&fixture);
    fixture
        .state
        .lock()
        .unwrap()
        .mark_device_lifecycle_dirty()
        .unwrap();
    assert!(registry_marked(&fixture));
    let listed = frame_on_a_thread(&fixture.state, "next", "project.list", json!({}))
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap();
    assert_eq!(listed["ok"], true, "{listed}");
    assert!(!registry_marked(&fixture));
    assert!(!lifecycle_dirty(&fixture));
    assert!(!stale_secret_environment(&fixture));
}
