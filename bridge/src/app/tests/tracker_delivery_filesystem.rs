//! Provisioning shares the filesystem exclusion held by ordinary RPC jobs.
use super::tracker::{filed, tracked};
use super::*;
use crate::tracker::Actor;

fn queue_workspace_assignment(app: &mut AppState, project: &str) {
    let task = filed(app, project, "provisioned task")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let blocker = filed(app, project, "prerequisite")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let path = app.tracker_project_path(project).unwrap();
    app.tracker_store()
        .unwrap()
        .edit_waiting_on(
            &path,
            &task,
            std::slice::from_ref(&blocker),
            &[],
            &Actor::User,
            &crate::store::now_rfc3339(),
        )
        .unwrap();
    let assigned = app.handle(req("tasks.assign", json!({
        "task_id":task,"assignee":{"kind":"new_workspace","name":"original name","isolation":"worktree"},
    })));
    assert_eq!(assigned["ok"], true, "{assigned}");
    let closed = app.handle(req("tasks.close", json!({"task_id":blocker})));
    assert_eq!(closed["ok"], true, "{closed}");
    while app
        .tracker_store()
        .unwrap()
        .reconcile_waiting_on(100)
        .unwrap()
        .pending
    {}
}

#[test]
fn abandoning_delivery_git_releases_filesystem_and_registry_claims() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    queue_workspace_assignment(&mut app, &project);
    let work = app.prepare_task_delivery().unwrap().unwrap();
    let source = app.projects.get(&project).unwrap().sources[0].path.clone();
    assert!(app.path_filesystem_busy(&source));
    assert_eq!(app.device_registry_job_count(), 1);

    drop(work);

    assert_eq!(
        (
            app.path_filesystem_busy(&source),
            app.device_registry_job_count()
        ),
        (false, 0),
        "abandoned Git work still holds a filesystem or registry claim"
    );
}

#[test]
fn deferred_provisioning_excludes_workspace_lock_and_rename_until_settlement() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    queue_workspace_assignment(&mut app, &project);
    // Pause the service after preparation has captured the workspace snapshot.
    let work = app
        .prepare_task_delivery()
        .unwrap()
        .expect("released assignment has provisioning work");
    let workspace = work.intent.reservation["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(work.git.is_some());
    assert_eq!(
        app.workspace_set_locked(&json!({"workspace_id":workspace,"locked":true})),
        Err(crate::reclaim::BUSY.into())
    );
    assert_eq!(
        app.workspace_rename(&json!({"workspace_id":workspace,"name":"renamed"})),
        Err(crate::reclaim::BUSY.into())
    );
    assert_eq!(
        app.workspace_reclaim(&json!({"workspace_id":workspace}), &Actor::User)
            .err(),
        Some(crate::reclaim::BUSY.into())
    );
    let source = app.projects.get(&project).unwrap().sources[0].path.clone();
    let (held, _) =
        crate::source_sync::SyncLock::acquire_elsewhere(&source, std::time::Duration::ZERO)
            .unwrap();
    let (sent, done) = std::sync::mpsc::channel();
    let running = std::thread::spawn(move || {
        let result = work.git.as_ref().map(|git| git.run());
        sent.send((work, result)).unwrap();
    });
    let early = done.recv_timeout(std::time::Duration::from_millis(150));
    assert_eq!(app.filesystem_job_count(), 1);
    let refusal = app
        .workspace_reclaim(&json!({"workspace_id":workspace}), &Actor::User)
        .err();
    drop(held);
    running.join().unwrap();
    assert!(
        early.is_err(),
        "provisioning must wait while the source is syncing"
    );
    assert_eq!(refusal, Some(crate::reclaim::BUSY.into()));
    let (work, result) = done.recv().unwrap();
    app.finish_prepared_task_delivery(work, result).unwrap();
    assert_eq!(app.filesystem_job_count(), 0);
    app.workspace_set_locked(&json!({"workspace_id":workspace,"locked":true}))
        .unwrap();
    app.workspace_rename(&json!({"workspace_id":workspace,"name":"renamed"}))
        .unwrap();
    let persisted = crate::workspace::WorkspaceRegistry::load(app.workspaces.root()).unwrap();
    let saved = persisted.get(&workspace).unwrap();
    assert!(saved.locked);
    assert_eq!(saved.name, "renamed");
}

