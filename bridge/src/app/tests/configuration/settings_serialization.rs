//! S6: config writes have their own short serialization service. Two
//! settings writes still commit one after the other, but neither holds the
//! device while its file write runs, so unrelated work keeps moving.
use super::super::tracker::{filed, tracked};
use super::*;
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::{AppMutex, OffLockGate};
use crate::carrier::SessionSender;
use crate::timing::FrameClock;
use std::sync::mpsc::Receiver;
use std::sync::Arc;
use std::time::Duration;

/// A frame routed exactly as a session's would be. The peers slot is taken
/// once up front: fetching it per frame would queue behind the device like a
/// legacy caller and hide what the route itself waits on.
fn routed_on_a_thread(
    board: &ConfiguredBoard,
    session_id: &'static str,
    method: &'static str,
    params: Value,
) -> Receiver<Value> {
    let peers = Arc::clone(&board.peers);
    let (answered, answers) = std::sync::mpsc::channel();
    let state = Arc::clone(&board.shared);
    std::thread::spawn(move || {
        let response = dispatch_frame(
            &state,
            &peers,
            SessionSender::detached(session_id),
            req(method, params),
            FrameClock::new().frame(method),
        );
        let _ = answered.send(response);
    });
    answers
}

struct ConfiguredBoard {
    _root: tempfile::TempDir,
    _repo: tempfile::TempDir,
    shared: Arc<AppMutex>,
    peers: Arc<crate::app::rtc::PeersSlot>,
    config_path: std::path::PathBuf,
    project: String,
    task_id: String,
}

impl ConfiguredBoard {
    fn paused_at_the_config_write() -> (Self, crate::test_support::off_lock::OffLockGateHandle) {
        let root = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracked(root.path());
        let config_path = root.path().join("config.json");
        app.config_path = Some(config_path.clone());
        app.persist();
        let task_id = filed(&mut app, &project, "Unrelated work")["id"]
            .as_str()
            .unwrap()
            .to_string();
        let (gate, paused) = OffLockGate::new();
        app.config_persist_gate = Some(gate);
        let shared = app.shared();
        let peers = {
            let app = shared.lock().unwrap();
            app.initialize_read_context();
            app.peers_slot()
        };
        (
            Self {
                _root: root,
                _repo: repo,
                shared,
                peers,
                config_path,
                project,
                task_id,
            },
            paused,
        )
    }

    fn saved(&self) -> Value {
        serde_json::from_slice(&std::fs::read(&self.config_path).unwrap()).unwrap()
    }
}

#[test]
fn two_concurrent_settings_writes_commit_one_after_the_other() {
    let (board, paused) = ConfiguredBoard::paused_at_the_config_write();
    let first = routed_on_a_thread(
        &board,
        "first",
        "settings.set",
        json!({"watch_agent_filed_tasks": true}),
    );
    paused.wait_for_arrival();
    let second = routed_on_a_thread(
        &board,
        "second",
        "settings.set",
        json!({"compact_above_tokens": 123_456}),
    );
    std::thread::sleep(Duration::from_millis(300));
    let overlapped = paused.has_pending_arrival();
    paused.release();
    if overlapped {
        paused.release();
    } else {
        paused.wait_for_arrival();
        paused.release();
    }
    let first = first.recv_timeout(Duration::from_secs(30)).unwrap();
    let second = second.recv_timeout(Duration::from_secs(30)).unwrap();
    assert!(
        !overlapped,
        "a second settings write reached the file while the first was writing"
    );
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(second["ok"], true, "{second}");
    assert_eq!(
        second["result"]["watch_agent_filed_tasks"], true,
        "{second}"
    );
    let saved = board.saved();
    assert_eq!(saved["watch_agent_filed_tasks"], true, "{saved}");
    assert_eq!(saved["compact_above_tokens"], 123_456, "{saved}");
    let app = board.shared.lock().unwrap();
    assert!(app.watch_agent_filed_tasks);
    assert_eq!(app.compact_above_tokens, 123_456);
}

#[test]
fn a_task_move_does_not_wait_on_a_settings_write() {
    let (board, paused) = ConfiguredBoard::paused_at_the_config_write();
    let writing = routed_on_a_thread(
        &board,
        "settings",
        "settings.set",
        json!({"watch_agent_filed_tasks": true}),
    );
    paused.wait_for_arrival();
    let moving = routed_on_a_thread(
        &board,
        "mover",
        "tasks.update",
        json!({"task_id": board.task_id, "status": "in_progress"}),
    );
    let moved = moving.recv_timeout(Duration::from_secs(10));
    paused.release();
    let written = writing.recv_timeout(Duration::from_secs(30)).unwrap();
    let independent = moved.is_ok();
    let moved = moved
        .or_else(|_| moving.recv_timeout(Duration::from_secs(30)))
        .unwrap();
    assert!(independent, "the task move waited on the settings write");
    assert_eq!(moved["ok"], true, "{moved}");
    assert_eq!(moved["result"]["task"]["status"], "in_progress", "{moved}");
    assert_eq!(written["ok"], true, "{written}");
    assert_eq!(board.saved()["watch_agent_filed_tasks"], true);
    assert!(board.shared.lock().unwrap().watch_agent_filed_tasks);
}

