//! #157 S8b: the tracker services beside a parked ask save.
//!
//! Task A's ask save is parked in project A. The stall sweep and the
//! waiting_on reconciliation each run over project C, which A does not own.
//! Neither may queue behind A for the whole device: a Device waiter there
//! would also hold back every later request on the bridge.

use super::super::project_agent::{added_project, project_agent};
use super::super::{req, tracker, SessionSender};
use super::{add_pending_ask, ask_pending, scoped_tracker_handler};
use crate::app::{AppMutex, AppState};
use crate::store::Store;
use crate::test_support::off_lock::{OffLockGate, OffLockGateHandle};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use std::time::Duration;

const WAIT: Duration = Duration::from_secs(5);
const HOUR_MS: i64 = 60 * 60 * 1_000;

#[test]
fn stall_sweep_marks_and_reports_another_project_while_an_ask_save_is_parked() {
    let probe = Probe::new();
    let (done, finished) = mpsc::channel();
    let sweeping = std::thread::spawn({
        let state = Arc::clone(&probe.state);
        move || {
            AppState::sweep_task_stalls_at(&state, now_ms() + 3 * HOUR_MS);
            done.send(()).unwrap();
        }
    });
    let swept_in_time = finished.recv_timeout(WAIT).is_ok();
    let stalled_in_time = probe.stalled(&probe.stalling);
    let ask_still_parked = ask_pending(&probe.store, &probe.ask);
    probe.ask_gate.release();
    sweeping.join().unwrap();
    let reports = probe.reports();
    let dismissal = probe.dismissing.join().unwrap();

    assert!(
        swept_in_time,
        "the stall sweep over C must not queue behind A's ask save"
    );
    assert!(stalled_in_time, "C's idle task is marked while A is parked");
    assert!(ask_still_parked, "A stayed parked while the sweep ran");
    assert_eq!(
        reports, 1,
        "the coordinator of C is told about the stalled task"
    );
    assert_eq!(dismissal["ok"], true, "{dismissal}");
}

#[test]
fn waiting_on_reconciliation_runs_while_an_ask_save_is_parked() {
    let probe = Probe::new();
    let (done, finished) = mpsc::channel();
    let pumping = std::thread::spawn({
        let state = Arc::clone(&probe.state);
        move || {
            let pumped = AppState::pump_waiting_on_changes_for_test(&state);
            done.send(pumped).unwrap();
        }
    });
    let pumped = finished.recv_timeout(WAIT);
    let ask_still_parked = ask_pending(&probe.store, &probe.ask);
    probe.ask_gate.release();
    pumping.join().unwrap();
    let dismissal = probe.dismissing.join().unwrap();

    assert!(
        matches!(pumped, Ok(Ok(_))),
        "the reconciliation must not queue behind A's ask save: {pumped:?}"
    );
    assert!(ask_still_parked, "A stayed parked while the pump ran");
    assert_eq!(dismissal["ok"], true, "{dismissal}");
}

#[test]
fn retention_and_size_finish_in_another_project_while_an_ask_save_is_parked() {
    let home = tempfile::tempdir().unwrap();
    let (repo, mut app, project) = tracker::tracked(home.path());
    let other_repo = crate::git_fixture::init_repo_named(repo.path(), "runtime-services");
    let other = added_project(&mut app, &std::fs::canonicalize(other_repo).unwrap());
    let (owner, agent) = project_agent(&mut app, &other);
    let workspace = super::super::project_agent::workspace(&mut app, &other, "Measured workspace");
    let task = task_id(&tracker::filed(&mut app, &project, "Task with an ask"));
    let store = app.tracker_store().unwrap().clone();
    let ask = add_pending_ask(&store, &store.load_tracker_task(&task).unwrap().unwrap());
    let thread = &app.runs[&owner].agents.by_id(&agent).unwrap().thread;
    let boundary = crate::store::RetentionBoundary {
        thread_id: thread.id.clone(),
        history_start_sequence: 2,
        high_watermark: 2,
    };
    let requested = std::slice::from_ref(&workspace);
    assert_eq!(
        app.workspace_measure_sizes(Some(requested), None),
        requested
    );
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let (ask_gate, dismissing) = park_ask(&handler, &task, &ask);
    let (retained, retention_done) = mpsc::channel();
    let publishing = std::thread::spawn({
        let state = state.clone();
        let agent = agent.clone();
        move || {
            AppState::publish_pruned_boundary(&state, &agent, boundary, 1);
            retained.send(()).unwrap();
        }
    });
    let (sized, size_done) = mpsc::channel();
    let measuring = std::thread::spawn({
        let state = state.clone();
        move || {
            sized
                .send(AppState::measure_next_workspace_size(&state, 123))
                .unwrap()
        }
    });
    let retained_early = retention_done.recv_timeout(WAIT).is_ok();
    let measured_early = size_done.recv_timeout(WAIT) == Ok(true);
    let pending = ask_pending(&store, &ask);
    ask_gate.release();
    publishing.join().unwrap();
    measuring.join().unwrap();
    let dismissed = dismissing.join().unwrap();
    let app = state.lock().unwrap();
    assert!(retained_early && measured_early, "retention finished={retained_early}, size finished={measured_early} while the ask was parked");
    assert!(pending);
    assert_eq!(dismissed["ok"], true, "{dismissed}");
    assert_eq!(
        app.thread_tips(&owner, &[])[0].history_start_sequence,
        Some(2)
    );
    assert_eq!(
        app.workspace_lifecycle[&workspace].size_measured_at_ms,
        Some(123)
    );
}

