//! Periodic maintenance loads task and review observations outside AppState.
use super::*;
use crate::app::AppMutex;
use std::sync::mpsc;
use std::time::Duration;

fn fixture() -> (tempfile::TempDir, tempfile::TempDir, Arc<AppMutex>, String) {
    let home = tempfile::tempdir().unwrap();
    let (repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "maintenance observations");
    wire_actions::open(&mut app, &workspace);
    app.frame_clock = FrameClock::reporting_to(Arc::new(|_| {}));
    app.initialize_snapshot_projection();
    (home, repository, Arc::new(AppMutex::new(app)), workspace)
}

fn refresh(app: &mut AppState, workspace: &str, all: bool) {
    if all {
        // The writer-held check exercises physical refresh without loading review SQL.
        let _ = app.refresh_snapshot_observations();
    } else {
        app.refresh_workspace_snapshot_observation(workspace);
    }
}

fn refresh_with_writer_held(all: bool) {
    let (_home, _repository, shared, workspace) = fixture();
    let (store, clock) = {
        let app = shared.lock().unwrap();
        (app.store.clone().unwrap(), app.frame_clock.clone())
    };
    let samples = clock.capture_phases();
    let writer = store.writer_for_test();
    let (started, entered) = mpsc::channel();
    let (finished, complete) = mpsc::channel();
    let state = shared.clone();
    let worker = std::thread::spawn(move || {
        let timer = clock.frame("other");
        timer.sample_tool("maintenance-review-refresh");
        let mut app = timer.lock(&state);
        started.send(()).unwrap();
        refresh(&mut app, &workspace, all);
        drop(app);
        finished.send(()).unwrap();
    });
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let completed = complete.recv_timeout(Duration::from_secs(2)).is_ok();
    let mutex_available = shared.try_lock().is_ok();
    drop(writer);
    worker.join().unwrap();
    println!("TASK735_REFRESH_HOLD all={all} {}", samples.snapshot());
    assert!(
        completed && mutex_available,
        "physical snapshot refresh waited for review SQL with the app mutex held (all={all})"
    );
}

#[test]
fn maintenance_physical_refresh_releases_app_mutex_while_review_writer_is_held() {
    refresh_with_writer_held(true);
}

#[test]
fn workspace_physical_refresh_releases_app_mutex_while_review_writer_is_held() {
    refresh_with_writer_held(false);
}

#[test]
fn maintenance_review_refresh_native_hold_samples() {
    let (_home, _repository, shared, workspace) = fixture();
    let clock = shared.lock().unwrap().frame_clock.clone();
    let samples = clock.capture_phases();
    for _ in 0..8 {
        let timer = clock.frame("other");
        timer.sample_tool("maintenance-turn");
        // These are the complete capture/apply sections of the maintenance loop.
        let inputs = timer.lock(&shared).capture_maintenance_inputs();
        let results = inputs.load();
        let captured = {
            let mut app = timer.lock(&shared);
            app.install_maintenance_results(results).unwrap()
        };
        let delta = captured.assemble();
        timer
            .lock(&shared)
            .publish_prepared_snapshot_projection(delta);
    }
    for _ in 0..8 {
        let timer = clock.frame("other");
        timer.sample_tool("maintenance-workspace");
        refresh(&mut timer.lock(&shared), &workspace, false);
    }
    let captured = samples.snapshot();
    let turns = &captured["other:maintenance-turn"];
    assert_eq!(turns["frame.held"]["count"], 8);
    assert_eq!(turns["entered.lock"]["count"], 24);
    assert_eq!(
        captured["other:maintenance-workspace"]["frame.held"]["count"],
        8
    );
    println!("TASK735_REFRESH_NATIVE_HOLDS {captured}");
}

