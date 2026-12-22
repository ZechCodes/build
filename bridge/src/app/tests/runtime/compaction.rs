//! Compacting a warm session before the turn that would grow it past its
//! agent's threshold, and delivering that turn once the compaction is over.

use super::*;
use crate::app::AppMutex;
use crate::harness::compaction::AppliedCompactionPolicy;
use crate::harness::{SessionStatusSnapshot, TurnContext};
use std::sync::atomic::{AtomicBool, Ordering};

#[test]
fn conversation_reset_stops_a_running_delivery_before_advancing_its_generation() {
    let fixture = CompactingAgent::new();
    let (sending, send_handle) = OffLockGate::new();
    let (stopping, stop_handle) = OffLockGate::new();
    let turn = fixture.turn(false);
    let (old, params, turns) = {
        let mut state = fixture.state.lock().unwrap();
        insert_agent_tab(
            &mut state,
            &fixture.root,
            RUN,
            &fixture.agent_id,
            ResetBlockedTurn { sending, stopping },
        );
        state
            .runs
            .get_mut(RUN)
            .unwrap()
            .agents
            .primary_mut()
            .unwrap()
            .thread
            .post_user("erased history", None, "2026-10-03T00:00:00Z");
        let old = state.agent_conversation(RUN, None).unwrap().clone();
        let params = json!({ "project_id": state.projects.project_id_of(RUN).unwrap(), "entity_id": RUN, "agent_id": fixture.agent_id, "conversation_id": fixture.agent_id, "expected_thread_id": old.id });
        state.delivery_queue.enqueue(turn);
        (old, params, state.take_pending_turns())
    };
    let sending_state = Arc::clone(&fixture.state);
    let delivery = std::thread::spawn(move || DeliveryRunner::run(&sending_state, turns));
    send_handle.wait_for_arrival();
    let reset = frame_on_a_thread(
        &fixture.state,
        "reset-running-client",
        "conversation.reset",
        params,
    );
    assert!(
        matches!(
            reset.recv_timeout(Duration::from_millis(100)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ),
        "reset must wait for the established session, rather than refuse its running turn"
    );
    stop_handle.wait_for_arrival();
    assert_retiring_delivery_cannot_spawn(&fixture);
    assert_eq!(fixture.agent().thread.id, old.id);
    assert!(fixture.state.try_lock().is_ok());
    stop_handle.release();
    assert!(
        matches!(
            reset.recv_timeout(Duration::from_millis(100)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ),
        "reaping alone must not let old delivery callbacks cross the reset commit"
    );
    send_handle.release();
    delivery.join().unwrap();
    let reply = reset.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(reply["ok"], true, "{reply:?}");
    let agent = fixture.agent();
    assert_ne!(agent.thread.id, old.id);
    assert!(agent.thread.items.is_empty());
    assert_eq!(agent.start_error, None);
    assert_eq!(fixture.state.lock().unwrap().runs[RUN].last_error, None);
    assert_eq!(fixture.still_queued(), 0);
}

fn assert_retiring_delivery_cannot_spawn(fixture: &CompactingAgent) {
    let turn = fixture.turn(false);
    let mut state = fixture.state.lock().unwrap();
    assert!(!state.queued_agent_target_exists(&turn));
    // A captured delivery can defer while retirement runs. Its requeued turn
    // waits behind the reservation, and successful reset discards it.
    state.delivery_queue.requeue(turn, Default::default());
    assert!(state.take_pending_turns().is_empty());
}

struct ResetBlockedTurn {
    sending: OffLockGate,
    stopping: OffLockGate,
}

impl AgentSession for ResetBlockedTurn {
    fn send_turn(&self, _turn: &Turn) -> Result<(), HarnessError> {
        self.sending.arrive();
        Err(HarnessError::Unsupported(
            "stopped delivery completed late".into(),
        ))
    }
    fn status(&self) -> AgentStatus {
        AgentStatus::Working
    }
    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }
    fn exited_within(&self, _timeout: Duration) -> bool {
        true
    }
    fn end(&self) {
        self.stopping.arrive();
    }
    fn backdate_last_output(&self, _ago: Duration) {}
}

#[test]
fn conversation_reset_retires_live_session_and_rejects_captured_compaction() {
    let fixture = CompactingAgent::new().with_context(200_000);
    let send = {
        let mut state = fixture.state.lock().unwrap();
        state
            .compactions
            .request(RUN, &fixture.agent_id, "old instructions", false);
        state.take_ready_compactions().pop().unwrap()
    };
    let reply = {
        let mut state = fixture.state.lock().unwrap();
        let thread = state
            .agent_conversation(RUN, Some(&fixture.agent_id))
            .unwrap();
        let params = json!({ "project_id": state.projects.project_id_of(RUN).unwrap(), "entity_id": RUN, "agent_id": fixture.agent_id, "conversation_id": fixture.agent_id, "expected_thread_id": thread.id });
        state.handle(req("conversation.reset", params))
    };
    assert_eq!(reply["ok"], true, "{reply:?}");
    assert!(fixture.log.ended());
    let timer = a_frame(&fixture.state);
    assert!(!crate::app::runtime::delivery::compaction::send_compaction(
        &fixture.state,
        &timer,
        send
    ));
    assert!(fixture.log.turns().is_empty());
    assert!(fixture.agent().thread.items.is_empty());
    assert_eq!(fixture.agent().last_context_tokens, None);
}

pub(super) const RUN: &str = "run-compact";

/// A session carrying its compaction through an extension, as a Pi PTY does
/// through its telemetry: the extension's observation owns the policy, and a
/// failed extension withdraws between-turn compaction.
struct ExtensionSession {
    inner: Arc<dyn AgentSession>,
    healthy: AppliedCompactionPolicy,
    withdrawn: AppliedCompactionPolicy,
    failed: Arc<AtomicBool>,
}

impl ExtensionSession {
    fn carrying(
        inner: Arc<dyn AgentSession>,
        policy: &AppliedCompactionPolicy,
        failed: Arc<AtomicBool>,
    ) -> Arc<dyn AgentSession> {
        let mut withdrawn = policy.clone();
        withdrawn.capabilities.between_turn_compact = false;
        Arc::new(ExtensionSession {
            inner,
            healthy: policy.clone(),
            withdrawn,
            failed,
        })
    }
}

impl AgentSession for ExtensionSession {
    fn observed_compaction_policy(&self) -> Option<&AppliedCompactionPolicy> {
        Some(if self.failed.load(Ordering::SeqCst) {
            &self.withdrawn
        } else {
            &self.healthy
        })
    }
    fn send_turn(&self, turn: &Turn) -> Result<(), HarnessError> {
        self.inner.send_turn(turn)
    }
    fn status(&self) -> AgentStatus {
        self.inner.status()
    }
    fn status_changed(&self) -> Option<tokio::sync::watch::Receiver<SessionStatusSnapshot>> {
        self.inner.status_changed()
    }
    fn quiet_for(&self) -> Duration {
        self.inner.quiet_for()
    }
    fn exited_within(&self, timeout: Duration) -> bool {
        self.inner.exited_within(timeout)
    }
    fn end(&self) {
        self.inner.end()
    }
    fn backdate_last_output(&self, ago: Duration) {
        self.inner.backdate_last_output(ago)
    }
}

/// A run whose agent talks to the Codex app server — a harness that compacts
/// on `/compact` — through a live session waiting at its prompt.
pub(super) struct CompactingAgent {
    _dir: tempfile::TempDir,
    pub(super) state: Arc<AppMutex>,
    pub(super) root: PathBuf,
    pub(super) agent_id: String,
    pub(super) log: SessionLog,
    pub(super) status: tokio::sync::watch::Sender<SessionStatusSnapshot>,
}

impl CompactingAgent {
    pub(super) fn new() -> CompactingAgent {
        Self::with_threshold(None)
    }

    /// A session with no turn-boundary updates — TUI Claude, Codex PTY, Pi
    /// without telemetry — so no status pump can run on it. Built off Tokio,
    /// like [`Self::without_background_services`].
    pub(super) fn without_turn_boundaries() -> CompactingAgent {
        std::thread::spawn(|| Self::with_options(None, false, None))
            .join()
            .unwrap()
    }

    /// A session whose compaction carrier is an extension, as Pi's is, with
    /// the switch that fails it: once failed, it withdraws between-turn
    /// compaction and reports nothing more. Built off Tokio, like
    /// [`Self::without_background_services`].
    pub(super) fn with_an_extension() -> (CompactingAgent, Arc<AtomicBool>) {
        std::thread::spawn(|| {
            let failed = Arc::new(AtomicBool::new(false));
            let agent = Self::with_options(None, true, Some(Arc::clone(&failed)));
            (agent, failed)
        })
        .join()
        .unwrap()
    }

    /// These fixtures explicitly drive delivery and the session pumps. Build
    /// shared state off Tokio so the unrelated assignment service cannot drain
    /// a deliberately queued follow-up before the test releases the work turn.
    pub(super) fn without_background_services() -> CompactingAgent {
        std::thread::spawn(Self::new).join().unwrap()
    }

    fn with_threshold(threshold: Option<u64>) -> CompactingAgent {
        Self::with_options(threshold, true, None)
    }

    fn with_options(
        threshold: Option<u64>,
        reports_turn_ends: bool,
        extension_failed: Option<Arc<AtomicBool>>,
    ) -> CompactingAgent {
        Self::with_policy(
            AgentProvider::CodexAppServer,
            threshold,
            reports_turn_ends,
            extension_failed,
            |_| {},
        )
    }

    fn with_policy(
        provider: AgentProvider,
        threshold: Option<u64>,
        reports_turn_ends: bool,
        extension_failed: Option<Arc<AtomicBool>>,
        configure: impl FnOnce(&mut AppliedCompactionPolicy),
    ) -> CompactingAgent {
        let (dir, repo) = init_repo();
        let mut app = qa_state(&repo, dir.path());
        app.settings_set(&json!({"compact_above_tokens": 200_000}))
            .unwrap();
        let root = insert_run(&mut app, &repo, dir.path(), RUN, RunState::Building);
        let agent_id = crate::agent::derived_agent_id(RUN);
        app.edit_agent_record("test", RUN, &agent_id, |agent| {
            agent.name = Some("Compaction".to_string());
            agent.name_asked = true;
            agent.max_context_tokens = threshold;
        });
        app.set_agent_model_choice(
            RUN,
            &agent_id,
            ModelChoice {
                provider,
                ..ModelChoice::default()
            },
        )
        .unwrap();
        let (status, watched) =
            tokio::sync::watch::channel(SessionStatusSnapshot::new(AgentStatus::Waiting));
        let log = SessionLog::default();
        let session = DictatedSession::reporting(AgentStatus::Waiting).recording_into(&log);
        let session = if reports_turn_ends {
            session.watching_status(watched)
        } else {
            session
        };
        insert_agent_tab(&mut app, &root, RUN, &agent_id, session);
        let mut policy = crate::harness::harness_for(provider)
            .prepare_compaction_policy(
                app.resolve_compaction_policy(RUN, &agent_id).unwrap(),
                app.entity_agents(RUN)
                    .unwrap()
                    .by_id(&agent_id)
                    .unwrap()
                    .choice
                    .clone(),
                None,
                crate::harness::compaction::CompactionLaunchIdentity::new(
                    app.agent_conversation(RUN, Some(&agent_id))
                        .unwrap()
                        .id
                        .clone(),
                ),
            )
            .unwrap();
        // This dictated fixture has no native automatic mechanism.
        policy.enforcement = crate::harness::compaction::CompactionEnforcement::BetweenTurn;
        policy.native_settings = None;
        configure(&mut policy);
        let key = TabKey::agent(&AppState::canonical_root(&root), &agent_id);
        let mut tab = app.session_registry.test_tab_mut(&key).unwrap();
        let mut session = Arc::clone(&tab.session);
        if let Some(failed) = extension_failed {
            session = ExtensionSession::carrying(session, &policy, failed);
        }
        tab.session = crate::harness::compaction::PolicySession::attach(session, policy);
        drop(tab);
        CompactingAgent {
            _dir: dir,
            state: app.shared(),
            root,
            agent_id,
            log,
            status,
        }
    }

    pub(super) fn with_context(self, context_tokens: u64) -> CompactingAgent {
        self.state.lock().unwrap().record_agent_turn_context(
            RUN,
            &self.agent_id,
            TurnContext {
                context_tokens,
                cache_read_tokens: 7,
            },
        );
        self
    }

    pub(super) fn edit(&self, edit: impl FnOnce(&mut crate::agent::Agent)) {
        self.state
            .lock()
            .unwrap()
            .edit_agent_record("test", RUN, &self.agent_id, edit);
    }

    pub(super) fn agent(&self) -> crate::agent::Agent {
        self.state.lock().unwrap().runs[RUN]
            .agents
            .by_id(&self.agent_id)
            .unwrap()
            .clone()
    }

    pub(super) fn turn(&self, interrupt: bool) -> PendingAgentTurn {
        let agent = self.agent();
        PendingAgentTurn {
            operation_id: None,
            root: AppState::canonical_root(&self.root),
            owner: RUN.to_string(),
            agent_id: self.agent_id.clone(),
            conversation_id: agent.conversation_id().to_string(),
            model_choice: agent.choice.clone(),
            choice_revision: agent.choice_revision,
            interrupt,
            say: Some(TurnText {
                attachments: Default::default(),
                kind: None,
                cold: "cold".into(),
                warm: "warm".into(),
            }),
            phase: "build",
            wants_catch_up: false,
            survives_refusal: false,
        }
    }

    /// Queue one turn and run the drain, the way a verb that queued it does.
    pub(super) fn say(&self, interrupt: bool) {
        let turn = self.turn(interrupt);
        self.state.lock().unwrap().delivery_queue.enqueue(turn);
        deliver_pending_agent_turns(&self.state);
    }

    pub(super) fn still_queued(&self) -> usize {
        self.state.lock().unwrap().delivery_queue.queued().count()
    }
}

#[test]
fn a_warm_session_at_its_threshold_compacts_first_and_hears_the_turn_on_the_next_drain() {
    let agent = CompactingAgent::new().with_context(200_000);

    agent.say(false);

    assert_eq!(agent.log.turns(), vec!["/compact".to_string()]);
    assert_eq!(agent.still_queued(), 1, "the turn waits for the compaction");
    assert_eq!(
        agent.agent().last_context_tokens,
        None,
        "the reading that asked for it is spent"
    );
    assert_eq!(agent.agent().last_context_at, None, "and so is its time");

    deliver_pending_agent_turns(&agent.state);

    assert_eq!(
        agent.log.turns(),
        vec!["/compact".to_string(), "warm".to_string()]
    );
    assert_eq!(agent.still_queued(), 0);
}

#[test]
fn below_the_threshold_the_turn_goes_straight_through() {
    let agent = CompactingAgent::new().with_context(199_999);

    agent.say(false);

    assert_eq!(agent.log.turns(), vec!["warm".to_string()]);
    assert_eq!(agent.agent().last_context_tokens, Some(199_999));
}

struct PausedCompactionCheck {
    inner: Arc<dyn AgentSession>,
    first_check: std::sync::Mutex<Option<OffLockGate>>,
}

impl AgentSession for PausedCompactionCheck {
    fn automatic_compaction_due(&self, context: Option<u64>) -> bool {
        assert!(!crate::app::scopes::is_entered());
        let due = self.inner.automatic_compaction_due(context);
        if let Some(pause) = self.first_check.lock().unwrap().take() {
            pause.arrive();
        }
        due
    }
    fn compaction_policy(&self) -> Option<&AppliedCompactionPolicy> {
        self.inner.compaction_policy()
    }
    fn send_turn(&self, turn: &Turn) -> Result<(), HarnessError> {
        self.inner.send_turn(turn)
    }
    fn status(&self) -> AgentStatus {
        self.inner.status()
    }
    fn status_changed(&self) -> Option<tokio::sync::watch::Receiver<SessionStatusSnapshot>> {
        self.inner.status_changed()
    }
    fn quiet_for(&self) -> Duration {
        self.inner.quiet_for()
    }
    fn exited_within(&self, timeout: Duration) -> bool {
        self.inner.exited_within(timeout)
    }
    fn end(&self) {
        self.inner.end()
    }
    fn backdate_last_output(&self, ago: Duration) {
        self.inner.backdate_last_output(ago)
    }
}

pub(super) fn pause_compaction_check(
    agent: &CompactingAgent,
    turn: &PendingAgentTurn,
) -> OffLockGateHandle {
    let (pause, handle) = OffLockGate::new();
    let mut app = agent.state.lock().unwrap();
    let mut tab = app.session_registry.test_tab_mut(&turn.tab_key()).unwrap();
    tab.session = Arc::new(PausedCompactionCheck {
        inner: Arc::clone(&tab.session),
        first_check: std::sync::Mutex::new(Some(pause)),
    });
    handle
}

fn change_during_compaction_check(context: u64, change: impl FnOnce(&mut AppState, &str)) {
    let agent = CompactingAgent::new().with_context(context);
    let turn = agent.turn(false);
    let handle = pause_compaction_check(&agent, &turn);
    agent.state.lock().unwrap().delivery_queue.enqueue(turn);
    let state = Arc::clone(&agent.state);
    let delivery = std::thread::spawn(move || deliver_pending_agent_turns(&state));
    handle.wait_for_arrival();
    change(&mut agent.state.try_lock().unwrap(), &agent.agent_id);
    handle.release();
    delivery.join().unwrap();
    assert_eq!(agent.log.turns(), ["/compact"]);
    assert_eq!(agent.still_queued(), 1);
    deliver_pending_agent_turns(&agent.state);
    assert_eq!(agent.log.turns(), ["/compact", "warm"]);
    assert_eq!(agent.still_queued(), 0);
}

fn claude_with_compaction_disabled() -> CompactingAgent {
    CompactingAgent::with_policy(AgentProvider::Claude, None, true, None, |policy| {
        policy.capabilities.between_turn_compact = false;
        policy.reason = Some("managed policy DISABLE_COMPACT".into());
    })
}

#[test]
fn compaction_rechecks_managed_refusal_at_the_threshold() {
    use crate::thread::{MessageOutcome, ThreadItem};

    let agent = claude_with_compaction_disabled().with_context(199_999);
    let turn = agent.turn(false);
    let handle = pause_compaction_check(&agent, &turn);
    let wake = || crate::app::deliver(&agent.state, &turn, &a_frame(&agent.state)).unwrap();
    let first = std::thread::scope(|threads| {
        let delivery = threads.spawn(wake);
        handle.wait_for_arrival();
        agent.state.try_lock().unwrap().record_agent_turn_context(
            RUN,
            &agent.agent_id,
            TurnContext {
                context_tokens: 200_000,
                cache_read_tokens: 7,
            },
        );
        handle.release();
        delivery.join().unwrap()
    });
    let store = agent.state.lock().unwrap().store.clone().unwrap();
    let assert_refused = |outcome| {
        assert!(matches!(
            outcome,
            DeliveryOutcome::Refused(reason) if reason.contains("DISABLE_COMPACT")
        ));
        assert!(agent.log.turns().is_empty());
        let rows = store.thread_page(&agent.agent_id, None, 100).unwrap();
        assert_eq!(
            rows.iter()
                .filter(|row| matches!(row, ThreadItem::Message(message)
                    if message.outcome == Some(MessageOutcome::Failed)))
                .count(),
            1
        );
    };
    assert_refused(first);
    assert_refused(wake());
}

#[test]
fn stale_checkout_during_managed_compaction_declines_the_attempt() {
    use crate::app::runtime::delivery::compaction::compact_before_turn;
    use std::os::unix::fs::symlink;

    let agent = claude_with_compaction_disabled().with_context(199_999);
    let turn = agent.turn(false);
    let handle = pause_compaction_check(&agent, &turn);
    let original = agent._dir.path().join("original");
    let other = tempfile::tempdir().unwrap();
    let outcome = std::thread::scope(|threads| {
        let decision = threads.spawn(|| {
            compact_before_turn(
                &agent.state,
                &turn,
                Spawned::Warm,
                Some("warm"),
                &a_frame(&agent.state),
            )
        });
        handle.wait_for_arrival();
        agent.edit(|record| record.last_context_tokens = Some(200_000));
        std::fs::rename(&turn.root, &original).unwrap();
        symlink(other.path(), &turn.root).unwrap();
        handle.release();
        decision.join().unwrap()
    });
    // Restore the checkout before handoff. Only a terminal decision keeps
    // this attempt from bypassing the policy check it could not complete.
    std::fs::remove_file(&turn.root).unwrap();
    std::fs::rename(&original, &turn.root).unwrap();
    assert!(matches!(outcome, Some(DeliveryOutcome::Delivered(None))));
    assert!(!agent
        .state
        .lock()
        .unwrap()
        .has_managed_compaction_failure(RUN, &agent.agent_id));
    assert!(matches!(
        crate::app::deliver(&agent.state, &turn, &a_frame(&agent.state)).unwrap(),
        DeliveryOutcome::Refused(reason) if reason.contains("DISABLE_COMPACT")
    ));
    assert!(agent.log.turns().is_empty());
}

#[test]
fn compaction_rechecks_a_new_reading_above_the_threshold() {
    change_during_compaction_check(210_000, |app, id| {
        app.record_agent_turn_context(
            RUN,
            id,
            TurnContext {
                context_tokens: 220_000,
                cache_read_tokens: 7,
            },
        );
    });
}

#[test]
fn compaction_rechecks_a_new_request_after_a_negative_decision() {
    change_during_compaction_check(100_000, |app, id| {
        app.compactions
            .request(RUN, id, "keep the rail notes", false);
    });
}

#[test]
fn the_conversations_own_limit_beats_the_devices() {
    let agent = CompactingAgent::with_threshold(Some(50_000)).with_context(60_000);

    agent.say(false);

    assert_eq!(agent.log.turns(), vec!["/compact".to_string()]);
}

#[test]
fn a_legacy_conversation_limit_of_zero_inherits_and_compacts() {
    let agent = CompactingAgent::new().with_context(900_000);
    agent.edit(|record| record.max_context_tokens = Some(0));

    agent.say(false);

    assert_eq!(agent.log.turns(), vec!["/compact".to_string()]);
}

#[test]
fn a_legacy_device_threshold_of_zero_uses_default_and_compacts() {
    let agent = CompactingAgent::new().with_context(900_000);
    agent.state.lock().unwrap().compact_above_tokens = 0;

    agent.say(false);

    assert_eq!(agent.log.turns(), vec!["/compact".to_string()]);
}

/// A turn for an agent that is still working reaches its session as it
/// always has — the session queues or steers it — and no compaction is pushed
/// into the middle of the turn in flight, interrupting or not.
#[test]
fn a_working_agent_is_never_compacted_mid_turn() {
    let agent = CompactingAgent::new().with_context(900_000);
    agent.state.lock().unwrap().record_agent_working_since(
        RUN,
        &agent.agent_id,
        Some(now_rfc3339()),
    );

    agent.say(false);
    agent.say(true);

    assert_eq!(
        agent.log.turns(),
        vec!["warm".to_string(), "warm".to_string()]
    );
    assert_eq!(
        agent.agent().last_context_tokens,
        Some(900_000),
        "the reading waits for a turn between turns"
    );
}

#[test]
fn only_a_warm_session_is_compacted() {
    let agent = CompactingAgent::new().with_context(900_000);
    let turn = agent.turn(false);
    let app = agent.state.lock().unwrap();

    assert!(app.compaction_due_before(&turn, Spawned::Warm, "warm"));
    assert!(
        !app.compaction_due_before(&turn, Spawned::Fresh, "cold"),
        "a fresh session has no measured context to compact"
    );
    assert!(
        !app.compaction_due_before(&turn, Spawned::Warm, "/compact"),
        "a turn that is itself a compaction is not preceded by another"
    );
}

#[test]
fn claude_native_policy_never_schedules_wrapper_compaction_even_above_requested_window() {
    for provider in [AgentProvider::ClaudeAdk, AgentProvider::Claude] {
        let agent = CompactingAgent::new().with_context(900_000);
        let mut turn = agent.turn(false);
        turn.model_choice.provider = provider;
        let mut app = agent.state.lock().unwrap();
        let policy = crate::harness::harness_for(provider)
            .prepare_compaction_policy(
                app.resolve_compaction_policy(RUN, &agent.agent_id).unwrap(),
                turn.model_choice.clone(),
                None,
                crate::harness::compaction::CompactionLaunchIdentity::new("native-only"),
            )
            .unwrap();
        let key = TabKey::agent(&AppState::canonical_root(&agent.root), &agent.agent_id);
        let mut tab = app.session_registry.test_tab_mut(&key).unwrap();
        tab.session =
            crate::harness::compaction::PolicySession::attach(Arc::clone(&tab.session), policy);
        drop(tab);
        for spawned in [Spawned::Fresh, Spawned::Warm] {
            assert!(
                !app.compaction_due_before(&turn, spawned, "wake"),
                "{provider:?}: native owns compaction"
            );
        }
        app.compactions
            .request(RUN, &agent.agent_id, "manual focus", false);
        assert!(
            app.compaction_due_before(&turn, Spawned::Warm, "wake"),
            "explicit manual compaction still works"
        );
    }
}

#[test]
fn a_harness_that_cannot_compact_is_never_asked_to() {
    let agent = CompactingAgent::new().with_context(900_000);
    let mut turn = agent.turn(false);
    turn.model_choice.provider = AgentProvider::Pi;
    let mut app = agent.state.lock().unwrap();
    let policy = crate::harness::harness_for(AgentProvider::Pi)
        .prepare_compaction_policy(
            app.resolve_compaction_policy_for_provider(RUN, &agent.agent_id, AgentProvider::Pi)
                .unwrap(),
            turn.model_choice.clone(),
            None,
            crate::harness::compaction::CompactionLaunchIdentity::new(
                app.agent_conversation(RUN, Some(&agent.agent_id))
                    .unwrap()
                    .id
                    .clone(),
            ),
        )
        .unwrap();
    let mut tab = app.session_registry.test_tab_mut(&turn.tab_key()).unwrap();
    // Changing a queued provider cannot replace the policy of the live session.
    // This fixture needs the actual unqualified Pi snapshot it is exercising.
    tab.session =
        crate::harness::compaction::PolicySession::attach(Arc::clone(&tab.session), policy);
    drop(tab);

    assert!(!app.compaction_due_before(&turn, Spawned::Warm, "warm"));
}

/// The whole loop through the status pump: the reading that asks for the
/// compaction is recorded, the compaction runs, and the stale reading every
/// later snapshot still carries never asks for a second one.
#[tokio::test]
async fn one_compaction_per_reading_and_the_turn_follows_it() {
    // The synchronous drain must own the first turn. Only the status pump
    // started below should retry it when compaction finishes.
    let agent = CompactingAgent::without_background_services();
    let key = TabKey::agent(&AppState::canonical_root(&agent.root), &agent.agent_id);
    let (session, instance) = {
        let app = agent.state.lock().unwrap();
        let tab = app.session_registry.test_tab(&key).unwrap();
        (Arc::clone(&tab.session), tab.session_instance.clone())
    };
    spawn_status_pump(
        &agent.state,
        key,
        session,
        instance,
        Some(agent.status.subscribe()),
    );
    let stale = TurnContext {
        context_tokens: 250_000,
        cache_read_tokens: 40_000,
    };
    agent
        .status
        .send_modify(|snapshot| snapshot.context = Some(stale));
    wait_for(Duration::from_secs(2), || {
        (agent.agent().last_context_tokens == Some(250_000)).then_some(())
    })
    .await
    .expect("the pump records the reading");
    assert_eq!(agent.agent().session_cache_read_tokens, Some(40_000));

    agent.say(false);
    assert_eq!(agent.log.turns(), vec!["/compact".to_string()]);

    let working = agent
        .status
        .borrow()
        .transition(AgentStatus::Working)
        .unwrap();
    agent.status.send(working.clone()).unwrap();
    wait_for(Duration::from_secs(2), || {
        agent.agent().working_since.is_some().then_some(())
    })
    .await
    .expect("the compaction is a turn of its own");
    agent
        .status
        .send(working.transition(AgentStatus::Waiting).unwrap())
        .unwrap();

    wait_for(Duration::from_secs(2), || {
        (agent.log.turns().len() == 2).then_some(())
    })
    .await
    .expect("the waiting session hears the deferred turn");
    assert_eq!(
        agent.log.turns(),
        vec!["/compact".to_string(), "warm".to_string()]
    );
    assert_eq!(
        agent.agent().last_context_tokens,
        None,
        "the stale reading is never written back"
    );
}

impl CompactingAgent {
    fn handle(&self, method: &str, params: Value) -> Value {
        self.state.lock().unwrap().handle(req(method, params))
    }

    /// The agent as its entity's roster shows it — the same list the project
    /// agent reads through `list_workspace_agents`.
    fn listed(&self) -> Value {
        let listed = agent_roster(&mut self.state.lock().unwrap(), json!({ "entity_id": RUN }));
        assert_eq!(listed["ok"], true, "{listed:?}");
        listed["result"]["agents"][0].clone()
    }

    fn set_limit(&self, max_context_tokens: Value) -> Value {
        self.handle(
            "conversation.settings",
            json!({
                "entity_id": RUN,
                "agent_id": self.agent_id,
                "max_context_tokens": max_context_tokens,
            }),
        )
    }
}

#[test]
fn the_digest_carries_the_context_and_the_threshold_in_effect() {
    let agent = CompactingAgent::new();
    let unmeasured = agent.listed();
    assert_eq!(unmeasured["last_context_tokens"], Value::Null);
    assert_eq!(unmeasured["last_context_at"], Value::Null);
    assert_eq!(unmeasured["session_cache_read_tokens"], Value::Null);
    assert_eq!(unmeasured["max_context_tokens"], Value::Null);
    assert_eq!(unmeasured["compact_at_tokens"], 200_000);

    let agent = agent.with_context(123_456);
    let measured = agent.listed();
    assert_eq!(measured["last_context_tokens"], 123_456);
    assert_eq!(measured["session_cache_read_tokens"], 7);
    assert!(
        measured["last_context_at"]
            .as_str()
            .is_some_and(|at| at.contains('T')),
        "the reading says when it was taken: {measured:?}"
    );
}

#[test]
fn conversation_settings_sets_and_clears_the_conversations_own_limit() {
    let agent = CompactingAgent::new();

    let set = agent.set_limit(json!(50_000));
    assert_eq!(set["ok"], true, "{set:?}");
    assert_eq!(set["result"]["agent_id"], json!(agent.agent_id));
    assert_eq!(set["result"]["max_context_tokens"], 50_000);
    assert_eq!(set["result"]["compact_at_tokens"], 50_000);
    assert_eq!(agent.agent().max_context_tokens, Some(50_000));
    assert_eq!(agent.listed()["compact_at_tokens"], 50_000);

    let never = agent.set_limit(json!(0));
    assert_eq!(never["ok"], false, "{never:?}");

    let cleared = agent.set_limit(Value::Null);
    assert_eq!(cleared["ok"], true, "{cleared:?}");
    assert_eq!(cleared["result"]["max_context_tokens"], Value::Null);
    assert_eq!(cleared["result"]["compact_at_tokens"], 200_000);
    assert_eq!(agent.agent().max_context_tokens, None);
}

#[test]
fn conversation_settings_refuses_what_it_cannot_honour() {
    let agent = CompactingAgent::new();

    let unnamed = agent.handle(
        "conversation.settings",
        json!({ "entity_id": RUN, "agent_id": agent.agent_id }),
    );
    assert_eq!(unnamed["error_code"], "invalid_params", "{unnamed:?}");

    let negative = agent.set_limit(json!(-1));
    assert_eq!(negative["error_code"], "invalid_params", "{negative:?}");

    let nobody = agent.handle(
        "conversation.settings",
        json!({ "entity_id": RUN, "agent_id": "agent-nobody", "max_context_tokens": 1 }),
    );
    assert_eq!(nobody["ok"], false, "{nobody:?}");
    assert_eq!(agent.agent().max_context_tokens, None);
}

#[test]
fn a_warm_policy_does_not_follow_a_later_setting_edit() {
    let agent = CompactingAgent::new().with_context(60_000);
    agent.edit(|record| record.max_context_tokens = Some(50_000));
    agent.say(false);
    assert_eq!(agent.log.turns(), vec!["warm".to_string()]);
}

#[test]
fn a_warm_policy_keeps_its_threshold_when_settings_are_raised() {
    let agent = CompactingAgent::new().with_context(200_000);
    agent.edit(|record| record.max_context_tokens = Some(300_000));
    agent.say(false);
    assert_eq!(agent.log.turns(), vec!["/compact".to_string()]);
}

#[test]
fn stall_activity_ignores_only_automatic_compaction_before_restart_notices() {
    for (explicit, real_input) in [(false, false), (true, false), (false, true)] {
        let fixture = CompactingAgent::new().with_context(200_000);
        let mut turn = fixture.turn(false);
        turn.phase = "resume";
        turn.wants_catch_up = true;
        turn.say.as_mut().unwrap().kind = Some(crate::agent_message::MessageKind::Restarted);
        let last_worked = "2026-01-01T11:00:00Z";
        {
            let mut app = fixture.state.lock().unwrap();
            let mut previous = SessionStatusSnapshot::new(AgentStatus::Waiting);
            previous.last_worked_at = Some(last_worked.into());
            app.record_agent_status_snapshot(RUN, &fixture.agent_id, &previous);
            app.edit_agent_conversation(RUN, &fixture.agent_id, |thread, _| {
                thread.post_user_from_build(
                    crate::resume::restart_notice(last_worked, "current", false, false),
                    last_worked,
                );
                if real_input {
                    thread.post_user("Please continue the work.", None, last_worked);
                }
                Ok(())
            })
            .unwrap();
            if explicit {
                app.compactions
                    .request(RUN, &fixture.agent_id, "keep the plan", false);
            }
        }
        let timer = a_frame(&fixture.state);
        assert!(matches!(
            crate::app::runtime::delivery::compaction::compact_before_turn(
                &fixture.state,
                &turn,
                Spawned::Warm,
                Some("read your conversation"),
                &timer,
            ),
            Some(DeliveryOutcome::Deferred)
        ));
        assert!(fixture.log.turns()[0].starts_with("/compact"));

        let mut app = fixture.state.lock().unwrap();
        let started_at = "2026-01-01T12:00:00Z";
        let mut started = SessionStatusSnapshot::new(AgentStatus::Working);
        started.working_since = Some(started_at.into());
        started.turn_open = Some(true);
        app.record_agent_status_snapshot(RUN, &fixture.agent_id, &started);
        let ids = [fixture.agent_id.clone()].into_iter().collect();
        assert_eq!(
            app.stall_agent_activity(&ids)[&fixture.agent_id].last_activity_ms,
            crate::session_summary::message_millis(if explicit || real_input {
                started_at
            } else {
                last_worked
            }),
        );
    }
}

#[test]
fn native_policy_does_not_schedule_automatic_compaction_but_manual_commands_still_work() {
    let agent = CompactingAgent::new().with_context(900_000);
    {
        let key = agent.turn(false).tab_key();
        let mut app = agent.state.lock().unwrap();
        let mut tab = app.session_registry.test_tab_mut(&key).unwrap();
        let mut policy = tab.session.compaction_policy().unwrap().clone();
        policy.enforcement = crate::harness::compaction::CompactionEnforcement::Native;
        tab.session =
            crate::harness::compaction::PolicySession::attach(Arc::clone(&tab.session), policy);
    }
    agent.say(false);
    assert_eq!(agent.log.turns(), vec!["warm".to_string()]);
    let mut turn = agent.turn(false);
    turn.say = Some(TurnText {
        attachments: Default::default(),
        kind: None,
        cold: "/compact".into(),
        warm: "/compact".into(),
    });
    agent.state.lock().unwrap().delivery_queue.enqueue(turn);
    deliver_pending_agent_turns(&agent.state);
    assert_eq!(
        agent.log.turns(),
        vec!["warm".to_string(), "/compact".to_string()]
    );
}

#[test]
fn a_delivered_turn_carries_its_reply_attachment_and_a_provider_command_stays_bare() {
    let agent = CompactingAgent::new();
    let thread = crate::agent_message::TurnAttachments {
        replies: vec![crate::agent_message::ReplyChannel::Thread],
        tools: Vec::new(),
        ..Default::default()
    };
    for text in ["warm", "/compact"] {
        let mut turn = agent.turn(false);
        turn.say = Some(TurnText {
            attachments: thread.clone(),
            kind: None,
            cold: text.into(),
            warm: text.into(),
        });
        agent.state.lock().unwrap().delivery_queue.enqueue(turn);
        deliver_pending_agent_turns(&agent.state);
    }
    assert_eq!(
        agent.log.turns(),
        vec![
            "warm\n\n<build_instructions>\nThe user wrote this in the thread. \
             Reply there with `mcp__build__post_thread_message`.\n</build_instructions>"
                .to_string(),
            "/compact".to_string(),
        ]
    );
}

/// A payload of several messages whose first is `/compact` renders text that
/// starts with the command, yet it was frozen as a delivery when queued: it
/// keeps its attachments. Text with no frozen kind is read as typed.
#[test]
fn the_kind_frozen_with_a_turn_decides_whether_it_travels_bare() {
    let agent = CompactingAgent::new();
    let text = "/compact\n\nthen fix the parser";
    for kind in [Some(crate::agent_message::MessageKind::Delivery), None] {
        let mut turn = agent.turn(false);
        turn.say = Some(TurnText {
            attachments: crate::agent_message::TurnAttachments {
                replies: vec![crate::agent_message::ReplyChannel::Thread],
                tools: Vec::new(),
                ..Default::default()
            },
            kind,
            cold: text.into(),
            warm: text.into(),
        });
        agent.state.lock().unwrap().delivery_queue.enqueue(turn);
        deliver_pending_agent_turns(&agent.state);
    }
    assert_eq!(
        agent.log.turns(),
        vec![
            format!(
                "{text}\n\n<build_instructions>\nThe user wrote this in the thread. \
                 Reply there with `mcp__build__post_thread_message`.\n</build_instructions>"
            ),
            text.to_string(),
        ]
    );
}

/// An unnamed agent handed a provider command as an operation hears exactly
/// the command: the request for a name waits for its next turn, which carries
/// it.
#[test]
fn an_unnamed_agent_hears_a_provider_command_without_the_name_request() {
    let agent = CompactingAgent::new();
    agent
        .state
        .lock()
        .unwrap()
        .edit_agent_record("test_unname", RUN, &agent.agent_id, |record| {
            record.name = None;
            record.name_asked = false;
        });
    for (kind, text) in [
        (
            crate::agent_message::MessageKind::ProviderCommand,
            "/compact",
        ),
        (crate::agent_message::MessageKind::Delivery, "warm"),
    ] {
        let mut turn = agent.turn(false);
        turn.say = Some(TurnText {
            attachments: Default::default(),
            kind: Some(kind),
            cold: text.into(),
            warm: text.into(),
        });
        agent.state.lock().unwrap().delivery_queue.enqueue(turn);
        deliver_pending_agent_turns(&agent.state);
    }
    let turns = agent.log.turns();
    assert_eq!(turns[0], "/compact");
    assert!(
        turns[1].starts_with(&crate::operation::agent_name_note(
            crate::models::AgentProvider::CodexAppServer
        )),
        "{turns:?}"
    );
    assert!(agent.agent().name_asked);
}

#[test]
fn an_unknown_context_never_schedules_automatic_compaction() {
    let agent = CompactingAgent::new();
    agent.say(false);
    assert_eq!(agent.log.turns(), vec!["warm".to_string()]);
}

#[test]
fn a_legacy_session_without_a_snapshot_stays_unknown() {
    let agent = CompactingAgent::new().with_context(900_000);
    {
        let mut app = agent.state.lock().unwrap();
        let key = TabKey::agent(&AppState::canonical_root(&agent.root), &agent.agent_id);
        app.session_registry.test_tab_mut(&key).unwrap().session =
            Arc::new(DictatedSession::reporting(AgentStatus::Waiting).recording_into(&agent.log));
    }
    agent.say(false);
    assert_eq!(agent.log.turns(), vec!["warm".to_string()]);
}

#[test]
fn compaction_wire_saves_never_replace_the_applied_session_policy() {
    let agent = CompactingAgent::new();
    let before = agent.listed()["compaction"].clone();
    assert_eq!(before["active"]["tokens"], 200000);
    assert_eq!(before["active"]["evidence"], "applied_at_start");
    assert_eq!(before["pending_change"], false);
    let reply = agent.handle(
        "settings.set",
        json!({"compaction_thresholds":{"codex_app_server":150000}}),
    );
    assert_eq!(reply["ok"], true, "{reply}");
    let after = agent.listed()["compaction"].clone();
    assert_eq!(after["configured"]["tokens"], 150000);
    assert_eq!(after["active"], before["active"]);
    assert_eq!(after["enforcement"], before["enforcement"]);
    assert_eq!(after["pending_change"], true);
    assert!(agent.log.turns().is_empty());
    assert!(!agent.log.ended());
}

struct PausedProvider {
    log: std::sync::Mutex<Vec<String>>,
    first_send: std::sync::Mutex<Option<OffLockGate>>,
}

impl AgentSession for PausedProvider {
    fn send_turn(&self, turn: &Turn) -> Result<(), HarnessError> {
        self.log.lock().unwrap().push(turn.text.clone());
        let first = self.first_send.lock().unwrap().take();
        if let Some(first) = first {
            first.arrive();
        }
        Ok(())
    }

    fn status(&self) -> AgentStatus {
        AgentStatus::Waiting
    }
    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }
    fn exited_within(&self, _: Duration) -> bool {
        false
    }
    fn end(&self) {}
    fn backdate_last_output(&self, _: Duration) {}
}

