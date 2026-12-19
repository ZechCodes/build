use super::{add_pending_ask, ask_pending, scoped_tracker_handler};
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
use crate::tracker::{TaskEventKind, TaskPriority, TimelineEntry};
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
    let handler = scoped_tracker_handler(&state);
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
fn mixed_label_and_placement_notifies_only_the_continuously_tracking_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let parent = filed(&mut app, &project, "Destination parent");
    let parent = parent["id"].as_str().unwrap();
    let (task, [(owner, retracked), (_, peer)]) = tracked_task(&mut app, &project);
    let store = app.require_store().unwrap().clone();
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let (gate, parked) = OffLockGate::new();

    std::thread::scope(|scope| {
        let parked = parked;
        let edit = scope.spawn(|| {
            crate::app::tracker::scoped::pause_before_board_notices(gate);
            handler.call(
                SessionSender::detached("edit and place tracked task"),
                req(
                    "tasks.update",
                    json!({"task_id":task, "labels":["bug"], "parent_task_id":parent}),
                ),
            )
        });
        parked.wait_for_arrival();
        let saved = store.load_tracker_task(&task).unwrap().unwrap();
        assert_eq!(saved.labels, ["bug"]);
        assert_eq!(saved.links.parent_task_id.as_deref(), Some(parent));
        {
            let mut app = state.lock().unwrap();
            for action in [
                BridgeAction::TrackerUntrackTask {
                    task_id: task.clone(),
                },
                BridgeAction::TrackerTrackTask {
                    task_id: task.clone(),
                },
            ] {
                app.on_agent_mcp_action(&owner, &retracked, action).unwrap();
            }
        }
        parked.release();
        let reply = edit.join().unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
    });

    assert!(task_notice_history(&store, &retracked, &task).is_empty());
    assert_eq!(task_notice_history(&store, &peer, &task), ["edited"]);
}

#[test]
fn finishing_the_last_required_child_rechecks_the_parent_holder() {
    assert_parent_notice_after_child_done(ParentHolderChange::None, 1);
    assert_parent_notice_after_child_done(ParentHolderChange::AssignedToUser, 0);
}

#[test]
fn delayed_parent_notice_does_not_wake_a_replacement_waiting_assignment() {
    assert_parent_notice_after_child_done(ParentHolderChange::WaitingSameAgent, 0);
}

#[test]
fn inline_parent_notice_does_not_wake_a_replacement_waiting_assignment() {
    assert_inline_parent_notice(true, 0);
}

#[test]
fn inline_parent_notice_wakes_the_delivered_parent_holder() {
    assert_inline_parent_notice(false, 1);
}

enum ParentHolderChange {
    None,
    AssignedToUser,
    WaitingSameAgent,
}

fn assert_parent_notice_after_child_done(change: ParentHolderChange, expected_notices: usize) {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let (_owner, agent) = coding_agent(&mut app, &project, "parent holder");
    let store = app.require_store().unwrap().clone();
    let (parent, child) = parent_notice_tasks(&mut app, &store, &project, &agent);
    let parent = parent.as_str();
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
    {
        let mut app = state.lock().unwrap();
        match change {
            ParentHolderChange::None => {}
            ParentHolderChange::AssignedToUser => {
                let updated = app.handle(req(
                    "tasks.assign",
                    json!({"task_id": parent, "assignee": {"kind": "user"}}),
                ));
                assert_eq!(updated["ok"], true, "{updated}");
            }
            ParentHolderChange::WaitingSameAgent => {
                replace_parent_assignment_with_wait(&mut app, &store, &project, parent, &agent);
            }
        }
        app.delivery_queue.lapse_settle_windows();
        app.delivery_queue.take_ready(|_| false);
    }
    parked.release();
    let result = mover.join().unwrap();
    assert_eq!(result["ok"], true, "{result}");
    assert_parent_notice_delivery(
        &mut state.lock().unwrap(),
        &store,
        &agent,
        parent,
        expected_notices,
    );
}

