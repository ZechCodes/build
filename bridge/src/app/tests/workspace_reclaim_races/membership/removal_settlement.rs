//! The removal worker settles under the reclaim grant: it waits for a grant
//! on any workspace the reclaim covers, and never for an unrelated one.

use super::probe_grants::routed_reclaim;
use super::revalidation::{link_task, reclaim_events};
use super::*;
use crate::app::scopes::{ScopeKey, ScopeMode};
use crate::app::tests::{req, tracker_scoped::scoped_tracker_handler, SessionSender};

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

/// Builds the handler now, since that takes the legacy lock, and dispatches
/// the removal through scoped admission when the returned closure runs.
fn routed_removal(fixture: &Fixture, method: &'static str) -> impl FnOnce() -> Receiver<Value> {
    let handler = scoped_tracker_handler(&fixture.state);
    let frame = req(method, json!({"workspace_id": fixture.root}));
    move || {
        let (send, receive) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(handler.call(SessionSender::detached("removal-grants"), frame));
        });
        receive
    }
}

#[test]
fn delete_admission_proceeds_while_a_sibling_grant_is_held() {
    removal_admission_proceeds_while_a_sibling_grant_is_held("workspace.delete");
}

#[test]
fn finish_admission_proceeds_while_a_sibling_grant_is_held() {
    removal_admission_proceeds_while_a_sibling_grant_is_held("workspace.finish");
}

/// Admission claims the removed root and its aliases, never an unrelated
/// workspace: the whole removal answers while the sibling grant is held.
fn removal_admission_proceeds_while_a_sibling_grant_is_held(method: &'static str) {
    let fixture = Fixture::new();
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let removing = routed_removal(&fixture, method);
    let sibling = hold_workspace(&fixture, &fixture.independent);

    let answer = removing().recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(!root.exists() && !checkout.exists());
    drop(sibling);
    let app = fixture.state.lock().unwrap();
    assert!(app.workspaces.get(&fixture.root).is_none());
    assert!(app.workspaces.get(&fixture.alias).is_none());
}

#[test]
fn delete_admission_waits_for_a_grant_on_its_alias() {
    removal_admission_waits_for_a_grant_on_its_alias("workspace.delete");
}

#[test]
fn finish_admission_waits_for_a_grant_on_its_alias() {
    removal_admission_waits_for_a_grant_on_its_alias("workspace.finish");
}

fn removal_admission_waits_for_a_grant_on_its_alias(method: &'static str) {
    let fixture = Fixture::new();
    let (root, _) = root_and_checkout(&fixture.state, &fixture.root);
    let removing = routed_removal(&fixture, method);
    let alias = hold_workspace(&fixture, &fixture.alias);
    let answers = removing();
    fixture.state.scopes().wait_for_queue_len(1);

    assert!(answers.recv_timeout(Duration::from_millis(200)).is_err());
    assert!(root.exists());
    drop(alias);
    let answer = answers.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(!root.exists());
}

#[test]
fn delete_admission_refuses_a_grant_that_misses_an_unpublished_alias() {
    removal_admission_refuses_a_grant_that_misses_an_unpublished_alias("workspace.delete");
}

#[test]
fn finish_admission_refuses_a_grant_that_misses_an_unpublished_alias() {
    removal_admission_refuses_a_grant_that_misses_an_unpublished_alias("workspace.finish");
}

/// An alias installed after the grant was resolved is outside it, so the
/// removal refuses rather than remove what it never claimed.
fn removal_admission_refuses_a_grant_that_misses_an_unpublished_alias(method: &'static str) {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let timer = fixture.clock.frame(method);
    let params = json!({"workspace_id": fixture.root});
    let mut app = crate::app::rpc::route_guard(&fixture.state, &timer, method, &params).unwrap();
    assert!(!app
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive));
    install_alias(
        &mut app,
        &fixture.root,
        "unpublished-alias",
        &fixture.project,
    );

    let route = crate::app::workspaces::scoped::route(method).unwrap();
    let context = crate::execution::CallContext::detached("removal-admission");
    let (result, deferred) = route(&fixture.state, &timer, app, method, &params, &context);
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

