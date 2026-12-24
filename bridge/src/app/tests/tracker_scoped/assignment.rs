use super::{add_pending_ask, ask_pending, scoped_tracker_handler};
use crate::app::mcp::{handle_authenticated_mcp_frame, ControlPlane, Turn, MCP_CONTROL_METHOD};
use crate::app::scopes::{OwnerChain, Reservation, ScopeLevel, ScopeSet};
use crate::app::tests::{
    project_agent::project_agent,
    req,
    tracker::{filed, tracked},
    FrameHandler, SessionSender,
};
use crate::app::{AppMutex, AppState};
use crate::store::{DeliveryIntent, Store};
use crate::test_support::off_lock::OffLockGate;
use crate::timing::FrameClock;
use serde_json::{json, Value};
use std::sync::{mpsc, Arc};
use std::time::Duration;

const TOKEN: &str = "assignment-scope-token";
const WAIT: Duration = Duration::from_secs(5);

struct Fixture {
    _home: tempfile::TempDir,
    _repo: tempfile::TempDir,
    app: AppState,
    project: String,
    agent: String,
    task: String,
    other: String,
    ask: String,
    store: Store,
}

impl Fixture {
    fn new() -> Self {
        Self::with_coordinator(true)
    }

    fn with_coordinator(warm: bool) -> Self {
        let home = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracked(home.path());
        let agent = if warm {
            let (_, agent) = project_agent(&mut app, &project);
            app.test_install_mcp_token(agent.clone(), TOKEN.into());
            agent
        } else {
            assert!(app.project_conversation_run(&project).is_none());
            String::new()
        };
        let [task, other] = ["Assignment", "Independent ask"].map(|title| {
            filed(&mut app, &project, title)["id"]
                .as_str()
                .unwrap()
                .to_owned()
        });
        let store = app.tracker_store().unwrap().clone();
        let ask = add_pending_ask(&store, &store.load_tracker_task(&other).unwrap().unwrap());
        Self {
            _home: home,
            _repo: repo,
            app,
            project,
            agent,
            task,
            other,
            ask,
            store,
        }
    }

    fn failed_assignment(&mut self) -> DeliveryIntent {
        let blocker = filed(&mut self.app, &self.project, "Assignment prerequisite");
        for (method, params) in [
            (
                "tasks.waiting_on.add",
                json!({"task_id":self.task, "waiting_on":[blocker["id"]]}),
            ),
            (
                "tasks.assign",
                json!({"task_id":self.task, "assignee":{"kind":"agent", "agent_id":self.agent}}),
            ),
            (
                "tasks.update",
                json!({"task_id":blocker["id"], "status":"done"}),
            ),
        ] {
            let reply = self.app.handle(req(method, params));
            assert_eq!(reply["ok"], true, "{method}: {reply}");
        }
        while self.store.reconcile_waiting_on(100).unwrap().pending {}
        let saved = self
            .store
            .current_delivery_intent(&self.task)
            .unwrap()
            .unwrap();
        assert_eq!(saved.state, "queued");
        assert!(self
            .store
            .fail_delivery_intent(&saved.id, saved.generation, "test delivery failure")
            .unwrap());
        saved
    }

    fn finish(mut self) -> SharedFixture {
        self.app.initialize_read_context();
        self.app.initialize_snapshot_projection();
        let control = ControlPlane::new(&self.app);
        let clock = self.app.frame_clock.clone();
        let state = self.app.shared();
        let handler = scoped_tracker_handler(&state);
        SharedFixture {
            _home: self._home,
            _repo: self._repo,
            state,
            handler,
            control,
            clock,
            project: self.project,
            agent: self.agent,
            task: self.task,
            other: self.other,
            ask: self.ask,
            store: self.store,
        }
    }
}

