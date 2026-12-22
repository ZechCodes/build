//! A successful opening must publish its workspace summary before replying.
use super::*;
use crate::app::mcp::{handle_authenticated_mcp_frame, ControlPlane, Turn, MCP_CONTROL_METHOD};
use crate::app::runtime::deferred::DeferredJob;
use crate::app::AppMutex;
use crate::tracker::{TaskEventKind, TimelineEntry};

fn shared_handler(app: AppState) -> (Arc<AppMutex>, FrameHandler) {
    let shared = Arc::new(AppMutex::new(app));
    shared.lock().unwrap().self_handle = Some(Arc::downgrade(&shared));
    let handler = AppState::handler(Arc::clone(&shared));
    (shared, handler)
}

fn call(handler: &FrameHandler, method: &str, params: Value) -> Value {
    let answer = handler.call(
        SessionSender::detached("review-opening"),
        req(method, params),
    );
    assert_eq!(answer["ok"], true, "{answer}");
    answer["result"].clone()
}

fn open_params(workspace: &str) -> Value {
    json!({
        "workspace_id": workspace,
        "request_id": "publish-workspace-review",
        "title": "Publish review discovery",
        "description": "The immediate workspace read includes this review",
    })
}

fn assert_workspace_review(handler: &FrameHandler, workspace: &str, opened: &Value) {
    assert_eq!(opened["opening_state"], "published", "{opened}");
    let detail = call(handler, "workspace.get", json!({"workspace_id": workspace}));
    let summary = &detail["active_review"];
    assert_eq!(summary["task_id"], opened["task"]["id"], "{detail}");
    assert_eq!(summary["version"], opened["review"]["version"], "{detail}");
    assert_eq!(summary["status"], "open", "{detail}");
    assert_eq!(
        summary["latest_published_snapshot_id"], opened["review"]["snapshots"][0]["id"],
        "{detail}"
    );
}

#[test]
fn rpc_open_review_refreshes_initialized_workspace_observation_before_reply() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "rpc discovery");
    let (shared, handler) = shared_handler(app);
    let before = call(
        &handler,
        "workspace.get",
        json!({"workspace_id": workspace}),
    );
    assert!(before.get("active_review").is_none(), "{before}");

    let samples = shared.lock().unwrap().frame_clock.capture_phases();
    let opened = call(&handler, "tasks.review.open", open_params(&workspace));
    println!("TASK727_HOLD {}", samples.snapshot()["tasks.review.open"]);

    assert_workspace_review(&handler, &workspace, &opened);
}

#[tokio::test]
async fn mcp_open_review_refreshes_initialized_workspace_observation_before_reply() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "mcp discovery");
    let (_owner, agent) = project_agent(&mut app, &project);
    app.test_install_mcp_token(agent.clone(), "review-opening-test-token".into());
    let (shared, handler) = shared_handler(app);
    let before = call(
        &handler,
        "workspace.get",
        json!({"workspace_id": workspace}),
    );
    assert!(before.get("active_review").is_none(), "{before}");
    let action = crate::mcp::DoneServer::for_owner(&agent)
        .handle_message(
            &json!({"jsonrpc":"2.0", "id":1, "method":"tools/call", "params": {
                "name":"open_review", "arguments":open_params(&workspace),
            }})
            .to_string(),
        )
        .action
        .expect("open_review parses");
    let (clock, plane) = {
        let app = shared.lock().unwrap();
        (Arc::clone(&app.frame_clock), ControlPlane::new(&app))
    };
    let timer = clock.frame(MCP_CONTROL_METHOD);
    let mut turn = Turn::take(&plane, &timer).await;
    let answer = handle_authenticated_mcp_frame(
        &shared,
        &json!({"task_id":agent, "session_token":"review-opening-test-token", "request":action}),
        &timer,
        &mut turn,
    )
    .await
    .expect("open_review replies");
    assert_eq!(answer["ok"], true, "{answer}");

    assert_workspace_review(&handler, &workspace, &answer["result"]);
}

