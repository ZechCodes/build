use super::{add_pending_ask, ask_pending};
use crate::app::tests::{
    req,
    tracker::{filed, tracked},
    tracker_tools::coding_agent,
    AppState, SessionSender,
};
use crate::app::transactions::save_probe;
use crate::mcp::BridgeAction;
use crate::store::Store;
use crate::test_support::off_lock::OffLockGate;
use crate::thread::ThreadItem;
use crate::tracker::{TaskEventKind, TimelineEntry};
use serde_json::json;
use std::sync::mpsc;
use std::time::Duration;

fn tracked_task(app: &mut AppState, project: &str) -> (String, [(String, String); 2]) {
    let recipients =
        ["first tracker", "second tracker"].map(|name| coding_agent(app, project, name));
    let created = filed(app, project, "Tracked board move");
    let task = created["id"].as_str().unwrap().to_owned();
    for (owner, recipient) in &recipients {
        app.on_agent_mcp_action(
            owner,
            recipient,
            BridgeAction::TrackerTrackTask {
                task_id: task.clone(),
            },
        )
        .unwrap();
    }
    (task, recipients)
}

fn notice_count(store: &Store, agent: &str, task: &str) -> usize {
    store
        .thread_items(agent)
        .unwrap()
        .iter()
        .filter(|item| {
            matches!(
                item,
                ThreadItem::Message(message)
                    if message.task_notice.as_ref().is_some_and(|notice| notice.action == "moved")
                        && message.from_task.as_ref().is_some_and(|source| source.task_id == task)
            )
        })
        .count()
}

#[test]
fn board_move_keeps_committed_status_and_peer_notice_when_a_tracker_save_fails() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let (task, [(_, failed), (_, peer)]) = tracked_task(&mut app, &project);
    let independent = filed(&mut app, &project, "Independent question");
    let independent = independent["id"].as_str().unwrap().to_owned();
    let store = app.require_store().unwrap().clone();
    let ask = add_pending_ask(
        &store,
        &store.load_tracker_task(&independent).unwrap().unwrap(),
    );
    let state = app.shared();
    let handler = AppState::handler(state.clone());
    let (gate, parked) = OffLockGate::new();
    let mover = std::thread::spawn({
        let (task, failed, handler, store) =
            (task.clone(), failed.clone(), handler.clone(), store.clone());
        move || {
            state
                .lock()
                .unwrap()
                .before_tracker_notice_save_for_test(&failed, || {
                    save_probe::on_next_save(move || {
                        gate.arrive();
                        store.fail_next_write();
                    });
                });
            handler.call(
                SessionSender::detached("move tracked task"),
                req("tasks.update", json!({"task_id": task, "status": "done"})),
            )
        }
    });
    parked.wait_for_arrival();

    let wait = Duration::from_secs(5);
    let status_during_save = store.load_tracker_task(&task).unwrap().unwrap().status;
    let (send, answer) = mpsc::channel();
    let other = std::thread::spawn({
        let ask = ask.clone();
        move || {
            let dismissed = handler.call(
                SessionSender::detached("independent ask"),
                req(
                    "tasks.dismiss_ask",
                    json!({"task_id": independent, "comment_id": ask}),
                ),
            );
            send.send(dismissed).unwrap();
        }
    });
    let dismissed = answer.recv_timeout(wait);
    let dismissed_during_save = !ask_pending(&store, &ask);
    parked.release();
    let moved = mover.join().unwrap();
    other.join().unwrap();

    assert_eq!(status_during_save, "done");
    assert_eq!(
        dismissed.expect("independent dismissal was blocked")["ok"],
        true
    );
    assert!(dismissed_during_save);
    assert_eq!(moved["ok"], true, "{moved}");
    assert_eq!(notice_count(&store, &failed, &task), 0);
    assert_eq!(notice_count(&store, &peer, &task), 1);
}

