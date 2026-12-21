//! A board move needs no app hold before its commit: admission, input load,
//! claims and recompute all run from the published read context.

use super::super::{req, tracker, FrameHandler, SessionSender};
use super::scoped_tracker_handler;
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::{AppMutex, AppState};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

/// Holds the app mutex under a reservation no board move conflicts with.
struct UnrelatedHolder {
    release: mpsc::Sender<()>,
    thread: std::thread::JoinHandle<()>,
}

impl UnrelatedHolder {
    fn hold(state: &Arc<AppMutex>) -> Self {
        let (held, acquired) = mpsc::channel();
        let (release, released) = mpsc::channel::<()>();
        let state = Arc::clone(state);
        let thread = std::thread::spawn(move || {
            let clock = state.lock().unwrap().frame_clock.clone();
            let timer = clock.frame("test.unrelated_holder");
            let unrelated = ScopeSet::builder()
                .exclusive(
                    &OwnerChain::project("unrelated-project"),
                    ScopeLevel::Project,
                )
                .build();
            let grant = state
                .scopes()
                .reserve("test.unrelated_holder", unrelated, None)
                .unwrap();
            let guard = timer.lock_reserved(&state, grant);
            held.send(()).unwrap();
            let _ = released.recv();
            drop(guard);
        });
        acquired.recv_timeout(Duration::from_secs(5)).unwrap();
        Self { release, thread }
    }

    fn release(self) {
        self.release.send(()).unwrap();
        self.thread.join().unwrap();
    }
}

fn move_to_done(handler: &FrameHandler, task: &str) -> Value {
    handler.call(
        SessionSender::detached("off-lock-board-move"),
        req("tasks.update", json!({"task_id": task, "status": "done"})),
    )
}

fn saved_status(app: &AppState, task: &str) -> impl Fn() -> String {
    let store = app.tracker_store().unwrap().clone();
    let task = task.to_owned();
    move || store.load_tracker_task(&task).unwrap().unwrap().status
}

fn eventually(deadline: Duration, mut done: impl FnMut() -> bool) -> bool {
    let until = Instant::now() + deadline;
    while Instant::now() < until {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    done()
}

#[test]
fn board_move_commits_while_an_unrelated_holder_keeps_the_app_mutex() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let task = tracker::filed(&mut app, &project, "Move me while the app is held");
    let task = task["id"].as_str().unwrap().to_owned();
    let status = saved_status(&app, &task);
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);

    let holder = UnrelatedHolder::hold(&state);
    let mover = std::thread::spawn({
        let (handler, task) = (handler.clone(), task.clone());
        move || move_to_done(&handler, &task)
    });
    let committed_while_held = eventually(Duration::from_secs(5), || status() == "done");
    holder.release();
    let reply = mover.join().unwrap();

    assert!(
        committed_while_held,
        "the move waited for the app mutex before its commit"
    );
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["result"]["task"]["status"], "done", "{reply}");
}

#[test]
fn board_move_in_an_archived_project_is_still_refused() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let task = tracker::filed(&mut app, &project, "Archived move");
    let task = task["id"].as_str().unwrap().to_owned();
    let archived = app.handle(req("project.archive", json!({"project_id": project})));
    assert_eq!(archived["ok"], true, "{archived}");
    let status = saved_status(&app, &task);
    let before = status();
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);

    let reply = move_to_done(&handler, &task);

    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["error_code"], "project_archived", "{reply}");
    assert_eq!(status(), before);
}

#[test]
fn board_move_while_a_project_is_being_deleted_is_still_refused() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let task = tracker::filed(&mut app, &project, "Deleting move");
    let task = task["id"].as_str().unwrap().to_owned();
    let status = saved_status(&app, &task);
    let before = status();
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    {
        let mut app = state.lock().unwrap();
        app.project_deletion_in_progress = true;
        app.publish_read_metadata_only();
    }

    let reply = move_to_done(&handler, &task);

    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["error_code"], "unavailable", "{reply}");
    assert_eq!(status(), before);
}