fn deferred_open(shared: &Arc<AppMutex>, workspace: &str) -> DeferredJob {
    let (result, job) = shared
        .lock()
        .unwrap()
        .dispatch_deferring("tasks.review.open", &open_params(workspace));
    result.unwrap();
    job.unwrap()
}

struct InterruptedOpening {
    home: tempfile::TempDir,
    repository: tempfile::TempDir,
    shared: Arc<AppMutex>,
    handler: FrameHandler,
    workspace: String,
    project: String,
    bus: Arc<crate::changes::ChangeBus>,
}

impl InterruptedOpening {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let (repository, repo) = init_repo();
        let mut app = Self::load(home.path());
        let project = added_project(&mut app, &std::fs::canonicalize(repo).unwrap());
        let workspace = workspace(&mut app, &project, "interrupted opening");
        Self::connect(home, repository, app, workspace, project)
    }

    fn load(home: &std::path::Path) -> AppState {
        super::super::project_agent::rooted(home)
            .with_config(home.join("config.json"))
            .unwrap()
            .with_task_store(home.join("store"))
            .unwrap()
    }

    fn connect(
        home: tempfile::TempDir,
        repository: tempfile::TempDir,
        mut app: AppState,
        workspace: String,
        project: String,
    ) -> Self {
        let bus = crate::changes::ChangeBus::new(Duration::ZERO);
        app.changes = bus.clone();
        let shared = app.shared();
        let handler = AppState::handler(shared.clone());
        Self {
            home,
            repository,
            shared,
            handler,
            workspace,
            project,
            bus,
        }
    }

    fn restart(self) -> Self {
        let Self {
            home,
            repository,
            shared,
            handler,
            workspace,
            project,
            ..
        } = self;
        drop(handler);
        drop(shared);
        let app = Self::load(home.path());
        Self::connect(home, repository, app, workspace, project)
    }

    fn interrupt(&self, saved: bool) -> crate::reviews::model::ReviewOpening {
        self.interrupt_job(deferred_open(&self.shared, &self.workspace), saved)
    }

    fn interrupt_job(&self, job: DeferredJob, saved: bool) -> crate::reviews::model::ReviewOpening {
        use crate::app::snapshot_projection::WorkspaceReviewReader;
        use crate::reviews::{model::ReviewOpeningState, opening::before_source_lock_for_test};

        if saved {
            WorkspaceReviewReader::before_next_load_for_test(|| {
                panic!("injected review opening panic")
            });
        } else {
            before_source_lock_for_test(0, || panic!("injected review opening panic"));
        }
        let Err(panic) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || job.run()))
        else {
            panic!("the opening must unwind");
        };
        assert_eq!(
            panic.downcast_ref::<&str>(),
            Some(&"injected review opening panic")
        );
        let app = self.shared.lock().unwrap();
        let store = app.tracker_store().unwrap();
        let project_path = app.tracker_project_path(&self.project).unwrap();
        let request = open_params(&self.workspace);
        let opening = store
            .load_review_opening(&project_path, request["request_id"].as_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(opening.state == ReviewOpeningState::Published, saved);
        assert_eq!(
            store.load_review(&opening.task.id).unwrap().is_some(),
            saved
        );
        assert_eq!(
            store.load_tracker_task(&opening.task.id).unwrap().is_some(),
            saved
        );
        opening
    }

    fn watch_count(&self, task: &str) -> usize {
        self.shared
            .lock()
            .unwrap()
            .tracker_store()
            .unwrap()
            .load_tracker_timeline(task)
            .unwrap()
            .iter()
            .filter(|entry| matches!(entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::Watched))
            .count()
    }

    fn versions(&self, task: &str) -> (Value, Value) {
        let view = self.shared.read_view().load();
        let workspace = view.get("workspace.get", &self.workspace).unwrap();
        let board = view.get("board.list", "").unwrap();
        let item = board["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["task_id"] == task);
        (
            workspace["active_review"]["version"].clone(),
            item.map_or(Value::Null, |row| row["review_summary"]["version"].clone()),
        )
    }

    async fn wait_for_versions(
        &self,
        sync: &mut crate::reviews::sync::ReviewSyncHandle,
        task: &str,
        expected: (Value, Value),
    ) {
        let published = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                sync.wait_for_completed_turn().await;
                if self.versions(task) == expected {
                    break;
                }
            }
        });
        assert!(
            published.await.is_ok(),
            "expected versions {expected:?}, got {:?}",
            self.versions(task),
        );
    }

    fn subscribe(&self, sender: &SessionSender) {
        for (subscription, entity, kind) in [
            ("tasks", &self.project, "tasks"),
            ("workspace", &self.workspace, "state"),
        ] {
            self.bus
                .try_subscribe(
                    sender,
                    serde_json::from_value(json!({
                        "subscription_id":subscription, "scope":{"kind":"entity","id":entity},
                        "kinds":[kind]
                    }))
                    .unwrap(),
                )
                .unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opening_panic_after_save_publishes_the_review_without_a_restart() {
    let probe = InterruptedOpening::new();
    let (sender, mut receiver, key) = SessionSender::observable("opening-publication");
    probe.subscribe(&sender);
    let mut sync = AppState::spawn_review_sync(probe.shared.clone())
        .await
        .unwrap();
    let saved = probe.interrupt(true);

    probe
        .wait_for_versions(&mut sync, &saved.task.id, (json!(1), json!(1)))
        .await;
    assert_eq!(probe.watch_count(&saved.task.id), 1);
    tokio::time::timeout(Duration::from_secs(5), probe.bus.settle_for_test())
        .await
        .expect("the change flusher drains the review notices");
    let mut changes = Vec::new();
    while let Ok(envelope) = receiver.try_recv() {
        let push = SessionSender::decrypt_push(&key, &envelope);
        changes.extend(push["items"].as_array().unwrap().iter().cloned());
    }
    assert_eq!(changes.len(), 2, "{changes:?}");
    assert!(
        changes.iter().any(|item| {
            item["entity_id"] == probe.project
                && item["tasks"]["task_ids"] == json!([saved.task.id])
        }),
        "{changes:?}"
    );
    assert!(
        changes
            .iter()
            .any(|item| item["entity_id"] == probe.workspace),
        "{changes:?}"
    );
}

#[test]
fn opening_panic_after_save_keeps_the_watched_review_on_restart() {
    let probe = InterruptedOpening::new();
    let saved = probe.interrupt(true);
    assert_eq!(probe.versions(&saved.task.id), (Value::Null, Value::Null));
    assert!(saved.task.watched, "the watch must commit with the review");

    let restarted = probe.restart();
    assert_eq!(restarted.versions(&saved.task.id), (json!(1), json!(1)));
    assert_eq!(restarted.watch_count(&saved.task.id), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opening_recovery_keeps_an_explicit_unwatch_across_sync_and_restart() {
    let probe = InterruptedOpening::new();
    let (retry, mut receipts) = tokio::sync::mpsc::unbounded_channel();
    probe
        .shared
        .lock()
        .unwrap()
        .snapshot_observations
        .review_publication_retry
        .attach(retry);
    let saved = probe.interrupt(true);

    // Let the user's choice land before the interrupted opening's publication.
    call(
        &probe.handler,
        "tasks.unwatch",
        json!({"task_id":saved.task.id}),
    );
    let mut sync = AppState::spawn_review_sync(probe.shared.clone())
        .await
        .unwrap();
    probe
        .shared
        .lock()
        .unwrap()
        .request_review_publication_retry(receipts.try_recv().unwrap());
    probe
        .wait_for_versions(&mut sync, &saved.task.id, (json!(1), Value::Null))
        .await;
    assert_eq!(probe.watch_count(&saved.task.id), 1);
    drop(sync);
    let restarted = probe.restart();
    assert_eq!(restarted.versions(&saved.task.id), (json!(1), Value::Null));
    assert_eq!(restarted.watch_count(&saved.task.id), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opening_recovery_keeps_an_agent_review_unwatched_when_watch_was_disabled() {
    let probe = InterruptedOpening::new();
    let mut sync = AppState::spawn_review_sync(probe.shared.clone())
        .await
        .unwrap();
    let job = {
        let mut app = probe.shared.lock().unwrap();
        app.watch_agent_filed_tasks = false;
        let (owner, agent) = project_agent(&mut app, &probe.project);
        let action = crate::mcp::BridgeAction::TrackerOpenReview {
            params: serde_json::from_value(open_params(&probe.workspace)).unwrap(),
        };
        let (answer, job) = app.agent_action_deferring(&owner, &agent, action);
        answer.unwrap();
        job.unwrap()
    };
    let saved = probe.interrupt_job(job, true);
    assert!(!saved.task.watched);
    probe.shared.lock().unwrap().watch_agent_filed_tasks = true;
    probe
        .wait_for_versions(&mut sync, &saved.task.id, (json!(1), Value::Null))
        .await;
    assert_eq!(probe.watch_count(&saved.task.id), 0);
    drop(sync);
    let restart = probe.restart();
    assert_eq!(restart.versions(&saved.task.id), (json!(1), Value::Null));
    assert_eq!(restart.watch_count(&saved.task.id), 0);
}

#[test]
fn normal_opening_publishes_once_without_queueing_a_retry() {
    let probe = InterruptedOpening::new();
    let (sender, _receiver, _) = SessionSender::observable("normal-opening");
    probe.subscribe(&sender);
    let revision = probe.bus.board_revision();
    let (retry, mut receipts) = tokio::sync::mpsc::unbounded_channel();
    probe
        .shared
        .lock()
        .unwrap()
        .snapshot_observations
        .review_publication_retry
        .attach(retry);

    let opened = call(
        &probe.handler,
        "tasks.review.open",
        open_params(&probe.workspace),
    );
    let task = opened["task"]["id"].as_str().unwrap();
    assert_eq!(probe.versions(task), (json!(1), json!(1)));
    assert_eq!(probe.bus.board_revision(), revision + 1);
    assert_eq!(probe.watch_count(task), 1);
    assert_eq!(
        probe.bus.flush(),
        2,
        "one notice each for task and workspace"
    );
    assert!(matches!(
        receipts.try_recv(),
        Err(tokio::sync::mpsc::error::TryRecvError::Empty)
    ));
    assert_eq!(probe.bus.flush(), 0);
}

#[test]
fn replay_after_restart_preserves_an_explicit_unwatch() {
    let probe = InterruptedOpening::new();
    let request = open_params(&probe.workspace);
    let opened = call(&probe.handler, "tasks.review.open", request.clone());
    let task_id = opened["task"]["id"].as_str().unwrap();
    assert_eq!(opened["task"]["watched"], true);
    let unwatched = call(&probe.handler, "tasks.unwatch", json!({"task_id":task_id}));
    assert!(!unwatched["task"]["watched"].as_bool().unwrap_or(false));

    let restarted = probe.restart();
    assert_eq!(restarted.versions(task_id), (json!(1), Value::Null));
    let replayed = call(&restarted.handler, "tasks.review.open", request);
    assert_eq!(replayed["task"]["id"], task_id);
    assert!(
        !replayed["task"]["watched"].as_bool().unwrap_or(false),
        "replaying a published review must preserve the explicit Unwatch"
    );
    assert_eq!(restarted.watch_count(task_id), 1);
    assert_eq!(restarted.versions(task_id), (json!(1), Value::Null));
}

#[test]
fn opening_panic_after_save_replays_the_same_request_without_a_duplicate() {
    let probe = InterruptedOpening::new();
    let saved = probe.interrupt(true);
    let store = probe.shared.lock().unwrap().store.clone().unwrap();
    let review = store.load_review(&saved.task.id).unwrap().unwrap();

    let replay = call(
        &probe.handler,
        "tasks.review.open",
        open_params(&probe.workspace),
    );
    assert_eq!(replay["task"]["id"], saved.task.id);
    assert_eq!(replay["task"]["number"], saved.task.number);
    assert_eq!(replay["review"], json!(review));
    assert_workspace_review(&probe.handler, &probe.workspace, &replay);
    let tasks = call(
        &probe.handler,
        "tasks.list",
        json!({"project_id":probe.project}),
    );
    assert_eq!(tasks["tasks"].as_array().unwrap().len(), 1, "{tasks}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn opening_panic_before_save_publishes_neither_views_nor_notices() {
    let probe = InterruptedOpening::new();
    let (sender, mut receiver, _) = SessionSender::observable("unpublished-opening");
    probe.subscribe(&sender);
    let mut sync = AppState::spawn_review_sync(probe.shared.clone())
        .await
        .unwrap();
    let reserved = probe.interrupt(false);

    tokio::time::timeout(Duration::from_secs(5), async {
        sync.wait_for_completed_turn().await;
        sync.wait_for_completed_turn().await;
    })
    .await
    .unwrap();
    assert_eq!(
        probe.versions(&reserved.task.id),
        (Value::Null, Value::Null)
    );
    tokio::time::timeout(Duration::from_secs(5), probe.bus.settle_for_test())
        .await
        .expect("the change flusher drains any pending notices");
    assert!(matches!(
        receiver.try_recv(),
        Err(tokio::sync::mpsc::error::TryRecvError::Empty)
    ));
}

#[test]
#[should_panic(expected = "cannot wait for review opening journal under a reservation")]
fn review_open_worker_with_shared_app_rejects_reserved_fence_wait() {
    use crate::app::scopes::{ActiveReservation, ScopeTable};

    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "reserved opening");
    let (shared, _handler) = shared_handler(app);
    let job = deferred_open(&shared, &workspace);
    let _reservation = ActiveReservation::enter(ScopeTable::default().legacy("test.opening"));
    let _ = job.run();
}

#[test]
fn delayed_opening_observation_preserves_newer_close_and_replacement_review() {
    for replace in [false, true] {
        let home = tempfile::tempdir().unwrap();
        let (_repository, mut app, project) = tracked(home.path());
        let workspace = workspace(&mut app, &project, "delayed discovery");
        let (shared, handler) = shared_handler(app);
        let opened = call(&handler, "tasks.review.open", open_params(&workspace));
        let delayed = deferred_open(&shared, &workspace).run();
        call(
            &handler,
            "tasks.review.close",
            json!({"task_id":opened["task"]["id"], "expected_version":opened["review"]["version"], "description":"Superseded"}),
        );
        if replace {
            let mut params = open_params(&workspace);
            params["request_id"] = json!("replacement-review");
            let replacement = call(&handler, "tasks.review.open", params);
            assert_ne!(replacement["task"]["id"], opened["task"]["id"]);
            assert_eq!(replacement["review"]["version"], 1);
            assert_workspace_review(&handler, &workspace, &replacement);
        }
        let expected = call(&handler, "workspace.get", json!({"workspace_id":workspace}));
        assert_eq!(
            expected["active_review"]["status"],
            if replace { "open" } else { "closed" }
        );
        shared
            .lock()
            .unwrap()
            .apply_deferred("tasks.review.open", &open_params(&workspace), delayed)
            .unwrap();

        let actual = call(&handler, "workspace.get", json!({"workspace_id":workspace}));
        assert_eq!(actual["active_review"], expected["active_review"]);
    }
}

#[test]
fn opening_observation_sql_finishes_while_app_mutex_is_held() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "off-lock discovery");
    let store = app.store.clone().unwrap();
    let (gate, paused) = OffLockGate::new();
    app.off_lock_review_open_observation_gate = Some(gate);
    let (shared, handler) = shared_handler(app);
    let job = deferred_open(&shared, &workspace);
    let (sent, completed) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || sent.send(job.run()).unwrap());
    paused.wait_for_arrival();
    let app_guard = shared
        .try_lock()
        .expect("observation does not hold app mutex");
    let writer = store.writer_for_test();
    paused.release();
    assert!(matches!(
        completed.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Empty)
    ));
    drop(writer);
    let done = completed
        .recv_timeout(Duration::from_secs(5))
        .expect("observation SQL finishes without acquiring app mutex");
    drop(app_guard);
    worker.join().unwrap();
    let opened = shared
        .lock()
        .unwrap()
        .apply_deferred("tasks.review.open", &open_params(&workspace), done)
        .unwrap();

    assert_workspace_review(&handler, &workspace, &opened);
}

#[test]
fn failed_opening_observation_preserves_cache_and_same_request_retry_repairs_it() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "repair discovery");
    let store = app.store.clone().unwrap();
    let (gate, paused) = OffLockGate::new();
    let (shared, handler) = shared_handler(app);
    let opened = call(&handler, "tasks.review.open", open_params(&workspace));
    let before = call(&handler, "workspace.get", json!({"workspace_id":workspace}));
    assert_eq!(before["active_review"]["task_id"], opened["task"]["id"]);
    shared.lock().unwrap().off_lock_review_open_observation_gate = Some(gate);
    let job = deferred_open(&shared, &workspace);
    let worker = std::thread::spawn(move || job.run());
    paused.wait_for_arrival();
    let (task, record): (String, String) = {
        let writer = store.writer_for_test();
        let row = writer
            .query_row("SELECT task_id, record FROM reviews", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        writer
            .execute("UPDATE reviews SET record = '{}'", [])
            .unwrap();
        row
    };
    paused.release();
    let done = worker.join().unwrap();
    shared
        .lock()
        .unwrap()
        .apply_deferred("tasks.review.open", &open_params(&workspace), done)
        .expect("a durable opening survives observation failure");
    let after = call(&handler, "workspace.get", json!({"workspace_id":workspace}));
    assert_eq!(after["active_review"], before["active_review"]);
    store
        .writer_for_test()
        .execute(
            "UPDATE reviews SET record = ?1 WHERE task_id = ?2",
            [&record, &task],
        )
        .unwrap();
    shared.lock().unwrap().off_lock_review_open_observation_gate = None;

    let retried = call(&handler, "tasks.review.open", open_params(&workspace));

    assert_eq!(retried["task"]["id"], task);
    assert_workspace_review(&handler, &workspace, &retried);
}

#[test]
fn fresh_opening_observation_failure_queues_one_publication_retry() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "failed fresh discovery");
    let store = app.store.clone().unwrap();
    let project_path = app.tracker_project_path(&project).unwrap();
    let (retry, mut receipts) = tokio::sync::mpsc::unbounded_channel();
    app.snapshot_observations
        .review_publication_retry
        .attach(retry);
    let (gate, paused) = OffLockGate::new();
    app.off_lock_review_open_observation_gate = Some(gate);
    let (shared, handler) = shared_handler(app);
    let job = deferred_open(&shared, &workspace);
    let worker = std::thread::spawn(move || job.run());
    paused.wait_for_arrival();
    let (task, record): (String, String) = {
        let writer = store.writer_for_test();
        let row = writer
            .query_row("SELECT task_id, record FROM reviews", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        writer
            .execute("UPDATE reviews SET record = '{}'", [])
            .unwrap();
        row
    };
    assert!(store.load_tracker_task(&task).unwrap().unwrap().watched);
    paused.release();
    let done = worker.join().unwrap();
    // Restore durable review readability after the failed observation, before
    // settlement. The failed summary must still not turn publication into error.
    store
        .writer_for_test()
        .execute(
            "UPDATE reviews SET record = ?1 WHERE task_id = ?2",
            [&record, &task],
        )
        .unwrap();
    let opened = shared
        .lock()
        .unwrap()
        .apply_deferred("tasks.review.open", &open_params(&workspace), done)
        .expect("durable publication remains successful");
    assert_eq!(opened["task"]["id"], task);
    assert_eq!(
        opened["task"]["watched"], true,
        "the saved watch survives a failed observation"
    );
    assert!(store.load_tracker_task(&task).unwrap().unwrap().watched);
    let receipt = receipts
        .try_recv()
        .expect("an unreadable published review queues a publication retry");
    assert_eq!(receipt.task_id, task);
    assert_eq!(receipt.workspace_id, workspace);
    assert_eq!(receipt.project_path, project_path);
    assert!(receipt.persisted);
    assert!(
        matches!(
            receipts.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ),
        "the opening queues exactly one publication retry"
    );
    // Periodic observation maintenance repairs the accepted cache.
    shared
        .lock()
        .unwrap()
        .refresh_workspace_review_observation(&workspace);
    shared.lock().unwrap().publish_snapshot_projection();
    assert_workspace_review(&handler, &workspace, &opened);
}

