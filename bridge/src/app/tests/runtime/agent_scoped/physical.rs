use super::*;
use crate::app::runtime::delivery::preflight::preflight_delivery;
use crate::orchestrator::AgentTurn;
use std::fs;
use std::os::unix::fs::symlink;
use std::sync::atomic::{AtomicBool, Ordering};

struct Alias {
    dir: tempfile::TempDir,
    state: Arc<AppMutex>,
    turn: PendingAgentTurn,
    alias: PathBuf,
    other: PathBuf,
    log: SessionLog,
}

impl Alias {
    fn new(status: AgentStatus) -> Self {
        let (dir, repo) = init_repo();
        let mut app = qa_state_before_admission(&repo, dir.path());
        let root = insert_run(&mut app, &repo, dir.path(), A, RunState::Building);
        let alias = dir.path().join("link");
        symlink(&root, &alias).unwrap();
        let agent = crate::agent::derived_agent_id(A);
        app.set_agent_model_choice(
            A,
            &agent,
            ModelChoice {
                provider: AgentProvider::CodexAppServer,
                ..Default::default()
            },
        )
        .unwrap();
        let run = app.runs.get_mut(A).unwrap();
        run.worktree.path = alias.clone();
        let mut turn = PendingAgentTurn::for_run(
            A,
            run,
            AgentTurn {
                cold: "cold".into(),
                warm: "warm".into(),
                phase: "test",
            },
        );
        turn.wants_catch_up = false;
        let log = SessionLog::default();
        insert_agent_tab(
            &mut app,
            &root,
            A,
            &turn.agent_id,
            DictatedSession::reporting(status)
                .interruptible()
                .recording_into(&log),
        );
        app.delivery_queue.clear_queued();
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        assert_eq!(app.snapshot_root(&alias), root);
        Self {
            dir,
            state: Arc::new(AppMutex::new(app)),
            turn,
            alias,
            other: AppState::canonical_root(&repo),
            log,
        }
    }

    fn redirect(&self) {
        fs::remove_file(&self.alias).unwrap();
        symlink(&self.other, &self.alias).unwrap();
    }
}

#[test]
fn post_freezes_the_current_physical_destination_despite_a_stale_observation() {
    let fixture = Alias::new(AgentStatus::Waiting);
    fixture.redirect();
    scoped_post(&fixture.state, "retarget-before-post").unwrap();
    let app = fixture.state.lock().unwrap();
    assert_eq!(
        app.delivery_queue.queued_last().unwrap().root,
        fixture.other
    );
    let receipt = app
        .operation_receipt("retarget-before-post")
        .unwrap()
        .unwrap();
    let pending = PendingAgentTurn::for_delivery_operation(&receipt).unwrap();
    assert_eq!(pending.root, fixture.other);
    drop(app);
    assert!(matches!(
        preflight_delivery(&fixture.state, &pending, &a_frame(&fixture.state)),
        DeliveryPreflight::Proceed { .. }
    ));
}

#[test]
fn receipt_recovery_keeps_the_physical_destination_accepted_before_retarget() {
    check_recovery(false);
}

#[test]
fn receipt_recovery_does_not_follow_a_replacement_at_the_frozen_root() {
    check_recovery(true);
}

fn check_recovery(replace: bool) {
    let fixture = Alias::new(AgentStatus::Waiting);
    scoped_post(&fixture.state, "retarget-on-restart").unwrap();
    let receipt = fixture
        .state
        .lock()
        .unwrap()
        .operation_receipt("retarget-on-restart")
        .unwrap()
        .unwrap();
    let launches =
        super::reset::capture_spawns(&mut fixture.state.lock().unwrap(), fixture.other.clone());
    if replace {
        assert_eq!(receipt.delivery.as_ref().unwrap().root, fixture.turn.root);
        fs::rename(&fixture.turn.root, fixture.dir.path().join("moved")).unwrap();
        symlink(&fixture.other, &fixture.turn.root).unwrap();
    } else {
        fixture.redirect();
    }
    let state = &fixture.state;
    {
        let mut app = state.lock().unwrap();
        app.delivery_queue.clear_queued();
        app.restore_operations(vec![receipt]);
        let retry = app
            .delivery_queue
            .queued()
            .find(|turn| turn.operation_id.as_deref() == Some("retarget-on-restart"))
            .expect("restore the queued post");
        assert_eq!(retry.root, fixture.turn.root);
    }
    DeliveryRunner::drain(state, &a_frame(state));
    assert!(fixture.log.turns().is_empty());
    assert!(launches.lock().unwrap().is_empty());
    let app = state.lock().unwrap();
    assert_eq!(app.session_registry.test_counts().tabs, 1);
    assert!(app.delivery_queue.is_idle());
    let settled = app
        .operation_receipt("retarget-on-restart")
        .unwrap()
        .unwrap();
    assert_eq!(
        settled.execution_error.as_deref(),
        Some(AGENT_START_DECLINED_SESSION_OVER)
    );
}

