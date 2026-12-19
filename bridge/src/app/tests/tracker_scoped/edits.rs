use super::{add_pending_ask, ask_pending, scoped_tracker_handler, Store};
use crate::app::tests::{
    req, tracker, tracker_tools::coding_agent, AppMutex, FrameHandler, SessionSender,
};
use crate::test_support::off_lock::OffLockGate;
use serde_json::{json, Value};
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn independent_asks_commit_during_a_conflicting_general_edit_and_its_retry() {
    assert_independent_asks_during_edit(|_, _, _| {});
}

#[test]
fn independent_asks_commit_during_a_conflicting_linked_edit_and_its_retry() {
    assert_independent_asks_during_edit(|app, project, task| {
        let workspace = crate::app::tests::project_agent::workspace(app, project, "Linked edit");
        app.link_task_as_user(&json!({"task_id":task,"workspace_id":workspace}))
            .unwrap();
    });
}

fn assert_independent_asks_during_edit(
    place_workspace: impl FnOnce(&mut crate::app::AppState, &str, &str),
) {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let old_parent = tracker::filed(&mut app, &project, "Old parent");
    let new_parent = tracker::filed(&mut app, &project, "New parent");
    let old_parent = old_parent["id"].as_str().unwrap();
    let new_parent = new_parent["id"].as_str().unwrap();
    let editable = tracker::filed(&mut app, &project, "Editable task");
    let peer = tracker::filed(&mut app, &project, "Independent task");
    let store = app.tracker_store().unwrap().clone();
    let id = editable["id"].as_str().unwrap();
    let peer = peer["id"].as_str().unwrap();
    place_workspace(&mut app, &project, id);
    let started = app.handle(req(
        "tasks.update",
        json!({"task_id": new_parent, "status": "in_progress"}),
    ));
    assert_eq!(started["ok"], true, "{started}");
    let placed = app.handle(req(
        "tasks.update",
        json!({"task_id": id, "parent_task_id": old_parent}),
    ));
    assert_eq!(placed["ok"], true, "{placed}");
    mark_stalled(&store, new_parent);
    let first_ask = add_pending_ask(&store, &store.load_tracker_task(peer).unwrap().unwrap());
    let second_ask = add_pending_ask(&store, &store.load_tracker_task(peer).unwrap().unwrap());
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    assert_stalled(&state, &store, new_parent, true);
    let request = json!({"task_id":id, "title":"Edited title", "parent_task_id":new_parent});

    let (refusal, independent_first) =
        edit_alongside_dismissal(&handler, &request, peer, &first_ask, || {
            let mut current = store.load_tracker_task(id).unwrap().unwrap();
            current.body = "Changed by another writer".into();
            store
                .save_tracker_task_activity(&current, &[], &[])
                .unwrap();
        });
    let before_retry = store.load_tracker_task(id).unwrap().unwrap();
    assert_stalled(&state, &store, new_parent, true);
    let (success, independent_second) =
        edit_alongside_dismissal(&handler, &request, peer, &second_ask, || {});
    let saved = store.load_tracker_task(id).unwrap().unwrap();

    assert_eq!(refusal["error_code"], "conflict", "{refusal}");
    assert_eq!(before_retry.title, "Editable task");
    assert_eq!(
        before_retry.links.parent_task_id.as_deref(),
        Some(old_parent)
    );
    assert_eq!(before_retry.body, "Changed by another writer");
    assert!(independent_first && independent_second);
    assert!(!ask_pending(&store, &first_ask));
    assert!(!ask_pending(&store, &second_ask));
    assert_eq!(success["ok"], true, "{success}");
    assert_eq!(saved.title, "Edited title");
    assert_eq!(saved.links.parent_task_id.as_deref(), Some(new_parent));
    assert_eq!(saved.body, "Changed by another writer");
    assert_stalled(&state, &store, new_parent, false);
    assert_detach_persists(&handler, &store, id);
}

fn assert_detach_persists(handler: &FrameHandler, store: &Store, id: &str) {
    let detached = update(handler, json!({"task_id":id, "parent_task_id":null}));
    assert_eq!(detached["ok"], true, "{detached}");
    assert!(store
        .load_tracker_task(id)
        .unwrap()
        .unwrap()
        .links
        .parent_task_id
        .is_none());
}