#[test]
fn rpc_close_publishes_closed_workspace_before_reply() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "rpc close discovery");
    let (_shared, handler) = shared_handler(app);
    let opened = call(&handler, "tasks.review.open", open_params(&workspace));
    assert_workspace_review(&handler, &workspace, &opened);
    call(
        &handler,
        "tasks.review.close",
        json!({"task_id":opened["task"]["id"],"expected_version":opened["review"]["version"],"description":"Closed after review"}),
    );
    let detail = call(&handler, "workspace.get", json!({"workspace_id":workspace}));
    assert_eq!(detail["active_review"]["status"], "closed", "{detail}");
}

#[tokio::test]
async fn authenticated_mcp_close_publishes_closed_workspace_before_reply() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "mcp close discovery");
    let (_owner, agent) = project_agent(&mut app, &project);
    app.test_install_mcp_token(agent.clone(), "review-closing-test-token".into());
    let (shared, handler) = shared_handler(app);
    let opened = call(&handler, "tasks.review.open", open_params(&workspace));
    assert_workspace_review(&handler, &workspace, &opened);
    let action = crate::mcp::DoneServer::for_owner(&agent).handle_message(
        &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"close_review","arguments":{"task_id":opened["task"]["id"],"expected_version":opened["review"]["version"],"description":"Closed after review"}}}).to_string()
    ).action.expect("close_review parses");
    let (clock, plane) = {
        let app = shared.lock().unwrap();
        (Arc::clone(&app.frame_clock), ControlPlane::new(&app))
    };
    let timer = clock.frame(MCP_CONTROL_METHOD);
    let mut turn = Turn::take(&plane, &timer).await;
    let answer = handle_authenticated_mcp_frame(
        &shared,
        &json!({"task_id":agent,"session_token":"review-closing-test-token","request":action}),
        &timer,
        &mut turn,
    )
    .await
    .expect("close_review replies");
    assert_eq!(answer["ok"], true, "{answer}");
    let detail = call(&handler, "workspace.get", json!({"workspace_id":workspace}));
    assert_eq!(detail["active_review"]["status"], "closed", "{detail}");
}