use crate::app::runtime::pumps::status_publication_probe::StatusPublicationProbe;
use crate::test_support::off_lock::OffLockGateHandle;

fn provider_and_instance(
    fixture: &CompactingAgent,
    key: &TabKey,
) -> (Arc<dyn AgentSession>, crate::thread::SessionInstance) {
    let app = fixture.state.lock().unwrap();
    let tab = app.session_registry.test_tab(key).unwrap();
    (
        Arc::clone(&tab.session),
        tab.session_instance.clone().unwrap(),
    )
}

fn pause_provider(fixture: &CompactingAgent) -> (TabKey, Arc<PausedProvider>, OffLockGateHandle) {
    let (send, paused) = OffLockGate::new();
    let provider = Arc::new(PausedProvider {
        log: Default::default(),
        first_send: std::sync::Mutex::new(Some(send)),
    });
    let key = fixture.turn(false).tab_key();
    fixture
        .state
        .lock()
        .unwrap()
        .session_registry
        .test_tab_mut(&key)
        .unwrap()
        .session = provider.clone();
    (key, provider, paused)
}

#[test]
fn delivery_regression_context_pumped_during_compaction_survives_deduplication() {
    for row_arrives_early in [true, false] {
        check_context_during_compaction(row_arrives_early);
    }
}

