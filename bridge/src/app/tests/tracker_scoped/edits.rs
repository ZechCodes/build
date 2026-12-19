use super::{add_pending_ask, ask_pending, scoped_tracker_handler, Store};
use crate::app::tests::{req, tracker, FrameHandler, SessionSender};
use crate::test_support::off_lock::OffLockGate;
use serde_json::{json, Value};
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn independent_asks_commit_during_a_conflicting_general_edit_and_its_retry() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let editable = tracker::filed(&mut app, &project, "Editable task");
    let peer = tracker::filed(&mut app, &project, "Independent task");
    let store = app.tracker_store().unwrap().clone();
    let id = editable["id"].as_str().unwrap();
    let peer = peer["id"].as_str().unwrap();
    let first_ask = add_pending_ask(&store, &store.load_tracker_task(peer).unwrap().unwrap());
    let second_ask = add_pending_ask(&store, &store.load_tracker_task(peer).unwrap().unwrap());
    let handler = scoped_tracker_handler(&app.shared());

    let (refusal, independent_first) =
        edit_alongside_dismissal(&handler, id, peer, &first_ask, || {
            let mut current = store.load_tracker_task(id).unwrap().unwrap();
            current.body = "Changed by another writer".into();
            store
                .save_tracker_task_activity(&current, &[], &[])
                .unwrap();
        });
    let before_retry = store.load_tracker_task(id).unwrap().unwrap();
    let (success, independent_second) =
        edit_alongside_dismissal(&handler, id, peer, &second_ask, || {});
    let saved = store.load_tracker_task(id).unwrap().unwrap();

    assert_eq!(refusal["error_code"], "conflict", "{refusal}");
    assert_eq!(before_retry.title, "Editable task");
    assert_eq!(before_retry.body, "Changed by another writer");
    assert!(independent_first && independent_second);
    assert!(!ask_pending(&store, &first_ask));
    assert!(!ask_pending(&store, &second_ask));
    assert_eq!(success["ok"], true, "{success}");
    assert_eq!(saved.title, "Edited title");
    assert_eq!(saved.body, "Changed by another writer");
}

fn edit_alongside_dismissal(
    handler: &FrameHandler,
    task: &str,
    peer: &str,
    ask: &str,
    conflict: impl FnOnce(),
) -> (Value, bool) {
    let (gate, parked) = OffLockGate::new();
    std::thread::scope(|scope| {
        let edit = scope.spawn(move || {
            Store::pause_next_task_activity_save_for_test(gate);
            handler.call(
                SessionSender::detached("general-task-edit"),
                req(
                    "tasks.update",
                    json!({"task_id":task, "title":"Edited title"}),
                ),
            )
        });
        parked.wait_for_arrival();
        conflict();
        let (completed, progress) = mpsc::channel();
        let dismissal = scope.spawn(move || {
            let response = handler.call(
                SessionSender::detached("parallel-task-ask"),
                req(
                    "tasks.dismiss_ask",
                    json!({"task_id":peer, "comment_id":ask}),
                ),
            );
            completed.send(response).unwrap();
        });
        let before_release = progress.recv_timeout(Duration::from_secs(5));
        parked.release();
        dismissal.join().unwrap();
        let independent = before_release.is_ok();
        let reply = before_release.unwrap_or_else(|_| progress.recv().unwrap());
        assert_eq!(reply["ok"], true, "{reply}");
        (edit.join().unwrap(), independent)
    })
}