#[test]
fn deferred_workspace_pins_saved_git_inputs_while_source_is_held() {
    use super::project_agent::project_agent;
    use crate::app::tracker::AssignTarget;
    use crate::source_sync::SyncLock;
    use crate::workspace::Workspace;
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::Duration;

    for changed_base in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let (_repo, mut app, project_id) = tracked(temp.path());
        let (owner, _) = project_agent(&mut app, &project_id);
        let worker = app
            .agent_add(&json!({"entity_id":owner,"project_role":"worker"}))
            .unwrap();
        let worker_id = worker["agent"]["id"].as_str().unwrap();
        app.thread_post(&json!({"entity_id":owner,"agent_id":worker_id,"body":"hold source"}))
            .unwrap();
        let target = AssignTarget::NewWorkspace {
            name: None,
            isolation: Some("worktree".into()),
            choice: Default::default(),
            notify_user: None,
            agent_name: None,
        };
        let saved = app
            .reserve_deferred_workspace(&project_id, &target, "saved git", &Actor::User)
            .unwrap();
        let workspace: Workspace = serde_json::from_value(saved.clone()).unwrap();
        let source = &workspace.directories[0].source_path;
        let original = git2::Repository::open(source)
            .unwrap()
            .head()
            .unwrap()
            .target()
            .unwrap();
        assert!(app
            .refuse_moving_sources_under_workers(&project_id)
            .is_err());
        if changed_base {
            app.projects
                .source_mut(&project_id, &workspace.directories[0].source_id)
                .unwrap()
                .base_branch = "missing-current-base".into();
        }
        let state = app.shared();
        let job = state
            .lock()
            .unwrap()
            .prepare_deferred_workspace(&saved)
            .unwrap();
        let (held, _) = SyncLock::acquire_elsewhere(source, Duration::ZERO).unwrap();
        let (sent, done) = mpsc::channel();
        let running = std::thread::spawn(move || sent.send(job.call.run(&job.params)).unwrap());
        let early = done.recv_timeout(Duration::from_millis(150));
        let responsive = state.lock().unwrap().project_list();
        drop(held);
        running.join().unwrap();
        assert!(
            early.is_err(),
            "saved Git preparation must wait for the source lock: {early:?}"
        );
        assert_eq!(responsive["projects"].as_array().unwrap().len(), 1);
        done.recv_timeout(Duration::from_secs(30)).unwrap().unwrap();
        let checkout = git2::Repository::open(&workspace.directories[0].path).unwrap();
        assert_eq!(checkout.head().unwrap().target(), Some(original));
        assert!(state
            .lock()
            .unwrap()
            .refuse_moving_sources_under_workers(&project_id)
            .is_err());
    }
}

#[test]
fn row_only_ask_commits_without_waiting_for_another_projects_delivery_git() {
    use super::project_agent::added_project;
    use super::tracker_scoped::{add_pending_ask, ask_pending, scoped_tracker_handler};
    use crate::test_support::off_lock::OffLockGate;
    use std::sync::mpsc;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, delivery_project) = tracked(root.path());
    let (_other, other_repo) = init_repo();
    let other_project = added_project(&mut app, &other_repo);
    let filed = filed(&mut app, &other_project, "A question on another project");
    let task = filed["id"].as_str().unwrap().to_string();
    let store = app.tracker_store().unwrap().clone();
    let row = store.load_tracker_task(&task).unwrap().unwrap();
    let comment = add_pending_ask(&store, &row);
    queue_workspace_assignment(&mut app, &delivery_project);

    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let (gate, parked) = OffLockGate::new();
    let work = {
        let mut app = state.lock().unwrap();
        app.off_lock_workspace_prepared_gate = Some(gate);
        app.prepare_task_delivery().unwrap().unwrap()
    };
    assert!(work.git.is_some());
    let delivery = std::thread::spawn(move || {
        let result = work.git.as_ref().map(|git| git.run());
        (work, result)
    });
    parked.wait_for_arrival();

    let (reply, completed) = mpsc::channel();
    let (witness, contended) = mpsc::channel();
    let params = json!({"task_id": task, "comment_id": comment});
    let edit = std::thread::spawn(move || {
        crate::timing::install_test_lock_witness(witness);
        let result = handler.call(
            SessionSender::detached("row-only-during-git"),
            req("tasks.dismiss_ask", params),
        );
        reply.send(result).unwrap();
    });
    let result = completed.recv_timeout(Duration::from_secs(10));
    let wait = contended.recv_timeout(Duration::from_secs(5));
    let committed = result.as_ref().is_ok_and(|response| response["ok"] == true)
        && !ask_pending(&store, &comment);

    parked.release();
    let (work, git) = delivery.join().unwrap();
    let materialized = matches!(&git, Some(Ok(_)));
    state
        .lock()
        .unwrap()
        .finish_prepared_task_delivery(work, git)
        .unwrap();
    edit.join().unwrap();

    assert!(materialized);
    assert!(committed, "{result:?}");
    assert!(
        matches!(wait, Err(mpsc::RecvTimeoutError::Disconnected)),
        "{wait:?}"
    );
}