fn check_context_during_compaction(row_arrives_early: bool) {
    let fixture = CompactingAgent::new().with_context(200_000);
    let (key, provider, paused) = pause_provider(&fixture);
    let (session, instance) = provider_and_instance(&fixture, &key);
    let mut pump = StatusPublicationProbe::new(&fixture.state, key, &session, instance);
    let mut snapshot = SessionStatusSnapshot::new(AgentStatus::Waiting);
    snapshot.context = Some(TurnContext {
        context_tokens: 200_000,
        cache_read_tokens: 7,
    });
    assert!(pump.observe(&snapshot));

    let send = {
        let mut app = fixture.state.lock().unwrap();
        app.compactions
            .request(RUN, &fixture.agent_id, "keep context", false);
        app.take_ready_compactions().pop().unwrap()
    };
    let record_activity = || {
        fixture
            .state
            .lock()
            .unwrap()
            .record_agent_activity(
                RUN,
                &fixture.agent_id,
                &crate::harness::AgentActivity::Compaction { completed: true },
                None,
            )
            .unwrap()
    };
    std::thread::scope(|threads| {
        let paused = paused;
        threads.spawn(|| {
            assert!(crate::app::runtime::delivery::compaction::send_compaction(
                &fixture.state,
                &a_frame(&fixture.state),
                send
            ));
        });
        paused.wait_for_arrival();
        assert!(provider.log.lock().unwrap()[0].starts_with("/compact"));
        if row_arrives_early {
            record_activity();
        }
        snapshot.context = Some(TurnContext {
            context_tokens: 31_000,
            cache_read_tokens: 11,
        });
        assert!(pump.observe(&snapshot));
        paused.release();
    });
    if !row_arrives_early {
        record_activity();
    }
    assert!(pump.observe(&snapshot));
    let agent = fixture.agent();
    assert_eq!(agent.last_context_tokens, Some(31_000));
    assert_eq!(agent.session_cache_read_tokens, Some(11));
    let detail = agent
        .thread
        .items
        .iter()
        .find_map(|item| match item {
            crate::thread::ThreadItem::Event(event) => event.compaction.as_ref(),
            _ => None,
        })
        .expect("the compaction row has its measurements");
    assert_eq!(detail.context_before, Some(200_000));
    assert_eq!(detail.context_after, Some(31_000));
}