#[test]
fn opening_revalidates_a_source_move_already_admitted_with_git_free() {
    use crate::lifecycle::{PendingRow, PendingState};
    use crate::worktree::{canonical_planned_path, external_worktree_id};

    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let workspace = workspace(&mut app, &project, "source move pending");
    let source = app.workspaces.get(&workspace).unwrap().directories[0]
        .source_path
        .clone();
    let (shared, handler) = shared_handler(app);

    // The source job's pending row outlives native Git in its settle window.
    let pending = PendingRow::on_directory(
        external_worktree_id(&canonical_planned_path(&source)),
        "Pending source move".into(),
        PendingState::Updating,
    );
    let row = shared.lock().unwrap().reserve_row(pending).unwrap();
    assert!(crate::source_sync::SyncLock::acquire(&source, std::time::Duration::ZERO).is_some());
    let refused = handler.call(
        SessionSender::detached("review-source-moving"),
        req("tasks.review.open", open_params(&workspace)),
    );
    drop(row);

    assert_eq!(refused["ok"], false, "{refused}");
    assert!(
        refused["error"]
            .as_str()
            .is_some_and(|message| message.contains("source edit is in progress")),
        "{refused}"
    );
    let opened = call(&handler, "tasks.review.open", open_params(&workspace));
    assert_workspace_review(&handler, &workspace, &opened);
}