mod discovery {
    use super::*;
    use crate::app::scopes::{OwnerChain, Reservation, ScopeLevel, ScopeSet};
    use crate::store::{DeliveryIntent, Store};
    use std::sync::mpsc;
    use std::time::Duration;

    fn queue(app: &mut AppState, project: &str, agent: &str, title: &str) -> DeliveryIntent {
        let row = filed(app, project, title);
        let store = app.tracker_store().unwrap();
        let mut task = store
            .load_tracker_task(row["id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        task.assignee = Some(crate::tracker::Assignee::Agent {
            agent_id: agent.to_owned(),
        });
        store
            .accept_delivery_intent(
                &task,
                &[],
                DeliveryIntent {
                    id: String::new(),
                    task_id: task.id.clone(),
                    project_path: task.project_path.clone(),
                    generation: 0,
                    target: json!({"kind":"agent","agent_id":agent}),
                    actor: Actor::User,
                    sender: None,
                    note: None,
                    operation_id: String::new(),
                    state: String::new(),
                    reservation: Value::Null,
                    admitted: None,
                    error: None,
                },
            )
            .unwrap()
    }

    fn hold(state: &AppMutex, project: &str, task: &str) -> Reservation {
        let mut owner = OwnerChain::project(project);
        owner.task = Some(task.to_owned());
        state
            .scopes()
            .try_reserve(
                "held delivery test row",
                ScopeSet::builder()
                    .exclusive(&owner, ScopeLevel::Task)
                    .build(),
            )
            .unwrap()
    }

    fn status(store: &Store, intent: &DeliveryIntent) -> String {
        store
            .load_delivery_intent(&intent.id)
            .unwrap()
            .unwrap()
            .state
    }

    fn reopen_prerequisite(app: &mut AppState, project: &str, intent: &DeliveryIntent) {
        let row = filed(app, project, "prerequisite");
        let id = row["id"].as_str().unwrap();
        let store = app.tracker_store().unwrap();
        let mut blocker = store.load_tracker_task(id).unwrap().unwrap();
        blocker.status = "done".into();
        store
            .save_tracker_task_activity(&blocker, &[], &[])
            .unwrap();
        store
            .edit_waiting_on(
                &intent.project_path,
                &intent.task_id,
                &[id.to_owned()],
                &[],
                &Actor::User,
                &crate::store::now_rfc3339(),
            )
            .unwrap();
        blocker = store.load_tracker_task(id).unwrap().unwrap();
        blocker.status = "ready".into();
        store
            .save_tracker_task_activity(&blocker, &[], &[])
            .unwrap();
        assert_eq!(
            status(store, intent),
            "queued",
            "reconciliation has not run"
        );
        assert!(!store
            .delivery_intent_is_current(&intent.id, intent.generation)
            .unwrap());
    }