#[test]
fn delivery_regression_textless_naming_send_excludes_a_spoken_turn() {
    let fixture = CompactingAgent::new();
    fixture.edit(|agent| {
        agent.name = None;
        agent.name_asked = false;
    });
    let (_, provider, paused) = pause_provider(&fixture);
    let mut start = fixture.turn(false);
    start.say = None;
    fixture.state.lock().unwrap().delivery_queue.enqueue(start);
    let (provider_calls, queued) = std::thread::scope(|threads| {
        let paused = paused;
        threads.spawn(|| deliver_pending_agent_turns(&fixture.state));
        paused.wait_for_arrival();
        let posted = fixture.handle(
            "thread.post",
            json!({"entity_id":RUN,"body":"follow-up while naming"}),
        );
        assert_eq!(posted["ok"], true, "{posted}");
        deliver_pending_agent_turns(&fixture.state);
        let calls = provider.log.lock().unwrap().len();
        let queued = fixture.still_queued();
        paused.release();
        (calls, queued)
    });
    assert_eq!((provider_calls, queued), (1, 1));
    let calls = provider.log.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls[0].contains("set_name"), "{calls:?}");
    assert!(calls[1].contains("follow-up while naming"), "{calls:?}");
}

#[test]
fn delivery_regression_withdrawn_compaction_orders_later_requests_and_prompts() {
    for second_request in [false, true] {
        let fixture = CompactingAgent::new().with_context(15_000);
        let send = {
            let mut app = fixture.state.lock().unwrap();
            app.compactions
                .request(RUN, &fixture.agent_id, "first", false);
            app.take_ready_compactions().pop().unwrap()
        };
        if second_request {
            fixture.state.lock().unwrap().compactions.request(
                RUN,
                &fixture.agent_id,
                "second",
                false,
            );
        } else {
            let turn = fixture.turn(false);
            fixture.state.lock().unwrap().delivery_queue.enqueue(turn);
        }
        let timer = a_frame(&fixture.state);
        DeliveryRunner::drain(&fixture.state, &timer);
        assert!(
            fixture.log.turns().is_empty(),
            "later work overtook the withdrawn command"
        );
        assert!(crate::app::runtime::delivery::compaction::send_compaction(
            &fixture.state,
            &timer,
            send
        ));
        DeliveryRunner::drain(&fixture.state, &timer);
        assert_eq!(
            fixture.log.turns(),
            ["/compact", if second_request { "/compact" } else { "warm" }]
        );
    }
}