#[test]
fn a_failed_settings_write_installs_nothing() {
    let (board, paused) = ConfiguredBoard::paused_at_the_config_write();
    board.shared.lock().unwrap().config_persist_failure = Some(ConfigPersistStep::Write);
    let before = board.saved();
    let writing = routed_on_a_thread(
        &board,
        "settings",
        "settings.set",
        json!({"watch_agent_filed_tasks": true}),
    );
    paused.wait_for_arrival();
    paused.release();
    let refused = writing.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(board.saved(), before);
    let app = board.shared.lock().unwrap();
    assert!(!app.watch_agent_filed_tasks);
    drop(app);
    board.shared.lock().unwrap().config_persist_failure = None;
    let retried = routed_on_a_thread(
        &board,
        "retry",
        "settings.set",
        json!({"compact_above_tokens": 77_000}),
    );
    paused.wait_for_arrival();
    paused.release();
    let retried = retried.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(retried["ok"], true, "{retried}");
    assert_eq!(board.saved()["watch_agent_filed_tasks"], false);
    assert_eq!(board.saved()["compact_above_tokens"], 77_000);
}

/// Another config writer that holds only its project, so it runs beside a
/// settings write's Device-shared grant. It composes config from memory, which
/// does not have the settings yet, while the settings file write is paused.
fn project_writer_on_a_thread(
    board: &ConfiguredBoard,
    window_days: u64,
) -> (Receiver<()>, Receiver<Result<(), String>>) {
    let state = Arc::clone(&board.shared);
    let project = board.project.clone();
    let (locked, holding) = std::sync::mpsc::channel();
    let (wrote, written) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let timer = FrameClock::new().frame("test.project.config");
        let scope = ScopeSet::builder()
            .exclusive(&OwnerChain::project(project), ScopeLevel::Project)
            .build();
        let grant = state.scopes().reserve(timer.family(), scope, None).unwrap();
        let mut app = timer.lock_reserved(&state, grant);
        locked.send(()).unwrap();
        app.retention.window_days = window_days;
        let config = app.config_value(&app.projects_dir, app.default_harness, app.isolation);
        let _ = wrote.send(app.persist_config(&config));
    });
    (holding, written)
}

/// The writer's result, releasing its file write at the gate if it gets
/// there. A writer refused before its file write never arrives.
fn written_past_the_gate(
    written: &Receiver<Result<(), String>>,
    paused: &crate::test_support::off_lock::OffLockGateHandle,
) -> Result<(), String> {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        if let Ok(result) = written.recv_timeout(Duration::from_millis(10)) {
            return result;
        }
        if paused.has_pending_arrival() {
            paused.release();
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the config writer never finished"
        );
    }
}

#[test]
fn a_config_writer_waiting_on_a_settings_write_keeps_both_changes() {
    let (board, paused) = ConfiguredBoard::paused_at_the_config_write();
    let writing = routed_on_a_thread(
        &board,
        "settings",
        "settings.set",
        json!({"watch_agent_filed_tasks": true}),
    );
    paused.wait_for_arrival();
    let (holding, written) = project_writer_on_a_thread(&board, 9);
    let beside = holding.recv_timeout(Duration::from_secs(10));
    paused.release();
    let other = written_past_the_gate(&written, &paused);
    let settings = writing.recv_timeout(Duration::from_secs(30)).unwrap();
    assert!(
        beside.is_ok(),
        "the project writer waited on the settings write's grant"
    );
    assert_eq!(other, Ok(()), "the waiting config writer was refused");
    assert_eq!(settings["ok"], true, "{settings}");
    let saved = board.saved();
    assert_eq!(saved["watch_agent_filed_tasks"], true, "{saved}");
    assert_eq!(saved["retention"]["window_days"], 9, "{saved}");
    let app = board.shared.lock().unwrap();
    assert!(app.watch_agent_filed_tasks);
    assert_eq!(app.retention.window_days, 9);
    let in_memory = app.config_value(&app.projects_dir, app.default_harness, app.isolation);
    assert_eq!(
        in_memory, saved,
        "memory does not match the file after install"
    );
}