#[test]
fn board_move_rechecks_tracking_after_the_row_commits() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let (task, [(owner, removed), (_, peer)]) = tracked_task(&mut app, &project);
    let store = app.require_store().unwrap().clone();
    let state = app.shared();
    let handler = AppState::handler(state.clone());
    let (gate, parked) = OffLockGate::new();
    let mover = std::thread::spawn({
        let (task, handler) = (task.clone(), handler.clone());
        move || {
            crate::app::tracker::scoped::pause_before_board_notices(gate);
            handler.call(
                SessionSender::detached("move tracked task"),
                req("tasks.update", json!({"task_id": task, "status": "ready"})),
            )
        }
    });
    parked.wait_for_arrival();

    let row = store.load_tracker_task(&task).unwrap().unwrap();
    assert_eq!(row.status, "ready");
    assert_eq!(notice_count(&store, &removed, &task), 0);
    assert_eq!(notice_count(&store, &peer, &task), 0);
    let event = store
        .load_tracker_timeline(&task)
        .unwrap()
        .into_iter()
        .find_map(|entry| match entry {
            TimelineEntry::Event(event) if event.kind == TaskEventKind::Moved => Some(event.id),
            _ => None,
        })
        .unwrap();
    let read = handler.call(
        SessionSender::detached("read through the move"),
        req(
            "tasks.read_through",
            json!({"task_id": task, "event_id": event}),
        ),
    );
    assert_eq!(read["ok"], true, "{read}");
    let read_row = store.load_tracker_task(&task).unwrap().unwrap();
    assert_ne!(row.row_version, read_row.row_version);
    assert_eq!(read_row.read_through.as_deref(), Some(event.as_str()));
    state
        .lock()
        .unwrap()
        .on_agent_mcp_action(
            &owner,
            &removed,
            BridgeAction::TrackerUntrackTask {
                task_id: task.clone(),
            },
        )
        .unwrap();
    let row = store.load_tracker_task(&task).unwrap().unwrap();
    assert_eq!(row.trackers, vec![peer.clone()]);
    parked.release();
    let moved = mover.join().unwrap();
    assert_eq!(moved["ok"], true, "{moved}");
    assert_eq!(notice_count(&store, &removed, &task), 0);
    assert_eq!(notice_count(&store, &peer, &task), 1);
}

#[test]
fn finishing_the_last_required_child_rechecks_the_parent_holder() {
    for reassign in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(dir.path());
        let (_owner, agent) = coding_agent(&mut app, &project, "parent holder");
        let parent = filed(&mut app, &project, "Parent");
        let parent = parent["id"].as_str().unwrap();
        let assigned = app.handle(req(
            "tasks.assign",
            json!({
                "task_id": parent, "assignee": {"kind": "agent", "agent_id": agent}
            }),
        ));
        assert_eq!(assigned["ok"], true, "{assigned}");
        app.delivery_queue.clear_queued();
        let child = app.handle(req(
            "tasks.create",
            json!({
                "project_id": project, "title": "Required child", "parent_task_id": parent,
            }),
        ));
        assert_eq!(child["ok"], true, "{child}");
        let child = child["result"]["task"]["id"].as_str().unwrap().to_owned();
        let store = app.require_store().unwrap().clone();
        let state = app.shared();
        let handler = AppState::handler(state.clone());
        let (gate, parked) = OffLockGate::new();
        let mover = std::thread::spawn({
            let child = child.clone();
            move || {
                crate::app::tracker::scoped::pause_before_board_notices(gate);
                handler.call(
                    SessionSender::detached("finish required child"),
                    req("tasks.update", json!({"task_id": child, "status": "done"})),
                )
            }
        });
        parked.wait_for_arrival();
        assert_eq!(
            store.load_tracker_task(&child).unwrap().unwrap().status,
            "done"
        );
        let history = store.load_tracker_timeline(parent).unwrap();
        assert!(history.iter().any(|entry| matches!(
            entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::SubtaskFinished
                && event.payload["task_id"] == child
        )));
        if reassign {
            let updated = state.lock().unwrap().handle(req(
                "tasks.assign",
                json!({
                    "task_id": parent, "assignee": {"kind": "user"},
                }),
            ));
            assert_eq!(updated["ok"], true, "{updated}");
        }
        parked.release();
        let result = mover.join().unwrap();
        assert_eq!(result["ok"], true, "{result}");
        let history = store.thread_items(&agent).unwrap();
        let count = history
            .iter()
            .filter(|item| {
                matches!(
                    item, ThreadItem::Message(message)
                        if message.body.starts_with("All required sub-tasks of")
                        && message.from_task.as_ref().is_some_and(|source| source.task_id == parent)
                )
            })
            .count();
        assert_eq!(count, usize::from(!reassign));
    }
}