#[cfg(unix)]
#[test]
fn delivery_regression_withdrawn_compaction_cannot_send_after_checkout_changes() {
    use crate::app::scopes::Reservation;
    use std::os::unix::fs::symlink;

    let fixture = CompactingAgent::new().with_context(15_000);
    let other = tempfile::tempdir().unwrap();
    let alias = other.path().join("checkout");
    symlink(&fixture.root, &alias).unwrap();
    let send = {
        let mut app = fixture.state.lock().unwrap();
        app.runs.get_mut(RUN).unwrap().worktree.path = alias.clone();
        app.compactions
            .request(RUN, &fixture.agent_id, "stale", false);
        app.take_ready_compactions().pop().unwrap()
    };
    let sent = std::thread::scope(|threads| {
        let timer = a_frame(&fixture.state);
        let grant = Reservation::from(fixture.state.lock_agent(&timer, RUN, &fixture.agent_id));
        let worker = threads.spawn(|| {
            crate::app::runtime::delivery::compaction::send_compaction(
                &fixture.state,
                &a_frame(&fixture.state),
                send,
            )
        });
        fixture.state.scopes().wait_for_queue_len(1);
        std::fs::remove_file(&alias).unwrap();
        symlink(other.path(), &alias).unwrap();
        drop(grant);
        worker.join().unwrap()
    });
    assert!(!sent);
    assert!(fixture.log.turns().is_empty());
}