/// A merged Done completes the open tasks linking the workspace, so its
/// admission waits for a grant held on one of them.
#[test]
fn merged_finish_admission_waits_for_a_grant_on_a_task_it_completes() {
    let fixture = Fixture::new();
    let (root, _) = root_and_checkout(&fixture.state, &fixture.root);
    let (project, task) = {
        let mut app = fixture.state.lock().unwrap();
        let project = app
            .workspaces
            .get(&fixture.root)
            .unwrap()
            .project_id
            .clone();
        let run = app.handle(req(
            "workspace.ensure_conversation",
            json!({"workspace_id": fixture.root}),
        ))["result"]["run_id"]
            .as_str()
            .unwrap()
            .to_owned();
        app.runs.get_mut(&run).unwrap().run.state = crate::run::RunState::Merged;
        let task = task_id(&mut app, &project, "Completed by Done");
        app.link_task_as_user(&json!({"task_id": task, "workspace_id": fixture.root}))
            .unwrap();
        (project, task)
    };
    let removing = routed_removal(&fixture, "workspace.finish");
    let owner = OwnerChain {
        task: Some(task.clone()),
        ..OwnerChain::project(&project)
    };
    let held = fixture
        .state
        .scopes()
        .reserve(
            "test.task",
            ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Task)
                .build(),
            None,
        )
        .unwrap();
    let answers = removing();
    fixture.state.scopes().wait_for_queue_len(1);

    assert!(answers.recv_timeout(Duration::from_millis(200)).is_err());
    assert!(root.exists());
    drop(held);
    let answer = answers.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(!root.exists());
    let done = fixture.store.load_tracker_task(&task).unwrap().unwrap();
    assert!(done.is_finished(), "{done:?}");
}

struct QuietSink;
impl crate::execution::session::ReplySink for QuietSink {
    fn try_send(
        &self,
        _: crate::execution::session::EncodedEvent,
    ) -> Result<(), crate::execution::session::DeliveryError> {
        Ok(())
    }
}

/// A merged Done releases the app mutex while it waits for its project. A
/// request cancelled in that wait is refused after the relock and removes
/// nothing.
#[test]
fn merged_finish_admission_refuses_a_request_cancelled_while_it_widens() {
    use crate::execution::session::{ClientSessions, Opening, VerifiedCaller};
    let fixture = Fixture::new();
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let project = {
        let mut app = fixture.state.lock().unwrap();
        let project = app
            .workspaces
            .get(&fixture.root)
            .unwrap()
            .project_id
            .clone();
        let run = app.handle(req(
            "workspace.ensure_conversation",
            json!({"workspace_id": fixture.root}),
        ))["result"]["run_id"]
            .as_str()
            .unwrap()
            .to_owned();
        app.runs.get_mut(&run).unwrap().run.state = crate::run::RunState::Merged;
        project
    };
    let sessions = ClientSessions::new("removal-liveness");
    let session = sessions
        .open(VerifiedCaller::verified_relay("device", Opening::new()))
        .unwrap();
    let request = sessions
        .request(&session, Arc::new(QuietSink), None)
        .unwrap();
    let sender = SessionSender::from_request(&request);
    let method = "workspace.finish";
    assert!(sender.method_is_live(method));
    let timer = fixture.clock.frame(method);
    let params = json!({"workspace_id": fixture.root});
    let app = crate::app::rpc::route_guard(&fixture.state, &timer, method, &params).unwrap();
    assert!(!app
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive));
    let state = fixture.state.clone();
    let cancel = request.cancellation().clone();
    let holder = std::thread::spawn(move || {
        let held = state
            .scopes()
            .reserve(
                "test.project",
                ScopeSet::builder()
                    .exclusive(&OwnerChain::project(&project), ScopeLevel::Project)
                    .build(),
                None,
            )
            .unwrap();
        cancel.cancel();
        drop(held);
    });
    fixture.state.scopes().wait_for_queue_len(1);

    let route = crate::app::workspaces::scoped::route(method).unwrap();
    let (result, deferred) = route(&fixture.state, &timer, app, method, &params, &sender);
    holder.join().unwrap();
    assert!(
        deferred.is_none(),
        "removal job claimed for a cancelled request"
    );
    let refusal = result.unwrap_err();
    assert!(
        refusal
            .message()
            .contains("request authorization has ended"),
        "{}",
        refusal.message()
    );
    assert!(root.exists() && checkout.is_dir());
    let app = fixture.state.lock().unwrap();
    assert!(app.workspaces.get(&fixture.root).is_some());
}
