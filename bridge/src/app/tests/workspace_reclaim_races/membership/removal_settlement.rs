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