#[test]
fn opening_revalidates_a_source_repointed_before_native_git_admission() {
    assert_opening_rejects_source_repoint_without_remote(1);
}

#[test]
fn opening_cleans_up_configured_remote_when_source_is_repointed_before_publication() {
    assert_opening_rejects_source_repoint_without_remote(2);
}

fn assert_opening_rejects_source_repoint_without_remote(skip_locks: usize) {
    use crate::reviews::model::ReviewPreparationState;
    use crate::reviews::opening::before_source_lock_for_test;
    use crate::test_support::off_lock::OffLockGate;
    use std::time::Duration;

    let home = tempfile::tempdir().unwrap();
    let original = tempfile::tempdir().unwrap();
    let replacement = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let added = app.handle(req(
        "project.add_source",
        json!({"project_id": project, "path": original.path(), "name": "Live directory"}),
    ));
    assert_eq!(added["ok"], true, "{added}");
    let source = app
        .sources_for(&project)
        .unwrap()
        .into_iter()
        .find(|source| source.path == original.path())
        .unwrap()
        .id;
    let workspace = workspace(&mut app, &project, "repoint before Git");
    let review_source = app
        .workspaces
        .get(&workspace)
        .unwrap()
        .directories
        .iter()
        .find(|directory| directory.is_git)
        .unwrap()
        .source_path
        .clone();
    let key = app.tracker_project_path(&project).unwrap();
    let store = app.tracker_store().unwrap().clone();
    let (shared, handler) = shared_handler(app);
    let job = deferred_open(&shared, &workspace);
    let (gate, pause) = OffLockGate::new();
    let worker = std::thread::spawn(move || {
        before_source_lock_for_test(skip_locks, move || gate.arrive());
        job.run()
    });
    pause.wait_for_arrival();
    let changed = handler.call(
        SessionSender::detached("source-repoint"),
        req(
            "project.update_source",
            json!({"project_id": project, "source_id": source, "path": replacement.path()}),
        ),
    );
    let source_lock = crate::source_sync::SyncLock::acquire(&review_source, Duration::ZERO);
    let free_after_repoint = source_lock.is_some();
    drop(source_lock);
    pause.release();
    let done = worker.join().unwrap();

    assert_eq!(changed["ok"], true, "{changed}");
    assert!(free_after_repoint);
    let refusal = shared
        .lock()
        .unwrap()
        .apply_deferred("tasks.review.open", &open_params(&workspace), done)
        .unwrap_err();
    assert!(refusal.contains("placement changed"), "{refusal}");
    let opening = store
        .load_review_opening(&key, "publish-workspace-review")
        .unwrap()
        .unwrap();
    assert_eq!(opening.bindings.len(), 1);
    let binding = &opening.bindings[0];
    let working = git2::Repository::open(&binding.working_repository).unwrap();
    assert!(matches!(
        working.find_remote(&binding.remote_name),
        Err(error) if error.code() == git2::ErrorCode::NotFound
    ));
    assert_eq!(binding.preparation, ReviewPreparationState::BranchCreated);
}
