//! Reset reserves only its conversation's members, for the claim and again
//! for settlement. Drive the real RPC path through the unlocked interval.
use super::*;
use crate::app::runtime::agents::scoped::agent_set;
use crate::app::scopes::Reservation;
use crate::app::PeersSlot;
use std::sync::mpsc::Receiver;
use std::time::Duration;

const ANSWER: Duration = Duration::from_secs(30);

struct Shared {
    _dir: tempfile::TempDir,
    state: Arc<AppMutex>,
    // Fetching the slot takes the device; a held grant would block it.
    peers: Arc<PeersSlot>,
    owner: String,
    canonical: String,
    alias_owner: String,
    alias: String,
    unrelated: String,
    params: Value,
}

impl Shared {
    /// A canonical conversation with an alias in another run, beside an
    /// unrelated run. The reset pauses after its claim when `paused`.
    fn new(gate: Option<OffLockGate>) -> Self {
        let (dir, repo) = init_repo();
        let mut app = qa_state(&repo, dir.path());
        app.default_harness = AgentProvider::Claude;
        let owner = adopted_run(&mut app, &repo, dir.path(), "narrow-owner");
        let canonical = primary_agent_id(&app, &owner);
        let alias_owner = adopted_run(&mut app, &repo, dir.path(), "narrow-alias");
        let alias = primary_agent_id(&app, &alias_owner);
        let unrelated = adopted_run(&mut app, &repo, dir.path(), "narrow-unrelated");
        app.edit_agent_record("bind alias", &alias_owner, &alias, |agent| {
            agent.bind_conversation(&canonical);
        });
        app.delivery_queue.clear_queued();
        let params = reset_params(&app, &owner, &canonical);
        app.off_lock_gate = gate;
        app.initialize_read_context();
        let peers = app.peers_slot();
        Self {
            _dir: dir,
            peers,
            state: app.shared(),
            owner,
            canonical,
            alias_owner,
            alias,
            unrelated,
            params,
        }
    }

    fn reserve_agent(&self, owner: &str, agent: &str) -> Reservation {
        let set = {
            let app = self.state.lock().unwrap();
            let context = app.read_context.load();
            agent_set(
                &context
                    .as_ref()
                    .unwrap()
                    .delivery_owners(owner, Some(agent))
                    .unwrap(),
            )
            .unwrap()
        };
        self.state.scopes().reserve("test.hold", set, None).unwrap()
    }

    fn frame(&self, method: &'static str, params: Value) -> Receiver<Value> {
        let (answered, answers) = std::sync::mpsc::channel();
        let (state, peers) = (Arc::clone(&self.state), Arc::clone(&self.peers));
        std::thread::spawn(move || {
            let sender = SessionSender::detached(method);
            let timer = FrameClock::new().frame(method);
            let _ = answered.send(dispatch_frame(
                &state,
                &peers,
                sender,
                req(method, params),
                timer,
            ));
        });
        answers
    }

    fn reset(&self) -> Receiver<Value> {
        self.frame(RESET, self.params.clone())
    }

    fn thread_id(&self) -> String {
        let app = self.state.lock().unwrap();
        app.agent_conversation(&self.owner, None)
            .unwrap()
            .id
            .clone()
    }

    fn post(&self, owner: &str, agent: &str, operation: &'static str) -> Value {
        let thread = {
            let app = self.state.lock().unwrap();
            app.agent_conversation(owner, Some(agent))
                .unwrap()
                .id
                .clone()
        };
        self.frame(
            "thread.post",
            json!({
                "entity_id": owner, "agent_id": agent, "operation_id": operation,
                "body": operation, "thread_id": thread,
            }),
        )
        .recv_timeout(ANSWER)
        .expect("post answered")
    }
}

#[test]
fn reset_claim_and_settlement_never_wait_for_an_unrelated_conversation() {
    let fixture = Shared::new(None);
    let unrelated = primary_agent_id(&fixture.state.lock().unwrap(), &fixture.unrelated);
    let held = fixture.reserve_agent(&fixture.unrelated, &unrelated);
    let reply = fixture.reset().recv_timeout(ANSWER);
    drop(held);
    let reply = reply.expect("reset waited for an unrelated conversation's grant");
    assert_eq!(reply["ok"], true, "{reply}");
    assert_ne!(
        reply["result"]["thread_id"],
        fixture.params["expected_thread_id"]
    );
}

#[test]
fn reset_claim_waits_for_an_alias_grant() {
    let fixture = Shared::new(None);
    let held = fixture.reserve_agent(&fixture.alias_owner, &fixture.alias);
    let reply = fixture.reset();
    assert!(
        reply.recv_timeout(Duration::from_millis(300)).is_err(),
        "reset ran beside a grant on its alias"
    );
    drop(held);
    let reply = reply.recv_timeout(ANSWER).unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
}

