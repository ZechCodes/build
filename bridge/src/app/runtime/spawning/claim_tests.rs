use super::*;
use crate::agent::{derived_agent_id, AgentRoster};
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::orchestrator::ActiveRun;
use crate::run::RunId;
use std::sync::mpsc;
use std::time::Instant;

const OWNER: &str = "run-spawn";
const GATE: Duration = Duration::from_secs(5);

struct Fixture {
    _home: tempfile::TempDir,
    state: Arc<AppMutex>,
    timer: FrameTimer,
    key: TabKey,
    agent: String,
    choice: ModelChoice,
}

impl Fixture {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let repository = home.path().join("repository");
        std::fs::create_dir(&repository).unwrap();
        let mut app = AppState::new(
            repository,
            home.path().join("trees"),
            "main",
            true,
            "unused",
        );
        let root = AppState::canonical_root(home.path());
        let mut run = ActiveRun::workspace_conversation(
            RunId::new(OWNER),
            OWNER.into(),
            root.clone(),
            ModelChoice::default(),
        );
        run.agents = AgentRoster::with_first(OWNER, Default::default(), "");
        app.runs.insert(OWNER.into(), run);
        app.projects.bind_entity(OWNER.into(), "proj-1".into());
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        let agent = derived_agent_id(OWNER);
        Self {
            _home: home,
            key: TabKey::agent(&root, &agent),
            agent,
            choice: ModelChoice::default(),
            timer: app.frame_clock.frame("agent.deliver"),
            state: Arc::new(AppMutex::new(app)),
        }
    }

    fn request(&self) -> AgentSpawnRequest<'_> {
        AgentSpawnRequest {
            owner: OWNER,
            agent_id: &self.agent,
            conversation_id: &self.agent,
            model_choice: &self.choice,
            force_fresh: false,
            phase: "test",
        }
    }

    fn claim_waited_for(&self, set: ScopeSet) -> bool {
        // The first signal is either contention or successful admission. Release
        // the blocker in both cases so a failed exclusion check cannot hang.
        let held = self.state.scopes().reserve("blocker", set, None).unwrap();
        let (signal, events) = mpsc::channel();
        let decision = std::thread::scope(|threads| {
            let worker = threads.spawn(move || {
                crate::timing::install_test_lock_witness(signal.clone());
                let decision =
                    claim_agent_spawn(&self.state, &self.key, &self.request(), &self.timer);
                signal.send(()).unwrap();
                decision.unwrap()
            });
            events.recv_timeout(GATE).unwrap();
            drop(held);
            worker.join().unwrap()
        });
        self.abandon(decision);
        events.try_recv().is_ok()
    }

    fn abandon(&self, decision: SpawnDecision) {
        let SpawnDecision::Reserved(reserved) = decision else {
            panic!("the claim should be available");
        };
        reserved.holding.abandon(&self.state, (), &self.timer);
        assert_eq!(
            self.state
                .lock()
                .unwrap()
                .session_registry
                .test_counts()
                .claims,
            0
        );
    }
}

fn other_record() -> ScopeSet {
    let other = OwnerChain {
        record: Some(crate::app::scopes::ScopeKey::Run("other".into())),
        ..OwnerChain::project("proj-1")
    };
    ScopeSet::builder()
        .exclusive(&other, ScopeLevel::Record)
        .build()
}

#[test]
fn spawn_claim_does_not_queue_behind_an_unrelated_record() {
    let f = Fixture::new();
    assert!(!f.claim_waited_for(other_record()));
    let owner = f
        .state
        .lock()
        .unwrap()
        .resolve_scope_owner(None, Some(&f.agent))
        .unwrap();
    assert!(f.claim_waited_for(
        ScopeSet::builder()
            .exclusive(&owner, ScopeLevel::Agent)
            .build()
    ));
}

#[test]
fn parked_project_keeps_spawn_admission_device_exclusive() {
    let f = Fixture::new();
    f.state.lock().unwrap().projects.park(serde_json::json!({
        "id": "away", "home_path": f.key.root.join("missing")
    }));
    assert!(f.claim_waited_for(other_record()));
}

#[test]
#[should_panic(expected = "missing exclusive owner scope")]
fn unrelated_record_cannot_take_an_agent_claim() {
    let f = Fixture::new();
    let grant = f
        .state
        .scopes()
        .reserve("unrelated", other_record(), None)
        .unwrap();
    let mut app = f.timer.lock_reserved(&f.state, grant);
    app.session_registry.take_spawn_claim(f.key);
}

