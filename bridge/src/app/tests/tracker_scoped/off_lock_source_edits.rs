//! A source edit that reserves only its member projects marks the device
//! lifecycle dirty without excluding board moves elsewhere. A move admitted
//! before the mark reads none of the facts the edit changes; a move admitted
//! after it takes the locked route and waits for the edit.

use super::super::{req, tracker, FrameHandler, SessionSender};
use super::scoped_tracker_handler;
use crate::app::projects::scoped_source_edit::{
    reserve_source_edit_observed_for_test, SourceEditOperation,
};
use crate::app::scopes::{observe_queued_scope, ScopeKey, ScopeMode};
use crate::app::tracker::scoped::pause_before_board_notices;
use crate::app::AppState;
use crate::mcp::BridgeAction;
use crate::test_support::off_lock::OffLockGate;
use serde_json::{json, Value};
use std::sync::mpsc;
use std::time::{Duration, Instant};

fn move_to_done(handler: &FrameHandler, task: &str) -> Value {
    handler.call(
        SessionSender::detached("source-edit-board-move"),
        req("tasks.update", json!({"task_id": task, "status": "done"})),
    )
}

fn saved_status(app: &AppState, task: &str) -> impl Fn() -> String {
    let store = app.tracker_store().unwrap().clone();
    let task = task.to_owned();
    move || store.load_tracker_task(&task).unwrap().unwrap().status
}

/// Runs a board move on its own thread; its reply arrives on the receiver.
fn spawn_move(
    handler: &FrameHandler,
    task: &str,
    setup: impl FnOnce() + Send + 'static,
) -> mpsc::Receiver<Value> {
    let (reply, replied) = mpsc::channel();
    let (handler, task) = (handler.clone(), task.to_owned());
    std::thread::spawn(move || {
        setup();
        let _ = reply.send(move_to_done(&handler, &task));
    });
    replied
}

const BOUND: Duration = Duration::from_secs(30);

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

fn filed(app: &mut AppState, project: &str, title: &str) -> String {
    tracker::filed(app, project, title)["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn board_moves_beside_a_member_only_source_edit_marking_the_lifecycle_dirty() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let early = filed(&mut app, &project, "Admitted before the mark");
    let late = filed(&mut app, &project, "Admitted after the mark");
    let (owner, tracker) = super::super::tracker_tools::coding_agent(&mut app, &project, "Tracker");
    app.on_agent_mcp_action(
        &owner,
        &tracker,
        BridgeAction::TrackerTrackTask {
            task_id: early.clone(),
        },
    )
    .unwrap();
    let store = app.tracker_store().unwrap().clone();
    let early_status = saved_status(&app, &early);
    let late_status = saved_status(&app, &late);
    let elsewhere = home.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    let edited = app.add_project(elsewhere, "main".into());
    let environment = app.projects.get(&edited).unwrap().environment_id.clone();
    let source = app.projects.environment(&environment).unwrap().sources[0]
        .id
        .clone();
    let params = json!({"environment_id": environment, "source_id": source, "name": "Renamed"});
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    assert!(!state.lifecycle_dirty.get(), "the fixture starts clean");

    let (held, edit_holds) = mpsc::channel();
    let (mark, marking) = mpsc::channel::<()>();
    let (marked, edit_marked) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let edit = std::thread::spawn({
        let state = std::sync::Arc::clone(&state);
        move || {
            let mut applied = None;
            let lease = reserve_source_edit_observed_for_test(
                &state,
                SourceEditOperation::EnvironmentUpdate,
                &params,
                |app| {
                    if applied.is_some() {
                        return;
                    }
                    held.send(()).unwrap();
                    marking
                        .recv_timeout(BOUND)
                        .expect("the test asks for the mark");
                    // As admission applies it: holds keep the reconcile for
                    // settlement, so the flag stays set past this section.
                    app.device_lifecycle_holds += 1;
                    let result = app.environment_update_source_claimed(&params);
                    app.device_lifecycle_holds -= 1;
                    applied = Some((result.map(|_| ()), app.device_lifecycle_dirty.get()));
                },
            );
            assert!(!lease.covers(&ScopeKey::Device, ScopeMode::Exclusive));
            marked.send(applied.unwrap()).unwrap();
            // A failed assertion drops the sender and releases the edit too.
            let _ = released.recv();
        }
    });
    edit_holds.recv_timeout(BOUND).unwrap();

    // Admitted while the flag is clean: commits beside the edit's grant.
    let (gate, before_notices) = OffLockGate::new();
    let early_move = spawn_move(&handler, &early, move || pause_before_board_notices(gate));
    assert!(
        eventually(BOUND, || early_status() == "done"),
        "a move on another project waited for a member-only source edit"
    );
    mark.send(()).unwrap();
    let (applied, dirty) = edit_marked.recv_timeout(BOUND).unwrap();
    assert_eq!(applied, Ok(()));
    assert!(dirty, "the edit marks the device lifecycle dirty");
    before_notices.wait_for_arrival();
    before_notices.release();
    let early_reply = early_move
        .recv_timeout(BOUND)
        .expect("the early move replies while the dirty source edit still holds its grant");
    assert_eq!(early_reply["ok"], true, "{early_reply}");
    assert_eq!(early_reply["result"]["task"]["status"], "done");
    assert!(store.thread_items(&tracker).unwrap().iter().any(|item| {
        matches!(item, crate::thread::ThreadItem::Message(message)
            if message.task_notice.as_ref().is_some_and(|notice| notice.action == "moved")
                && message.from_task.as_ref().is_some_and(|source| source.task_id == early))
    }));

    // Admitted after the mark: witness this move queueing for Device while
    // the edit still holds its project grant.
    let (queued, waits) = mpsc::channel();
    let late_move = spawn_move(&handler, &late, move || observe_queued_scope(queued));
    let scope = waits
        .recv_timeout(BOUND)
        .expect("the late move parks behind the source edit");
    assert_eq!(*scope, crate::app::scopes::ScopeSet::legacy_exclusive());
    assert_ne!(
        late_status(),
        "done",
        "a move admitted on a dirty lifecycle ran beside the edit"
    );
    release.send(()).unwrap();
    assert!(
        eventually(BOUND, || edit.is_finished()),
        "the edit thread ends once released"
    );
    edit.join().unwrap();
    let late_reply = late_move
        .recv_timeout(BOUND)
        .expect("the late move runs once the edit releases");
    assert_eq!(late_reply["ok"], true, "{late_reply}");
    assert_eq!(late_status(), "done");
    let app = state.lock().unwrap();
    assert!(app.projects.get(&project).unwrap().archived_at.is_none());
}