#[tokio::test(start_paused = true)]
async fn periodic_maintenance_loads_review_sql_while_app_mutex_is_held_elsewhere() {
    let (_home, _repository, shared, _workspace) = fixture();
    let (before, waiting) = OffLockGate::new();
    let (after, loaded) = OffLockGate::new();
    let workspaces = {
        let mut app = shared.lock().unwrap();
        app.off_lock_review_observation_gate = Some(before);
        app.off_lock_review_observation_loaded = Some(after);
        app.workspaces.list(None).len()
    };
    AppState::spawn_snapshot_maintenance(&shared);
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(10)).await;
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !waiting.has_pending_arrival() {
        assert!(
            std::time::Instant::now() < deadline,
            "periodic maintenance did not reach the off-lock review reader"
        );
        tokio::task::yield_now().await;
        std::thread::sleep(Duration::from_millis(1));
    }
    let held = shared.try_lock();
    let mutex_available = held.is_ok();
    waiting.release();
    loaded.wait_for_arrival();
    loaded.release();
    for _ in 1..workspaces {
        waiting.wait_for_arrival();
        waiting.release();
        loaded.wait_for_arrival();
        loaded.release();
    }
    drop(held);
    assert!(
        mutex_available,
        "maintenance held the app mutex during review SQL"
    );
}

#[tokio::test(start_paused = true)]
async fn periodic_board_maintenance_allows_delivery_while_writer_is_held() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    workspace(&mut app, &project, "maintenance delivery");
    let (owner, agent) = project_agent(&mut app, &project);
    app.post_from_build_and_wake_as(
        &owner,
        &agent,
        ("maintenance-repro", None),
        |thread, now| {
            thread.post_user_from_build("Wake the project agent", now.to_string());
        },
    )
    .unwrap();
    app.delivery_queue.lapse_settle_windows();
    let turns = app.take_pending_turns();
    assert!(!turns.is_empty());
    // Delivery enters preflight and defers without starting a harness.
    app.projects.at_mut(0).archived_at = Some(1);
    app.initialize_snapshot_projection();
    let store = app.store.clone().unwrap();
    let (before_review, task_load_finished) = OffLockGate::new();
    app.off_lock_review_observation_gate = Some(before_review);
    let state = Arc::new(AppMutex::new(app));
    state.lock().unwrap().self_handle = Some(Arc::downgrade(&state));

    let (locked, writer_locked) = mpsc::channel();
    let (release, writer_released) = mpsc::channel::<()>();
    let writer = std::thread::spawn(move || {
        let _guard = store.writer_for_test();
        locked.send(()).unwrap();
        let _ = writer_released.recv();
    });
    writer_locked.recv_timeout(Duration::from_secs(5)).unwrap();

    AppState::spawn_snapshot_maintenance(&state);
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(10)).await;
    // The review gate is after the task queries. Reaching it with the writer
    // held proves the board load made progress, even if review SQL must wait.
    crate::app::off_the_workers(move || {
        task_load_finished.wait_for_arrival();
        let (finished, complete) = mpsc::channel();
        let delivery = std::thread::spawn(move || {
            DeliveryRunner::run(&state, turns);
            let _ = finished.send(());
        });
        let completed = complete.recv_timeout(Duration::from_secs(30));
        drop(release);
        task_load_finished.release();
        writer.join().unwrap();
        delivery.join().unwrap();
        completed.expect("delivery should finish before releasing the writer");
    })
    .await;
}

fn summary(shared: &Arc<AppMutex>, workspace: &str) -> Value {
    shared
        .lock()
        .unwrap()
        .read_view
        .load()
        .get("workspace.get", workspace)
        .unwrap()["active_review"]
        .clone()
}

fn call(handler: &FrameHandler, method: &str, params: Value) -> Value {
    let answer = handler.call(
        SessionSender::detached("maintenance-review"),
        req(method, params),
    );
    assert_eq!(answer["ok"], true, "{answer}");
    answer["result"].clone()
}

#[test]
fn maintenance_keeps_watched_review_consistent_before_close_settlement() {
    assert_watched_review_close_publication(false);
}

#[test]
fn maintenance_keeps_watched_review_consistent_with_a_busy_read_pool() {
    assert_watched_review_close_publication(true);
}