fn edit_alongside_dismissal(
    handler: &FrameHandler,
    params: &Value,
    peer: &str,
    ask: &str,
    conflict: impl FnOnce(),
) -> (Value, bool) {
    let (gate, parked) = OffLockGate::new();
    std::thread::scope(|scope| {
        let edit = scope.spawn(move || {
            Store::pause_next_task_activity_save_for_test(gate);
            update(handler, params.clone())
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

fn update(handler: &FrameHandler, params: Value) -> Value {
    handler.call(
        SessionSender::detached("general-task-edit"),
        req("tasks.update", params),
    )
}

fn mark_stalled(store: &Store, id: &str) {
    let project = store.load_tracker_task(id).unwrap().unwrap().project_path;
    assert!(store
        .apply_task_stall_sweep(
            &project,
            &store.task_stall_facts(&project).unwrap(),
            &[crate::store::TaskStallChange {
                task_id: id.to_owned(),
                idle_secs: Some(3600)
            }],
            &crate::store::now_rfc3339(),
        )
        .unwrap());
}

fn assert_stalled(state: &AppMutex, store: &Store, id: &str, stalled: bool) {
    let marker = store.load_tracker_task(id).unwrap().unwrap().stalled;
    assert_eq!(marker.is_some(), stalled);
    let row = state
        .lock()
        .unwrap()
        .snapshot_watched_task_rows()
        .into_iter()
        .find(|row| row["task_id"] == id)
        .expect("the destination parent has a published watched row");
    assert_eq!(row["stalled"], json!(marker));
}

#[test]
fn reciprocal_placement_publishes_only_the_winning_move_and_notice() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let (owner, agent) = coding_agent(&mut app, &project, "Placement tracker");
    let tasks =
        ["First task", "Second task"].map(|title| tracker::filed(&mut app, &project, title));
    let ids = tasks.each_ref().map(|task| task["id"].as_str().unwrap());
    for id in ids {
        app.on_agent_mcp_action(
            &owner,
            &agent,
            crate::mcp::BridgeAction::TrackerTrackTask {
                task_id: id.to_owned(),
            },
        )
        .unwrap();
    }
    let store = app.tracker_store().unwrap().clone();
    let handler = scoped_tracker_handler(&app.shared());
    let ready = std::sync::Barrier::new(2);
    let outcomes = std::thread::scope(|scope| {
        let [first, second] = [0, 1].map(|index| {
            let handler = &handler;
            let ready = &ready;
            scope.spawn(move || {
                ready.wait();
                update(
                    handler,
                    json!({"task_id":ids[index], "parent_task_id":ids[1-index]}),
                )
            })
        });
        [first.join().unwrap(), second.join().unwrap()]
    });
    assert_single_placement(&store, ids, &agent, outcomes);
}

fn assert_single_placement(store: &Store, ids: [&str; 2], tracker: &str, outcomes: [Value; 2]) {
    use crate::thread::ThreadItem;
    use crate::tracker::{TaskEventKind, TimelineEntry};

    let [a, b] = outcomes.each_ref().map(|reply| reply["ok"] == true);
    assert_ne!(a, b, "{outcomes:?}");
    let [winner, loser] = if a { [0, 1] } else { [1, 0] };
    assert!(outcomes[loser]["error"]
        .as_str()
        .unwrap()
        .contains("cannot close a loop"));
    let parent = |i| {
        store
            .load_tracker_task(ids[i])
            .unwrap()
            .unwrap()
            .links
            .parent_task_id
    };
    assert_eq!(parent(winner).as_deref(), Some(ids[loser]));
    assert_eq!(parent(loser), None);
    let count = |id| {
        store.load_tracker_timeline(id).unwrap().into_iter().filter(|entry|
        matches!(entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::Placed)
    ).count()
    };
    assert_eq!(count(ids[winner]), 1);
    assert_eq!(count(ids[loser]), 0);
    let notices = store
        .thread_items(tracker)
        .unwrap()
        .into_iter()
        .filter_map(|entry| {
            let ThreadItem::Message(message) = entry else {
                return None;
            };
            message
                .task_notice
                .filter(|notice| notice.action == "placed")?;
            message.from_task.map(|source| source.task_id)
        })
        .collect::<Vec<_>>();
    assert_eq!(notices, [ids[winner]]);
}

#[test]
fn writer_refuses_a_cycle_formed_after_placement_preparation() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let a = tracker::filed(&mut app, &project, "First task");
    let b = tracker::filed(&mut app, &project, "Second task");
    let a = a["id"].as_str().unwrap();
    let b = b["id"].as_str().unwrap();
    let store = app.tracker_store().unwrap().clone();
    let handler = scoped_tracker_handler(&app.shared());
    let (gate, parked) = OffLockGate::new();
    let result = std::thread::scope(|scope| {
        let move_a = scope.spawn(move || {
            Store::pause_next_task_activity_save_for_test(gate);
            update(&handler, json!({"task_id":a, "parent_task_id":b}))
        });
        parked.wait_for_arrival();
        // A transaction outside the app can change the proposed parent
        // without changing the prepared child's row version.
        let mut new_parent = store.load_tracker_task(b).unwrap().unwrap();
        new_parent.links.parent_task_id = Some(a.to_owned());
        let wrote = store.save_tracker_task_activity(&new_parent, &[], &[]);
        parked.release();
        wrote.unwrap();
        move_a.join().unwrap()
    });
    assert_eq!(result["ok"], false, "{result}");
    assert!(
        result["error"]
            .as_str()
            .unwrap()
            .contains("cannot close a loop"),
        "{result}"
    );
    assert_eq!(
        store
            .load_tracker_task(a)
            .unwrap()
            .unwrap()
            .links
            .parent_task_id,
        None
    );
}
