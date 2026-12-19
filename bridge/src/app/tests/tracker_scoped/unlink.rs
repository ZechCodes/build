use crate::app::mcp::{handle_authenticated_mcp_frame, ControlPlane, Turn, MCP_CONTROL_METHOD};
use crate::app::scopes::{ScopeLevel, ScopeSet};
use crate::app::tests::{project_agent::project_agent, req, tracker, tracker_tools::coding_agent};
use crate::app::AppState;
use crate::mcp::BridgeAction;
use serde_json::json;
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn mcp_unlink_commits_while_a_peer_conversation_is_held() {
    assert_unlink_roster(false);
}

#[test]
fn mcp_unlink_with_track_waits_for_the_callers_roster() {
    assert_unlink_roster(true);
}

fn assert_unlink_roster(track: bool) {
    const TOKEN: &str = "test-unlink-roster";
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let (owner, caller) = project_agent(&mut app, &project);
    let (peer_owner, peer) = coding_agent(&mut app, &project, "Peer tracker");
    assert_ne!(owner, peer_owner);
    app.test_install_mcp_token(caller.clone(), TOKEN.into());
    let [task, prerequisite] = ["Dependent", "Prerequisite"].map(|title| {
        tracker::filed(&mut app, &project, title)["id"]
            .as_str()
            .unwrap()
            .to_owned()
    });
    let added = app.handle(req(
        "tasks.waiting_on.add",
        json!({"task_id":task, "waiting_on":[prerequisite]}),
    ));
    assert_eq!(added["ok"], true, "{added}");
    app.on_agent_mcp_action(
        &peer_owner,
        &peer,
        BridgeAction::TrackerTrackTask {
            task_id: task.clone(),
        },
    )
    .unwrap();
    let store = app.tracker_store().unwrap().clone();
    let key = app.tracker_project_path(&project).unwrap();
    assert_eq!(
        store.waiting_on_summary(&key, &task).unwrap().waiting_on[0].task_id,
        prerequisite
    );
    let row = store.load_tracker_task(&task).unwrap().unwrap();
    assert!(row.trackers.contains(&peer));
    assert!(!row.trackers.contains(&caller));

    let clock = app.frame_clock.clone();
    let plane = ControlPlane::new(&app);
    let state = app.shared();
    let scopes = {
        let app = state.lock().unwrap();
        app.initialize_read_context();
        interfering_scope(&app, &caller, &peer, track)
    };
    let grant = state
        .scopes()
        .reserve("test.unlink_roster", scopes, None)
        .unwrap();
    let frame = json!({
        "task_id":caller, "session_token":TOKEN,
        "request":{"action":"tracker_unlink_waiting_on", "task_id":task,
                   "waiting_on":[prerequisite], "track":track},
    });
    let (sent, received) = mpsc::channel();
    let worker = std::thread::spawn({
        let state = state.clone();
        move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let answer = runtime.block_on(async {
                let timer = clock.frame(MCP_CONTROL_METHOD);
                let mut turn = Turn::take(&plane, &timer).await;
                handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn)
                    .await
                    .unwrap()
            });
            let _ = sent.send(());
            answer
        }
    });
    let completed = if track {
        state.scopes().wait_for_queue_len(1);
        None
    } else {
        Some(received.recv_timeout(Duration::from_secs(5)))
    };
    let waiting_during_grant = store.waiting_on_summary(&key, &task).unwrap().waiting_on;
    let row_during_grant = store.load_tracker_task(&task).unwrap().unwrap();
    drop(grant);
    let answer = worker.join().unwrap();

    assert_eq!(answer["ok"], true, "{answer}");
    match completed {
        Some(result) => {
            result.expect("an unrelated tracker grant blocked unlink");
            assert!(waiting_during_grant.is_empty());
        }
        None => {
            assert_eq!(waiting_during_grant[0].task_id, prerequisite);
            assert!(!row_during_grant.trackers.contains(&caller));
        }
    }
    assert!(store
        .waiting_on_summary(&key, &task)
        .unwrap()
        .waiting_on
        .is_empty());
    let saved = store.load_tracker_task(&task).unwrap().unwrap();
    assert!(saved.trackers.contains(&peer));
    assert_eq!(saved.trackers.contains(&caller), track);
}

fn interfering_scope(app: &AppState, caller: &str, peer: &str, track: bool) -> ScopeSet {
    if track {
        let owner = app.resolve_scope_owner(None, Some(caller)).unwrap();
        // Shared admission can authenticate. The roster write must wait
        // until it can take its exclusive claim.
        ScopeSet::builder().shared(&owner, ScopeLevel::Record)
    } else {
        let owner = app.resolve_scope_owner(None, Some(peer)).unwrap();
        ScopeSet::builder().exclusive(&owner, ScopeLevel::Conversation)
    }
    .build()
}