fn assert_watched_review_close_publication(pool_busy: bool) {
    let (_home, _repository, shared, workspace) = fixture();
    let review = summary(&shared, &workspace);
    let task = review["task_id"].as_str().unwrap();
    let handler = AppState::handler(shared.clone());
    call(&handler, "tasks.watch", json!({"task_id":task}));
    let statuses = || {
        let view = shared.read_view().load();
        let workspace_row = view.get("workspace.get", &workspace).unwrap();
        let board = view.get("board.list", "").unwrap();
        let watched = board["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["task_id"] == task)
            .expect("the PR is watched on this root");
        (
            watched["review_summary"]["status"].clone(),
            workspace_row["active_review"]["status"].clone(),
        )
    };
    assert_eq!(statuses(), (json!("open"), json!("open")));

    let pool = shared.lock().unwrap().store.as_ref().unwrap().read_pool();
    let mut readers = Vec::new();
    if pool_busy {
        while let Some(reader) = pool.try_acquire() {
            readers.push(reader);
        }
        assert!(!readers.is_empty());
    }
    let (gate, task_read) = OffLockGate::new();
    let inputs = {
        let mut app = shared.lock().unwrap();
        app.off_lock_review_observation_gate = Some(gate);
        let inputs = app.capture_maintenance_inputs();
        app.off_lock_review_observation_gate = None;
        inputs
    };
    let maintenance = std::thread::spawn(move || inputs.load());
    task_read.wait_for_arrival();
    let method = "tasks.review.close";
    let params = json!({"task_id":task, "expected_version":review["version"], "description":"Close during maintenance"});
    let (admitted, close) = shared.lock().unwrap().dispatch_deferring(method, &params);
    assert!(admitted.is_ok(), "{admitted:?}");
    let completed = close.expect("close runs off lock").run();
    // Dropping the permit lets every later workspace observation proceed.
    drop(task_read);
    let results = maintenance.join().unwrap();
    let captured = shared
        .lock()
        .unwrap()
        .install_maintenance_results(results)
        .unwrap();
    let candidate = captured.assemble();
    let previous = shared.read_view().load();
    shared
        .lock()
        .unwrap()
        .publish_prepared_snapshot_projection(candidate);
    assert!(
        !Arc::ptr_eq(&previous, &shared.read_view().load()),
        "maintenance publishes before close settles"
    );
    let before_settle = statuses();

    shared
        .lock()
        .unwrap()
        .apply_deferred(method, &params, completed)
        .unwrap();
    let after_settle = statuses();
    assert_eq!(
        before_settle,
        (json!("open"), json!("open")),
        "one accepted root before close settles"
    );
    assert_eq!(after_settle, (json!("closed"), json!("closed")));
}

#[test]
fn delayed_maintenance_batch_preserves_newer_close_and_replacement_review() {
    for replace in [false, true] {
        let (_home, _repository, shared, workspace) = fixture();
        let before = summary(&shared, &workspace);
        let refresh = shared.lock().unwrap().refresh_snapshot_observations();
        let delayed = refresh.load();
        let handler = AppState::handler(shared.clone());
        call(
            &handler,
            "tasks.review.close",
            json!({
                "task_id":before["task_id"], "expected_version":before["version"],
                "description":"Newer lifecycle observation",
            }),
        );
        if replace {
            call(
                &handler,
                "tasks.review.open",
                json!({
                    "workspace_id":workspace, "request_id":"replacement-after-maintenance",
                    "title":"Replacement review", "description":"New task generation",
                }),
            );
        }
        let expected = summary(&shared, &workspace);
        assert_eq!(expected["status"], if replace { "open" } else { "closed" });
        {
            let mut app = shared.lock().unwrap();
            app.install_workspace_review_refresh(delayed);
            app.publish_snapshot_projection();
        }
        assert_eq!(summary(&shared, &workspace), expected);
    }
}

#[test]
fn delayed_maintenance_batch_does_not_restore_a_deleted_workspace_review() {
    let (_home, _repository, shared, workspace) = fixture();
    let refresh = shared.lock().unwrap().refresh_snapshot_observations();
    let delayed = refresh.load();
    let mut app = shared.lock().unwrap();
    app.workspaces.forget(&workspace);
    // Only prune the removed workspace before attempting the delayed review installation.
    let _ = app.refresh_snapshot_observations();
    app.install_workspace_review_refresh(delayed);
    app.publish_snapshot_projection();
    let mut row = json!({});
    app.snapshot_workspace_review(&workspace, &mut row);
    assert!(row.get("active_review").is_none(), "{row}");
    assert!(app
        .read_view
        .load()
        .get("workspace.get", &workspace)
        .is_none());
}

fn refresh_reviews(shared: &Arc<AppMutex>) {
    let refresh = shared.lock().unwrap().refresh_snapshot_observations();
    let reviews = refresh.load();
    let mut app = shared.lock().unwrap();
    app.install_workspace_review_refresh(reviews);
    app.publish_snapshot_projection();
}

#[test]
fn maintenance_failure_preserves_accepted_summary_and_next_turn_repairs_it() {
    let (_home, _repository, shared, workspace) = fixture();
    let before = summary(&shared, &workspace);
    let store = shared.lock().unwrap().store.clone().unwrap();
    let task = before["task_id"].as_str().unwrap();
    let record: String = {
        let writer = store.writer_for_test();
        let record = writer
            .query_row(
                "SELECT record FROM reviews WHERE task_id = ?1",
                [task],
                |row| row.get(0),
            )
            .unwrap();
        writer
            .execute(
                "UPDATE reviews SET record = '{}' WHERE task_id = ?1",
                [task],
            )
            .unwrap();
        record
    };
    refresh_reviews(&shared);
    assert_eq!(summary(&shared, &workspace), before);
    let mut repaired: Value = serde_json::from_str(&record).unwrap();
    repaired["version"] = json!(before["version"].as_u64().unwrap() + 1);
    store
        .writer_for_test()
        .execute(
            "UPDATE reviews SET version = ?1, record = ?2 WHERE task_id = ?3",
            rusqlite::params![
                repaired["version"].as_i64().unwrap(),
                repaired.to_string(),
                task
            ],
        )
        .unwrap();
    refresh_reviews(&shared);
    let after = summary(&shared, &workspace);
    assert_eq!(after["task_id"], before["task_id"]);
    assert_eq!(after["version"], repaired["version"]);
}

#[test]
fn delayed_maintenance_task_load_preserves_newer_task_publication() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    filed(&mut app, &project, "Original task");
    app.initialize_snapshot_projection();
    let delayed = app.capture_project_task_refresh().load();

    let newer = filed(&mut app, &project, "New task");
    let expected = app.snapshot_watched_task_rows();
    assert!(expected.iter().any(|row| row["task_id"] == newer["id"]));
    assert_eq!(app.project_task_counts(&project), (2, 2));

    app.install_project_task_refresh(delayed);
    app.publish_snapshot_projection();
    assert_eq!(app.snapshot_watched_task_rows(), expected);
    assert_eq!(app.project_task_counts(&project), (2, 2));
}

