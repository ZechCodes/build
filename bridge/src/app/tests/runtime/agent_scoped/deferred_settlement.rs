//! Work an MCP tool defers settles under the grant its tool was dispatched
//! with, not the device. Drive the real socket path through the unlocked run.
use super::*;
use crate::app::git::deferred::{DeferredGit, DeferredGitWork};
use crate::app::mcp::{
    authenticated_mcp_owner, handle_authenticated_mcp_frame, handle_coding_mcp_frame,
    AddressedSession, ControlPlane, McpConversationGeneration, Turn as ControlTurn,
    MCP_CONTROL_METHOD,
};
use crate::app::runtime::agents::scoped::agent_set;
use crate::app::scopes::{Reservation, ScopeKey, ScopeMode, ScopeSet};
use crate::app::tests::tracker::{filed, tracked};
use crate::app::tests::tracker_tools::coding_agent;
use crate::app::DeferredWork;
use crate::mcp::BridgeAction;
use crate::store::Store;
use crate::timing::FrameClock;
use std::sync::mpsc::{Receiver, Sender};

const ANSWER: Duration = Duration::from_secs(30);
const TOKEN: &str = "deferred-settlement-token";

/// Everything the test needs from the state is read before any grant is
/// held: taking the app lock waits on every grant.
struct Settling {
    _home: tempfile::TempDir,
    _root: tempfile::TempDir,
    state: Arc<AppMutex>,
    store: Store,
    clock: Arc<FrameClock>,
    plane: Arc<ControlPlane>,
    caller: ScopeSet,
    unrelated: ScopeSet,
    frame: Value,
    generation: McpConversationGeneration,
    arrival: Receiver<()>,
    release: Sender<()>,
}

impl Settling {
    /// A coding agent labels a task of its project, beside an unrelated
    /// agent. The tool parks external work that waits for `release`.
    fn new() -> Self {
        Self::deferring(|arrived, released| {
            DeferredWork::External(Box::new(move || {
                arrived.send(()).unwrap();
                released.recv().unwrap();
                Ok(json!({ "deferred": "settled" }))
            }))
        })
    }

    /// The same, parking registry work: settling it reconciles the device
    /// registry, which only Device covers.
    fn registry() -> Self {
        Self::deferring(|arrived, released| {
            DeferredWork::Git(Box::new(DeferredGit {
                call: Box::new(RegistryProbe { arrived, released }),
                params: Value::Null,
                invalidates: false,
                registry_change: true,
                gate: None,
            }))
        })
    }

    fn deferring(probe: impl FnOnce(Sender<()>, Receiver<()>) -> DeferredWork) -> Self {
        let root = tempfile::tempdir().unwrap();
        let state_root = std::fs::canonicalize(root.path()).unwrap();
        let (home, mut app, project_id) = tracked(&state_root);
        let caller = coding_agent(&mut app, &project_id, "settle-caller");
        let unrelated = coding_agent(&mut app, &project_id, "settle-unrelated");
        let task = filed(&mut app, &project_id, "Settled under its grant");
        app.delivery_queue.clear_queued();
        app.test_install_mcp_token(caller.1.clone(), TOKEN.into());
        let frame = json!({
            "task_id": caller.1, "session_token": TOKEN,
            "request": BridgeAction::TrackerLabelTask {
                task_id: task["id"].as_str().unwrap().into(),
                add: vec!["settled".into()],
                remove: Vec::new(),
                track: None,
            },
        });
        let authenticated = authenticated_mcp_owner(&frame, &app.session_registry).unwrap();
        let Some(AddressedSession::Coding(generation)) =
            app.addressed_session(authenticated.into())
        else {
            panic!("a coding endpoint")
        };
        let (arrived, arrival) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        app.returned_work_probe = Some(probe(arrived, released));
        app.initialize_read_context();
        let (caller, unrelated) = (agent_grant(&app, &caller), agent_grant(&app, &unrelated));
        let (clock, plane) = (Arc::clone(&app.frame_clock), ControlPlane::new(&app));
        let store = app.store.as_ref().unwrap().clone();
        Self {
            _home: home,
            _root: root,
            state: app.shared(),
            store,
            clock,
            plane,
            caller,
            unrelated,
            frame,
            generation,
            arrival,
            release,
        }
    }

    fn hold(&self, set: &ScopeSet) -> Reservation {
        self.state
            .scopes()
            .reserve("test.hold", set.clone(), None)
            .unwrap()
    }

    /// Send the frame through the socket path and wait for its deferral to
    /// arrive off the lock.
    fn dispatch(&self) -> Receiver<Option<Value>> {
        self.send(false)
    }

    /// The same frame through the whole authenticated handler, which ends
    /// the frame after its delivery drain.
    fn dispatch_authenticated(&self) -> Receiver<Option<Value>> {
        self.send(true)
    }

