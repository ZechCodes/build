//! A plan member resets under its roster, as a run member does. Only a plan
//! with a linked implementation, whose location that implementation can
//! move, still resets under the device.
use super::*;
use crate::app::runtime::agents::scoped::agent_set;
use crate::app::runtime::sessions::McpReadAuthority;
use crate::app::scopes::{observe_queued_scope, Reservation, ScopeSet};
use crate::app::PeersSlot;
use std::sync::mpsc::Receiver;
use std::time::Duration;

const ANSWER: Duration = Duration::from_secs(30);

struct PlanReset {
    _dir: tempfile::TempDir,
    state: Arc<AppMutex>,
    peers: Arc<PeersSlot>,
    params: Value,
    authority: McpReadAuthority,
    unrelated: String,
    unrelated_agent: String,
}

impl PlanReset {
    /// A plan's agent beside an unrelated run. `linked` gives the plan a
    /// current implementation.
    fn new(linked: bool, gate: Option<OffLockGate>) -> Self {
        let (dir, repo) = init_repo();
        let mut app = qa_state(&repo, dir.path());
        app.default_harness = AgentProvider::Claude;
        let plan = if linked {
            planned_run_in_review(&mut app, "linked plan").0
        } else {
            drafting_plan(&mut app, "unlinked plan")
        };
        if app.entity_agents(&plan).unwrap().primary().is_none() {
            let added = app.handle(req("agent.add", json!({ "entity_id": plan })));
            assert_eq!(added["ok"], true, "{added}");
        }
        assert_eq!(app.current_task_implementation(&plan).is_some(), linked);
        let agent = primary_agent_id(&app, &plan);
        let unrelated = adopted_run(&mut app, &repo, dir.path(), "plan-unrelated");
        let unrelated_agent = primary_agent_id(&app, &unrelated);
        app.delivery_queue.clear_queued();
        let params = reset_params(&app, &plan, &agent);
        app.off_lock_gate = gate;
        app.initialize_read_context();
        let peers = app.peers_slot();
        let authority = app.session_registry.mcp_read_authority();
        Self {
            _dir: dir,
            state: app.shared(),
            peers,
            params,
            authority,
            unrelated,
            unrelated_agent,
        }
    }

    /// The unrelated run's own grant, which only a device reservation waits for.
    fn hold_unrelated(&self) -> Reservation {
        let set = {
            let app = self.state.lock().unwrap();
            let context = app.read_context.load();
            let chains = context
                .as_ref()
                .unwrap()
                .delivery_owners(&self.unrelated, Some(&self.unrelated_agent))
                .unwrap();
            agent_set(&chains).unwrap()
        };
        self.state.scopes().reserve("test.hold", set, None).unwrap()
    }

    fn reset(&self, setup: impl FnOnce() + Send + 'static) -> Receiver<Value> {
        let (answered, answers) = std::sync::mpsc::channel();
        let (state, peers) = (Arc::clone(&self.state), Arc::clone(&self.peers));
        let params = self.params.clone();
        std::thread::spawn(move || {
            setup();
            let sender = SessionSender::detached(RESET);
            let timer = FrameClock::new().frame(RESET);
            let _ = answered.send(dispatch_frame(
                &state,
                &peers,
                sender,
                req(RESET, params),
                timer,
            ));
        });
        answers
    }
}

/// A plan drafting in its own workspace, with no implementation yet.
fn drafting_plan(app: &mut AppState, goal: &str) -> String {
    let plan_id = file_legacy_task(app, goal);
    let project_id = app.project_of(&plan_id).unwrap();
    let orch = app.orch_for(&project_id).unwrap().clone();
    let store = app.require_store().unwrap().clone();
    let workspace = orch.prepare_plan_workspace(&plan_id, &store).unwrap();
    let mut active = app.plans.remove(&plan_id).unwrap();
    orch.open_plan_drafting(&mut active, workspace).unwrap();
    app.finish_plan_mutation(plan_id.clone(), active).unwrap();
    plan_id
}

#[test]
fn unlinked_plan_member_reset_never_waits_for_an_unrelated_conversation() {
    let fixture = PlanReset::new(false, None);
    let held = fixture.hold_unrelated();
    let reply = fixture.reset(|| {}).recv_timeout(ANSWER);
    drop(held);
    let reply = reply.expect("a plan member's reset reserved the device");
    assert_eq!(reply["ok"], true, "{reply}");
    assert_ne!(
        reply["result"]["thread_id"],
        fixture.params["expected_thread_id"]
    );
}

#[test]
fn linked_plan_member_reset_still_takes_the_device() {
    let fixture = PlanReset::new(true, None);
    let held = fixture.hold_unrelated();
    let reply = fixture.reset(|| {});
    assert!(
        reply.recv_timeout(Duration::from_millis(300)).is_err(),
        "a linked plan's reset ran beside an unrelated grant"
    );
    // The claim itself waits for the device; settlement's own fallback alone
    // would let the claim fence and retire beside the unrelated grant.
    let conversation = fixture.params["conversation_id"].as_str().unwrap();
    assert!(
        !fixture.authority.load().is_resetting(conversation),
        "a linked plan's reset claimed beside an unrelated grant"
    );
    drop(held);
    let reply = reply.recv_timeout(ANSWER).unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
}

#[test]
fn plan_linked_during_reset_takes_the_device_at_settlement() {
    let (gate, parked) = OffLockGate::new();
    let fixture = PlanReset::new(false, Some(gate));
    let (queued, waits) = std::sync::mpsc::channel();
    let reply = fixture.reset(move || observe_queued_scope(queued));
    parked.wait_for_arrival();

    let plan = fixture.params["entity_id"].as_str().unwrap();
    let conversation = fixture.params["conversation_id"].as_str().unwrap();
    assert!(fixture.authority.load().is_resetting(conversation));
    {
        let mut app = fixture.state.lock().unwrap();
        assert!(app.current_task_implementation(plan).is_none());
        app.runs.get_mut(&fixture.unrelated).unwrap().run.plan_id =
            Some(crate::plan::PlanId::new(plan));
        assert_eq!(
            app.current_task_implementation_id(plan).as_deref(),
            Some(fixture.unrelated.as_str())
        );
    }

    let held = fixture.hold_unrelated();
    parked.release();
    let waited = waits.recv_timeout(ANSWER);
    assert!(fixture.authority.load().is_resetting(conversation));
    drop(held);
    assert_eq!(
        *waited.expect("settlement queues after observing the link"),
        ScopeSet::legacy_exclusive()
    );
    let reply = reply.recv_timeout(ANSWER).unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
    assert_ne!(
        reply["result"]["thread_id"],
        fixture.params["expected_thread_id"]
    );
    assert!(!fixture.authority.load().is_resetting(conversation));
}
