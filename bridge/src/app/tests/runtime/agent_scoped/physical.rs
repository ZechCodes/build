use super::*;
use crate::app::runtime::delivery::preflight::preflight_delivery;
use crate::orchestrator::AgentTurn;
use std::fs;
use std::os::unix::fs::symlink;
use std::sync::atomic::{AtomicBool, Ordering};

struct Alias {
    _dir: tempfile::TempDir,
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
            _dir: dir,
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
    let fixture = Alias::new(AgentStatus::Waiting);
    scoped_post(&fixture.state, "retarget-on-restart").unwrap();
    let receipt = fixture
        .state
        .lock()
        .unwrap()
        .operation_receipt("retarget-on-restart")
        .unwrap()
        .unwrap();
    fixture.redirect();
    let retry = PendingAgentTurn::for_delivery_operation(&receipt).unwrap();
    assert_eq!(retry.root, fixture.turn.root);
}

#[test]
fn changed_checkout_prevents_model_switch_interrupt() {
    let mut fixture = Alias::new(AgentStatus::Working);
    fixture.turn.interrupt = true;
    fixture.turn.model_choice.model = Some("different".into());
    fixture.redirect();
    let decision = preflight_delivery(&fixture.state, &fixture.turn, &a_frame(&fixture.state));
    assert!(!fixture.log.interrupted(), "interrupted the old checkout");
    assert!(matches!(decision, DeliveryPreflight::Declined));
}

struct RedirectAfterSpawn {
    alias: PathBuf,
    other: PathBuf,
    due: bool,
    checked: AtomicBool,
    sent: AtomicBool,
}

impl AgentSession for RedirectAfterSpawn {
    fn automatic_compaction_due(&self, _: Option<u64>) -> bool {
        if !self.checked.swap(true, Ordering::SeqCst) {
            fs::remove_file(&self.alias).unwrap();
            symlink(&self.other, &self.alias).unwrap();
        }
        self.due
    }
    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        self.sent.store(true, Ordering::SeqCst);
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

#[test]
fn changed_checkout_after_spawn_prevents_prompt_handoff() {
    check_handoff(false);
}

#[test]
fn changed_checkout_after_spawn_prevents_automatic_compaction() {
    check_handoff(true);
}

fn check_handoff(due: bool) {
    let fixture = Alias::new(AgentStatus::Waiting);
    let session = Arc::new(RedirectAfterSpawn {
        alias: fixture.alias,
        other: fixture.other,
        due,
        checked: AtomicBool::new(false),
        sent: AtomicBool::new(false),
    });
    let state = &fixture.state;
    let turn = &fixture.turn;
    state
        .lock()
        .unwrap()
        .session_registry
        .test_tab_mut(&turn.tab_key())
        .unwrap()
        .session = session.clone();
    let result = crate::app::deliver(state, turn, &a_frame(state)).unwrap();
    assert!(session.checked.load(Ordering::SeqCst));
    assert!(
        !session.sent.load(Ordering::SeqCst),
        "sent to stale checkout"
    );
    assert!(matches!(result, DeliveryOutcome::Delivered(None)));
}

#[tokio::test]
async fn cold_spawn_cannot_follow_a_replacement_at_the_frozen_root() {
    let (dir, repo) = init_repo();
    let (state, _handler, root) = agent_tab_fixture(&repo, dir.path(), A);
    let frozen = AppState::canonical_root(&root);
    let agent = crate::agent::derived_agent_id(A);
    let address = state
        .lock()
        .unwrap()
        .resolve_conversation_address(A, Some(&agent))
        .unwrap();
    fs::rename(&root, dir.path().join("moved")).unwrap();
    symlink(&repo, &root).unwrap();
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
    )
    .unwrap();
    assert!(result.is_none(), "spawned in the replacement checkout");
    assert_eq!(state.lock().unwrap().session_registry.test_counts().tabs, 0);
}