    fn send(&self, authenticated: bool) -> Receiver<Option<Value>> {
        let (answered, answers) = std::sync::mpsc::channel();
        let (state, plane, frame, generation) = (
            Arc::clone(&self.state),
            Arc::clone(&self.plane),
            self.frame.clone(),
            self.generation.clone(),
        );
        let timer = self.clock.frame(MCP_CONTROL_METHOD);
        std::thread::spawn(move || {
            let reply = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let mut turn = ControlTurn::take(&plane, &timer).await;
                    if authenticated {
                        return handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn)
                            .await;
                    }
                    handle_coding_mcp_frame(&state, &frame, &generation, &timer, &mut turn).await
                });
            let _ = answered.send(reply);
        });
        self.arrival.recv_timeout(ANSWER).expect("the deferral ran");
        answers
    }

    /// Leave a registry change pending under `set` alone, as narrow work
    /// beside the parked tool would.
    fn mark_dirty_under(&self, set: &ScopeSet) {
        let timer = self.clock.frame("test.mark_dirty");
        let app = self
            .state
            .reserve_dispatch(&timer, || Some(set.clone()))
            .unwrap();
        assert!(!app
            .reservation()
            .covers(&ScopeKey::Device, ScopeMode::Exclusive));
        app.mark_device_lifecycle_dirty().unwrap();
    }

    /// Read from the store, not the app: taking the app lock settles too.
    fn registry_marked(&self) -> bool {
        let markers = self.store.writer().device_registry_markers().unwrap();
        markers
            .iter()
            .any(|(kind, key, _)| kind == "registry" && key == "lifecycle")
    }
}

/// Registry git work that waits for the test before it answers.
struct RegistryProbe {
    arrived: Sender<()>,
    released: Receiver<()>,
}

impl DeferredGitWork for RegistryProbe {
    fn run(&self, _: &Value) -> Result<Value, String> {
        self.arrived.send(()).unwrap();
        self.released.recv().unwrap();
        Ok(json!({ "deferred": "settled" }))
    }

    fn invalidate(&self, _: &mut AppState) {}
}

fn agent_grant(app: &AppState, (owner, agent): &(String, String)) -> ScopeSet {
    let context = app.read_context.load();
    agent_set(
        &context
            .as_ref()
            .unwrap()
            .delivery_owners(owner, Some(agent))
            .unwrap(),
    )
    .unwrap()
}

fn settled(reply: Option<Value>) {
    let reply = reply.expect("the tool answers");
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["result"]["deferred"], "settled", "{reply}");
}

#[test]
fn deferred_mcp_settlement_never_waits_for_an_unrelated_agent_grant() {
    let fixture = Settling::new();
    // Held from before dispatch: a device-wide dispatch would wait here too.
    let held = fixture.hold(&fixture.unrelated);
    let answers = fixture.dispatch();
    fixture.release.send(()).unwrap();
    let reply = answers.recv_timeout(ANSWER);
    drop(held);
    settled(reply.expect("settlement waited for an unrelated agent's grant"));
}

#[test]
fn deferred_mcp_settlement_waits_for_a_grant_on_its_own_agent() {
    let fixture = Settling::new();
    let answers = fixture.dispatch();
    let held = fixture.hold(&fixture.caller);
    fixture.release.send(()).unwrap();
    assert!(
        answers.recv_timeout(Duration::from_millis(300)).is_err(),
        "settlement ran beside a grant on the calling agent"
    );
    drop(held);
    settled(answers.recv_timeout(ANSWER).unwrap());
}

#[test]
fn deferred_mcp_registry_work_settles_under_the_device() {
    let fixture = Settling::registry();
    // Held from before dispatch: only Device waits for an unrelated agent.
    let held = fixture.hold(&fixture.unrelated);
    let answers = fixture.dispatch();
    fixture.release.send(()).unwrap();
    assert!(
        answers.recv_timeout(Duration::from_millis(300)).is_err(),
        "registry work settled under the narrow grant it was dispatched with"
    );
    drop(held);
    settled(answers.recv_timeout(ANSWER).unwrap());
}

#[test]
fn narrow_mcp_dispatch_leaves_its_reconcile_to_a_device_settle() {
    let fixture = Settling::new();
    // Held from before dispatch: Device waits for it, the narrow tool does not.
    let held = fixture.hold(&fixture.unrelated);
    let answers = fixture.dispatch_authenticated();
    // Dirty only once admitted, so the tool keeps its narrow grant.
    fixture.mark_dirty_under(&fixture.caller);
    assert!(fixture.registry_marked());
    fixture.release.send(()).unwrap();
    let reply = answers.recv_timeout(ANSWER);
    let reconciled_under_the_narrow_grant = !fixture.registry_marked();
    drop(held);
    settled(reply.expect("the tool waited for an unrelated agent's grant"));
    assert!(
        !reconciled_under_the_narrow_grant,
        "the device registry reconciled under the tool's narrow grant"
    );
    let deadline = std::time::Instant::now() + ANSWER;
    while fixture.registry_marked() {
        assert!(
            std::time::Instant::now() < deadline,
            "the Device settle never reconciled"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}