#[test]
fn delayed_maintenance_task_load_does_not_restore_a_removed_project() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    filed(&mut app, &project, "Task in removed project");
    app.initialize_snapshot_projection();
    assert_eq!(app.project_task_counts(&project), (1, 1));
    assert_eq!(app.snapshot_watched_task_rows().len(), 1);
    let delayed = app.capture_project_task_refresh().load();

    app.projects.remove(&project);
    app.install_project_task_refresh(delayed);
    app.publish_snapshot_projection();
    assert_eq!(app.project_task_counts(&project), (0, 0));
    assert!(app.snapshot_watched_task_rows().is_empty());
}

#[test]
fn failed_maintenance_task_load_preserves_counts_and_watched_rows() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let task = filed(&mut app, &project, "Task with a broken timeline");
    app.initialize_snapshot_projection();
    let store = app.store.clone().unwrap();
    let before = app.snapshot_watched_task_rows();
    assert_eq!(before.len(), 1);
    assert_eq!(app.project_task_counts(&project), (1, 1));

    let id = task["id"].as_str().unwrap();
    let (event_id, record): (String, String) = {
        let writer = store.writer_for_test();
        let event = writer
            .query_row(
                "SELECT id, record FROM tracker_events WHERE task_id = ?1 ORDER BY id LIMIT 1",
                [id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .unwrap();
        writer
            .execute(
                "UPDATE tracker_events SET record = '{}' WHERE id = ?1",
                [&event.0],
            )
            .unwrap();
        writer
            .execute(
                "UPDATE tracker_tasks SET status = 'done', record = json_set(record, '$.status', 'done') WHERE id = ?1",
                [id],
            )
            .unwrap();
        event
    };

    app.install_project_task_refresh(app.capture_project_task_refresh().load());
    app.publish_snapshot_projection();
    assert_eq!(app.snapshot_watched_task_rows(), before);
    assert_eq!(app.project_task_counts(&project), (1, 1));

    store
        .writer_for_test()
        .execute(
            "UPDATE tracker_events SET record = ?1 WHERE id = ?2",
            [record, event_id],
        )
        .unwrap();
    app.install_project_task_refresh(app.capture_project_task_refresh().load());
    app.publish_snapshot_projection();
    let after = app.snapshot_watched_task_rows();
    assert_eq!(after[0]["status"], "done");
    assert_eq!(app.project_task_counts(&project), (0, 1));
    let view = app.read_view.load();
    let projects = view.get("project.list", "").unwrap();
    assert_eq!(projects["projects"][0]["open_tasks"], 0);
    let board = view.get("board.list", "").unwrap();
    assert!(board["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["task_id"] == id && row["status"] == "done"));
}

fn published_watched_task(app: &AppState, task: &Value) -> Value {
    app.read_view.load().get("board.list", "").unwrap()["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["task_id"] == task["id"])
        .expect("task is in the published inbox")
        .clone()
}

#[test]
fn delayed_maintenance_preserves_delivery_service_reblock() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let blocker = filed(&mut app, &project, "Prerequisite");
    let created = review_call(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"Waiting task","waiting_on":[blocker["id"]]}),
    );
    let task = &created["task"];
    let assignment = review_call(
        &mut app,
        "tasks.assign",
        json!({"task_id":task["id"],"assignee":{"kind":"project_agent"}}),
    );
    assert_eq!(
        assignment["task"]["deferred_assignment"]["state"],
        "waiting"
    );

    review_call(
        &mut app,
        "tasks.update",
        json!({"task_id":blocker["id"],"status":"done"}),
    );
    let store = app.store.clone().unwrap();
    while store.reconcile_waiting_on(100).unwrap().pending {}
    review_call(
        &mut app,
        "tasks.update",
        json!({"task_id":blocker["id"],"status":"ready"}),
    );
    app.initialize_snapshot_projection();
    assert_eq!(
        published_watched_task(&app, task)["deferred_assignment"]["state"],
        "queued"
    );
    let delayed = app.capture_project_task_refresh().load();

    assert!(app.prepare_task_delivery().unwrap().is_none());
    let intent = store
        .current_delivery_intent(task["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(intent.state, "waiting");
    app.install_project_task_refresh(delayed);
    app.publish_snapshot_projection();
    assert_eq!(
        published_watched_task(&app, task)["deferred_assignment"]["state"],
        "waiting"
    );
}

#[test]
fn parent_rename_publishes_child_digest_even_when_maintenance_is_superseded() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let parent = filed(&mut app, &project, "Old parent title");
    let created = review_call(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"Watched child","parent_task_id":parent["id"]}),
    );
    let child = &created["task"];
    let unrelated = filed(&mut app, &project, "Unrelated task");
    app.initialize_snapshot_projection();
    let before = published_watched_task(&app, child);
    assert_eq!(before["parent"]["title"], "Old parent title");

    review_call(
        &mut app,
        "tasks.update",
        json!({"task_id":parent["id"],"title":"New parent title"}),
    );
    let delayed = app.capture_project_task_refresh().load();
    review_call(
        &mut app,
        "tasks.update",
        json!({"task_id":unrelated["id"],"title":"Unrelated edit"}),
    );
    app.install_project_task_refresh(delayed);
    app.publish_snapshot_projection();

    let mut expected = before;
    expected["parent"]["title"] = json!("New parent title");
    assert_eq!(published_watched_task(&app, child), expected);
}