struct SharedFixture {
    _home: tempfile::TempDir,
    _repo: tempfile::TempDir,
    state: Arc<AppMutex>,
    handler: FrameHandler,
    control: Arc<ControlPlane>,
    clock: Arc<FrameClock>,
    project: String,
    agent: String,
    task: String,
    other: String,
    ask: String,
    store: Store,
}

impl SharedFixture {
    fn reserve_task(&self, task: &str) -> Reservation {
        let owner = OwnerChain {
            task: Some(task.into()),
            ..OwnerChain::project(&self.project)
        };
        self.reserve(&owner, ScopeLevel::Task)
    }

    fn reserve(&self, owner: &OwnerChain, level: ScopeLevel) -> Reservation {
        let set = ScopeSet::builder().exclusive(owner, level).build();
        self.state
            .scopes()
            .reserve("test.assignment", set, None)
            .unwrap()
    }

    fn rpc(&self, method: &str, params: Value) -> Value {
        self.handler.call(
            SessionSender::detached("assignment-scope"),
            req(method, params),
        )
    }

    fn mcp(&self, request: Value) -> Value {
        let frame = json!({"task_id":self.agent, "session_token":TOKEN, "request":request});
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let timer = self.clock.frame(MCP_CONTROL_METHOD);
                let mut turn = Turn::take(&self.control, &timer).await;
                handle_authenticated_mcp_frame(&self.state, &frame, &timer, &mut turn)
                    .await
                    .unwrap()
            })
    }

    fn dismiss(&self) -> Value {
        self.rpc(
            "tasks.dismiss_ask",
            json!({"task_id":self.other,"comment_id":self.ask}),
        )
    }
}

#[test]
fn user_assignment_commits_while_an_unrelated_task_is_reserved() {
    let fixture = Fixture::new().finish();
    let unrelated = fixture.reserve_task(&fixture.other);
    let (send, recv) = mpsc::channel();
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let reply = fixture.rpc(
                "tasks.assign",
                json!({"task_id":fixture.task,"assignee":{"kind":"user"}}),
            );
            send.send(reply).unwrap();
        });
        let during_reservation = recv.recv_timeout(WAIT);
        drop(unrelated);
        let reply = during_reservation.expect("assignment waited for the unrelated task");
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["result"]["task"]["assignee"]["kind"], "user");
    });
}

#[test]
fn agent_assignment_waits_for_its_recipient_without_holding_the_device() {
    let fixture = Fixture::new().finish();
    let recipient = fixture
        .state
        .lock()
        .unwrap()
        .resolve_scope_owner(None, Some(&fixture.agent))
        .unwrap();
    let grant = fixture.reserve(&recipient, ScopeLevel::Record);
    assert_independent_ask_while_waiting(&fixture, grant, || {
        fixture.rpc(
            "tasks.assign",
            json!({"task_id":fixture.task,"assignee":{"kind":"agent","agent_id":fixture.agent}}),
        )
    });
    assert_eq!(
        fixture
            .store
            .current_delivery_intent(&fixture.task)
            .unwrap()
            .unwrap()
            .state,
        "delivered"
    );
}

#[test]
fn cold_project_assignment_provisions_without_blocking_an_unrelated_ask() {
    let fixture = Fixture::with_coordinator(false).finish();
    let (gate, scratch) = OffLockGate::new();
    let (send, recv) = mpsc::channel();
    std::thread::scope(|scope| {
        let assignment = scope.spawn(|| {
            crate::app::projects::pause_project_scratch_creation(gate);
            fixture.rpc(
                "tasks.assign",
                json!({"task_id":fixture.task,"assignee":{"kind":"project_agent"}}),
            )
        });
        scratch.wait_for_arrival();
        scope.spawn(|| send.send(fixture.dismiss()).unwrap());
        let dismissed = recv.recv_timeout(WAIT);
        let pending_before_release = ask_pending(&fixture.store, &fixture.ask);
        let intent = fixture
            .store
            .current_delivery_intent(&fixture.task)
            .unwrap()
            .unwrap();
        let posted_before_release = fixture.store.operation(&intent.operation_id).unwrap();
        scratch.release();
        let result = assignment.join().unwrap();
        assert_eq!(result["ok"], true, "{result}");
        assert_eq!(
            dismissed.expect("cold assignment blocked an unrelated ask")["ok"],
            true
        );
        assert!(!pending_before_release);
        assert!(posted_before_release.is_none());
        let settled = fixture
            .store
            .load_delivery_intent(&intent.id)
            .unwrap()
            .unwrap();
        assert_eq!(settled.state, "delivered");
        let receipt = fixture
            .store
            .operation(&intent.operation_id)
            .unwrap()
            .unwrap();
        assert_eq!(result["result"]["dispatch"]["agent_id"], receipt.agent_id);
    });
}