#[test]
fn delivery_regression_redirected_tab_owns_clock_and_compaction() {
    let fixture = CompactingAgent::new();
    let old_key = fixture.turn(false).tab_key();
    let (old_session, old_instance) = provider_and_instance(&fixture, &old_key);
    let mut old = StatusPublicationProbe::new(&fixture.state, old_key, &old_session, old_instance);
    assert!(old.observe(&SessionStatusSnapshot::new(AgentStatus::Working)));

    let other = tempfile::tempdir().unwrap();
    let next_log = SessionLog::default();
    let next_key = {
        let mut app = fixture.state.lock().unwrap();
        app.runs.get_mut(RUN).unwrap().worktree.path = other.path().to_path_buf();
        insert_agent_tab(
            &mut app,
            other.path(),
            RUN,
            &fixture.agent_id,
            DictatedSession::reporting(AgentStatus::Waiting).recording_into(&next_log),
        )
    };
    let mut turn = fixture.turn(false);
    turn.root = next_key.root.clone();
    fixture.state.lock().unwrap().delivery_queue.enqueue(turn);
    deliver_pending_agent_turns(&fixture.state);
    let (next_session, next_instance) = provider_and_instance(&fixture, &next_key);
    let mut next =
        StatusPublicationProbe::new(&fixture.state, next_key, &next_session, next_instance);
    let working = SessionStatusSnapshot::new(AgentStatus::Working);
    assert!(next.observe(&working));
    let next_clock = fixture.agent().working_since.unwrap();
    assert!(old.observe(&SessionStatusSnapshot::new(AgentStatus::Waiting)));
    assert_eq!(
        fixture.agent().working_since.as_deref(),
        Some(next_clock.as_str())
    );

    assert!(next.observe(&SessionStatusSnapshot::new(AgentStatus::Waiting)));
    let mut app = fixture.state.lock().unwrap();
    app.compactions.request(RUN, &fixture.agent_id, "", false);
    drop(app);
    DeliveryRunner::drain(&fixture.state, &a_frame(&fixture.state));
    assert_eq!(next_log.turns(), ["warm", "/compact"]);
    assert!(fixture.log.turns().is_empty());
}