#[test]
fn retention_and_size_wait_for_their_own_record_and_workspace() {
    use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};

    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let workspace =
        super::super::project_agent::workspace(&mut app, &project, "Measured workspace");
    let boundary = crate::store::RetentionBoundary {
        thread_id: app.runs[&owner]
            .agents
            .by_id(&agent)
            .unwrap()
            .thread
            .id
            .clone(),
        history_start_sequence: 2,
        high_watermark: 2,
    };
    assert_eq!(
        app.workspace_measure_sizes(Some(std::slice::from_ref(&workspace)), None)
            .len(),
        1
    );
    let state = app.shared();
    let _handler = scoped_tracker_handler(&state);
    let record = OwnerChain {
        record: Some(ScopeKey::Run(owner)),
        ..OwnerChain::project(&project)
    };
    let workspace = OwnerChain {
        workspaces: vec![workspace],
        ..OwnerChain::project(project)
    };
    let claims = ScopeSet::builder()
        .shared(&record, ScopeLevel::Record)
        .shared(&workspace, ScopeLevel::Workspace)
        .build();
    let held = state
        .scopes()
        .reserve("test.runtime_owners", claims, None)
        .unwrap();
    let publishing = std::thread::spawn({
        let state = state.clone();
        move || AppState::publish_pruned_boundary(&state, &agent, boundary, 1)
    });
    let measuring = std::thread::spawn({
        let state = state.clone();
        move || AppState::measure_next_workspace_size(&state, 123)
    });
    state.scopes().wait_for_queue_len(2);
    assert!(!publishing.is_finished());
    assert!(!measuring.is_finished());
    drop(held);
    publishing.join().unwrap();
    assert!(measuring.join().unwrap());
}

/// The report's narrow claims stand only for the owner its delivery will
/// write. An owner the project has not bound would be bound (a device write)
/// by `project_ensure_conversation`, so it takes the whole device instead.
#[test]
fn stall_report_claims_take_the_device_for_an_owner_the_project_has_not_bound() {
    let home = tempfile::tempdir().unwrap();
    let (repo, mut app, _) = tracker::tracked(home.path());
    let other = crate::git_fixture::init_repo_named(repo.path(), "other");
    let other = added_project(&mut app, &std::fs::canonicalize(other).unwrap());
    let (owner, _) = project_agent(&mut app, &other);
    app.initialize_read_context();
    let legacy = crate::app::scopes::ScopeSet::legacy_exclusive();
    assert_ne!(
        app.stall_report_claims_for_test(&other),
        legacy,
        "a bound coordinator takes narrow claims"
    );
    app.projects.unbind_entity(&owner);
    assert_eq!(app.project_conversation_run(&other), Some(owner));
    assert_eq!(app.stall_report_claims_for_test(&other), legacy);
}

struct Probe {
    _home: tempfile::TempDir,
    _repo: tempfile::TempDir,
    state: Arc<AppMutex>,
    store: Store,
    owner: String,
    coordinator: String,
    stalling: String,
    ask: String,
    ask_gate: OffLockGateHandle,
    dismissing: std::thread::JoinHandle<Value>,
}

impl Probe {
    /// Task A is in project A. Project C has a coordinator and an idle task
    /// in progress. A's ask save parks last.
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracker::tracked(home.path());
        let other = crate::git_fixture::init_repo_named(repo.path(), "other");
        let other = added_project(&mut app, &std::fs::canonicalize(other).unwrap());
        let (owner, coordinator) = project_agent(&mut app, &other);
        let task_a = task_id(&tracker::filed(&mut app, &project, "Task A"));
        let stalling = in_progress(&mut app, &other, "Idle work");
        let store = app.tracker_store().unwrap().clone();
        let row = store.load_tracker_task(&task_a).unwrap().unwrap();
        let ask = add_pending_ask(&store, &row);
        let state = app.shared();
        let handler = scoped_tracker_handler(&state);
        let (ask_gate, dismissing) = park_ask(&handler, &task_a, &ask);
        Self {
            _home: home,
            _repo: repo,
            state,
            store,
            owner,
            coordinator,
            stalling,
            ask,
            ask_gate,
            dismissing,
        }
    }

    fn stalled(&self, task: &str) -> bool {
        self.store
            .load_tracker_task(task)
            .unwrap()
            .unwrap()
            .stalled
            .is_some()
    }

    fn reports(&self) -> usize {
        let app = self.state.lock().unwrap();
        app.runs[&self.owner]
            .agents
            .by_id(&self.coordinator)
            .unwrap()
            .thread
            .items
            .iter()
            .filter(|item| {
                matches!(item, crate::thread::ThreadItem::Message(message)
                    if message.from_build
                        && message
                            .body
                            .ends_with(crate::templates::STALLED_TASKS_MESSAGE_FOOTER))
            })
            .count()
    }
}

fn in_progress(app: &mut AppState, project: &str, title: &str) -> String {
    let id = task_id(&tracker::filed(app, project, title));
    let store = app.store.as_ref().unwrap();
    let mut task = store.load_tracker_task(&id).unwrap().unwrap();
    task.status = "in_progress".into();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    id
}

fn park_ask(
    handler: &super::super::FrameHandler,
    task: &str,
    ask: &str,
) -> (OffLockGateHandle, std::thread::JoinHandle<Value>) {
    let (gate, parked) = OffLockGate::new();
    let (handler, task, ask) = (handler.clone(), task.to_owned(), ask.to_owned());
    let thread = std::thread::spawn(move || {
        Store::pause_next_dismiss_ask_for_test(gate);
        handler.call(
            SessionSender::detached("probe-parked-ask"),
            req(
                "tasks.dismiss_ask",
                json!({"task_id":task, "comment_id":ask}),
            ),
        )
    });
    parked.wait_for_arrival();
    (parked, thread)
}

fn task_id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_owned()
}

fn now_ms() -> i64 {
    i64::try_from(crate::agent::now_ms()).unwrap()
}