#[test]
fn unrelated_conversation_progresses_while_the_reset_conversation_stays_fenced() {
    let (gate, paused) = OffLockGate::new();
    let fixture = Shared::new(Some(gate));
    let unrelated = primary_agent_id(&fixture.state.lock().unwrap(), &fixture.unrelated);
    let reply = fixture.reset();
    paused.wait_for_arrival();

    let fenced = fixture.post(&fixture.alias_owner, &fixture.alias, "fenced-post");
    assert_eq!(fenced["ok"], false, "{fenced}");
    assert_eq!(
        fenced["error"],
        "conversation.reset: conversation is being cleared; try again shortly"
    );
    let free = fixture.post(&fixture.unrelated, &unrelated, "unrelated-post");
    assert_eq!(free["ok"], true, "{free}");
    {
        let app = fixture.state.lock().unwrap();
        assert!(app.resetting_conversations.contains(&fixture.canonical));
        assert!(app
            .delivery_queue
            .queued()
            .filter(|turn| turn.agent_id == unrelated)
            .all(|turn| !app.delivery_turn_held(turn)));
    }

    paused.release();
    let reply = reply.recv_timeout(ANSWER).unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
}

/// The binding change lands while no grant is held. Settlement must reserve
/// the live members again and refuse before it applies anything.
fn rebind_during_reset(change: impl FnOnce(&Shared, &mut AppState)) -> (Shared, Value) {
    let (gate, paused) = OffLockGate::new();
    let fixture = Shared::new(Some(gate));
    {
        let mut app = fixture.state.lock().unwrap();
        let posted = app.handle(req(
            "thread.post",
            json!({
                "entity_id": fixture.alias_owner, "agent_id": fixture.alias,
                "conversation_id": fixture.canonical, "operation_id": "held-turn",
                "body": "held", "thread_id": fixture.params["expected_thread_id"],
            }),
        ));
        assert_eq!(posted["ok"], true, "{posted}");
    }
    let reply = fixture.reset();
    paused.wait_for_arrival();
    {
        let mut app = fixture.state.lock().unwrap();
        assert!(app.delivery_queue.queued_is_empty(), "reset holds the turn");
        change(&fixture, &mut app);
    }
    paused.release();
    let reply = reply.recv_timeout(ANSWER).expect("settlement answered");
    (fixture, reply)
}

fn assert_stale_reset_changed_nothing(fixture: &Shared, reply: &Value) {
    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(
        reply["error"],
        "stale conversation binding; reset target changed"
    );
    assert_eq!(fixture.thread_id(), fixture.params["expected_thread_id"]);
    let app = fixture.state.lock().unwrap();
    assert!(!app.resetting_conversations.contains(&fixture.canonical));
    let restored = app
        .delivery_queue
        .queued()
        .find(|turn| turn.agent_id == fixture.alias)
        .expect("the held turn returns to the unchanged generation");
    assert_eq!(restored.conversation_id, fixture.canonical);
}

#[test]
fn reset_refuses_when_an_alias_leaves_during_the_unlocked_interval() {
    let (fixture, reply) = rebind_during_reset(|fixture, app| {
        app.edit_agent_record("unbind", &fixture.alias_owner, &fixture.alias, |agent| {
            agent.bind_conversation(agent.id.clone());
        });
        app.publish_read_owner(&fixture.alias_owner, true);
    });
    assert_stale_reset_changed_nothing(&fixture, &reply);
}

#[test]
fn reset_refuses_when_a_member_joins_during_the_unlocked_interval() {
    let (fixture, reply) = rebind_during_reset(|fixture, app| {
        let unrelated = primary_agent_id(app, &fixture.unrelated);
        app.edit_agent_record("join", &fixture.unrelated, &unrelated, |agent| {
            agent.bind_conversation(&fixture.canonical);
            agent.resume_session_id = Some("joined-history".into());
        });
        app.publish_read_owner(&fixture.unrelated, true);
    });
    assert_stale_reset_changed_nothing(&fixture, &reply);
    let app = fixture.state.lock().unwrap();
    let joined = app
        .entity_agents(&fixture.unrelated)
        .unwrap()
        .primary()
        .unwrap();
    assert_eq!(joined.resume_session_id.as_deref(), Some("joined-history"));
}

/// The fence belongs to the reset that took it. A reset whose deferred work
/// is dropped unsettled cannot leave the conversation refusing forever.
#[test]
fn an_abandoned_reset_releases_its_conversation_fence() {
    let fixture = Shared::new(None);
    let fenced = |app: &AppState| {
        let address = app
            .resolve_conversation_address(&fixture.owner, Some(&fixture.canonical))
            .unwrap();
        let guarded = app.guard_conversation_reservation(&address).is_err();
        let published = app
            .session_registry
            .mcp_read_authority()
            .load()
            .is_resetting(&fixture.canonical);
        assert_eq!(guarded, published, "one fence answers both readers");
        guarded
    };
    let job = begin_reset(&fixture.state, &fixture.params).unwrap();
    assert!(fenced(&fixture.state.lock().unwrap()));
    drop(job);
    assert!(!fenced(&fixture.state.lock().unwrap()));
    let posted = fixture.post(&fixture.alias_owner, &fixture.alias, "after-abandon");
    assert_eq!(posted["ok"], true, "{posted}");
}
