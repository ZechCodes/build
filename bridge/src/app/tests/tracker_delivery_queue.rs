//! A held recipient leaves independent saved assignments eligible in the same sweep.
use super::project_agent::{added_project, project_agent};
use super::tracker::{filed, tracked};
use super::*;
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::tracker::{after_delivery_selection_for_test, delivery_step};
use crate::store::DeliveryIntent;
use crate::tracker::{Actor, Assignee};
use std::sync::mpsc;
use std::time::Duration;

fn saved_assignment(app: &mut AppState, project: &str, target: Value) -> DeliveryIntent {
    let row = filed(app, project, "Recipient contention");
    let store = app.tracker_store().unwrap();
    let mut task = store
        .load_tracker_task(row["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    if let Some(agent) = target["agent_id"].as_str() {
        task.assignee = Some(Assignee::Agent {
            agent_id: agent.into(),
        });
    }
    store
        .accept_delivery_intent(
            &task,
            &[],
            DeliveryIntent {
                id: String::new(),
                task_id: task.id.clone(),
                project_path: task.project_path.clone(),
                generation: 0,
                target,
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

fn recipient_queue(paused_after_selection: bool) {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, _) = project_agent(&mut app, &project);
    let repo = crate::git_fixture::init_repo_named(root.path(), "other");
    let other = added_project(&mut app, &repo);
    let (_, agent) = project_agent(&mut app, &other);
    let first = saved_assignment(&mut app, &project, json!({"kind":"new_project_agent"}));
    let second = saved_assignment(&mut app, &other, json!({"kind":"agent","agent_id":agent}));
    let store = app.tracker_store().unwrap().clone();
    let state = app.shared();
    let _handler = super::tracker_scoped::scoped_tracker_handler(&state);
    let claims = ScopeSet::builder()
        .exclusive(
            &OwnerChain {
                record: Some(ScopeKey::Run(owner.clone())),
                ..OwnerChain::project(&project)
            },
            ScopeLevel::Record,
        )
        .build();
    let hold = || {
        state
            .scopes()
            .try_reserve("held recipient", claims.clone())
            .unwrap()
    };
    let mut held = (!paused_after_selection).then(hold);
    let weak = Arc::downgrade(&state);
    let (selected, at_selection) = mpsc::channel();
    let (resume, resumed) = mpsc::channel();
    let (finished, finish) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        if paused_after_selection {
            after_delivery_selection_for_test(move || {
                selected.send(()).unwrap();
                resumed.recv_timeout(Duration::from_secs(10)).unwrap();
            });
        }
        finished.send(delivery_step(&weak, 1)).unwrap();
    });
    if paused_after_selection {
        at_selection.recv_timeout(Duration::from_secs(10)).unwrap();
        held = Some(hold());
        resume.send(()).unwrap();
    }
    let completed = finish.recv_timeout(Duration::from_secs(3)).ok();
    let before_unlock = [first.id.as_str(), second.id.as_str()]
        .map(|id| store.load_delivery_intent(id).unwrap().unwrap());
    drop(held);
    worker.join().unwrap();

    assert_eq!(
        before_unlock[1].state, "delivered",
        "independent assignment stalled"
    );
    assert!(matches!(
        before_unlock[0].state.as_str(),
        "queued" | "provisioning"
    ));
    assert_eq!(before_unlock[0].operation_id, first.operation_id);
    // Without a Tokio runtime the provider handoff runs inline. The
    // independent intent must settle while held even if that handoff waits.
    assert!(completed
        .unwrap_or_else(|| finish.recv().unwrap())
        .unwrap()
        .unwrap());

    let weak = Arc::downgrade(&state);
    assert!(delivery_step(&weak, 1).unwrap().unwrap());
    let settled = store.load_delivery_intent(&first.id).unwrap().unwrap();
    assert_eq!(settled.state, "delivered");
    assert_eq!(settled.operation_id, first.operation_id);
    let receipt = store.operation(&first.operation_id).unwrap().unwrap();
    assert_eq!(receipt.entity_id, owner);
    assert_eq!(settled.reservation["agent_id"], receipt.agent_id);
    let message_count = || {
        state
            .lock()
            .unwrap()
            .agent_conversation(&receipt.entity_id, Some(&receipt.agent_id))
            .unwrap()
            .items
            .iter()
            .filter(|item| {
                matches!(item, crate::thread::ThreadItem::Message(message)
                if message.operation_id.as_deref() == Some(first.operation_id.as_str()))
            })
            .count()
    };
    assert_eq!(message_count(), 1);
    assert!(!delivery_step(&weak, 1).unwrap().unwrap());
    assert_eq!(message_count(), 1);
}

#[test]
fn delivery_queue_skips_held_recipient_with_page_size_one() {
    recipient_queue(false);
}

#[test]
fn delivery_queue_resumes_recipient_held_after_selection() {
    recipient_queue(true);
}

#[test]
fn delivery_queue_retains_completed_git_until_its_task_can_settle() {
    use crate::test_support::off_lock::OffLockGate;

    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let repo = crate::git_fixture::init_repo_named(root.path(), "other");
    let other = added_project(&mut app, &repo);
    let (_, agent) = project_agent(&mut app, &other);
    let first = saved_assignment(
        &mut app,
        &project,
        json!({"kind":"new_workspace","name":"Resume checkout"}),
    );
    let second = saved_assignment(&mut app, &other, json!({"kind":"agent","agent_id":agent}));
    let store = app.tracker_store().unwrap().clone();
    let (gate, parked) = OffLockGate::new();
    app.off_lock_workspace_prepared_gate = Some(gate);
    let state = app.shared();
    let _handler = super::tracker_scoped::scoped_tracker_handler(&state);
    let weak = Arc::downgrade(&state);
    let worker = std::thread::spawn(move || delivery_step(&weak, 1));
    parked.wait_for_arrival();
    let claims = ScopeSet::builder()
        .exclusive(
            &OwnerChain {
                task: Some(first.task_id.clone()),
                ..OwnerChain::project(&project)
            },
            ScopeLevel::Task,
        )
        .build();
    let held = state
        .scopes()
        .try_reserve("held provisioned task", claims)
        .unwrap();
    // The sweep owns this queue from before Git preparation through the
    // independent delivery. The inline provider handoff that follows can
    // wait on our task reservation, so don't wait for the whole worker.
    let observer = state.clone();
    let (done, sweep) = mpsc::channel();
    let watcher = std::thread::spawn(move || {
        drop(observer.delivery_settlements.lock().unwrap());
        done.send(()).unwrap();
    });
    parked.release();
    sweep
        .recv_timeout(Duration::from_secs(30))
        .expect("delivery sweep finished while the provisioned task was held");
    watcher.join().unwrap();
    let independently_settled = store.load_delivery_intent(&second.id).unwrap().unwrap();
    let checkpoint = store.load_delivery_intent(&first.id).unwrap().unwrap();
    let reserved_workspace = checkpoint.reservation["workspace"]["id"].as_str().unwrap();
    drop(held);
    let completed = worker.join().unwrap();

    assert_eq!(independently_settled.state, "delivered");
    assert!(completed.unwrap().unwrap());
    assert_eq!(checkpoint.state, "provisioning");
    assert_ne!(checkpoint.reservation["materialized"], true);
    {
        let app = state.lock().unwrap();
        let source = &app.projects.get(&project).unwrap().sources[0].path;
        assert!(app.path_filesystem_busy(source));
    }
    assert!(delivery_step(&Arc::downgrade(&state), 1).unwrap().unwrap());
    let delivered = store.load_delivery_intent(&first.id).unwrap().unwrap();
    assert_eq!(delivered.state, "delivered");
    assert_eq!(delivered.operation_id, first.operation_id);
    assert_eq!(delivered.reservation["workspace_id"], reserved_workspace);
    assert_eq!(delivered.reservation["materialized"], true);
    assert!(store.operation(&first.operation_id).unwrap().is_some());
    let app = state.lock().unwrap();
    assert_workspace_materialized(&app, reserved_workspace);
    assert_eq!(app.device_registry_job_count(), 0);
}

fn assert_workspace_materialized(app: &AppState, reserved_workspace: &str) {
    let workspace = app.workspaces.get(reserved_workspace).unwrap();
    assert!(workspace.managed);
    assert_eq!(workspace.status, crate::workspace::WorkspaceStatus::Ready);
    let reservations = std::fs::read_dir(app.workspaces.root().join(".delivery-reservations"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    assert_eq!(reservations, [std::ffi::OsString::from(reserved_workspace)]);
}
