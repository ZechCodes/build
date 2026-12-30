use super::tracker::tracked;
use super::{req, AppState};
use crate::tracker::{Actor, Task, TaskEvent, TaskEventKind, TimelineEntry};

fn setup(app: &AppState, project: &str, title: &str) -> Task {
    app.tracker_store()
        .unwrap()
        .create_tracker_task(
            Task::drafted(project, title, Actor::User, &crate::store::now_rfc3339()),
            &[],
        )
        .unwrap()
}

fn wait(app: &AppState, project: &str, task: &Task, blocker: &Task) {
    app.tracker_store()
        .unwrap()
        .edit_waiting_on(
            project,
            &task.id,
            std::slice::from_ref(&blocker.id),
            &[],
            &Actor::User,
            &crate::store::now_rfc3339(),
        )
        .unwrap();
    drain(app);
}

fn drain(app: &AppState) {
    while app
        .tracker_store()
        .unwrap()
        .reconcile_waiting_on(2)
        .unwrap()
        .pending
    {}
}

#[test]
fn waiting_on_manual_review_completion_and_workspace_finish_share_transitions() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project_id) = tracked(tmp.path());
    let project = app.tracker_project_path(&project_id).unwrap();
    let dependent = setup(&app, &project, "manual dependent");
    let blocker = setup(&app, &project, "manual blocker");
    wait(&app, &project, &dependent, &blocker);
    let moved = app.handle(req(
        "tasks.update",
        serde_json::json!({"task_id":blocker.id,"status":"done"}),
    ));
    assert_eq!(moved["ok"], true, "{moved}");
    drain(&app);
    assert!(
        !app.tracker_store()
            .unwrap()
            .waiting_on_summary(&project, &dependent.id)
            .unwrap()
            .blocked
    );

    let reviewed = setup(&app, &project, "reviewed prerequisite");
    app.tracker_store()
        .unwrap()
        .save_review_snapshot(
            &reviewed.id,
            "ws-test",
            0,
            crate::reviews::model::ReviewSnapshot {
                publication: None,
                id: "rs-test".into(),
                number: 0,
                created_at: crate::store::now_rfc3339(),
                author: Actor::User,
                directories: Vec::new(),
            },
        )
        .unwrap();
    let dependent = setup(&app, &project, "review dependent");
    wait(&app, &project, &dependent, &reviewed);
    app.tracker_store()
        .unwrap()
        .finish_review(&reviewed.id, 1, &Actor::User, "accepted review")
        .unwrap();
    drain(&app);
    let summary = app
        .tracker_store()
        .unwrap()
        .waiting_on_summary(&project, &dependent.id)
        .unwrap();
    assert!(!summary.blocked);
    assert_eq!(summary.waiting_on[0].resolved_by.as_deref(), Some("done"));

    let mut finished = setup(&app, &project, "workspace prerequisite");
    finished.links.workspace_ids.push("ws-finished".into());
    app.tracker_store()
        .unwrap()
        .save_tracker_task_activity(&finished, &[], &[])
        .unwrap();
    let dependent = setup(&app, &project, "workspace dependent");
    wait(&app, &project, &dependent, &finished);
    app.complete_tasks_of_finished_workspace(&project_id, "ws-finished");
    drain(&app);
    let summary = app
        .tracker_store()
        .unwrap()
        .waiting_on_summary(&project, &dependent.id)
        .unwrap();
    assert!(!summary.blocked);
    assert_eq!(summary.waiting_on[0].resolved_by.as_deref(), Some("done"));
}

