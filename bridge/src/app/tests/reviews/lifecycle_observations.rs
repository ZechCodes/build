//! Every lifecycle producer loads SQL before acquiring its publication lock.
use super::*;
use crate::app::runtime::deferred::DeferredJob;
use crate::app::snapshot_projection::WorkspaceReviewReader;
use crate::app::AppMutex;
use crate::reviews::sync::reconcile::SyncResult;
use futures_util::FutureExt;

fn fixture() -> (tempfile::TempDir, tempfile::TempDir, Arc<AppMutex>, Value) {
    let home = tempfile::tempdir().unwrap();
    let (repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "lifecycle observations");
    let opened = wire_actions::open(&mut app, &workspace);
    let shared = app.shared();
    (home, repository, shared, opened)
}

fn params(method: &str, opened: &Value) -> Value {
    let binding = &opened["review"]["bindings"][0];
    let mut value = json!({"task_id":opened["review"]["task_id"],"expected_version":opened["review"]["version"]});
    match method {
        "tasks.review.snapshot" => value["workspace_id"] = opened["review"]["workspace_id"].clone(),
        "tasks.review.close" => value["description"] = json!("Closed after review"),
        "tasks.review.push" => {
            value["sources"] = json!([{"directory_id":binding["directory_id"],"expected_head":binding["last_received_head"],"expected_received_head":binding["last_received_head"]}])
        }
        "tasks.review.update" => {
            value["bases"] = json!([{"directory_id":binding["directory_id"],"branch":"main"}])
        }
        "tasks.review.merge" => return wire_actions::merge_params(opened),
        _ => (),
    }
    value
}

fn defer(shared: &Arc<AppMutex>, method: &str, params: &Value) -> Option<DeferredJob> {
    let (answer, job) = shared.lock().unwrap().dispatch_deferring(method, params);
    answer.unwrap();
    job
}

#[test]
fn terminal_review_refuses_deferred_attachment_without_refreshing_retention() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "deferred attachment");
    let working = app.workspaces.get(&workspace).unwrap().directories[0]
        .path
        .clone();
    std::fs::write(working.join("README.md"), "Review this change\n").unwrap();
    git_in(&working, &["add", "README.md"]);
    git_in(&working, &["commit", "-m", "Add review fixture"]);
    let opened = wire_actions::open(&mut app, &workspace);
    let task = opened["task"]["id"].as_str().unwrap();
    let root = app.local_attachments_dir();
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("review-note.txt");
    std::fs::write(&path, "attachment").unwrap();
    std::fs::File::open(&path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(100))
        .unwrap();
    let modified = path.metadata().unwrap().modified().unwrap();
    let snapshot = &opened["review"]["snapshots"][0];
    let directory = &snapshot["directories"][0];
    let comment = json!({"task_id":task,"body":"Comment with a commit anchor",
        "attachments":[{"path":path}],
        "anchor":{"snapshot_id":snapshot["id"],"directory_id":directory["id"],
            "path":"README.md","line":1,"side":"new","commit":directory["head"]}});
    let shared = app.shared();
    let job = defer(&shared, "tasks.comment", &comment).expect("the commit is validated off lock");
    let done = job.run();
    let mut app = shared.lock().unwrap();
    review_call(
        &mut app,
        "tasks.review.close",
        params("tasks.review.close", &opened),
    );
    let store = app.store.as_ref().unwrap().clone();
    let timeline = store.load_tracker_timeline(task).unwrap();
    let refusal = app
        .apply_deferred("tasks.comment", &comment, done)
        .unwrap_err();
    assert_eq!(
        crate::api::ApiError::classify(refusal).code(),
        "task_terminal"
    );
    assert_eq!(store.load_tracker_timeline(task).unwrap(), timeline);
    assert_eq!(path.metadata().unwrap().modified().unwrap(), modified);
}

#[cfg(unix)]
#[test]
fn anchored_review_comment_releases_app_state_while_committing() {
    use crate::app::mcp::{handle_authenticated_mcp_frame, ControlPlane, Turn};
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    use rusqlite::functions::FunctionFlags;

    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "anchored review comment");
    let working = app.workspaces.get(&workspace).unwrap().directories[0]
        .path
        .clone();
    std::fs::write(working.join("README.md"), "Review this change\n").unwrap();
    git_in(&working, &["add", "README.md"]);
    git_in(&working, &["commit", "-m", "Add review fixture"]);
    let opened = wire_actions::open(&mut app, &workspace);
    let (_, reviewer) = project_agent(&mut app, &project);
    let token = "anchored-review-settlement-test";
    app.test_install_mcp_token(reviewer.clone(), token.into());
    let snapshot = &opened["review"]["snapshots"][0];
    let directory = &snapshot["directories"][0];
    let task = opened["task"]["id"].as_str().unwrap();
    let anchor = json!({"snapshot_id":snapshot["id"],"directory_id":directory["id"],
            "path":"README.md","line":1,"side":"new","commit":directory["head"]});
    let frame = json!({
        "task_id": reviewer,
        "session_token": token,
        "request": crate::mcp::BridgeAction::TrackerReviewCommentTask {
            task_id: task.into(),
            body: "Read line one".into(),
            attachments: Vec::new(),
            refs: Vec::new(),
            track: Some(false),
            alert: None,
            anchor: Some(serde_json::from_value(anchor.clone()).unwrap()),
            reply_to: None,
            opinion: None,
        },
    });
    let clock = app.frame_clock.clone();
    let plane = ControlPlane::new(&app);
    let shared = app.shared();
    let store = shared.store().unwrap();
    let (at_insert, inserting) = OffLockGate::new();
    {
        let connection = store.writer_for_test();
        connection
            .create_scalar_function("pause_comment", 0, FunctionFlags::SQLITE_UTF8, move |_| {
                at_insert.arrive();
                Ok(0)
            })
            .unwrap();
        connection
            .execute_batch(
                "CREATE TEMP TRIGGER pause_before_comment_commit
             AFTER INSERT ON tracker_comments BEGIN SELECT pause_comment(); END;",
            )
            .unwrap();
    }
    let (state_available, answer) = std::thread::scope(|threads| {
        let inserting = inserting;
        let settle = threads.spawn(|| {
            let timer = clock.frame("mcp.control.review");
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let mut turn = Turn::take(&plane, &timer).await;
                    handle_authenticated_mcp_frame(&shared, &frame, &timer, &mut turn)
                        .await
                        .expect("the reviewer is authenticated")
                })
        });
        inserting.wait_for_arrival();
        let discovery = ScopeSet::builder()
            .shared(&OwnerChain::default(), ScopeLevel::Device)
            .build();
        let state_available = shared
            .try_scoped("review.comment.writer.test", discovery)
            .is_ok();
        inserting.release();
        (state_available, settle.join().unwrap())
    });
    assert!(
        state_available,
        "the comment held AppState through its commit"
    );
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["result"]["comment"]["body"], "Read line one");
    assert_eq!(answer["result"]["comment"]["anchor"], anchor);
    assert!(!store
        .load_tracker_task(task)
        .unwrap()
        .unwrap()
        .trackers
        .contains(&reviewer));
}

