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
//!   reservation while A is still parked: the workspace cut reads its
//!   device-wide registries under shared Device (#11 S9).
//! - **Control.** When C is A's project, the creation waits for A.
//! - **Fairness.** A later request on C queues behind the waiting creation.
//! - **Conflict.** Project D is removing a workspace whose source is a linked
//!   checkout of C's repository. C reaches its activity while A's ask is
//!   parked, then refuses the cut while D's removal is still in flight.
//! - **Cut first.** The reverse order: while a cut of C's repository holds
//!   its source-sync leases, deleting the workspace in project D refuses.

use super::super::project_agent::added_project;
use super::super::workflow::lifecycle_offlock::frame_on_a_thread as frame;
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
fn global_fences_workspace_shell_admission_stays_scoped_during_creation_and_reclaim() {
    use crate::app::runtime::terminals::Selector;

    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracker::tracked(home.path());
    let workspace = super::super::project_agent::workspace(&mut app, &project, "Shell");
    let other = crate::git_fixture::init_repo_named(home.path(), "reclaim-repository");
    let other_project = added_project(&mut app, &other);
    let reclaim = super::super::project_agent::workspace(&mut app, &other_project, "Reclaim");
    let state = app.shared();
    let mut app = state.lock().unwrap();
    let selector = Selector::Workspace(workspace);
    assert!(
        app.shell_claim_scope(&selector).is_some(),
        "warm shell scope"
    );
    app.track_creation_workspace(&json!({
        "workspace": {"id": "new-workspace", "root": home.path().join("pending")}
    }));
    app.reserve_workspace_for_test(&reclaim);
    assert!(
        app.shell_claim_scope(&selector).is_some(),
        "unrelated creation and reclaim must leave the shell on its workspace scope"
    );
}

#[test]
fn creation_in_another_project_runs_while_an_ask_save_is_parked() {
    let probe = Probe::new(Placement::OtherProject);
    probe.wake_worker();
    let reached = probe.creation_reaches_its_activity();
    let moved = probe.move_task_b();
    let moved_in_time = moved.wait(WAIT);
    probe.creation_gate.release();
    let finished = probe.creation_finishes();
    // The worker records the outcome before its final creation.release section.
    // C must become free before the ask gate opens.
    let released = poll(|| probe.project_c_is_free());
    let ask_still_parked = probe.ask_is_parked();
    probe.ask_gate.release();
    let (dismissal, move_reply) = probe.finish(moved);

    assert!(
        reached,
        "the creation in C must not queue behind A's ask save"
    );
    assert!(moved_in_time, "the move on B must commit while A is parked");
    assert_eq!(
        finished.as_deref(),
        Some("succeeded"),
        "the creation in C must finish while A is parked"
    );
    assert!(released, "the creation must release C's reservation");
    assert!(ask_still_parked, "A stayed parked while C and B ran");
    assert_eq!(move_reply["ok"], true, "{move_reply}");
    assert_eq!(dismissal["ok"], true, "{dismissal}");
}

