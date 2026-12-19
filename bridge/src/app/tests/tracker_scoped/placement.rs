use crate::app::mcp::{handle_authenticated_mcp_frame, ControlPlane, Turn, MCP_CONTROL_METHOD};
use crate::app::tests::{tracker, tracker_tools::coding_agent};
use crate::mcp::BridgeAction;
use crate::store::Store;
use crate::test_support::off_lock::OffLockGate;
use crate::thread::ThreadItem;
use serde_json::{json, Value};

#[test]
fn mcp_place_refuses_a_parent_cycle_at_the_writer() {
    assert_writer_refuses_parent_cycle(|task, parent, _| {
        json!({
            "action": "tracker_place_task", "task_id": task,
            "placement": {"parent": {"under": parent}},
        })
    });
}

#[test]
fn mcp_link_refuses_a_parent_cycle_at_the_writer() {
    assert_writer_refuses_parent_cycle(link_parent);
}

#[test]
fn mcp_link_with_prerequisite_refuses_a_parent_cycle_at_the_writer() {
    assert_writer_refuses_parent_cycle(|task, parent, prerequisite| {
        json!({
            "action": "tracker_with_waiting_on",
            "wrapped": link_parent(task, parent, prerequisite),
            "waiting_on": [{"task_id": prerequisite, "condition": "done"}],
        })
    });
}

fn link_parent(task: &str, parent: &str, _: &str) -> Value {
    json!({"action": "tracker_link_task", "task_id": task, "parent_task_id": parent})
}

fn assert_writer_refuses_parent_cycle(request: impl FnOnce(&str, &str, &str) -> Value) {
    const TOKEN: &str = "test-mcp-parent-cycle";
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(dir.path());
    let (task_owner, agent) = coding_agent(&mut app, &project, "Writer");
    let (watch_owner, watcher) = coding_agent(&mut app, &project, "Watcher");
    let [task, parent, prerequisite] = ["Child", "Parent", "Prerequisite"].map(|title| {
        tracker::filed(&mut app, &project, title)["id"]
            .as_str()
            .unwrap()
            .to_owned()
    });
    app.on_agent_mcp_action(
        &watch_owner,
        &watcher,
        BridgeAction::TrackerTrackTask {
            task_id: task.clone(),
        },
    )
    .unwrap();
    app.test_install_mcp_token(agent.clone(), TOKEN.into());
    assert_ne!(task_owner, watch_owner);
    let store = app.tracker_store().unwrap().clone();
    let clock = app.frame_clock.clone();
    let plane = ControlPlane::new(&app);
    let state = app.shared();
    state.lock().unwrap().initialize_read_context();
    let frame = json!({
        "task_id": agent, "session_token": TOKEN,
        "request": request(&task, &parent, &prerequisite),
    });
    let (gate, parked) = OffLockGate::new();
    let worker = std::thread::spawn(move || {
        Store::pause_next_task_activity_save_for_test(gate);
        let timer = clock.frame(MCP_CONTROL_METHOD);
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let mut turn = Turn::take(&plane, &timer).await;
                handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn)
                    .await
                    .unwrap()
            })
    });
    parked.wait_for_arrival();
    let mut competing_parent = store.load_tracker_task(&parent).unwrap().unwrap();
    competing_parent.links.parent_task_id = Some(task.clone());
    let competing = store.save_tracker_task_activity(&competing_parent, &[], &[]);
    // The winning parent change contributes a SubtaskAdded on the child's
    // timeline. Capture the timeline after that commit, before the paused
    // writer can append any event of its own.
    let before_release = store
        .load_tracker_timeline(&task)
        .map(|timeline| timeline.len());
    parked.release();
    competing.unwrap();
    let answer = worker.join().unwrap();

    assert_eq!(answer["ok"], false, "{answer}");
    assert!(
        answer["error"]
            .as_str()
            .unwrap()
            .contains("cannot close a loop"),
        "{answer}"
    );
    let current = store.load_tracker_task(&task).unwrap().unwrap();
    assert_eq!(current.links.parent_task_id, None);
    assert!(
        !store
            .waiting_on_summary(&current.project_path, &task)
            .unwrap()
            .blocked
    );
    assert_eq!(
        store.load_tracker_timeline(&task).unwrap().len(),
        before_release.unwrap()
    );
    assert!(store.thread_items(&watcher).unwrap().iter().all(|item| {
        !matches!(item, ThreadItem::Message(message)
            if message.from_task.as_ref().is_some_and(|source| source.task_id == task))
    }));
}