#[test]
fn delayed_maintenance_rejects_a_previous_project_registration() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, _) = tracked(home.path());
    app.initialize_snapshot_projection();
    let source = tempfile::tempdir().unwrap();
    let project = added_project(&mut app, source.path());
    let key = app.tracker_project_path(&project).unwrap();
    let task = crate::tracker::Task::drafted(
        &key,
        "Task retained from a previous registration",
        crate::tracker::Actor::User,
        &crate::store::now_rfc3339(),
    );
    app.tracker_store()
        .unwrap()
        .create_tracker_task(task, &[])
        .unwrap();
    let config = app.config_value(&app.projects_dir, app.default_harness, app.isolation);
    let registration = config["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == project)
        .unwrap();
    let delayed = app.capture_project_task_refresh().load();

    assert_eq!(app.project_task_counts(&project), (0, 0));
    app.projects.remove(&project);
    app.tracker_store()
        .unwrap()
        .delete_tracker_tasks_of_project(&key, |_| Ok(()))
        .unwrap();
    assert_eq!(
        app.restore_configured_project(registration),
        Some(project.clone())
    );
    assert_eq!(app.tracker_project_path(&project).unwrap(), key);
    assert_eq!(app.project_task_counts(&project), (0, 0));
    app.install_project_task_refresh(delayed);
    app.publish_snapshot_projection();

    assert_eq!(app.project_task_counts(&project), (0, 0));
    assert!(app.snapshot_watched_task_rows().is_empty());
}