#[test]
fn terminal_settlement_leaves_the_agent_completion_pending() {
    let f = Fixture::new();
    let mut app = f.timer.lock(&f.state);
    let agent = app.session_registry.take_spawn_claim(f.key.clone());
    let completion = app.session_registry.spawn_claim_completion(&f.key).unwrap();
    let shell_key = TabKey {
        root: f.key.root.clone(),
        tab_id: app.session_registry.next_terminal_id(),
    };
    let shell = app.session_registry.take_shell_spawn_claim(
        shell_key,
        "proj-1".into(),
        None,
        f.key.root.clone(),
    );
    app.session_registry.settle_spawn_claim(shell);
    assert_eq!(app.session_registry.pending_shell_count(), 0);
    assert!(!completion.wait(Duration::ZERO));
    app.session_registry.settle_spawn_claim(agent);
    assert!(completion.wait(Duration::ZERO));
}

#[test]
fn waiting_agent_reclaims_its_slot_while_an_unrelated_record_is_held() {
    let f = Fixture::new();
    let (agent, completion) = {
        let mut app = f.timer.lock(&f.state);
        let agent = app.session_registry.take_spawn_claim(f.key.clone());
        let completion = app.session_registry.spawn_claim_completion(&f.key).unwrap();
        (agent, completion)
    };
    let unrelated = f
        .state
        .scopes()
        .reserve("unrelated", other_record(), None)
        .unwrap();
    let decision = std::thread::scope(|threads| {
        let (done, result) = mpsc::channel();
        let fixture = &f;
        let waiter = threads.spawn(move || {
            let deadline = Instant::now() + GATE;
            let decision = wait_for_spawn_claim(
                &fixture.state,
                completion,
                &fixture.key,
                &fixture.request(),
                deadline,
                &fixture.timer,
            );
            done.send(decision).unwrap();
        });
        // This can happen either before or after the worker starts waiting.
        // Its completion must stay visible until the worker resumes.
        drop(agent);
        let early = result.recv_timeout(GATE);
        drop(unrelated);
        waiter.join().unwrap();
        early
            .expect("spawn retry should use the agent scope")
            .unwrap()
    });
    f.abandon(decision);
}

#[test]
fn timeout_with_the_claim_still_held_does_not_take_it() {
    let f = Fixture::new();
    let mut app = f.timer.lock(&f.state);
    let agent = app.session_registry.take_spawn_claim(f.key.clone());
    let completion = app.session_registry.spawn_claim_completion(&f.key).unwrap();
    drop(app);
    let deadline = Instant::now() + Duration::from_millis(10);
    let decision = wait_for_spawn_claim(
        &f.state,
        completion,
        &f.key,
        &f.request(),
        deadline,
        &f.timer,
    );
    assert!(matches!(decision, Err(StartFailure::Failed(reason)) if reason.contains("timed out")));
    let mut app = f.state.lock().unwrap();
    assert!(app.session_registry.claim_is_held(&f.key));
    app.session_registry.settle_spawn_claim(agent);
}

struct WarmProbe {
    state: std::sync::Weak<AppMutex>,
    key: TabKey,
    retire: bool,
}

impl crate::harness::AgentSession for WarmProbe {
    fn send_turn(&self, _: &Turn) -> Result<(), crate::harness::HarnessError> {
        unreachable!("only the session status is needed")
    }

    fn status(&self) -> crate::harness::AgentStatus {
        let state = self.state.upgrade().unwrap();
        let mut app = state
            .try_lock()
            .expect("process status under a reservation");
        if self.retire {
            app.session_registry.test_remove_tab(&self.key).unwrap();
        }
        crate::harness::AgentStatus::Working
    }

    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }
    fn exited_within(&self, _: Duration) -> bool {
        false
    }
    fn backdate_last_output(&self, _: Duration) {}
    fn end(&self) {}
}

#[test]
fn warm_spawn_checks_the_process_without_a_reservation_then_rechecks_identity() {
    let f = Fixture::new();
    for retire in [false, true] {
        let tab = Tab {
            tab_id: f.key.tab_id.clone(),
            root: f.key.root.clone(),
            role: crate::app::TabRole::Agent {
                owner: OWNER.into(),
                agent_id: f.agent.clone(),
                provider: f.choice.provider,
            },
            project_source: None,
            created_at: now_rfc3339(),
            session: Arc::new(WarmProbe {
                state: Arc::downgrade(&f.state),
                key: f.key.clone(),
                retire,
            }),
            session_instance: None,
            screen: None,
            live: true,
            end: Default::default(),
            call_sequences: HashMap::new(),
            last_delivered_at: None,
        };
        f.state
            .lock()
            .unwrap()
            .session_registry
            .test_insert_tab(f.key.clone(), tab);
        let decision = claim_agent_spawn(&f.state, &f.key, &f.request(), &f.timer).unwrap();
        if retire {
            f.abandon(decision);
        } else {
            assert!(matches!(decision, SpawnDecision::Live(tab) if tab.wire_id == f.key.tab_id));
        }
    }
}
