//! The #73 r5 probe: the real creation worker beside a parked ask save.
//!
//! Definitions, as the probe uses them:
//!
//! - **Setup.** Task A's ask save is parked. The real creation worker has an
//!   eligible pending creation, so it really takes the lock and would queue
//!   behind A if it asked for the whole device.
//! - **Passing case.** The creation is in project C, unrelated to A's project.
//!   It reaches its activity and an unrelated move on task B commits, both
//!   while A stays parked. The creation then commits and releases C's
//!   reservation once A is released: cutting the workspace from its base still
//!   takes exclusive Device in `base_sync.rs:576/618` (capture_git_registrations,
//!   claim_cut_sources), which #11 S9 narrows after it puts reservations before
//!   the Git lock.
//! - **Control.** When C is A's project, the creation waits for A.
//! - **Fairness.** A later request on C queues behind the waiting creation.

use super::super::project_agent::added_project;
use super::super::{req, tracker, SessionSender};
use super::{add_pending_ask, ask_pending, scoped_tracker_handler, start_creation_worker};
use crate::api::writes::WriteMetadata;
use crate::app::creation::{admit, PRINCIPAL};
use crate::app::scopes::ScopeKey;
use crate::app::AppMutex;
use crate::store::Store;
use crate::test_support::off_lock::{OffLockGate, OffLockGateHandle};
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(5);

#[test]
fn creation_in_another_project_runs_while_an_ask_save_is_parked() {
    let probe = Probe::new(false);
    probe.wake_worker();
    let reached = probe.creation_reaches_its_activity();
    let moved = probe.move_task_b();
    let moved_in_time = moved.wait(WAIT);
    probe.creation_gate.release();
    let ask_still_parked = probe.ask_is_parked();
    // The workspace cut still holds exclusive Device in base_sync.rs:576/618
    // (#11 S9), so the creation finishes only once A is released.
    probe.ask_gate.release();
    let finished = probe.creation_finishes();
    let released = probe.project_c_is_free();
    let (dismissal, move_reply) = probe.finish(moved);

    assert!(
        reached,
        "the creation in C must not queue behind A's ask save"
    );
    assert!(moved_in_time, "the move on B must commit while A is parked");
    assert!(ask_still_parked, "A stayed parked while C and B ran");
    assert_eq!(finished.as_deref(), Some("succeeded"));
    assert!(released, "the creation must release C's reservation");
    assert_eq!(move_reply["ok"], true, "{move_reply}");
    assert_eq!(dismissal["ok"], true, "{dismissal}");
}

#[test]
fn creation_in_the_parked_asks_project_waits_and_later_requests_queue_behind_it() {
    let probe = Probe::new(true);
    probe.wake_worker();
    let creation_queued = probe.sweep_queued();
    let moved = probe.move_task_b();
    let move_queued = moved.queued(WAIT);
    let reached_early = probe.creation_gate.has_pending_arrival();
    let committed_early = probe.task_b_status() == "done";
    probe.ask_gate.release();
    // An early arrival was consumed above; wait only when there was none, so
    // an over-narrowed claim fails the assertion below, not this wait.
    if !reached_early {
        probe.creation_gate.wait_for_arrival();
    }
    probe.creation_gate.release();
    let finished = probe.creation_finishes();
    let (dismissal, move_reply) = probe.finish(moved);

    assert!(creation_queued, "the creation in A's project waits for A");
    assert!(!reached_early, "the creation must not pass A's ask save");
    assert!(
        move_queued,
        "a later request on C queues behind the creation"
    );
    assert!(!committed_early, "the queued move must not commit early");
    assert_eq!(finished.as_deref(), Some("succeeded"));
    assert_eq!(move_reply["ok"], true, "{move_reply}");
    assert_eq!(dismissal["ok"], true, "{dismissal}");
}

struct Probe {
    _home: tempfile::TempDir,
    _repo: tempfile::TempDir,
    state: Arc<AppMutex>,
    handler: super::super::FrameHandler,
    store: Store,
    worker: (mpsc::SyncSender<()>, mpsc::Receiver<()>),
    task_b: String,
    ask: String,
    project_c: String,
    operation: String,
    ask_gate: OffLockGateHandle,
    creation_gate: OffLockGateHandle,
    dismissing: std::thread::JoinHandle<Value>,
}