#[test]
fn review_regression_final_status_survives_the_activity_stream_closing_first() {
    use crate::harness::usage_limit::UsageLimited;

    let fixture = CompactingAgent::new();
    let key = fixture.turn(false).tab_key();
    let reason = "provider refused to start the model";
    insert_agent_tab(
        &mut fixture.state.lock().unwrap(),
        &key.root,
        RUN,
        &fixture.agent_id,
        DictatedSession::reporting(AgentStatus::Working).refusing_start(reason),
    );
    let (session, instance) = provider_and_instance(&fixture, &key);
    let mut pump =
        StatusPublicationProbe::new(&fixture.state, key.clone(), &session, instance.clone());
    let mut queued = fixture.turn(false);
    // This queued work exercises the wake without needing a new provider.
    queued.operation_id = Some("already-discarded-operation".into());
    let store = {
        let mut app = fixture.state.lock().unwrap();
        assert!(app
            .session_registry
            .end_agent_stream_if_current(
                &key,
                &session,
                &instance,
                crate::app::runtime::sessions::SessionEndReason::Unknown
            )
            .is_some());
        app.record_agent_session_end(RUN, &fixture.agent_id, &instance);
        app.delivery_queue.enqueue(queued);
        assert!(app.usage_limits.is_empty());
        app.store.clone().unwrap()
    };
    let agent_id = fixture.agent_id.clone();
    // Selecting a queued turn clears the prior attempt's start error. Check
    // the durable refusal while the terminal status still owns publication.
    pump.before_final_publication(move || {
        let run = store
            .load_all_run_rosters()
            .unwrap()
            .into_iter()
            .find(|run| run.id == RUN)
            .unwrap();
        assert_eq!(
            run.agents
                .iter()
                .find(|agent| agent.id == agent_id)
                .unwrap()
                .start_error
                .as_deref(),
            Some(reason)
        );
    });

    let snapshot =
        SessionStatusSnapshot::new(AgentStatus::Ended { code: Some(1) }).limited(UsageLimited {
            said: "provider usage limit".into(),
            resets_at: None,
        });
    assert!(!pump.observe(&snapshot));

    let app = fixture.state.lock().unwrap();
    assert!(
        !app.usage_limits.is_empty(),
        "the terminal snapshot must record the limit"
    );
    assert!(
        app.delivery_queue.fixture_is_drained(),
        "the terminal snapshot must wake delivery"
    );
}