#[tokio::test]
async fn waiting_on_reconciles_at_startup_without_a_client() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, app, project_id) = tracked(tmp.path());
    let project = app.tracker_project_path(&project_id).unwrap();
    let store = app.tracker_store().unwrap().clone();
    let now = crate::store::now_rfc3339();
    let a = store
        .create_tracker_task(Task::drafted(&project, "dependent", Actor::User, &now), &[])
        .unwrap();
    let mut b = store
        .create_tracker_task(Task::drafted(&project, "blocker", Actor::User, &now), &[])
        .unwrap();
    store
        .edit_waiting_on(&project, &a.id, &[b.id.clone()], &[], &Actor::User, &now)
        .unwrap();
    b.status = "done".into();
    store.save_tracker_task_activity(&b, &[], &[]).unwrap();
    let _shared = app.shared();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if store
                .load_tracker_timeline(&a.id)
                .unwrap()
                .iter()
                .any(|e| matches!(e, TimelineEntry::Event(e) if e.kind == TaskEventKind::Unblocked))
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the service reconciles durable startup work without a client");
    assert!(!store.waiting_on_summary(&project, &a.id).unwrap().blocked);
}

#[test]
fn dependency_edits_can_land_between_reconciliation_and_invalidation_batches() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, app, project_id) = tracked(tmp.path());
    let project = app.tracker_project_path(&project_id).unwrap();
    let dependent = setup(&app, &project, "Dependent");
    let first = setup(&app, &project, "Initially blocked");
    let second = setup(&app, &project, "Added between batches");
    wait(&app, &project, &dependent, &first);

    let store = app.tracker_store().unwrap().clone();
    let mut first = store.load_tracker_task(&first.id).unwrap().unwrap();
    first.status = "done".into();
    store.save_tracker_task_activity(&first, &[], &[]).unwrap();

    let shared = app.shared();
    AppState::pump_waiting_on_changes_between_batches_for_test(&shared, || {
        let app = shared
            .try_lock()
            .expect("a dependency edit can enter between batches");
        let store = app.tracker_store().unwrap();
        assert!(
            !store
                .waiting_on_summary(&project, &dependent.id)
                .unwrap()
                .blocked
        );
        store
            .edit_waiting_on(
                &project,
                &dependent.id,
                std::slice::from_ref(&second.id),
                &[],
                &Actor::User,
                &crate::store::now_rfc3339(),
            )
            .unwrap();
    })
    .unwrap();
    let summary = store.waiting_on_summary(&project, &dependent.id).unwrap();
    assert!(summary.blocked);
    assert!(summary
        .waiting_on
        .iter()
        .any(|edge| edge.task_id == second.id));
}

#[test]
fn dependency_publication_renders_only_the_changed_tasks_on_a_large_board() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, app, project_id) = tracked(tmp.path());
    let project = app.tracker_project_path(&project_id).unwrap();
    let store = app.tracker_store().unwrap().clone();
    let now = crate::store::now_rfc3339();
    let mut tasks: Vec<_> = (0..2_000)
        .map(|number| {
            let mut task = Task::drafted(&project, &format!("Task {number}"), Actor::User, &now);
            task.watched = number < 150;
            task
        })
        .collect();
    store
        .seed_tracker_tasks_with_activity_for_test(tasks.iter().cloned().map(|task| {
            // Dependency events alone do not give a task an inbox row.
            let filed = TaskEvent::new(
                &task.id,
                Actor::User,
                TaskEventKind::Created,
                serde_json::Value::Null,
                &now,
            );
            (task, vec![filed])
        }))
        .unwrap();
    let blocker = tasks.pop().unwrap();
    for task in &tasks[..99] {
        store
            .edit_waiting_on(
                &project,
                &task.id,
                std::slice::from_ref(&blocker.id),
                &[],
                &Actor::User,
                &now,
            )
            .unwrap();
    }
    drain(&app);
    while !store.take_waiting_on_changes(100).unwrap().is_empty() {}
    let clock = std::sync::Arc::clone(&app.frame_clock);
    let shared = app.shared();

    let mut blocker = store.load_tracker_task(&blocker.id).unwrap().unwrap();
    blocker.status = "done".into();
    store
        .save_tracker_task_activity(&blocker, &[], &[])
        .unwrap();
    let (result, work) = crate::app::snapshot_projection::work_counts::measure(|| {
        AppState::pump_waiting_on_changes_for_test(&shared)
    });
    result.unwrap();
    assert!(
        work.watched_tasks <= 100,
        "one page should render at most one row per changed task: {work:?}"
    );
    let snapshot = clock.stats();
    let held = &snapshot["methods"]["tasks.waiting_on.publish"]["lock_hold"]["max_ms"];
    let held_ms = held.as_f64().expect("publication recorded a lock hold");
    eprintln!(
        "dependency publication rendered {} rows, max app lock hold {held_ms:.1} ms",
        work.watched_tasks
    );
    assert!(
        held_ms < 75.0,
        "dependency publication app lock hold {held_ms:.1} ms"
    );
    let app = shared.lock().unwrap();
    let view = app.read_view.load();
    let board = view.get_owned("board.list", "").expect("published board");
    let rows = board["items"].as_array().expect("board inbox rows");
    for task in &tasks[..99] {
        let row = rows.iter().find(|row| row["task_id"] == task.id).unwrap();
        assert_eq!(row["dependencies"]["blocked"], false, "{row}");
    }
}