fn assert_inline_parent_notice(replace_holder: bool, expected_notices: usize) {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let (_owner, agent) = coding_agent(&mut app, &project, "parent holder");
    let store = app.require_store().unwrap().clone();
    let (parent, child) = parent_notice_tasks(&mut app, &store, &project, &agent);
    if replace_holder {
        replace_parent_assignment_with_wait(&mut app, &store, &project, &parent, &agent);
    }
    app.delivery_queue.lapse_settle_windows();
    app.delivery_queue.take_ready(|_| false);
    let state = app.shared();
    let result = AppState::handler(state.clone()).call(
        SessionSender::detached("finish and reprioritize required child"),
        req(
            "tasks.update",
            json!({"task_id": child, "status": "done", "priority": "high"}),
        ),
    );
    assert_eq!(result["ok"], true, "{result}");
    let finished = store.load_tracker_task(&child).unwrap().unwrap();
    assert_eq!(finished.status, "done");
    assert_eq!(finished.priority, TaskPriority::High);
    assert_parent_notice_delivery(
        &mut state.lock().unwrap(),
        &store,
        &agent,
        &parent,
        expected_notices,
    );
}

fn parent_notice_tasks(
    app: &mut AppState,
    store: &Store,
    project: &str,
    agent: &str,
) -> (String, String) {
    let parent = filed(app, project, "Parent");
    let parent = parent["id"].as_str().unwrap();
    let assigned = app.handle(req(
        "tasks.assign",
        json!({
            "task_id": parent, "assignee": {"kind": "agent", "agent_id": agent}
        }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned}");
    let accepted = store.current_delivery_intent(parent).unwrap().unwrap();
    assert_eq!(accepted.state, "delivered");
    assert!(store.operation(&accepted.operation_id).unwrap().is_some());
    app.delivery_queue.clear_queued();
    let child = app.handle(req(
        "tasks.create",
        json!({
            "project_id": project, "title": "Required child", "parent_task_id": parent,
        }),
    ));
    assert_eq!(child["ok"], true, "{child}");
    let child = child["result"]["task"]["id"].as_str().unwrap();
    (parent.to_owned(), child.to_owned())
}

fn assert_parent_notice_delivery(
    app: &mut AppState,
    store: &Store,
    agent: &str,
    parent: &str,
    expected_notices: usize,
) {
    let history = store.thread_items(agent).unwrap();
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
    app.delivery_queue.lapse_settle_windows();
    let holder_wakes = app
        .delivery_queue
        .take_ready(|_| false)
        .into_iter()
        .filter(|wake| wake.agent_id == agent && wake.phase == "task_notice")
        .count();
    assert_eq!((count, holder_wakes), (expected_notices, expected_notices));
}

fn replace_parent_assignment_with_wait(
    app: &mut AppState,
    store: &Store,
    project: &str,
    parent: &str,
    agent: &str,
) {
    let previous = store.current_delivery_intent(parent).unwrap().unwrap();
    let ready = app.handle(req(
        "tasks.update",
        json!({"task_id": parent, "status": "ready"}),
    ));
    assert_eq!(ready["ok"], true, "{ready}");
    let blocker = filed(app, project, "New parent blocker");
    let linked = app.handle(req(
        "tasks.waiting_on.add",
        json!({"task_id": parent, "waiting_on": [blocker["id"]]}),
    ));
    assert_eq!(linked["ok"], true, "{linked}");
    let assigned = app.handle(req(
        "tasks.assign",
        json!({
            "task_id": parent,
            "assignee": {"kind": "agent", "agent_id": agent},
            "note": "Replacement waiting assignment",
        }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned}");
    let intent = store.current_delivery_intent(parent).unwrap().unwrap();
    assert_ne!(intent.operation_id, previous.operation_id);
    assert_eq!(intent.state, "waiting");
    assert!(store.operation(&intent.operation_id).unwrap().is_none());
    let parent = store.load_tracker_task(parent).unwrap().unwrap();
    assert_eq!(
        parent
            .assignee
            .as_ref()
            .and_then(crate::tracker::Assignee::agent_id),
        Some(agent)
    );
}

fn task_notice_history(store: &Store, agent: &str, task: &str) -> Vec<String> {
    store
        .thread_items(agent)
        .unwrap()
        .into_iter()
        .filter_map(|item| {
            let ThreadItem::Message(message) = item else {
                return None;
            };
            if message.from_task.as_ref()?.task_id != task {
                return None;
            }
            let notice = message.task_notice?;
            Some(notice.to.unwrap_or(notice.action))
        })
        .collect()
}

#[test]
fn tracker_notices_keep_move_order_when_the_next_board_move_commits() {
    assert_tracker_notices_keep_move_order("in_progress", None);
}

#[test]
fn tracker_notices_keep_the_earlier_move_when_the_next_move_finishes_tracking() {
    assert_tracker_notices_keep_move_order("done", None);
}

#[test]
fn tracker_notices_keep_move_order_when_a_later_move_also_changes_priority() {
    assert_tracker_notices_keep_move_order("in_progress", Some("high"));
}

#[test]
fn tracker_notices_keep_the_earlier_move_when_done_also_changes_priority() {
    assert_tracker_notices_keep_move_order("done", Some("high"));
}

#[test]
fn tracker_notices_keep_the_earlier_move_when_the_task_closes() {
    let committed = assert_tracker_notice_order("tasks.close", json!({}), "closed");
    assert!(!committed.is_open());
    assert!(committed.trackers.is_empty());
}

#[test]
fn tracker_notices_keep_done_close_and_reopen_in_commit_order() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let (task, [(owner, tracker), (_, other)]) = tracked_task(&mut app, &project);
    let store = app.require_store().unwrap().clone();
    let state = app.shared();
    let handler = AppState::handler(state.clone());
    let (gate, parked) = OffLockGate::new();
    let mover = std::thread::spawn({
        let (task, handler) = (task.clone(), handler.clone());
        move || {
            crate::app::tracker::scoped::pause_before_board_notices(gate);
            handler.call(
                SessionSender::detached("move to Done"),
                req("tasks.update", json!({"task_id": task, "status": "done"})),
            )
        }
    });
    parked.wait_for_arrival();
    let done = store.load_tracker_task(&task).unwrap().unwrap();
    assert_eq!(done.status, "done");
    assert!(done.trackers.is_empty());

    state
        .lock()
        .unwrap()
        .on_agent_mcp_action(
            &owner,
            &tracker,
            BridgeAction::TrackerTrackTask {
                task_id: task.clone(),
            },
        )
        .unwrap();
    let (send, answer) = mpsc::channel();
    let lifecycle = std::thread::spawn({
        let task = task.clone();
        move || {
            let results = ["tasks.close", "tasks.reopen"].map(|method| {
                handler.call(
                    SessionSender::detached("change the Done task's lifecycle"),
                    req(method, json!({"task_id": task})),
                )
            });
            send.send(results).unwrap();
        }
    });
    let answers = answer.recv_timeout(Duration::from_secs(5));
    let current = store.load_tracker_task(&task).unwrap().unwrap();
    parked.release();
    let moved = mover.join().unwrap();
    lifecycle.join().unwrap();

    assert_eq!(moved["ok"], true, "{moved}");
    for result in answers.expect("the close and reopen waited for notice delivery") {
        assert_eq!(result["ok"], true, "{result}");
    }
    assert!(current.is_open());
    assert_eq!(current.trackers.as_slice(), std::slice::from_ref(&tracker));
    assert_eq!(
        task_notice_history(&store, &tracker, &task),
        ["done", "closed", "reopened"]
    );
    assert_eq!(task_notice_history(&store, &other, &task), ["done"]);
}

fn assert_tracker_notices_keep_move_order(next: &'static str, priority: Option<&'static str>) {
    let mut params = json!({"status": next});
    if let Some(priority) = priority {
        params["priority"] = json!(priority);
    }
    let committed = assert_tracker_notice_order("tasks.update", params, next);
    assert_eq!(committed.status, next);
    if next == "done" {
        assert!(committed.trackers.is_empty());
    }
    if let Some(priority) = priority {
        assert_eq!(committed.priority.as_str(), priority);
    }
}

fn assert_tracker_notice_order(
    method: &'static str,
    mut params: serde_json::Value,
    expected: &str,
) -> crate::tracker::Task {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let (task, [(_, first_tracker), (_, second_tracker)]) = tracked_task(&mut app, &project);
    let store = app.require_store().unwrap().clone();
    let handler = AppState::handler(app.shared());
    let (gate, parked) = OffLockGate::new();
    let first = std::thread::spawn({
        let (task, handler) = (task.clone(), handler.clone());
        move || {
            crate::app::tracker::scoped::pause_before_board_notices(gate);
            handler.call(
                SessionSender::detached("move to Ready"),
                req("tasks.update", json!({"task_id": task, "status": "ready"})),
            )
        }
    });
    parked.wait_for_arrival();

    let (send, answer) = mpsc::channel();
    params["task_id"] = json!(task);
    let second = std::thread::spawn(move || {
        let result = handler.call(
            SessionSender::detached("update tracked task after Ready"),
            req(method, params),
        );
        send.send(result).unwrap();
    });
    let result = answer.recv_timeout(Duration::from_secs(5));
    let committed = store.load_tracker_task(&task).unwrap().unwrap();
    parked.release();
    let ready = first.join().unwrap();
    second.join().unwrap();

    assert_eq!(ready["ok"], true, "{ready}");
    let result = result.expect("the later task update waited for notice delivery");
    assert_eq!(result["ok"], true, "{result}");
    for agent in [first_tracker, second_tracker] {
        assert_eq!(
            task_notice_history(&store, &agent, &task),
            ["ready", expected]
        );
    }
    committed
}

#[test]
fn board_move_does_not_notify_a_tracker_who_became_the_pending_holder() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let (task, [(_, agent), (_, peer)]) = tracked_task(&mut app, &project);
    let store = app.require_store().unwrap().clone();
    let key = app.tracker_project_path(&project).unwrap();
    let blocker = filed(&mut app, &project, "blocker")["id"]
        .as_str()
        .unwrap()
        .to_string();
    store
        .edit_waiting_on(
            &key,
            &task,
            &[blocker],
            &[],
            &crate::tracker::Actor::User,
            &crate::store::now_rfc3339(),
        )
        .unwrap();
    while store.reconcile_waiting_on(100).unwrap().pending {}
    app.delivery_queue.clear_queued();
    let state = app.shared();
    let handler = AppState::handler(state.clone());
    let (gate, parked) = OffLockGate::new();
    let mover = std::thread::spawn({
        let (task, handler) = (task.clone(), handler.clone());
        move || {
            crate::app::tracker::scoped::pause_before_board_notices(gate);
            handler.call(
                SessionSender::detached("first"),
                req("tasks.update", json!({"task_id": task, "status": "ready"})),
            )
        }
    });
    parked.wait_for_arrival();
    let reply = handler.call(
        SessionSender::detached("assign"),
        req(
            "tasks.assign",
            json!({"task_id":task,"assignee":{"kind":"agent","agent_id":agent}}),
        ),
    );
    // Count wakes from the parked move after the assignment's own notices.
    {
        let mut app = state.lock().unwrap();
        app.delivery_queue.lapse_settle_windows();
        app.delivery_queue.take_ready(|_| false);
    }
    parked.release();
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(mover.join().unwrap()["ok"], true);
    let intent = store.current_delivery_intent(&task).unwrap().unwrap();
    assert_eq!(intent.state, "waiting");
    assert!(store.operation(&intent.operation_id).unwrap().is_none());
    assert_eq!(notice_count(&store, &peer, &task), 1);
    assert_eq!(notice_count(&store, &agent, &task), 0);
    let mut app = state.lock().unwrap();
    app.delivery_queue.lapse_settle_windows();
    let woken = app.delivery_queue.take_ready(|_| false);
    assert_eq!(woken.len(), 1);
    assert_eq!(woken[0].agent_id, peer);
    assert_eq!(woken[0].phase, "task_notice");
}

#[test]
fn linked_task_delivers_ready_before_a_later_plain_comment() {
    assert_linked_notice_order("commented", TrackerInterruption::None);
}

#[test]
fn linked_task_delivers_ready_before_a_later_workspace_link() {
    assert_linked_notice_order("linked", TrackerInterruption::None);
}

#[test]
fn queued_comment_does_not_reach_a_retracked_recipient() {
    assert_linked_notice_order("commented", TrackerInterruption::Retrack);
}

#[test]
fn queued_link_does_not_reach_a_retracked_recipient() {
    assert_linked_notice_order("linked", TrackerInterruption::Retrack);
}

#[test]
fn queued_comment_does_not_reach_a_reset_recipient() {
    assert_linked_notice_order("commented", TrackerInterruption::Reset);
}

#[test]
fn queued_link_does_not_reach_a_reset_recipient() {
    assert_linked_notice_order("linked", TrackerInterruption::Reset);
}

enum TrackerInterruption {
    None,
    Retrack,
    Reset,
}

fn assert_linked_notice_order(event: &str, interruption: TrackerInterruption) {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let (task, [(owner, tracker), (_, peer)]) = tracked_task(&mut app, &project);
    let workspaces = ["Initial workspace", "Later workspace"]
        .map(|name| crate::app::tests::project_agent::workspace(&mut app, &project, name));
    app.link_task_as_user(&json!({"task_id":task,"workspace_id":workspaces[0]}))
        .unwrap();
    let (_, writer) = coding_agent(&mut app, &project, "Independent linker");
    const TOKEN: &str = "linked-notice-test-token";
    app.test_install_mcp_token(writer.clone(), TOKEN.into());
    let control = crate::app::mcp::ControlPlane::new(&app);
    let timer = app.frame_clock.frame(crate::app::mcp::MCP_CONTROL_METHOD);
    let frame = json!({
        "task_id":writer, "session_token":TOKEN,
        "request":{"action":"tracker_link_task","task_id":task,"workspace_id":workspaces[1]},
    });
    let store = app.require_store().unwrap().clone();
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let (gate, parked) = OffLockGate::new();
    let before = [&tracker, &peer].map(|agent| task_notice_history(&store, agent, &task));
    let (ready, later) = std::thread::scope(|scope| {
        let parked = parked;
        let mover = scope.spawn(|| {
            crate::app::tracker::scoped::pause_before_board_notices(gate);
            handler.call(
                SessionSender::detached("Move linked task to Ready"),
                req("tasks.update", json!({"task_id":task,"status":"ready"})),
            )
        });
        parked.wait_for_arrival();
        assert_eq!(
            store.load_tracker_task(&task).unwrap().unwrap().status,
            "ready"
        );
        let later = if event == "linked" {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                use crate::app::mcp::{handle_authenticated_mcp_frame, Turn};
                let mut turn = Turn::take(&control, &timer).await;
                handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn)
                    .await
                    .expect("workspace link receives a reply")
            })
        } else {
            handler.call(
                SessionSender::detached("Comment after Ready"),
                req(
                    "tasks.comment",
                    json!({"task_id":task,"body":"Later comment"}),
                ),
            )
        };
        interrupt_tracker(
            &state,
            &handler,
            &project,
            &owner,
            &tracker,
            &task,
            &interruption,
        );
        parked.release();
        (mover.join().unwrap(), later)
    });

    assert_eq!(ready["ok"], true, "{ready}");
    assert_eq!(later["ok"], true, "{later}");
    let peer_notices = task_notice_history(&store, &peer, &task);
    assert_eq!(&peer_notices[before[1].len()..], ["ready", event]);
    let tracker_notices = task_notice_history(&store, &tracker, &task);
    match interruption {
        TrackerInterruption::None => {
            assert_eq!(&tracker_notices[before[0].len()..], ["ready", event])
        }
        TrackerInterruption::Retrack => assert_eq!(tracker_notices, before[0]),
        TrackerInterruption::Reset => assert!(tracker_notices.is_empty()),
    }
}

fn interrupt_tracker(
    state: &crate::app::AppMutex,
    handler: &crate::app::FrameHandler,
    project: &str,
    owner: &str,
    tracker: &str,
    task: &str,
    interruption: &TrackerInterruption,
) {
    match interruption {
        TrackerInterruption::None => {}
        TrackerInterruption::Retrack => {
            let mut app = state.lock().unwrap();
            for action in [
                BridgeAction::TrackerUntrackTask {
                    task_id: task.into(),
                },
                BridgeAction::TrackerTrackTask {
                    task_id: task.into(),
                },
            ] {
                app.on_agent_mcp_action(owner, tracker, action).unwrap();
            }
        }
        TrackerInterruption::Reset => {
            let params = {
                let app = state.lock().unwrap();
                let agent = app.entity_agents(owner).unwrap().by_id(tracker).unwrap();
                json!({
                    "project_id":project, "entity_id":owner, "agent_id":tracker,
                    "conversation_id":agent.conversation_id(), "expected_thread_id":agent.thread.id,
                })
            };
            let reply = handler.call(
                SessionSender::detached("Reset parked notice recipient"),
                req("conversation.reset", params),
            );
            assert_eq!(reply["ok"], true, "{reply}");
        }
    }
}