#[test]
fn authenticated_assignment_to_a_new_worker_honors_tracking_and_leaves_the_level() {
    let mut fixture = Fixture::new();
    let unwatched = fixture
        .app
        .handle(req("tasks.unwatch", json!({"task_id":fixture.task})));
    assert_eq!(unwatched["ok"], true, "{unwatched}");
    let fixture = fixture.finish();
    let reply = fixture.mcp(json!({
        "action":"tracker_assign_task", "task_id":fixture.task, "track":true, "notify_user":true,
        "assignee":{"kind":"new_project_agent","agent_name":"Scoped assignment worker"},
    }));
    assert_eq!(reply["ok"], true, "{reply}");
    let worker = reply["result"]["dispatch"]["agent_id"].as_str().unwrap();
    let row = fixture
        .store
        .load_tracker_task(&fixture.task)
        .unwrap()
        .unwrap();
    assert_eq!(row.level(), crate::alert::AttentionLevel::Muted);
    assert!(row.trackers.iter().any(|tracker| tracker == worker));
    assert!(row.trackers.contains(&fixture.agent));
    assert_eq!(reply["result"]["task"]["trackers"], json!(row.trackers));
    assert_ne!(reply["result"]["task"]["watched"], true);
}

#[test]
fn rpc_retry_waits_for_its_task_without_holding_the_device() {
    retry_does_not_hold_device(false);
}

#[test]
fn authenticated_mcp_retry_waits_for_its_task_without_holding_the_device() {
    retry_does_not_hold_device(true);
}

fn retry_does_not_hold_device(mcp: bool) {
    let mut fixture = Fixture::new();
    let failed = fixture.failed_assignment();
    let fixture = fixture.finish();
    let grant = fixture.reserve_task(&fixture.task);
    assert_independent_ask_while_waiting(&fixture, grant, || {
        let params = json!({"task_id":fixture.task,"retry_deferred_id":failed.id});
        if mcp {
            let mut request = params;
            request["action"] = json!("tracker_retry_task_delivery");
            fixture.mcp(request)
        } else {
            fixture.rpc("tasks.assign", params)
        }
    });
    let retried = fixture
        .store
        .load_delivery_intent(&failed.id)
        .unwrap()
        .unwrap();
    assert_eq!(retried.state, "queued");
    assert_eq!(retried.generation, failed.generation);
}

fn assert_independent_ask_while_waiting(
    fixture: &SharedFixture,
    grant: Reservation,
    operation: impl FnOnce() -> Value + Send,
) {
    let (send, recv) = mpsc::channel();
    std::thread::scope(|scope| {
        let task = scope.spawn(operation);
        fixture.state.scopes().wait_for_queue_len(1);
        scope.spawn(|| send.send(fixture.dismiss()).unwrap());
        let dismissed = recv.recv_timeout(WAIT);
        let pending_before_release = ask_pending(&fixture.store, &fixture.ask);
        drop(grant);
        let reply = task.join().unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(
            dismissed.expect("the waiting operation blocked an unrelated request")["ok"],
            true
        );
        assert!(!pending_before_release);
    });
}