fn gates(shared: &Arc<AppMutex>) -> (OffLockGateHandle, OffLockGateHandle) {
    let (before, waiting) = OffLockGate::new();
    let (after, loaded) = OffLockGate::new();
    let mut app = shared.lock().unwrap();
    app.off_lock_review_observation_gate = Some(before);
    app.off_lock_review_observation_loaded = Some(after);
    (waiting, loaded)
}

fn finish_while_held(
    shared: &Arc<AppMutex>,
    waiting: OffLockGateHandle,
    loaded: OffLockGateHandle,
) {
    waiting.wait_for_arrival();
    let held = shared.try_lock();
    if held.is_err() {
        waiting.release();
        loaded.wait_for_arrival();
        loaded.release();
        panic!("observation SQL began while its producer held the app mutex");
    }
    let store = held.as_ref().unwrap().store.clone().unwrap();
    let writer = store.writer_for_test();
    waiting.release();
    drop(writer);
    loaded.wait_for_arrival();
    loaded.release();
    drop(held);
}

fn deferred_observation(method: &str) {
    let (_home, _repository, shared, mut opened) = fixture();
    if method == "tasks.review.reopen" {
        let closed = params("tasks.review.close", &opened);
        let mut app = shared.lock().unwrap();
        let closed = review_call(&mut app, "tasks.review.close", closed);
        opened["review"] = closed["review"].clone();
    }
    let request = params(method, &opened);
    if method == "tasks.review.merge" {
        shared.lock().unwrap().self_handle = None;
    }
    let (waiting, loaded) = gates(&shared);
    let state = shared.clone();
    let request_copy = request.clone();
    let method = method.to_owned();
    let worker = std::thread::spawn(move || {
        let job = defer(&state, &method, &request_copy);
        if let Some(job) = job {
            let done = job.run();
            state
                .lock()
                .unwrap()
                .apply_deferred(&method, &request_copy, done)
                .unwrap()
        } else {
            Value::Null
        }
    });
    finish_while_held(&shared, waiting, loaded);
    let answer = worker.join().unwrap();
    let app = shared.lock().unwrap();
    let workspace = opened["review"]["workspace_id"].as_str().unwrap();
    let view = app.read_view.load();
    assert_eq!(
        view.get("workspace.get", workspace).unwrap()["active_review"]["version"],
        answer["review"]["version"]
    );
}

#[test]
fn refresh_observation_sql_finishes_while_app_mutex_is_held() {
    deferred_observation("tasks.review.refresh");
}
#[test]
fn reopen_observation_sql_finishes_while_app_mutex_is_held() {
    deferred_observation("tasks.review.reopen");
}
#[test]
fn pr_snapshot_observation_sql_finishes_while_app_mutex_is_held() {
    deferred_observation("tasks.review.snapshot");
}
#[test]
fn close_observation_sql_finishes_while_app_mutex_is_held() {
    deferred_observation("tasks.review.close");
}
#[test]
fn push_observation_sql_finishes_while_app_mutex_is_held() {
    deferred_observation("tasks.review.push");
}
#[test]
fn update_observation_sql_finishes_while_app_mutex_is_held() {
    deferred_observation("tasks.review.update");
}
#[test]
fn merge_final_observation_sql_finishes_while_app_mutex_is_held() {
    deferred_observation("tasks.review.merge");
}