#[test]
fn review_regression_unmeasured_compaction_cannot_be_stamped_in_a_new_session() {
    let fixture = CompactingAgent::with_policy(AgentProvider::Claude, None, false, None, |_| {})
        .with_context(150_000);
    let key = fixture.turn(false).tab_key();
    let send = {
        let mut app = fixture.state.lock().unwrap();
        app.compactions
            .request(RUN, &fixture.agent_id, "old focus", false);
        app.take_ready_compactions().pop().unwrap()
    };
    assert!(crate::app::runtime::delivery::compaction::send_compaction(
        &fixture.state,
        &a_frame(&fixture.state),
        send,
    ));
    assert_eq!(fixture.log.turns(), ["/compact old focus"]);

    // The first provider exits without reporting a compaction row. The new
    // provider reports context and performs its own independent compaction.
    insert_agent_tab(
        &mut fixture.state.lock().unwrap(),
        &key.root,
        RUN,
        &fixture.agent_id,
        DictatedSession::reporting(AgentStatus::Waiting),
    );
    let (session, instance) = provider_and_instance(&fixture, &key);
    let mut pump = StatusPublicationProbe::new(&fixture.state, key, &session, instance);
    let mut snapshot = SessionStatusSnapshot::new(AgentStatus::Waiting);
    snapshot.context = Some(TurnContext {
        context_tokens: 45_000,
        cache_read_tokens: 0,
    });
    assert!(pump.observe(&snapshot));
    let sequence = fixture
        .state
        .lock()
        .unwrap()
        .record_agent_activity(
            RUN,
            &fixture.agent_id,
            &crate::harness::AgentActivity::Compaction { completed: true },
            None,
        )
        .unwrap();
    let agent = fixture.agent();
    let row = agent
        .thread
        .items
        .iter()
        .find_map(|item| match item {
            crate::thread::ThreadItem::Event(event) if event.sequence == sequence => Some(event),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        row.compaction, None,
        "the prior session's context and instructions leaked"
    );
}