#[test]
fn dependency_poll_yields_to_an_occupied_writer_and_retries() {
    use std::sync::mpsc;
    use std::time::Duration;

    let tmp = tempfile::tempdir().unwrap();
    let (_home, app, project_id) = tracked(tmp.path());
    let project = app.tracker_project_path(&project_id).unwrap();
    let dependent = setup(&app, &project, "Dependent");
    let mut blocker = setup(&app, &project, "Prerequisite");
    wait(&app, &project, &dependent, &blocker);
    let store = app.tracker_store().unwrap().clone();
    let shared = app.shared();
    blocker.status = "done".into();
    store
        .save_tracker_task_activity(&blocker, &[], &[])
        .unwrap();

    let (committing, at_commit) = mpsc::channel();
    let (complete, result) = mpsc::channel();
    let quick = std::thread::scope(|scope| {
        scope.spawn(|| {
            store
                .writer()
                .durable_transaction_with_barrier(
                    |_| Ok::<_, crate::store::StoreError>(()),
                    |_, _| {
                        committing.send(()).unwrap();
                        std::thread::sleep(Duration::from_secs(3));
                        Ok(())
                    },
                )
                .unwrap();
        });
        at_commit.recv_timeout(Duration::from_secs(5)).unwrap();
        scope.spawn(|| {
            complete
                .send(AppState::pump_waiting_on_changes_for_test(&shared))
                .unwrap()
        });
        let quick = result.recv_timeout(Duration::from_secs(2));
        assert!(
            shared.try_lock().is_ok(),
            "device admission remained available"
        );
        assert!(shared
            .read_view()
            .load()
            .get_owned("board.list", "")
            .is_some());
        quick
    });
    assert!(!quick
        .expect("dependency poll held behind the writer")
        .unwrap());

    AppState::pump_waiting_on_changes_for_test(&shared).unwrap();
    assert!(
        !store
            .waiting_on_summary(&project, &dependent.id)
            .unwrap()
            .blocked
    );
}

#[test]
fn dependency_reconciliation_fences_project_retirement_without_holding_app_state() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, app, project) = tracked(tmp.path());
    let shared = app.shared();
    let _reconciling = shared.signals().try_dependency_reconciliation().unwrap();
    let mut app = shared.try_lock().expect("device scope remains available");
    let archived = app.handle(req(
        "project.archive",
        serde_json::json!({"project_id":project}),
    ));
    assert_eq!(archived["error_code"], "busy", "{archived}");
    let deleted = app.handle(req(
        "project.delete",
        serde_json::json!({"project_id":project,"confirm":true}),
    ));
    assert_eq!(deleted["error_code"], "busy", "{deleted}");
}