impl Probe {
    /// A and B are tasks in one project. C is A's project when `same_project`,
    /// otherwise a second project. A's ask save parks last.
    fn new(same_project: bool) -> Self {
        let home = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracker::tracked(home.path());
        let other = crate::git_fixture::init_repo_named(repo.path(), "other");
        let other = added_project(&mut app, &std::fs::canonicalize(other).unwrap());
        let project_c = if same_project { project.clone() } else { other };
        let task_a = task_id(&tracker::filed(&mut app, &project, "Task A"));
        let task_b = task_id(&tracker::filed(&mut app, &project, "Task B"));
        let store = app.tracker_store().unwrap().clone();
        let row = store.load_tracker_task(&task_a).unwrap().unwrap();
        let ask = add_pending_ask(&store, &row);
        let state = app.shared();
        let handler = scoped_tracker_handler(&state);
        let worker = start_creation_worker(&state);
        let operation = admitted_creation(&state, &project_c);
        let (gate, creation_gate) = OffLockGate::new();
        state.lock().unwrap().creation_activity_pause = Some(gate);
        let (ask_gate, dismissing) = park_ask(&handler, &task_a, &ask);
        Self {
            _home: home,
            _repo: repo,
            state,
            handler,
            store,
            worker,
            task_b,
            ask,
            project_c,
            operation,
            ask_gate,
            creation_gate,
            dismissing,
        }
    }

    fn wake_worker(&self) {
        self.worker.0.try_send(()).unwrap();
    }

    fn sweep_queued(&self) -> bool {
        self.worker.1.recv_timeout(WAIT).is_ok()
    }

    fn creation_reaches_its_activity(&self) -> bool {
        poll(|| self.creation_gate.has_pending_arrival())
    }

    fn move_task_b(&self) -> MoveOnB {
        let (signal, outcome) = mpsc::channel();
        let (handler, task) = (self.handler.clone(), self.task_b.clone());
        let thread = std::thread::spawn(move || {
            crate::timing::install_test_lock_witness(signal);
            handler.call(
                SessionSender::detached("probe-move-b"),
                req("tasks.update", json!({"task_id":task, "status":"done"})),
            )
        });
        MoveOnB { outcome, thread }
    }

    fn task_b_status(&self) -> String {
        self.store
            .load_tracker_task(&self.task_b)
            .unwrap()
            .unwrap()
            .status
    }

    fn creation_state(&self) -> Option<String> {
        let writer = self.store.writer();
        let record = writer.creation_record(PRINCIPAL, &self.operation).unwrap();
        record.map(|record| record.state)
    }

    fn creation_finishes(&self) -> Option<String> {
        poll(|| {
            matches!(
                self.creation_state().as_deref(),
                Some("succeeded" | "failed")
            )
        });
        self.creation_state()
    }

    /// Queued Device waiters (a deferred lifecycle settle) may stand behind
    /// A, so ask whether C is held rather than whether it could be granted.
    fn project_c_is_free(&self) -> bool {
        let key = ScopeKey::Project(self.project_c.clone());
        !self.state.scopes().is_held(&key)
    }

    fn ask_is_parked(&self) -> bool {
        !self.dismissing.is_finished() && ask_pending(&self.store, &self.ask)
    }

    /// Call once A's ask save has been released.
    fn finish(self, moved: MoveOnB) -> (Value, Value) {
        let dismissal = self.dismissing.join().unwrap();
        let reply = moved.thread.join().unwrap();
        (dismissal, reply)
    }
}

/// The move on B: its witness reports a queue, and the channel closes when
/// the request returns.
struct MoveOnB {
    outcome: mpsc::Receiver<()>,
    thread: std::thread::JoinHandle<Value>,
}

impl MoveOnB {
    /// Whether the move returned within `limit` without queueing for a scope.
    fn wait(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        while Instant::now() < deadline {
            match self.outcome.recv_timeout(Duration::from_millis(20)) {
                Err(mpsc::RecvTimeoutError::Disconnected) => return true,
                // A brief app-mutex wait is not a scope queue.
                Ok(()) | Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if self.thread.is_finished() {
                return true;
            }
        }
        false
    }

    fn queued(&self, limit: Duration) -> bool {
        self.outcome.recv_timeout(limit).is_ok()
    }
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

/// Admit a workspace creation as `creation.dispatch` would, without waking
/// the worker.
fn admitted_creation(state: &Arc<AppMutex>, project: &str) -> String {
    let operation = uuid::Uuid::new_v4().to_string();
    let record = admit(
        state,
        "workspace.create",
        json!({"project_id":project, "name":"Probe creation", "isolation":"worktree"}),
        WriteMetadata {
            operation_id: operation.clone(),
            after: None,
        },
    )
    .unwrap();
    let mut app = state.lock().unwrap();
    app.track_creation_workspace(&record.execution);
    app.hold_creation_sources(&record.execution).unwrap();
    operation
}

fn poll(mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

fn task_id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_owned()
}