#[test]
fn board_move_captures_a_workspace_agent_added_just_before_it() {
    use super::super::tracker_list_reads::agent_on_checkout;

    let home = tempfile::tempdir().unwrap();
    let (mut app, project) = tracker::tracked_with_origin(home.path());
    let task = tracker::filed(&mut app, &project, "Hand this over");
    let task = task["id"].as_str().unwrap().to_owned();
    // Publish first, so the agent reaches the move only through the
    // publications its own writers make.
    app.initialize_read_context();
    let (_entity, agent) = agent_on_checkout(&mut app, &project, "Fresh helper");
    let store = app.tracker_store().unwrap().clone();
    let status = saved_status(&app, &task);
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);

    let holder = UnrelatedHolder::hold(&state);
    let mover = std::thread::spawn({
        let (task, agent) = (task.clone(), agent.clone());
        move || {
            handler.call(
                SessionSender::detached("off-lock-identity-move"),
                req(
                    "tasks.update",
                    json!({
                        "task_id": task,
                        "status": "done",
                        "body": format!("Handed to @agent:{agent}"),
                    }),
                ),
            )
        }
    });
    let committed_while_held = eventually(Duration::from_secs(5), || status() == "done");
    holder.release();
    let reply = mover.join().unwrap();

    assert!(committed_while_held, "the move waited for the app mutex");
    assert_eq!(reply["ok"], true, "{reply}");
    let saved = store.load_tracker_task(&task).unwrap().unwrap();
    let identity = saved
        .identities
        .get(&agent)
        .unwrap_or_else(|| panic!("{agent} missing from {:?}", saved.identities));
    assert_eq!(identity.name.as_deref(), Some("Fresh helper"));
    assert_eq!(identity.ordinal, Some(1));
    assert_eq!(identity.provider.as_deref(), Some("pi"));
    assert!(identity.workspace_id.is_some(), "{identity:?}");
    assert_eq!(identity.workspace_name.as_deref(), Some("Fresh helper"));
    assert!(identity.available, "{identity:?}");
}

#[test]
fn board_move_naming_an_archived_project_is_still_refused() {
    use super::super::project_agent::added_project;

    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let task = tracker::filed(&mut app, &project, "Active move");
    let task = task["id"].as_str().unwrap().to_owned();
    let elsewhere = tempfile::tempdir().unwrap();
    let other_repo = std::fs::canonicalize(crate::git_fixture::init_repo_named(
        elsewhere.path(),
        "other",
    ))
    .unwrap();
    let archived = added_project(&mut app, &other_repo);
    let reply = app.handle(req("project.archive", json!({"project_id": archived})));
    assert_eq!(reply["ok"], true, "{reply}");
    let status = saved_status(&app, &task);
    let before = status();
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);

    let reply = handler.call(
        SessionSender::detached("off-lock-board-move"),
        req(
            "tasks.update",
            json!({"task_id": task, "status": "done", "project_id": archived}),
        ),
    );

    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["error_code"], "project_archived", "{reply}");
    assert_eq!(status(), before);
}

#[test]
fn board_move_under_a_deletion_fence_without_the_global_flag_is_still_refused() {
    use super::super::deletion_recovery::pending;

    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, _project, task, _workspace) = pending(root.path(), "config");
    app.project_deletion_failure = None;
    // A journalled deletion whose config write failed: the fence stands and
    // the project still resolves, but the in-progress flag is down.
    assert!(!app.project_deletion_in_progress);
    assert!(!app.project_deletion_fences.is_empty());
    app.publish_read_metadata_only();
    let task = task["id"].as_str().unwrap().to_owned();
    let status = saved_status(&app, &task);
    let before = status();
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);

    let reply = move_to_done(&handler, &task);

    assert_eq!(reply["ok"], false, "{reply}");
    assert!(
        reply["error"]
            .as_str()
            .is_some_and(|error| error.contains("deletion-pending")),
        "{reply}"
    );
    assert_eq!(status(), before);
}