    fn while_held<T: Send + 'static>(
        grant: Reservation,
        attempt: impl FnOnce() -> T + Send + 'static,
        verify: impl FnOnce(&T),
    ) {
        let (sent, done) = mpsc::channel();
        let worker = std::thread::spawn(move || sent.send(attempt()).unwrap());
        let early = done.recv_timeout(Duration::from_secs(3));
        drop(grant);
        worker.join().unwrap();
        verify(&early.expect("delivery step waited for a held task"));
    }

    fn observe_delivery_while_held(
        store: &Store,
        intent: &DeliveryIntent,
        result: &mpsc::Receiver<Option<Result<bool, String>>>,
    ) -> (String, Option<Option<Result<bool, String>>>) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let saved = status(store, intent);
            if saved == "delivered" || std::time::Instant::now() >= deadline {
                return (saved, None);
            }
            match result.recv_timeout(Duration::from_millis(10)) {
                Ok(step) => return (status(store, intent), Some(step)),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return (saved, None),
            }
        }
    }

    #[test]
    fn busy_delivery_sweep_waits_for_a_wake() {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let (_, agent) = super::super::project_agent::project_agent(&mut app, &project);
        let first = queue(&mut app, &project, &agent, "held");
        let state = app.shared();
        let held = hold(&state, &project, &first.task_id);
        let weak = Arc::downgrade(&state);
        while_held(
            held,
            move || crate::app::tracker::delivery_step(&weak, 1),
            |step| {
                assert!(!step.as_ref().unwrap().as_ref().unwrap());
            },
        );
    }

    #[test]
    fn delivery_sweep_passes_held_page_then_rechecks_released_intent() {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let (_, agent) = super::super::project_agent::project_agent(&mut app, &project);
        let first = queue(&mut app, &project, &agent, "first");
        reopen_prerequisite(&mut app, &project, &first);
        let second = queue(&mut app, &project, &agent, "second");
        let store = app.tracker_store().unwrap().clone();
        let state = app.shared();
        let held = hold(&state, &project, &first.task_id);
        let weak = Arc::downgrade(&state);
        let (sent, done) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            sent.send(crate::app::tracker::delivery_step(&weak, 1))
                .unwrap();
        });
        let (second_state, result) = observe_delivery_while_held(&store, &second, &done);
        let first_state = status(&store, &first);
        drop(held);
        worker.join().unwrap();

        assert_eq!(first_state, "queued");
        assert_eq!(second_state, "delivered", "{result:?}");
        assert!(result
            .unwrap_or_else(|| done.recv().unwrap())
            .unwrap()
            .unwrap());
        let step = crate::app::tracker::delivery_step(&Arc::downgrade(&state), 1);
        assert!(step.unwrap().unwrap());
        assert_eq!(status(&store, &first), "waiting");
        let board = state.lock().unwrap().handle(req("board.list", json!({})));
        let row = board["result"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["task_id"] == first.task_id)
            .unwrap();
        assert_eq!(row["deferred_assignment"]["state"], "waiting", "{row}");
    }

    #[test]
    fn workspace_delivery_settles_while_an_independent_task_is_reserved() {
        use crate::test_support::off_lock::OffLockGate;

        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let sibling = filed(&mut app, &project, "independent task");
        let sibling = sibling["id"].as_str().unwrap().to_owned();
        queue_workspace_assignment(&mut app, &project);
        let store = app.tracker_store().unwrap().clone();
        let intent = store.delivery_intents_ready(1).unwrap().pop().unwrap();
        let state = app.shared();
        let (gate, parked) = OffLockGate::new();
        state.lock().unwrap().off_lock_workspace_prepared_gate = Some(gate);

        let weak = Arc::downgrade(&state);
        let (sent, done) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            sent.send(crate::app::tracker::delivery_step(&weak, 1))
                .unwrap();
        });
        parked.wait_for_arrival();
        let held = hold(&state, &project, &sibling);
        parked.release();
        let (delivery, result) = observe_delivery_while_held(&store, &intent, &done);
        let accepted = store.operation(&intent.operation_id).unwrap();
        drop(held);
        worker.join().unwrap();

        assert_eq!(
            delivery, "delivered",
            "settlement while reserved: {result:?}"
        );
        assert!(accepted.is_some());
        assert!(result
            .unwrap_or_else(|| done.recv().unwrap())
            .unwrap()
            .unwrap());
    }

    #[test]
    fn idle_delivery_sweep_leaves_its_reconcile_to_a_device_settle() {
        use crate::test_support::off_lock::OffLockGate;

        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let sibling = filed(&mut app, &project, "independent task");
        let sibling = sibling["id"].as_str().unwrap().to_owned();
        queue_workspace_assignment(&mut app, &project);
        let store = app.tracker_store().unwrap().clone();
        let intent = store.delivery_intents_ready(1).unwrap().pop().unwrap();
        let state = app.shared();
        let (gate, parked) = OffLockGate::new();
        state.lock().unwrap().off_lock_workspace_prepared_gate = Some(gate);
        let registry_marked = || {
            store
                .writer()
                .device_registry_markers()
                .unwrap()
                .iter()
                .any(|(kind, key, _)| kind == "registry" && key == "lifecycle")
        };

        let weak = Arc::downgrade(&state);
        let (sent, done) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            sent.send(crate::app::tracker::delivery_step(&weak, 1))
                .unwrap();
        });
        parked.wait_for_arrival();
        let held = hold(&state, &project, &sibling);
        parked.release();
        let (delivery, result) = observe_delivery_while_held(&store, &intent, &done);
        assert_eq!(delivery, "delivered", "{result:?}");
        assert!(
            registry_marked(),
            "the device registry reconciled under the sweep's narrow grant"
        );

        // No verb or MCP frame follows: only the sweep's own settle can run.
        drop(held);
        let step = result.unwrap_or_else(|| done.recv().unwrap());
        assert!(step.unwrap().unwrap());
        worker.join().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while registry_marked() {
            assert!(
                std::time::Instant::now() < deadline,
                "the Device settle never reconciled after the sweep"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn delivery_recovers_an_intent_with_a_legacy_missing_parent() {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let (_, agent) = super::super::project_agent::project_agent(&mut app, &project);
        let intent = queue(&mut app, &project, &agent, "legacy assignment");
        let store = app.tracker_store().unwrap().clone();
        let mut task = store.load_tracker_task(&intent.task_id).unwrap().unwrap();
        task.links.parent_task_id = Some("task-retired-parent".into());
        store.save_tracker_task_activity(&task, &[], &[]).unwrap();
        let state = app.shared();

        assert!(
            crate::app::tracker::delivery_step(&Arc::downgrade(&state), 1)
                .unwrap()
                .unwrap()
        );
        assert_eq!(status(&store, &intent), "delivered");
        assert!(store.operation(&intent.operation_id).unwrap().is_some());
    }

    #[test]
    fn ready_delivery_read_leaves_reblocked_intent_for_the_claim() {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let (_, agent) = super::super::project_agent::project_agent(&mut app, &project);
        let intent = queue(&mut app, &project, &agent, "assigned");
        reopen_prerequisite(&mut app, &project, &intent);
        let store = app.tracker_store().unwrap();
        assert!(store.delivery_intents_ready(1).unwrap().is_empty());
        assert_eq!(status(store, &intent), "queued");
        assert!(store
            .claim_delivery_intent(&intent.id, intent.generation)
            .unwrap()
            .is_none());
        assert_eq!(status(store, &intent), "waiting");
    }

    /// A held attempt keeps every other sweeper off its intent. Work dropped
    /// without settling, as a panicking settlement drops it, gives the intent
    /// back to the next sweep instead of parking it until the bridge restarts.
    #[test]
    fn abandoned_delivery_work_frees_its_intent_for_the_next_sweep() {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let (_, agent) = super::super::project_agent::project_agent(&mut app, &project);
        let intent = queue(&mut app, &project, &agent, "abandoned");
        let work = app
            .prepare_task_delivery()
            .unwrap()
            .expect("a queued intent has work");
        assert_eq!(work.intent.id, intent.id);
        assert!(
            app.prepare_task_delivery().unwrap().is_none(),
            "an intent in flight is delivered once"
        );

        drop(work);

        let again = app
            .prepare_task_delivery()
            .unwrap()
            .expect("abandoned work frees its intent");
        assert_eq!(again.intent.id, intent.id);
    }

    /// The service sweep and the inline sweeper share one reservation: while
    /// either holds an intent, the other neither claims nor delivers it.
    #[test]
    fn a_sweep_overlapping_an_attempt_in_flight_delivers_once() {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let (_, agent) = super::super::project_agent::project_agent(&mut app, &project);
        let intent = queue(&mut app, &project, &agent, "duplicate");
        let store = app.tracker_store().unwrap().clone();
        let work = app
            .prepare_task_delivery()
            .unwrap()
            .expect("a queued intent has work");
        let state = app.shared();

        let step = crate::app::tracker::delivery_step(&Arc::downgrade(&state), 100);
        assert!(!step.unwrap().unwrap(), "the overlapping sweep found work");
        assert_eq!(status(&store, &intent), "provisioning");

        state
            .lock()
            .unwrap()
            .finish_prepared_task_delivery(work, None)
            .unwrap();
        assert_eq!(status(&store, &intent), "delivered");
        let step = crate::app::tracker::delivery_step(&Arc::downgrade(&state), 100);
        assert!(
            !step.unwrap().unwrap(),
            "a delivered intent was swept again"
        );
    }

    /// Overlapping sweepers: the service sweep parks inside its Git work with
    /// the app lock released, and the inline sweeper runs meanwhile.
    #[test]
    fn an_inline_sweep_skips_the_intent_a_parked_service_sweep_holds() {
        use crate::test_support::off_lock::OffLockGate;

        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        queue_workspace_assignment(&mut app, &project);
        let store = app.tracker_store().unwrap().clone();
        let intent = store.delivery_intents_ready(1).unwrap().pop().unwrap();
        let state = app.shared();
        let (gate, parked) = OffLockGate::new();
        state.lock().unwrap().off_lock_workspace_prepared_gate = Some(gate);

        let weak = Arc::downgrade(&state);
        let worker = std::thread::spawn(move || crate::app::tracker::delivery_step(&weak, 1));
        parked.wait_for_arrival();
        let overlapping = state.lock().unwrap().prepare_task_delivery().unwrap();
        let overlapped = overlapping.as_ref().map(|work| work.intent.id.clone());
        parked.release();
        let step = worker.join().unwrap();

        assert_eq!(overlapped, None, "both sweepers claimed {}", intent.id);
        assert!(step.unwrap().unwrap());
        assert_eq!(status(&store, &intent), "delivered");
        let app = state.lock().unwrap();
        let names: Vec<_> = app
            .workspaces
            .list(Some(&project))
            .iter()
            .map(|workspace| workspace.name.clone())
            .collect();
        let provisioned = names.iter().filter(|name| *name == "original name");
        assert_eq!(provisioned.count(), 1, "{names:?}");
    }

    #[test]
    fn assignment_rpc_skips_the_intent_a_parked_service_sweep_holds() {
        use crate::test_support::off_lock::OffLockGate;

        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        queue_workspace_assignment(&mut app, &project);
        let store = app.tracker_store().unwrap().clone();
        let intent = store.delivery_intents_ready(1).unwrap().pop().unwrap();
        let (gate, parked) = OffLockGate::new();
        app.off_lock_workspace_prepared_gate = Some(gate);
        let state = app.shared();
        let handler = super::super::tracker_scoped::scoped_tracker_handler(&state);
        let weak = Arc::downgrade(&state);
        let sweep = std::thread::spawn(move || crate::app::tracker::delivery_step(&weak, 1));
        parked.wait_for_arrival();

        let params = json!({
            "task_id": intent.task_id,
            "assignee": intent.target,
            "operation_id": intent.operation_id,
        });
        let (send, answer) = mpsc::channel();
        let rpc = std::thread::spawn(move || {
            send.send(handler.call(
                SessionSender::detached("assignment replay during sweep"),
                req("tasks.assign", params),
            ))
            .unwrap();
        });
        let replay = answer.recv_timeout(Duration::from_secs(30));
        let during = store
            .current_delivery_intent(&intent.task_id)
            .unwrap()
            .unwrap();
        let early_receipt = store.operation(&intent.operation_id).unwrap();
        parked.release();
        assert!(sweep.join().unwrap().unwrap().unwrap());
        rpc.join().unwrap();

        let replay = replay.expect("RPC replied while the sweep was parked");
        assert_eq!(replay["ok"], true, "{replay}");
        assert_eq!(replay["result"]["task"]["id"], intent.task_id);
        assert!(replay["result"]["dispatch"].is_null());
        assert_eq!(during.id, intent.id);
        assert_eq!(during.generation, intent.generation);
        assert_eq!(during.state, "provisioning");
        assert!(early_receipt.is_none());
        assert_eq!(status(&store, &intent), "delivered");
        assert!(store.operation(&intent.operation_id).unwrap().is_some());
    }
}

#[test]
fn accepted_assignment_does_not_reach_a_reset_recipient() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(home.path());
    let (owner, agent) = super::project_agent::project_agent(&mut app, &project);
    let task = filed(&mut app, &project, "Reset before posting");
    let store = app.tracker_store().unwrap().clone();
    let state = app.shared();
    let _handler = super::tracker_scoped::scoped_tracker_handler(&state);
    let params = json!({"task_id":task["id"],"assignee":{"kind":"agent","agent_id":agent},"note":"note for the retired thread"});
    let (accepted, job) = state
        .lock()
        .unwrap()
        .dispatch_deferring("tasks.assign", &params);
    accepted.unwrap();
    let intent = store
        .current_delivery_intent(task["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let old = state
        .lock()
        .unwrap()
        .agent_conversation(&owner, Some(&agent))
        .unwrap()
        .id
        .clone();
    assert_eq!(intent.state, "provisioning");
    let job = job.expect("assignment deferred the post");
    let answer = state.lock().unwrap().handle(req(
        "conversation.reset",
        json!({"project_id":project,"entity_id":owner,"agent_id":agent,
            "conversation_id":agent,"expected_thread_id":old}),
    ));
    assert_eq!(answer["ok"], true, "{answer:?}");
    let _done = job.run();
    let app = state.lock().unwrap();
    let thread = app.agent_conversation(&owner, Some(&agent)).unwrap();
    assert_ne!(thread.id, old);
    assert!(!thread.items.iter().any(|item| matches!(
        item, crate::thread::ThreadItem::Message(message) if message.body.contains("note for the retired thread")
    )));
    assert!(store.operation(&intent.operation_id).unwrap().is_none());
    assert_eq!(
        store
            .load_delivery_intent(&intent.id)
            .unwrap()
            .unwrap()
            .state,
        "failed"
    );
}

#[cfg(unix)]
#[test]
fn deferred_agent_add_revalidates_a_retargeted_workspace() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(home.path());
    let [a, b] =
        ["alpha", "beta"].map(|name| super::project_agent::workspace(&mut app, &project, name));
    let owner = app
        .workspace_ensure_conversation(&json!({"workspace_id":b}))
        .unwrap()["run_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let [ar, br] = [&a, &b].map(|w| app.workspaces.get(w).unwrap().root.clone());
    let roster_len = app.runs[&owner].agents.iter().count();
    let task = filed(&mut app, &project, "Retarget before assignment");
    let state = app.shared();
    let handler = super::tracker_scoped::scoped_tracker_handler(&state);
    std::fs::rename(&ar, ar.with_extension("aside")).unwrap();
    std::os::unix::fs::symlink(&br, &ar).unwrap();
    {
        let app = state.lock().unwrap();
        let workspace = app.workspaces.get(&a).unwrap();
        assert!(app
            .workspace_snapshot_conversation_owner(workspace)
            .is_none());
        assert_eq!(
            app.workspace_conversation_owner(workspace).as_ref(),
            Some(&owner)
        );
    }
    let answer = handler.call(
        SessionSender::detached("assignment-alias"),
        req(
            "tasks.assign",
            json!({"task_id":task["id"],"assignee":{"kind":"new_agent","workspace_id":a}}),
        ),
    );
    assert_eq!(answer["ok"], false, "{answer}");
    assert!(
        answer["error"]
            .to_string()
            .contains("workspace ownership changed"),
        "{answer}"
    );
    assert_eq!(
        state.lock().unwrap().runs[&owner].agents.iter().count(),
        roster_len
    );
}