#[test]
fn maintenance_hides_cached_rows_after_a_store_key_change() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let old_task = filed(&mut app, &project, "Task under the old key");
    app.initialize_snapshot_projection();
    let delayed = app.capture_project_task_refresh().load();

    let mut config = app.config_value(&app.projects_dir, app.default_harness, app.isolation);
    config["projects"][0]["project_key"] = json!("replacement-key");
    assert_eq!(
        app.restore_configured_project(&config["projects"][0]),
        Some(project.clone())
    );
    assert_eq!(
        app.tracker_project_path(&project).unwrap(),
        "replacement-key"
    );
    let view = app.read_view.load();
    let board = view.get("board.list", "").unwrap();
    assert!(board["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["task_id"] != old_task["id"]));
    assert_eq!(app.project_task_counts(&project), (0, 0));

    app.install_project_task_refresh(delayed);
    app.publish_snapshot_projection();

    assert!(app.snapshot_watched_task_rows().is_empty());
    assert_eq!(app.project_task_counts(&project), (0, 0));
}

#[test]
fn maintenance_loads_review_observations_before_rendering_watched_rows() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    workspace(&mut app, &project, "review observation");
    filed(&mut app, &project, "Watched during maintenance");
    app.initialize_snapshot_projection();
    let inputs = app.capture_maintenance_inputs();
    let (_, work) = crate::app::snapshot_projection::work_counts::measure(|| inputs.load());
    assert_eq!(work.watched_at_review_load, Some(0));
    assert_eq!(work.watched_tasks, 1);
}