#[test]
fn creation_in_the_parked_asks_project_waits_and_later_requests_queue_behind_it() {
    let probe = Probe::new(Placement::SameProject);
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

#[test]
fn creation_beside_a_removal_of_its_shared_repository_refuses() {
    let probe = Probe::new(Placement::BesideSharedRepositoryRemoval);
    probe.wake_worker();
    let reached = probe.creation_reaches_its_activity();
    let ask_still_parked = probe.ask_is_parked();
    probe.creation_gate.release();
    // Failed creation still cleans up its resources under Device.
    probe.ask_gate.release();
    let finished = probe.creation_finishes();
    let execution = probe.creation_execution();
    let released = poll(|| probe.project_c_is_free());
    let moved = probe.move_task_b();
    let (dismissal, move_reply) = probe.finish(moved);

    assert!(reached, "the creation in C must reach its activity");
    assert_eq!(
        finished.as_deref(),
        Some("failed"),
        "the cut must refuse the in-flight removal of C's repository: {execution}"
    );
    assert!(execution.contains(crate::reclaim::BUSY), "{execution}");
    assert!(
        ask_still_parked,
        "the cut reached its activity while A was parked"
    );
    assert!(
        released,
        "the refused creation must release C's reservation"
    );
    assert_eq!(move_reply["ok"], true, "{move_reply}");
    assert_eq!(dismissal["ok"], true, "{dismissal}");
}

#[test]
fn disjoint_removal_reaches_git_beside_a_parked_ask_and_pending_removal() {
    let home = tempfile::tempdir().unwrap();
    let (repo, mut app, project) = tracker::tracked(home.path());
    let other = crate::git_fixture::init_repo_named(repo.path(), "second-removal");
    let other = added_project(&mut app, &std::fs::canonicalize(other).unwrap());
    let first = super::super::project_agent::workspace(&mut app, &project, "First removal");
    let second = super::super::project_agent::workspace(&mut app, &other, "Second removal");
    let task = task_id(&tracker::filed(&mut app, &project, "Task with an ask"));
    let store = app.tracker_store().unwrap().clone();
    let ask = add_pending_ask(&store, &store.load_tracker_task(&task).unwrap().unwrap());
    let state = app.shared();
    let handler = scoped_tracker_handler(&state);
    let pending = start_removal(&state, &first);
    let (gate, deleting) = OffLockGate::new();
    state.lock().unwrap().off_lock_gate = Some(gate);
    let (ask_gate, dismissing) = park_ask(&handler, &task, &ask);
    let deletion = std::thread::spawn(move || {
        handler.call(
            SessionSender::detached("second-removal"),
            req("workspace.delete", json!({"workspace_id":second})),
        )
    });
    let reached = poll(|| deleting.has_pending_arrival());
    let ask_still_pending = ask_pending(&store, &ask);
    ask_gate.release();
    if !reached {
        deleting.wait_for_arrival();
    }
    deleting.release();
    let dismissed = dismissing.join().unwrap();
    let removed = deletion.join().unwrap();
    let first = pending.finish();
    assert!(
        reached,
        "the disjoint removal must reach Git while the ask is parked"
    );
    assert!(ask_still_pending);
    for reply in [dismissed, removed, first] {
        assert_eq!(reply["ok"], true, "{reply}");
    }
}

/// Cut first: a workspace cut of C's repository holds its source-sync
/// leases, so deleting a workspace on a linked checkout of that repository
/// (project D) refuses until the creation has finished.
#[test]
fn removal_beside_a_cut_of_its_shared_repository_refuses() {
    let home = tempfile::tempdir().unwrap();
    let (repo, mut app, _project) = tracker::tracked(home.path());
    let other = crate::git_fixture::init_repo_named(repo.path(), "other");
    let other = std::fs::canonicalize(other).unwrap();
    let removed = workspace_on_a_linked_checkout(&mut app, &other, home.path());
    let project_c = added_project(&mut app, &other);
    let state = app.shared();
    let (gate, cut) = OffLockGate::new();
    state.lock().unwrap().off_lock_workspace_prepared_gate = Some(gate);
    let created = frame(
        &state,
        "probe-cut",
        "workspace.create",
        json!({"project_id": project_c, "name": "Cut first", "isolation": "worktree"}),
    );
    cut.wait_for_arrival();
    let refused = frame(
        &state,
        "probe-refused-removal",
        "workspace.delete",
        json!({"workspace_id": removed}),
    )
    .recv_timeout(WAIT)
    .expect("the deletion answers while the cut is parked");
    cut.release();
    let created = created.recv_timeout(WAIT).expect("the creation answers");
    let deleted = frame(
        &state,
        "probe-removal",
        "workspace.delete",
        json!({"workspace_id": removed}),
    )
    .recv_timeout(WAIT)
    .expect("the deletion answers");

    assert_eq!(refused["ok"], false, "{refused}");
    assert!(
        refused.to_string().contains(crate::reclaim::BUSY),
        "the removal must see the cut's lease on its repository: {refused}"
    );
    assert_eq!(created["ok"], true, "{created}");
    assert_eq!(deleted["ok"], true, "{deleted}");
}

#[derive(Clone, Copy, PartialEq)]
enum Placement {
    SameProject,
    OtherProject,
    BesideSharedRepositoryRemoval,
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
    removal: Option<ParkedRemoval>,
}

impl Probe {
    /// A and B are tasks in one project. C is A's project for
    /// `SameProject`, otherwise a second project. A's ask save parks last.
    fn new(placement: Placement) -> Self {
        let home = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracker::tracked(home.path());
        let other = crate::git_fixture::init_repo_named(repo.path(), "other");
        let other = std::fs::canonicalize(other).unwrap();
        let linked_workspace = (placement == Placement::BesideSharedRepositoryRemoval)
            .then(|| workspace_on_a_linked_checkout(&mut app, &other, home.path()));
        let other = added_project(&mut app, &other);
        let project_c = if placement == Placement::SameProject {
            project.clone()
        } else {
            other
        };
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
        let removal = linked_workspace.map(|workspace| start_removal(&state, &workspace));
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
            removal,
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

    /// The recorded execution and outcome of a finished creation.
    fn creation_execution(&self) -> String {
        let writer = self.store.writer();
        let record = writer.creation_record(PRINCIPAL, &self.operation).unwrap();
        record.map_or_else(String::new, |record| {
            format!(
                "{} {}",
                record.execution,
                record.outcome.unwrap_or_default()
            )
        })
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
        if let Some(removal) = self.removal {
            let deleted = removal.finish();
            assert_eq!(deleted["ok"], true, "{deleted}");
        }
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

/// A workspace in project D, whose source is a linked checkout of
/// `repository`: the two share one common Git directory.
fn workspace_on_a_linked_checkout(
    app: &mut crate::app::AppState,
    repository: &std::path::Path,
    home: &std::path::Path,
) -> String {
    let linked = home.join("linked-checkout");
    crate::git_fixture::git_in(
        repository,
        &[
            "worktree",
            "add",
            "-b",
            "linked-base",
            linked.to_str().unwrap(),
        ],
    );
    let project_d = app.add_project(linked, "linked-base".into());
    super::super::project_agent::workspace(app, &project_d, "Removed")
}

/// A workspace deletion parked in its lock-free Git removal, holding its
/// removal lease.
struct ParkedRemoval {
    gate: OffLockGateHandle,
    reply: mpsc::Receiver<Value>,
}

/// Delete the workspace through its scoped route and park the deletion at
/// its Git removal.
fn start_removal(state: &Arc<AppMutex>, workspace: &str) -> ParkedRemoval {
    let (gate, handle) = OffLockGate::new();
    state.lock().unwrap().off_lock_gate = Some(gate);
    let reply = frame(
        state,
        "probe-removal",
        "workspace.delete",
        json!({"workspace_id": workspace}),
    );
    handle.wait_for_arrival();
    state.lock().unwrap().off_lock_gate = None;
    ParkedRemoval {
        gate: handle,
        reply,
    }
}

impl ParkedRemoval {
    fn finish(self) -> Value {
        self.gate.release();
        self.reply.recv_timeout(WAIT).expect("the deletion answers")
    }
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