#[test]
fn merge_progress_observation_sql_finishes_while_app_mutex_is_held() {
    let (_home, _repository, shared, opened) = fixture();
    let request = params("tasks.review.merge", &opened);
    let (waiting, loaded) = gates(&shared);
    let job = defer(&shared, "tasks.review.merge", &request).unwrap();
    let worker = std::thread::spawn(move || job.run());
    finish_while_held(&shared, waiting, loaded);
    shared.lock().unwrap().off_lock_review_observation_gate = None;
    shared.lock().unwrap().off_lock_review_observation_loaded = None;
    let done = worker.join().unwrap();
    shared
        .lock()
        .unwrap()
        .apply_deferred("tasks.review.merge", &request, done)
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn background_observation_sql_finishes_while_app_mutex_is_held() {
    let (_home, _repository, shared, opened) = fixture();
    let working = std::path::Path::new(
        opened["review"]["bindings"][0]["working_repository"]
            .as_str()
            .unwrap(),
    );
    std::fs::write(working.join("sync-change.txt"), "new revision\n").unwrap();
    git_in(working, &["add", "sync-change.txt"]);
    git_in(working, &["commit", "-m", "background observation"]);
    git_in(working, &["push"]);
    let (waiting, loaded) = gates(&shared);
    let service = AppState::spawn_review_sync(shared.clone()).await.unwrap();
    finish_while_held(&shared, waiting, loaded);
    shared.lock().unwrap().off_lock_review_observation_gate = None;
    shared.lock().unwrap().off_lock_review_observation_loaded = None;
    drop(service);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delayed_background_review_observations_leave_the_newer_close_or_refresh_published() {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    for (method, level) in [
        ("tasks.review.close", ScopeLevel::Task),
        ("tasks.review.refresh", ScopeLevel::Workspace),
    ] {
        let (_home, _repository, shared, opened) = fixture();
        let task = opened["task"]["id"].as_str().unwrap();
        let workspace = opened["review"]["workspace_id"].as_str().unwrap();
        let working = std::path::Path::new(
            opened["review"]["bindings"][0]["working_repository"]
                .as_str()
                .unwrap(),
        );
        let (project, store) = {
            let mut app = shared.lock().unwrap();
            review_call(&mut app, "tasks.watch", json!({"task_id":task}));
            (
                app.workspaces.get(workspace).unwrap().project_id.clone(),
                app.store.clone().unwrap(),
            )
        };
        let push = |name: &str| {
            std::fs::write(working.join(name), "review content").unwrap();
            git_in(working, &["add", name]);
            git_in(working, &["commit", "-m", name]);
            git_in(working, &["push"]);
        };
        push("background.txt");
        let (before, loaded) = gates(&shared);
        let mut service = AppState::spawn_review_sync(shared.clone()).await.unwrap();
        before.wait_for_arrival();
        before.release();
        loaded.wait_for_arrival();
        {
            let mut app = shared.lock().unwrap();
            app.off_lock_review_observation_gate = None;
            app.off_lock_review_observation_loaded = None;
        }
        let committed = store.load_review(task).unwrap().unwrap();
        assert_eq!(committed.version, 2);
        if method == "tasks.review.refresh" {
            push("explicit.txt");
        }
        let mut request = json!({"task_id":task, "expected_version":2});
        if method == "tasks.review.close" {
            request["description"] = json!("Close the PR");
        }
        let newer = defer(&shared, method, &request)
            .expect("the newer review job runs off lock")
            .run();
        let finish = |done| {
            shared
                .lock()
                .unwrap()
                .apply_deferred(method, &request, done)
                .unwrap();
        };
        let pending_refresh = if level == ScopeLevel::Workspace {
            // Refresh has committed, with its publication still outstanding.
            Some(newer)
        } else {
            finish(newer);
            None
        };
        let owner = OwnerChain {
            task: Some(task.to_owned()),
            workspaces: (level == ScopeLevel::Workspace)
                .then(|| workspace.to_owned())
                .into_iter()
                .collect(),
            ..OwnerChain::project(project)
        };
        let hold = shared
            .scopes()
            .reserve(
                "test.review_owner",
                ScopeSet::builder().exclusive(&owner, level).build(),
                None,
            )
            .unwrap();
        let versions = || {
            let root = shared.read_view().load();
            let board = root.get("board.list", "").unwrap();
            let watched = board["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["task_id"] == task)
                .expect("the review task is watched");
            let workspace = root.get("workspace.get", workspace).unwrap();
            (
                watched["review_summary"]["version"].clone(),
                workspace["active_review"]["version"].clone(),
            )
        };
        let accepted = versions();
        let turn = service.wait_for_completed_turn();
        tokio::pin!(turn);
        assert!(futures_util::poll!(turn.as_mut()).is_pending());
        loaded.release();
        shared.scopes().wait_for_queue_len(1);
        drop(hold);
        tokio::time::timeout(Duration::from_secs(10), turn)
            .await
            .unwrap();
        assert_eq!(versions(), accepted, "stale publication after {method}");
        if let Some(done) = pending_refresh {
            finish(done);
        }
        assert_eq!(versions(), (json!(3), json!(3)));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_close_publishes_the_revision_saved_while_it_was_pending() {
    assert_failed_lifecycle_publishes_saved_revision("tasks.review.close").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_refresh_publishes_the_revision_saved_while_it_was_pending() {
    assert_failed_lifecycle_publishes_saved_revision("tasks.review.refresh").await;
}

#[test]
fn pending_merge_keeps_maintenance_from_publishing_half_the_result() {
    let probe = BackgroundPublication::new();
    let method = "tasks.review.merge";
    let request = params(method, &probe.opened);
    let job = defer(&probe.state, method, &request).unwrap();
    let (gate, workspace_read) = OffLockGate::new();
    let maintenance = {
        let mut app = probe.state.lock().unwrap();
        app.off_lock_review_observation_gate = Some(gate);
        let inputs = app.capture_maintenance_inputs();
        app.off_lock_review_observation_gate = None;
        std::thread::spawn(move || inputs.load())
    };
    workspace_read.wait_for_arrival();
    // Maintenance has read the old task. Let the merge commit before its
    // workspace SQL read, then publish maintenance before settling the merge.
    let done = job.run();
    drop(workspace_read);
    let results = maintenance.join().unwrap();
    let projection = probe
        .state
        .lock()
        .unwrap()
        .install_maintenance_results(results)
        .unwrap();
    let candidate = projection.assemble();
    probe
        .state
        .lock()
        .unwrap()
        .publish_prepared_snapshot_projection(candidate);
    let pending = published_statuses(&probe.state.lock().unwrap(), &probe.opened);
    let mut app = probe.state.lock().unwrap();
    let task = json!({"task_id":probe.opened["task"]["id"]});
    review_call(&mut app, "tasks.unwatch", task.clone());
    review_call(&mut app, "tasks.watch", task);
    let title = "Title edited while merge settles";
    review_call(
        &mut app,
        "tasks.update",
        json!({"task_id":probe.opened["task"]["id"], "title":title}),
    );
    let rewatched = published_statuses(&app, &probe.opened);
    probe.bus.flush();
    app.apply_deferred(method, &request, done).unwrap();
    assert_eq!(pending, (json!("open"), json!("open")));
    assert_eq!(
        rewatched,
        (json!("open"), json!("open")),
        "watching a task cannot expose the unsettled review revision"
    );
    assert_eq!(
        published_statuses(&app, &probe.opened),
        (json!("merged"), json!("merged"))
    );
    let view = app.read_view.load();
    let board = view.get("board.list", "").unwrap();
    let watched = board["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["task_id"] == probe.opened["task"]["id"])
        .unwrap();
    assert_eq!(
        watched["title"], title,
        "settlement preserves a newer task edit"
    );
    probe.assert_notices();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_merge_publishes_the_revision_saved_while_it_was_pending() {
    let probe = BackgroundPublication::new();
    let method = "tasks.review.merge";
    let request = params(method, &probe.opened);
    let job = defer(&probe.state, method, &request).unwrap();
    let (mut service, loaded) = probe.park_sync().await;
    finish_background_turn(&mut service, loaded).await;
    let pending = probe.versions();
    probe.bus.flush();
    let done = job.run();
    let error = probe
        .state
        .lock()
        .unwrap()
        .apply_deferred(method, &request, done)
        .expect_err("the saved revision superseded the pending merge");
    assert!(error.contains("stale"), "{error}");
    assert_eq!(pending, (json!(1), json!(1)));
    assert_eq!(probe.versions(), (json!(2), json!(2)));
    probe.assert_notices();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn merge_retries_publication_after_its_task_observation_is_repaired() {
    let probe = BackgroundPublication::new();
    let task = probe.opened["task"]["id"].as_str().unwrap();
    let method = "tasks.review.merge";
    let request = params(method, &probe.opened);
    let job = defer(&probe.state, method, &request).unwrap();
    let mut queued = probe.capture_retry_requests();
    let store = probe.state.lock().unwrap().store.clone().unwrap();
    let (event_id, event): (String, String) = {
        let writer = store.writer_for_test();
        let saved = writer
            .query_row(
                "SELECT id, record FROM tracker_events WHERE task_id = ?1 ORDER BY id LIMIT 1",
                [task],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .unwrap();
        writer
            .execute(
                "UPDATE tracker_events SET record = '{}' WHERE id = ?1",
                [&saved.0],
            )
            .unwrap();
        saved
    };
    let done = job.run();
    {
        let mut app = probe.state.lock().unwrap();
        app.apply_deferred(method, &request, done).unwrap();
        assert_eq!(
            published_statuses(&app, &probe.opened),
            (json!("open"), json!("open"))
        );
    }
    let receipt = queued.try_recv().expect("merge queues the durable result");
    assert_eq!(receipt.task_id, task);
    probe.bus.flush();
    store
        .writer_for_test()
        .execute(
            "UPDATE tracker_events SET record = ?1 WHERE id = ?2",
            [event, event_id],
        )
        .unwrap();
    let mut service = AppState::spawn_review_sync(probe.state.clone())
        .await
        .unwrap();
    probe
        .state
        .lock()
        .unwrap()
        .request_review_publication_retry(receipt);
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            service.wait_for_completed_turn().await;
            if published_statuses(&probe.state.lock().unwrap(), &probe.opened)
                == (json!("merged"), json!("merged"))
            {
                break;
            }
        }
    })
    .await
    .expect("the retry publishes both views after repair");
    probe.assert_notices();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn merge_panic_retries_the_saved_review_publication() {
    let probe = BackgroundPublication::new();
    let mut requests = probe.capture_retry_requests();
    let method = "tasks.review.merge";
    let request = params(method, &probe.opened);
    let job = defer(&probe.state, method, &request).unwrap();
    let hold = probe.hold_publication();
    let before = probe.versions();
    let task = probe.opened["task"]["id"].as_str().unwrap().to_owned();
    let store = probe.state.lock().unwrap().store.clone().unwrap();
    WorkspaceReviewReader::before_next_load_for_test(move || {
        let saved = store.load_review(&task).unwrap().unwrap();
        assert_eq!(
            saved.pull_request.unwrap().status,
            crate::reviews::model::PullRequestStatus::Merged
        );
        panic!("injected panic after saving merge");
    });
    let Err(panic) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || job.run()))
    else {
        panic!("the merge must panic after saving");
    };
    assert_eq!(
        panic.downcast_ref::<&str>(),
        Some(&"injected panic after saving merge")
    );
    probe
        .assert_retry_publishes_after_hold(requests.try_recv(), hold, before, "merged")
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_panic_retries_the_saved_review_publication() {
    let method = "tasks.review.close";
    let (probe, request) = BackgroundPublication::changing_action(method);
    let reclaim = probe.state.lock().unwrap().reclaim_nudge.clone();
    assert!(reclaim.notified().now_or_never().is_none());
    assert_lifecycle_panic_retries_publication(&probe, method, &request, "closed").await;
    assert!(
        reclaim.notified().now_or_never().is_some(),
        "closing a review linked to a workspace must still wake reclaim after a panic"
    );
    assert!(reclaim.notified().now_or_never().is_none());
}

#[test]
fn close_only_wakes_workspace_reclaim_once_after_saving() {
    use crate::reviews::model::PullRequestStatus;

    let method = "tasks.review.close";
    let (probe, request) = BackgroundPublication::changing_action(method);
    let task = probe.opened["task"]["id"].as_str().unwrap();
    let (store, reclaim) = {
        let app = probe.state.lock().unwrap();
        (app.store.clone().unwrap(), app.reclaim_nudge.clone())
    };
    // Register both waiters before closing so two wakes cannot coalesce into one permit.
    let first = reclaim.notified();
    let second = reclaim.notified();
    tokio::pin!(first, second);
    assert!(!first.as_mut().enable());
    assert!(!second.as_mut().enable());

    let close = || {
        let done = defer(&probe.state, method, &request).unwrap().run();
        probe
            .state
            .lock()
            .unwrap()
            .apply_deferred(method, &request, done)
    };

    store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER reject_review_close BEFORE UPDATE ON reviews
             BEGIN SELECT RAISE(ABORT, 'injected close write failure'); END;",
        )
        .unwrap();
    let error = close().expect_err("the close write must fail");
    assert!(error.contains("injected close write failure"), "{error}");
    let saved = store.load_review(task).unwrap().unwrap();
    assert_eq!(saved.pull_request.unwrap().status, PullRequestStatus::Open);
    assert!(saved.completion.is_none());
    assert!(first.as_mut().now_or_never().is_none());
    assert!(second.as_mut().now_or_never().is_none());

    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER reject_review_close;")
        .unwrap();
    close().unwrap();
    let saved = store.load_review(task).unwrap().unwrap();
    assert_eq!(
        saved.pull_request.unwrap().status,
        PullRequestStatus::Closed
    );
    assert!(first.now_or_never().is_some());
    assert!(second.now_or_never().is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reopen_panic_retries_the_saved_review_publication() {
    assert_action_panic_retries_publication("tasks.review.reopen").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refresh_panic_retries_the_saved_review_publication() {
    assert_action_panic_retries_publication("tasks.review.refresh").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn base_update_panic_retries_the_saved_review_publication() {
    assert_action_panic_retries_publication("tasks.review.update").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn push_panic_retries_the_saved_review_publication() {
    assert_action_panic_retries_publication("tasks.review.push").await;
}

async fn assert_action_panic_retries_publication(method: &str) {
    let (probe, request) = BackgroundPublication::changing_action(method);
    assert_lifecycle_panic_retries_publication(&probe, method, &request, "open").await;
}

async fn assert_lifecycle_panic_retries_publication(
    probe: &BackgroundPublication,
    method: &str,
    request: &Value,
    status: &str,
) {
    let mut requests = probe.capture_retry_requests();
    let job = defer(&probe.state, method, request).unwrap();
    let hold = probe.hold_publication();
    let before = probe.versions();
    let version = before.0.as_u64().unwrap();
    let task = probe.opened["task"]["id"].as_str().unwrap().to_owned();
    let status_at_save = status.to_owned();
    let store = probe.state.lock().unwrap().store.clone().unwrap();
    WorkspaceReviewReader::before_next_load_for_test(move || {
        let saved = store.load_review(&task).unwrap().unwrap();
        assert!(saved.version > version);
        assert_eq!(json!(saved.pull_request.unwrap().status), status_at_save);
        panic!("injected panic after saving lifecycle action");
    });
    let Err(panic) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || job.run()))
    else {
        panic!("the review action must panic after saving");
    };
    assert_eq!(
        panic.downcast_ref::<&str>(),
        Some(&"injected panic after saving lifecycle action")
    );
    let receipt = requests.try_recv();
    assert!(matches!(
        requests.try_recv(),
        Err(tokio::sync::mpsc::error::TryRecvError::Empty)
    ));
    probe
        .assert_retry_publishes_after_hold(receipt, hold, before, status)
        .await;
}

#[test]
fn successful_review_actions_publish_once_without_scheduling_a_retry() {
    for method in [
        "tasks.review.merge",
        "tasks.review.close",
        "tasks.review.reopen",
        "tasks.review.refresh",
        "tasks.review.update",
        "tasks.review.push",
    ] {
        let (probe, request) = BackgroundPublication::changing_action(method);
        let mut requests = probe.capture_retry_requests();
        let before = probe.versions();
        let done = defer(&probe.state, method, &request).unwrap().run();
        let answer = probe
            .state
            .lock()
            .unwrap()
            .apply_deferred(method, &request, done)
            .unwrap();
        let version = &answer["review"]["version"];
        assert_ne!(&before.0, version, "{method} must save a change");
        assert_eq!(
            probe.versions(),
            (version.clone(), version.clone()),
            "{method}"
        );
        probe.assert_notices();
        assert!(
            matches!(
                requests.try_recv(),
                Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ),
            "{method} queued a retry after notifying successfully"
        );
        probe.assert_no_publication_hold();
    }
}

#[test]
fn dropping_an_unrun_push_or_base_update_releases_publication() {
    for method in ["tasks.review.push", "tasks.review.update"] {
        let (probe, request) = BackgroundPublication::changing_action(method);
        let mut requests = probe.capture_retry_requests();
        let job = defer(&probe.state, method, &request).unwrap();
        let workspace = probe.opened["review"]["workspace_id"].as_str().unwrap();
        assert!(probe
            .state
            .lock()
            .unwrap()
            .workspace_review_publication_pending(workspace));
        drop(job);
        probe.assert_no_publication_hold();
        assert!(matches!(
            requests.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn close_retries_publication_after_workspace_read_failure() {
    assert_lifecycle_retries_workspace_read("tasks.review.close", "closed").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refresh_retries_publication_after_workspace_read_failure() {
    assert_lifecycle_retries_workspace_read("tasks.review.refresh", "open").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reopen_retries_publication_after_workspace_read_failure() {
    assert_lifecycle_retries_workspace_read("tasks.review.reopen", "open").await;
}

async fn assert_lifecycle_retries_workspace_read(method: &str, status: &str) {
    let probe = BackgroundPublication::for_lifecycle(method);
    let mut requests = probe.capture_retry_requests();
    let request = params(method, &probe.opened);
    let job = defer(&probe.state, method, &request).unwrap();
    let hold = probe.hold_publication();
    let before = probe.versions();
    WorkspaceReviewReader::before_next_load_for_test(|| {
        Err("injected workspace review read failure".into())
    });
    let done = job.run();
    probe
        .state
        .lock()
        .unwrap()
        .apply_deferred(method, &request, done)
        .unwrap();
    probe
        .assert_retry_publishes_after_hold(requests.try_recv(), hold, before, status)
        .await;
}

async fn assert_failed_lifecycle_publishes_saved_revision(method: &str) {
    let probe = BackgroundPublication::new();
    let request = params(method, &probe.opened);
    let job = defer(&probe.state, method, &request).unwrap();
    let (mut service, loaded) = probe.park_sync().await;
    finish_background_turn(&mut service, loaded).await;
    assert_eq!(probe.versions(), (json!(1), json!(1)));

    let done = job.run();
    let error = probe
        .state
        .lock()
        .unwrap()
        .apply_deferred(method, &request, done)
        .expect_err("the newly saved revision superseded the pending request");
    assert!(error.contains("stale_version"), "{error}");
    assert_eq!(probe.versions(), (json!(2), json!(2)));
    probe.assert_notices();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review_sync_retries_after_a_pending_publication_is_dropped() {
    let probe = BackgroundPublication::new();
    let workspace = probe.opened["review"]["workspace_id"].as_str().unwrap();
    let pending = {
        let mut app = probe.state.lock().unwrap();
        let project = app.workspaces.get(workspace).unwrap().project_id.clone();
        app.hold_review_publication(&project, workspace)
    };
    let (mut service, loaded) = probe.park_sync().await;
    finish_background_turn(&mut service, loaded).await;
    assert_eq!(probe.versions(), (json!(1), json!(1)));

    drop(pending);
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            service.wait_for_completed_turn().await;
            if probe.versions() == (json!(2), json!(2)) {
                break;
            }
        }
    })
    .await
    .expect("the saved revision is retried after the pending publication drops");
    probe.assert_notices();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn maintenance_publishing_first_still_sends_review_sync_notices() {
    let probe = BackgroundPublication::new();
    let (mut service, loaded) = probe.park_sync().await;
    let inputs = probe.state.lock().unwrap().capture_maintenance_inputs();
    let results = inputs.load();
    let projection = probe
        .state
        .lock()
        .unwrap()
        .install_maintenance_results(results)
        .unwrap();
    let candidate = projection.assemble();
    probe
        .state
        .lock()
        .unwrap()
        .publish_prepared_snapshot_projection(candidate);
    assert_eq!(probe.versions(), (json!(2), json!(2)));
    assert_eq!(probe.bus.flush(), 0, "the sync has yet to notify");
    finish_background_turn(&mut service, loaded).await;
    probe.assert_notices();
}

struct BackgroundPublication {
    _home: tempfile::TempDir,
    _repository: tempfile::TempDir,
    state: Arc<AppMutex>,
    bus: Arc<crate::changes::ChangeBus>,
    _sender: crate::carrier::SessionSender,
    _receiver: tokio::sync::mpsc::UnboundedReceiver<crate::carrier::OutboundEnvelope>,
    opened: Value,
}

impl BackgroundPublication {
    fn changing_action(method: &str) -> (Self, Value) {
        let probe = Self::for_lifecycle(method);
        let binding = &probe.opened["review"]["bindings"][0];
        let mut request = params(method, &probe.opened);
        match method {
            "tasks.review.update" => {
                let source = std::path::Path::new(binding["source_repository"].as_str().unwrap());
                git_in(source, &["branch", "review-target"]);
                request["bases"][0]["branch"] = json!("review-target");
            }
            "tasks.review.push" => {
                let working = std::path::Path::new(binding["working_repository"].as_str().unwrap());
                Self::commit_revision(working);
                let head = git2::Repository::open(working)
                    .unwrap()
                    .head()
                    .unwrap()
                    .target()
                    .unwrap();
                request["sources"][0]["expected_head"] = json!(head.to_string());
            }
            _ => (),
        }
        (probe, request)
    }

    fn for_lifecycle(method: &str) -> Self {
        let mut probe = Self::new();
        match method {
            "tasks.review.reopen" => {
                let closed = review_call(
                    &mut probe.state.lock().unwrap(),
                    "tasks.review.close",
                    params("tasks.review.close", &probe.opened),
                );
                probe.opened["review"] = closed["review"].clone();
            }
            "tasks.review.refresh" => probe.push_revision(),
            _ => (),
        }
        probe
    }

    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let (repository, mut app, project) = tracked(home.path());
        let workspace = workspace(&mut app, &project, "review publication");
        let opened = wire_actions::open(&mut app, &workspace);
        review_call(
            &mut app,
            "tasks.watch",
            json!({"task_id":opened["task"]["id"]}),
        );
        app.initialize_snapshot_projection();
        let bus = crate::changes::ChangeBus::new(Duration::ZERO);
        app.changes = bus.clone();
        let (sender, receiver, _) = crate::carrier::SessionSender::observable("review-publication");
        for (subscription, entity, kind) in [
            ("tasks", project, "tasks"),
            ("workspace", workspace, "state"),
        ] {
            bus.try_subscribe(
                &sender,
                serde_json::from_value(json!({
                    "subscription_id":subscription, "scope":{"kind":"entity","id":entity},
                    "kinds":[kind]
                }))
                .unwrap(),
            )
            .unwrap();
        }
        Self {
            _home: home,
            _repository: repository,
            state: Arc::new(AppMutex::new(app)),
            bus,
            _sender: sender,
            _receiver: receiver,
            opened,
        }
    }

    fn capture_retry_requests(&self) -> tokio::sync::mpsc::UnboundedReceiver<SyncResult> {
        let (sender, requests) = tokio::sync::mpsc::unbounded_channel();
        self.state
            .lock()
            .unwrap()
            .snapshot_observations
            .review_publication_retry
            .attach(sender);
        requests
    }

    fn hold_publication(&self) -> Arc<()> {
        let workspace = self.opened["review"]["workspace_id"].as_str().unwrap();
        let mut app = self.state.lock().unwrap();
        let project = app.workspaces.get(workspace).unwrap().project_id.clone();
        app.hold_review_publication(&project, workspace)
    }

    fn assert_no_publication_hold(&self) {
        let workspace = self.opened["review"]["workspace_id"].as_str().unwrap();
        assert!(!self
            .state
            .lock()
            .unwrap()
            .workspace_review_publication_pending(workspace));
    }

    async fn assert_retry_publishes_after_hold(
        &self,
        receipt: Result<SyncResult, tokio::sync::mpsc::error::TryRecvError>,
        hold: Arc<()>,
        before: (Value, Value),
        status: &str,
    ) {
        let task = self.opened["task"]["id"].as_str().unwrap();
        let store = self.state.lock().unwrap().store.clone().unwrap();
        let saved = store.load_review(task).unwrap().unwrap();
        assert_eq!(json!(saved.pull_request.unwrap().status), status);
        let version = json!(saved.version);
        assert_ne!(
            before,
            (version.clone(), version.clone()),
            "the revision advanced durably"
        );
        assert_eq!(self.versions(), before);
        self.bus.flush();

        let receipt = receipt.expect("the saved review must be queued for publication");
        assert_eq!(receipt.task_id, task);
        let mut service = AppState::spawn_review_sync(self.state.clone())
            .await
            .unwrap();
        self.state
            .lock()
            .unwrap()
            .request_review_publication_retry(receipt);
        // A turn may already be running when the receipt is sent.
        tokio::time::timeout(Duration::from_secs(10), async {
            service.wait_for_completed_turn().await;
            service.wait_for_completed_turn().await;
        })
        .await
        .unwrap();
        assert_eq!(self.versions(), before);
        assert_eq!(
            self.bus.flush(),
            0,
            "the retry cannot notify while the old pair is held"
        );

        drop(hold);
        let expected = (version.clone(), version);
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                service.wait_for_completed_turn().await;
                if self.versions() == expected {
                    break;
                }
            }
        })
        .await
        .expect("the saved review publishes when the hold is released");
        assert_eq!(
            published_statuses(&self.state.lock().unwrap(), &self.opened),
            (json!(status), json!(status))
        );
        self.assert_notices();
    }

    fn push_revision(&self) {
        let working = std::path::Path::new(
            self.opened["review"]["bindings"][0]["working_repository"]
                .as_str()
                .unwrap(),
        );
        Self::commit_revision(working);
        git_in(working, &["push"]);
    }

    fn commit_revision(working: &std::path::Path) {
        std::fs::write(working.join("saved.txt"), "review revision").unwrap();
        git_in(working, &["add", "saved.txt"]);
        git_in(working, &["commit", "-m", "Save a review revision"]);
    }

    async fn park_sync(&self) -> (crate::reviews::sync::ReviewSyncHandle, OffLockGateHandle) {
        self.push_revision();
        let (waiting, loaded) = gates(&self.state);
        let service = AppState::spawn_review_sync(self.state.clone())
            .await
            .unwrap();
        waiting.wait_for_arrival();
        drop(waiting);
        loaded.wait_for_arrival();
        let mut app = self.state.lock().unwrap();
        app.off_lock_review_observation_gate = None;
        app.off_lock_review_observation_loaded = None;
        (service, loaded)
    }

    fn versions(&self) -> (Value, Value) {
        let task = &self.opened["task"]["id"];
        let workspace = self.opened["review"]["workspace_id"].as_str().unwrap();
        let view = self.state.read_view().load();
        let board = view.get("board.list", "").unwrap();
        let watched = board["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["task_id"] == *task)
            .expect("the review task is watched");
        let workspace = view.get("workspace.get", workspace).unwrap();
        (
            watched["review_summary"]["version"].clone(),
            workspace["active_review"]["version"].clone(),
        )
    }

    fn assert_notices(&self) {
        assert_eq!(
            self.bus.flush(),
            2,
            "the task and workspace subscribers must both be notified"
        );
    }
}

async fn finish_background_turn(
    service: &mut crate::reviews::sync::ReviewSyncHandle,
    loaded: OffLockGateHandle,
) {
    let turn = service.wait_for_completed_turn();
    tokio::pin!(turn);
    assert!(futures_util::poll!(turn.as_mut()).is_pending());
    drop(loaded);
    tokio::time::timeout(Duration::from_secs(10), turn)
        .await
        .unwrap();
}

mod delayed_lifecycle_observations_preserve_newer_close_and_replacement {
    use super::assert_delayed_observation_preserves_replacement;

    macro_rules! cases {
        ($($method:ident),+ $(,)?) => {$(
            #[test]
            fn $method() {
                assert_delayed_observation_preserves_replacement(concat!(
                    "tasks.review.",
                    stringify!($method)
                ));
            }
        )+};
    }

    cases!(refresh, snapshot, push, update, close, reopen, merge);
}

fn assert_delayed_observation_preserves_replacement(method: &str) {
    let (_home, _repository, shared, mut opened) = fixture();
    if method == "tasks.review.reopen" {
        let closed = params("tasks.review.close", &opened);
        let mut app = shared.lock().unwrap();
        opened["review"] = review_call(&mut app, "tasks.review.close", closed)["review"].clone();
    }
    let request = params(method, &opened);
    let done = defer(&shared, method, &request)
        .expect("lifecycle observation must be deferred")
        .run();
    let workspace = opened["review"]["workspace_id"].as_str().unwrap();
    let handler = AppState::handler(shared.clone());
    let current = handler.call(
        SessionSender::detached("stale-review"),
        req("tasks.review.get", json!({"task_id":opened["task"]["id"]})),
    );
    assert_eq!(current["ok"], true, "{current}");
    if method != "tasks.review.close" && method != "tasks.review.merge" {
        let close = handler.call(
            SessionSender::detached("stale-review"),
            req(
                "tasks.review.close",
                params("tasks.review.close", &current["result"]),
            ),
        );
        assert_eq!(close["ok"], true, "{close}");
    }
    // A new task starts again at review version one. Only the producer
    // generation, rather than task identity/version order, fences this.
    let replacement = handler.call(SessionSender::detached("stale-review"), req("tasks.review.open", json!({"workspace_id":workspace,"request_id":"new-generation","title":"Replacement review","description":"New publication"})));
    assert_eq!(replacement["ok"], true, "{replacement}");
    let before = shared
        .lock()
        .unwrap()
        .read_view
        .load()
        .get("workspace.get", workspace)
        .unwrap()["active_review"]
        .clone();
    shared
        .lock()
        .unwrap()
        .apply_deferred(method, &request, done)
        .unwrap();
    let after = shared
        .lock()
        .unwrap()
        .read_view
        .load()
        .get("workspace.get", workspace)
        .unwrap()["active_review"]
        .clone();
    assert_eq!(after, before, "delayed {method} overwrote replacement");
}

fn published_statuses(app: &AppState, opened: &Value) -> (Value, Value) {
    let view = app.read_view.load();
    let workspace = opened["review"]["workspace_id"].as_str().unwrap();
    let workspace_status =
        view.get("workspace.get", workspace).unwrap()["active_review"]["status"].clone();
    let task_status = view.get("board.list", "").unwrap()["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["task_id"] == opened["task"]["id"])
        .unwrap()["review_summary"]["status"]
        .clone();
    (workspace_status, task_status)
}

#[test]
fn pending_close_keeps_workspace_and_watched_task_publication_consistent() {
    let (_home, _repository, shared, opened) = fixture();
    let request = params("tasks.review.close", &opened);
    assert_eq!(
        published_statuses(&shared.lock().unwrap(), &opened),
        (json!("open"), json!("open"))
    );
    let job = defer(&shared, "tasks.review.close", &request).unwrap();
    // Admission cannot publish the completed watched task while its workspace
    // still has the accepted open summary and its SQL observation is pending.
    assert_eq!(
        published_statuses(&shared.lock().unwrap(), &opened),
        (json!("open"), json!("open"))
    );
    let done = job.run();
    assert_eq!(
        published_statuses(&shared.lock().unwrap(), &opened),
        (json!("open"), json!("open"))
    );
    shared
        .lock()
        .unwrap()
        .apply_deferred("tasks.review.close", &request, done)
        .unwrap();
    assert_eq!(
        published_statuses(&shared.lock().unwrap(), &opened),
        (json!("closed"), json!("closed"))
    );
}

#[test]
fn close_writer_rejects_review_version_changed_after_admission() {
    let (_home, _repository, shared, opened) = fixture();
    let request = params("tasks.review.close", &opened);
    let job = defer(&shared, "tasks.review.close", &request).unwrap();
    let task = opened["task"]["id"].as_str().unwrap();
    review_call(
        &mut shared.lock().unwrap(),
        "tasks.comment",
        json!({
            "task_id":task,"body":"New opinion before close commits",
            "opinion":{"snapshot_id":opened["review"]["snapshots"][0]["id"],"verdict":"approve"}
        }),
    );
    let done = job.run();
    let mut app = shared.lock().unwrap();
    let error = app
        .apply_deferred("tasks.review.close", &request, done)
        .unwrap_err();
    assert!(error.contains("stale_version"), "{error}");
    let review = app
        .store
        .as_ref()
        .unwrap()
        .load_review(task)
        .unwrap()
        .unwrap();
    assert_eq!(review.version, 2);
    assert!(review.completion.is_none());
    assert_eq!(
        review.pull_request.unwrap().status,
        crate::reviews::model::PullRequestStatus::Approved
    );
    assert_eq!(
        published_statuses(&app, &opened),
        (json!("approved"), json!("approved"))
    );
}

fn task_actions(app: &mut AppState, owner: &str, agent: &str) -> Vec<Value> {
    let page = review_call(
        app,
        "thread.page",
        json!({"entity_id":owner,"agent_id":agent,"limit":50}),
    );
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["data"].get("task_action").cloned())
        .collect()
}

#[test]
fn close_projection_failure_acknowledges_durable_completion_once() {
    let (_home, _repository, shared, opened) = fixture();
    let request = params("tasks.review.close", &opened);
    let (owner, agent, store, job) = {
        let mut app = shared.lock().unwrap();
        let workspace = opened["review"]["workspace_id"].as_str().unwrap();
        let project = app.workspaces.get(workspace).unwrap().project_id.clone();
        let (owner, agent) = project_agent(&mut app, &project);
        let reply = app
            .review_close(
                serde_json::from_value(request.clone()).unwrap(),
                crate::tracker::Actor::Agent {
                    agent_id: agent.clone(),
                },
            )
            .unwrap();
        (
            owner,
            agent,
            app.store.clone().unwrap(),
            app.claim_returned(reply),
        )
    };
    store
        .writer_for_test()
        .execute_batch("ALTER TABLE review_sync_observations RENAME TO hidden_sync_observations")
        .unwrap();
    let done = job.run();
    store
        .writer_for_test()
        .execute_batch("ALTER TABLE hidden_sync_observations RENAME TO review_sync_observations")
        .unwrap();
    let mut app = shared.lock().unwrap();
    assert!(
        task_actions(&mut app, &owner, &agent).is_empty(),
        "completion side effects wait for apply"
    );
    let answer = app
        .apply_deferred("tasks.review.close", &request, done)
        .expect("projection failure cannot refuse a durable close");
    let actions = task_actions(&mut app, &owner, &agent);
    assert_eq!(actions.len(), 1, "{actions:?}");
    assert_eq!(actions[0]["action"], "moved");
    assert_eq!(actions[0]["to"], "closed");
    let review = store
        .load_review(opened["task"]["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(answer, json!({"review": review}));
    assert_eq!(answer["review"]["version"], 2);
    assert_eq!(answer["review"]["pull_request"]["status"], "closed");
    assert_eq!(
        review.completion.unwrap().actor.agent_id(),
        Some(agent.as_str())
    );
    assert_eq!(
        published_statuses(&app, &opened),
        (json!("closed"), json!("closed"))
    );
}

#[test]
fn parent_relink_does_not_fence_out_a_prepared_newer_close_status() {
    let (_home, _repository, shared, opened) = fixture();
    let workspace_id = opened["review"]["workspace_id"].as_str().unwrap();
    let task_id = opened["task"]["id"].as_str().unwrap();
    let (project, first, second) = {
        let mut app = shared.lock().unwrap();
        let (project, _) = app.tracker_task(task_id).unwrap();
        let first = filed(&mut app, &project, "Original work");
        let second = filed(&mut app, &project, "Revised work");
        app.link_task_as_user(&json!({"task_id":task_id,"parent_task_id":first["id"]}))
            .unwrap();
        (project, first, second)
    };
    let (gate, waiting) = OffLockGate::new();
    shared.lock().unwrap().off_lock_review_observation_loaded = Some(gate);
    let request = params("tasks.review.close", &opened);
    let job = defer(&shared, "tasks.review.close", &request).unwrap();
    let worker = std::thread::spawn(move || job.run());
    waiting.wait_for_arrival();
    // SQL committed Closed and captured the newer complete observation, but
    // the workspace still paints the accepted Open observation at this point.
    {
        let mut app = shared.lock().unwrap();
        assert_eq!(
            app.read_view
                .load()
                .get("workspace.get", workspace_id)
                .unwrap()["active_review"]["status"],
            "open"
        );
        app.link_task_as_user(&json!({"task_id":task_id,"parent_task_id":second["id"]}))
            .unwrap();
    }
    waiting.release();
    let done = worker.join().unwrap();
    let mut app = shared.lock().unwrap();
    app.apply_deferred("tasks.review.close", &request, done)
        .unwrap();
    let view = app.read_view.load();
    let summary = &view.get("workspace.get", workspace_id).unwrap()["active_review"];
    assert_eq!(
        summary["status"], "closed",
        "parent-only publication fenced out a newer lifecycle status"
    );
    assert_eq!(summary["version"], 2);
    assert_eq!(summary["parent_task_id"], second["id"]);
    let old = review_call(&mut app, "tasks.get", json!({"task_id":first["id"]}));
    assert!(old["task"].get("linked_reviews").is_none());
    let new = review_call(&mut app, "tasks.get", json!({"task_id":second["id"]}));
    assert_eq!(new["task"]["linked_reviews"][0]["status"], "closed");
    assert_eq!(new["task"]["project_id"], project);
}

#[test]
fn parent_overlay_for_an_old_review_does_not_replace_a_prepared_new_owner() {
    let (_home, _repository, shared, opened) = fixture();
    let workspace_id = opened["review"]["workspace_id"].as_str().unwrap();
    let old_task = opened["task"]["id"].as_str().unwrap();
    let parent = {
        let mut app = shared.lock().unwrap();
        let (project, _) = app.tracker_task(old_task).unwrap();
        let parent = filed(&mut app, &project, "Original review scope");
        let request = params("tasks.review.close", &opened);
        review_call(&mut app, "tasks.review.close", request);
        parent
    };
    let request = json!({"workspace_id":workspace_id, "request_id":"prepared-replacement", "title":"New owner", "description":"Replacement review"});
    let done = defer(&shared, "tasks.review.open", &request).unwrap().run();
    {
        let mut app = shared.lock().unwrap();
        app.link_task_as_user(&json!({"task_id":old_task,"parent_task_id":parent["id"]}))
            .unwrap();
    }
    let mut app = shared.lock().unwrap();
    let replacement = app
        .apply_deferred("tasks.review.open", &request, done)
        .unwrap();
    let view = app.read_view.load();
    let summary = &view.get("workspace.get", workspace_id).unwrap()["active_review"];
    assert_eq!(summary["task_id"], replacement["task"]["id"]);
    assert_ne!(summary["task_id"], old_task);
    assert!(
        summary.get("parent_task_id").is_none(),
        "new owner inherited an older review's parent"
    );
    assert_eq!(summary["status"], "open");
}