#[test]
fn maintenance_reuses_unchanged_watched_rows_and_preserves_old_readers() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let task = filed(&mut app, &project, "Keep this payload");
    app.initialize_snapshot_projection();
    let before = app.snapshot_watched_task_shared_rows();
    assert_eq!(before.len(), 1);
    let refresh = app.capture_project_task_refresh();
    let (loaded, preparation) =
        crate::app::snapshot_projection::work_counts::measure(|| refresh.load());
    let (_, install) = crate::app::snapshot_projection::work_counts::measure(|| {
        app.install_project_task_refresh(loaded)
    });
    assert_eq!(install.watched_tasks, 0, "{install:?}");
    assert_eq!(preparation.watched_tasks, 1, "{preparation:?}");
    let refreshed = app.snapshot_watched_task_shared_rows();
    assert!(Arc::ptr_eq(&before[0], &refreshed[0]));
    let id = task["id"].as_str().unwrap();
    app.install_snapshot_task_delivery(&project, id, json!({"state":"waiting"}));
    let changed = app.snapshot_watched_task_shared_rows();
    assert!(!Arc::ptr_eq(&before[0], &changed[0]));
    assert_ne!(before[0]["deferred_assignment"]["state"], "waiting");
    assert_eq!(changed[0]["deferred_assignment"]["state"], "waiting");
}

mod metadata;

fn publish_maintenance_tick(app: &mut AppState) {
    let results = app.capture_maintenance_inputs().load();
    let captured = app.install_maintenance_results(results).unwrap();
    app.publish_prepared_snapshot_projection(captured.assemble());
}

#[test]
fn maintenance_probe_cannot_undo_a_successful_checkout() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let id = workspace(&mut app, &project, "switch");
    app.initialize_snapshot_projection();
    let d = app.workspaces.get(&id).unwrap().directories[0].clone();
    let original = d.branch.unwrap();
    crate::git_fixture::git_in(&d.path, &["checkout", "-b", "other"]);
    let results = app.capture_maintenance_inputs().load();
    let reply = app.handle(req(
        "git.checkout_ref",
        json!({
            "workspace_id": id,
            "source_id": d.source_id,
            "full_ref": format!("refs/heads/{original}"),
        }),
    ));
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(
        crate::worktree::checked_out_branch(&d.path).unwrap(),
        original
    );
    assert_eq!(
        app.workspaces.get(&id).unwrap().directories[0]
            .branch
            .as_deref(),
        Some(original.as_str())
    );
    let captured = app.install_maintenance_results(results).unwrap();
    app.publish_prepared_snapshot_projection(captured.assemble());
    let view = app.read_view.load();
    let row = view.get("workspace.get", &id).unwrap();
    assert_eq!(row["directories"][0]["branch"], original);
    assert_eq!(
        app.workspaces.get(&id).unwrap().directories[0]
            .branch
            .as_deref(),
        Some(original.as_str())
    );
}

#[test]
fn maintenance_reports_repaired_scratch_as_finishable() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let (owner, _) = project_agent(&mut app, &project);
    app.initialize_snapshot_projection();
    let path = app.runs[&owner].worktree.path.clone();
    std::fs::remove_dir_all(&path).unwrap();
    publish_maintenance_tick(&mut app);
    assert!(path.is_dir());
    let board = app.read_view.load().get_owned("board.list", "").unwrap();
    let row = board["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["run_id"] == owner)
        .unwrap();
    assert_eq!(row["can_finish"], true);
}

// A current-thread runtime queues real off-lock jobs without draining them
// inline inside the installation being measured.
fn install_and_measure(shared: &Arc<AppMutex>) -> (u64, u64) {
    let clock = shared.lock().unwrap().frame_clock.clone();
    let inputs = shared.lock().unwrap().capture_maintenance_inputs();
    let results = inputs.load();
    let samples = clock.capture_phases();
    let captured = {
        let timer = clock.frame("other");
        let mut locked = timer.lock(shared);
        locked.install_maintenance_results(results).unwrap()
    };
    let phases = samples.snapshot();
    let held = &phases["other"];
    assert_eq!(held["entered.lock"]["count"], 1);
    let count = |phase: &str| held[phase]["count"].as_u64().unwrap_or(0);
    let delta = captured.assemble();
    shared
        .lock()
        .unwrap()
        .publish_prepared_snapshot_projection(delta);
    (
        count("publication.incremental.board_json"),
        count("publication.incremental.list_json"),
    )
}