/// Change the link in the unlocked poll, after preflight has read the
/// session or after the warm spawn has confirmed the original checkout.
struct CheckoutSession {
    inner: Arc<dyn AgentSession>,
    redirect: Option<(PathBuf, PathBuf)>,
    during_status: bool,
    due: bool,
    checked: AtomicBool,
}

impl Alias {
    fn observe(&self, retarget: bool, due: bool) -> Arc<CheckoutSession> {
        let mut app = self.state.lock().unwrap();
        let tab = app
            .session_registry
            .test_tab_mut(&self.turn.tab_key())
            .unwrap();
        let probe = Arc::new(CheckoutSession {
            inner: Arc::clone(&tab.session),
            redirect: retarget.then(|| (self.alias.clone(), self.other.clone())),
            during_status: self.turn.interrupt,
            due,
            checked: AtomicBool::new(false),
        });
        tab.session = probe.clone();
        probe
    }
}

impl CheckoutSession {
    fn check(&self) {
        if self.checked.swap(true, Ordering::SeqCst) {
            return;
        }
        assert!(!crate::app::scopes::is_entered());
        if let Some((alias, other)) = &self.redirect {
            fs::remove_file(alias).unwrap();
            symlink(other, alias).unwrap();
        }
    }
}

impl AgentSession for CheckoutSession {
    fn automatic_compaction_due(&self, _: Option<u64>) -> bool {
        self.check();
        self.due
    }
    fn send_turn(&self, turn: &Turn) -> Result<(), HarnessError> {
        self.inner.send_turn(turn)
    }
    fn interrupt(&self) -> Result<(), HarnessError> {
        self.inner.interrupt()
    }
    fn status(&self) -> AgentStatus {
        if self.during_status {
            self.check();
        }
        self.inner.status()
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

#[test]
fn changed_checkout_prevents_model_switch_interrupt() {
    for retarget in [false, true] {
        let mut fixture = Alias::new(AgentStatus::Working);
        fixture.turn.interrupt = true;
        fixture.turn.model_choice.model = Some("different".into());
        let session = fixture.observe(retarget, false);
        let decision = preflight_delivery(&fixture.state, &fixture.turn, &a_frame(&fixture.state));
        assert!(session.checked.load(Ordering::SeqCst));
        assert_eq!(fixture.log.interrupted(), !retarget, "retarget={retarget}");
        if retarget {
            assert!(matches!(decision, DeliveryPreflight::Declined));
        } else {
            assert!(matches!(
                decision,
                DeliveryPreflight::Proceed { force_fresh: true }
            ));
        }
    }
}

#[test]
fn changed_checkout_after_spawn_prevents_prompt_handoff() {
    check_handoff(false);
}

#[test]
fn changed_checkout_after_spawn_prevents_automatic_compaction() {
    check_handoff(true);
}

fn check_handoff(due: bool) {
    for retarget in [false, true] {
        let fixture = Alias::new(AgentStatus::Waiting);
        let session = fixture.observe(retarget, due);
        let state = &fixture.state;
        let result = crate::app::deliver(state, &fixture.turn, &a_frame(state));
        assert!(session.checked.load(Ordering::SeqCst));
        let sent = fixture.log.turns();
        if retarget {
            assert!(sent.is_empty(), "sent to stale checkout: {sent:?}");
            assert!(matches!(result, Ok(DeliveryOutcome::Delivered(None))));
        } else {
            assert_eq!(sent.len(), 1);
            assert!(sent[0].contains(if due { "/compact" } else { "warm" }));
            assert!(result.is_ok());
        }
    }
}

#[tokio::test]
async fn cold_spawn_cannot_follow_a_replacement_at_the_frozen_root() {
    check_cold_spawn(false);
    check_cold_spawn(true);
}

fn check_cold_spawn(replace: bool) {
    let (dir, repo) = init_repo();
    let (state, _handler, root) = agent_tab_fixture(&repo, dir.path(), A);
    let frozen = AppState::canonical_root(&root);
    let agent = crate::agent::derived_agent_id(A);
    let address = state
        .lock()
        .unwrap()
        .resolve_conversation_address(A, Some(&agent))
        .unwrap();
    let launches = super::reset::capture_spawns(&mut state.lock().unwrap(), repo.clone());
    if replace {
        fs::rename(&root, dir.path().join("moved")).unwrap();
        symlink(&repo, &root).unwrap();
    }
    let result = crate::app::ensure_agent_tab(
        &state,
        &frozen,
        AgentSpawnRequest {
            owner: A,
            agent_id: &agent,
            conversation_id: &address.conversation_id,
            model_choice: &ModelChoice::default(),
            force_fresh: false,
            phase: "test",
        },
        &a_frame(&state),
    );
    let mut app = state.lock().unwrap();
    let tabs = app.session_registry.test_counts().tabs;
    app.retire_tab(&TabKey::agent(&frozen, &agent), "test shutdown");
    let expected = usize::from(!replace);
    assert_eq!(
        launches.lock().unwrap().len(),
        expected,
        "replace={replace}"
    );
    assert_eq!(tabs, expected);
    assert_eq!(result.unwrap().is_some(), !replace);
}