#[tokio::test]
async fn maintenance_observes_new_checkout_without_guarded_assembly() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, app, project) = tracked(home.path());
    let repo = app.projects.get(&project).unwrap().repo_path.clone();
    let shared = app.shared();
    let key = crate::attention::branch_row_key(&project, "external");
    crate::app::tests::filesystem::add_external_worktree(&repo, home.path(), "extra", "external");
    {
        let mut app = shared.lock().unwrap();
        app.scan_external_worktrees_now(&project).unwrap();
        assert!(app.board.attention().attention(&key).is_none());
    }
    let assemblies = install_and_measure(&shared);
    let app = shared.lock().unwrap();
    assert!(app.board.attention().attention(&key).is_some());
    assert_eq!(assemblies, (0, 0));
}

#[tokio::test]
async fn maintenance_revives_watched_tasks_without_guarded_board_assembly() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let task = filed(&mut app, &project, "One watched task");
    let p = app.projects.get(&project).unwrap();
    let entry = json!({
        "id": project, "path": p.repo_path, "project_key": p.project_key,
        "environment_id": p.environment_id,
    });
    app.projects.remove(&project);
    let shared = app.shared();
    shared.lock().unwrap().projects.park(entry);
    let assemblies = install_and_measure(&shared);
    let mut app = shared.lock().unwrap();
    assert!(app.projects.get(&project).is_some());
    let first = app.snapshot_watched_task_rows().len();
    let counts = app.project_task_counts(&project);
    assert_eq!((assemblies, first, counts), ((0, 0), 1, (1, 1)));
    assert_eq!(published_watched_task(&app, &task)["task_id"], task["id"]);
    let view = app.read_view.load();
    let projects = view.get("project.list", "").unwrap();
    assert_eq!(projects["projects"][0]["open_tasks"], 1);
    publish_maintenance_tick(&mut app);
    assert_eq!(app.snapshot_watched_task_rows().len(), 1);
}

#[test]
fn maintenance_cannot_rewind_a_restored_rift_branch() {
    use crate::git_fixture::git_in;
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    app.initialize_snapshot_projection();
    let repo = app.projects.get(&project).unwrap().repo_path.clone();
    let git = git2::Repository::open(&repo).unwrap();
    let old = git.head().unwrap().target().unwrap();
    git_in(&repo, &["checkout", "-b", "build/test"]);
    git_in(&repo, &["commit", "--allow-empty", "-m", "original tip"]);
    let tip = git.head().unwrap().target().unwrap();
    git_in(&repo, &["checkout", "main"]);
    let path = home.path().join("checkout");
    let mut run = crate::orchestrator::ActiveRun::workspace_conversation(
        crate::run::RunId::new("case"),
        "case".into(),
        path.clone(),
        Default::default(),
    );
    run.worktree.recorded_branch = "build/test".into();
    run.worktree.base_branch = "main".into();
    let mut stage = crate::run::StageProgress::dispatched("stage");
    stage.state = crate::run::StageProgressState::Completed;
    stage.completion_sha = Some(tip.to_string());
    run.stages.push(stage);
    app.projects.bind_entity("case".into(), project.clone());
    app.runs.insert("case".into(), run);
    let stale = app.capture_board_refresh().load();
    git_in(
        &repo,
        &[
            "clone",
            "--no-local",
            repo.to_str().unwrap(),
            path.to_str().unwrap(),
        ],
    );
    git_in(&path, &["checkout", "-b", "build/test", &old.to_string()]);
    crate::isolation::write_rift_marker(&path, &repo).unwrap();
    let local = || git.refname_to_id("refs/heads/build/test").unwrap();
    assert_eq!(local(), tip);
    app.install_board_refresh(stale);
    assert_eq!(local(), tip);
}
