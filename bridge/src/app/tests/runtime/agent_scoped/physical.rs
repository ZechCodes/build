use super::*;
use crate::app::runtime::agents::scoped::spawn::after_capture;
use crate::app::runtime::delivery::preflight::preflight_delivery;
use crate::app::scopes::Reservation;
use crate::orchestrator::AgentTurn;
use crate::thread::{MessageDeliveryStatus, ThreadItem};
use std::fs;
use std::os::unix::fs::symlink;
use std::sync::atomic::{AtomicBool, Ordering};

pub(super) struct Alias {
    dir: tempfile::TempDir,
    pub(super) state: Arc<AppMutex>,
    pub(super) turn: PendingAgentTurn,
    pub(super) alias: PathBuf,
    other: PathBuf,
    log: SessionLog,
}

impl Alias {
    pub(super) fn new(status: AgentStatus) -> Self {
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

    pub(super) fn redirect(&self) {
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
    next_admission: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl Alias {
    fn observe(&self, retarget: bool, due: bool) -> Arc<CheckoutSession> {
        let mut app = self.state.lock().unwrap();
        let mut tab = app
            .session_registry
            .test_tab_mut(&self.turn.tab_key())
            .unwrap();
        let probe = Arc::new(CheckoutSession {
            inner: Arc::clone(&tab.session),
            redirect: retarget.then(|| (self.alias.clone(), self.other.clone())),
            during_status: self.turn.interrupt,
            due,
            checked: AtomicBool::new(false),
            next_admission: Mutex::new(None),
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
        if let Some(hook) = self.next_admission.lock().unwrap().take() {
            after_capture::on_next(hook);
        }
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

/// The writer keeps just the roster reservation, as during SQL. Wait for
/// the provider admission to queue behind it before changing the raw link.
fn behind_writer<T: Send>(
    fixture: &Alias,
    retarget: bool,
    work: impl FnOnce(OffLockGate) -> T + Send,
) -> T {
    std::thread::scope(|threads| {
        let (gate, pause) = OffLockGate::new();
        let delivery = threads.spawn(move || work(gate));
        pause.wait_for_arrival();
        let state = &fixture.state;
        let timer = FrameClock::new().frame("agent.activity");
        let app = state.lock_agent(&timer, A, &fixture.turn.agent_id);
        assert_eq!(app.snapshot_root(&fixture.alias), fixture.turn.root);
        let grant = Reservation::from(app);
        pause.release();
        state.scopes().wait_for_queue_len(1);
        if retarget {
            fixture.redirect();
        }
        drop(grant);
        delivery.join().unwrap()
    })
}

#[test]
fn changed_checkout_during_grant_wait_prevents_model_switch_interrupt() {
    for retarget in [false, true] {
        let mut fixture = Alias::new(AgentStatus::Working);
        fixture.turn.interrupt = true;
        fixture.turn.model_choice.model = Some("different".into());
        let state = &fixture.state;
        let decision = behind_writer(&fixture, retarget, |gate| {
            after_capture::on_next(move || gate.arrive());
            preflight_delivery(state, &fixture.turn, &a_frame(state))
        });
        assert_eq!(fixture.log.interrupted(), !retarget);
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
fn changed_checkout_during_grant_wait_prevents_named_native_handoff() {
    check_native_wait(false);
}

#[test]
fn changed_checkout_during_grant_wait_prevents_due_compaction() {
    check_native_wait(true);
}

fn check_native_wait(due: bool) {
    for retarget in [false, true] {
        let fixture = Alias::new(AgentStatus::Waiting);
        let state = &fixture.state;
        state
            .lock()
            .unwrap()
            .set_agent_name(A, &fixture.turn.agent_id, "Named")
            .unwrap();
        let id = "native-behind-writer";
        scoped_post(state, id).unwrap();
        let receipt = state
            .lock()
            .unwrap()
            .operation_receipt(id)
            .unwrap()
            .unwrap();
        let turn = PendingAgentTurn::for_delivery_operation(&receipt).unwrap();
        let session = fixture.observe(false, due);
        let outcome = behind_writer(&fixture, retarget, |gate| {
            // Arm only after warm spawn, at the last admission before
            // either the automatic command or the ordinary prompt.
            *session.next_admission.lock().unwrap() = Some(Box::new(move || gate.arrive()));
            crate::app::deliver(state, &turn, &a_frame(state)).unwrap()
        });
        let sent = fixture.log.turns();
        assert!(!fixture.log.interrupted());
        if retarget {
            assert!(sent.is_empty(), "sent to stale checkout: {sent:?}");
            assert!(matches!(outcome, DeliveryOutcome::Delivered(None)));
        } else {
            assert_eq!(sent.len(), 1);
            assert!(sent[0].contains(if due { "/compact" } else { "parked reply" }));
            assert!(!sent[0].contains("set_name"));
        }
    }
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
fn tracker_wake_keeps_its_checkout_during_final_admission() {
    for retarget in [false, true] {
        let fixture = Alias::new(AgentStatus::Waiting);
        let state = &fixture.state;
        let agent_id = &fixture.turn.agent_id;
        let launches = {
            let mut app = state.lock().unwrap();
            app.set_agent_name(A, agent_id, "Tracker").unwrap();
            let project = app.project_at(0).id.clone();
            let row = crate::app::tests::tracker::filed(&mut app, &project, "Tracked work");
            let task = row["id"].as_str().unwrap();
            app.on_agent_mcp_action(
                A,
                agent_id,
                crate::mcp::BridgeAction::TrackerTrackTask {
                    task_id: task.to_owned(),
                },
            )
            .unwrap();
            app.delivery_queue
                .set_notice_settle_window_for_test(Duration::ZERO);
            let moved = app.handle(req(
                "tasks.update",
                json!({"task_id":task,"status":"in_progress"}),
            ));
            assert_eq!(moved["ok"], true, "{moved}");
            assert!(app.agent_conversation(A, Some(agent_id)).unwrap().items.iter().any(|item| {
                 matches!(item, ThreadItem::Message(message)
                     if message.from_task.as_ref().is_some_and(|from| from.task_id == task)
                         && message.task_notice.as_ref().is_some_and(|notice| notice.action == "moved"))
             }));
            let wake = app
                .delivery_queue
                .drain_candidates()
                .find(|turn| turn.phase == "task_notice")
                .unwrap();
            assert_eq!(wake.root, fixture.turn.root);
            assert_eq!(&wake.agent_id, agent_id);
            assert!(wake.operation_id.is_none());
            super::reset::capture_spawns(&mut app, fixture.other.clone())
        };
        let session = fixture.observe(false, false);
        behind_writer(&fixture, retarget, |gate| {
            *session.next_admission.lock().unwrap() = Some(Box::new(move || gate.arrive()));
            DeliveryRunner::drain(state, &a_frame(state));
        });

        assert!(launches.lock().unwrap().is_empty());
        assert_eq!(fixture.log.turns().len(), usize::from(!retarget));
        let app = state.lock().unwrap();
        assert!(app.delivery_queue.fixture_is_drained());
        let agent = app.entity_agents(A).unwrap().by_id(agent_id).unwrap();
        let expected = retarget.then_some(AGENT_START_DECLINED_SESSION_OVER);
        assert_eq!(agent.start_error.as_deref(), expected);
        let store = app.require_store().unwrap();
        let runs = store.load_all_runs().unwrap();
        let saved = runs.iter().find(|run| run.id == A).unwrap();
        let saved_agent = saved
            .agents
            .iter()
            .find(|agent| &agent.id == agent_id)
            .unwrap();
        assert_eq!(saved_agent.start_error.as_deref(), expected);
    }
}

#[test]
fn restored_task_assignment_keeps_its_accepted_checkout() {
    for replace in [false, true] {
        let fixture = Alias::new(AgentStatus::Waiting);
        let (store, operation, launches) = post_assignment_before_settlement(&fixture);
        if replace {
            let moved = fixture.dir.path().join("moved-assignment-checkout");
            fs::rename(&fixture.turn.root, moved).unwrap();
            symlink(&fixture.other, &fixture.turn.root).unwrap();
        } else {
            fixture.redirect();
        }
        let state = &fixture.state;
        {
            let mut app = state.lock().unwrap();
            app.delivery_queue.clear_queued();
            let saved = store.operation(&operation).unwrap().unwrap();
            app.restore_operations(vec![saved]);
            let restored = app
                .delivery_queue
                .queued()
                .find(|turn| turn.operation_id.as_deref() == Some(operation.as_str()))
                .expect("restore the queued assignment");
            assert_eq!(restored.root, fixture.turn.root);
        }
        DeliveryRunner::drain(state, &a_frame(state));
        assert!(fixture.log.turns().is_empty());
        assert!(launches.lock().unwrap().is_empty());
        let settled = store.operation(&operation).unwrap().unwrap();
        assert_eq!(settled.status, crate::operation::OperationStatus::Delivered);
        assert_eq!(
            settled.execution_error.as_deref(),
            Some(AGENT_START_DECLINED_SESSION_OVER)
        );
    }
}

fn post_assignment_before_settlement(
    fixture: &Alias,
) -> (
    crate::store::Store,
    String,
    Arc<Mutex<Vec<crate::orchestrator::SpawnOptions>>>,
) {
    use crate::app::tracker::DeferredDeliveryBoundary;
    use crate::operation::OperationStatus;
    use crate::tracker::{TaskEventKind, TimelineEntry};

    let mut app = fixture.state.lock().unwrap();
    let project = app.project_at(0).id.clone();
    let blocker = crate::app::tests::tracker::filed(&mut app, &project, "Assignment prerequisite");
    let blocker_id = blocker["id"].as_str().unwrap();
    let created = app.handle(req(
        "tasks.create",
        json!({
            "project_id":project, "title":"Deferred assignment", "waiting_on":[blocker_id]
        }),
    ));
    assert_eq!(created["ok"], true, "{created}");
    let task = created["result"]["task"]["id"].as_str().unwrap();
    let assigned = app.handle(req(
        "tasks.assign",
        json!({
            "task_id":task, "assignee":{"kind":"agent","agent_id":fixture.turn.agent_id}
        }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned}");
    let store = app.require_store().unwrap().clone();
    let intent = store.current_delivery_intent(task).unwrap().unwrap();
    assert_eq!(intent.state, "waiting");
    let finished = app.handle(req(
        "tasks.update",
        json!({"task_id":blocker_id,"status":"done"}),
    ));
    assert_eq!(finished["ok"], true, "{finished}");
    app.stop_task_delivery_after_for_test(DeferredDeliveryBoundary::Posted);
    let mut receipt = None;
    for _ in 0..10 {
        let more = app.pump_task_deliveries_for_test().unwrap();
        receipt = store.operation(&intent.operation_id).unwrap();
        if receipt.is_some() || !more {
            break;
        }
    }
    let receipt = receipt.unwrap_or_else(|| {
        panic!(
            "assignment did not reach the Posted boundary: {:?}",
            store.load_delivery_intent(&intent.id).unwrap()
        )
    });
    assert_eq!(receipt.status, OperationStatus::Queued);
    assert_eq!(receipt.delivery.as_ref().unwrap().root, fixture.turn.root);
    assert!(!store
        .load_tracker_timeline(task)
        .unwrap()
        .iter()
        .any(|entry| {
            matches!(entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::Dispatched)
        }));
    let launches = super::reset::capture_spawns(&mut app, fixture.other.clone());
    (store, intent.operation_id, launches)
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

#[test]
fn changed_checkout_during_name_save_prevents_warm_handoff() {
    check_handoff_during_save(false);
}

#[test]
fn changed_checkout_during_submitted_save_prevents_warm_handoff() {
    check_handoff_during_save(true);
}

fn legacy_status(items: &[ThreadItem]) -> Option<MessageDeliveryStatus> {
    items
        .iter()
        .find_map(|item| match item {
            ThreadItem::Message(message) if message.body == "legacy input" => {
                Some(message.delivery_status)
            }
            _ => None,
        })
        .expect("legacy input exists")
}

fn probe_handoff_save(fixture: &Alias, legacy: bool, retarget: bool) -> Arc<AtomicBool> {
    let alias = fixture.alias.clone();
    let other = fixture.other.clone();
    let checked = Arc::new(AtomicBool::new(false));
    let check = Arc::clone(&checked);
    let peer = Arc::clone(&fixture.state);
    let probe = move || {
        std::thread::spawn(move || {
            let app = peer.try_project_read("proj-1").expect("save must unlock");
            let agent = app.runs[A].agents.primary().unwrap();
            assert_eq!(agent.name_asked, legacy);
            if legacy {
                assert_eq!(legacy_status(&agent.thread.items), None);
            }
            drop(app);
            if retarget {
                fs::remove_file(&alias).unwrap();
                symlink(other, alias).unwrap();
            }
            check.store(true, Ordering::SeqCst);
        })
        .join()
        .unwrap();
    };
    if legacy {
        // The naming save runs first. Repoint the checkout after the
        // submission writes, while SQLite can still roll them back.
        save_probe::on_next_save(move || save_probe::on_next_save(probe));
    } else {
        save_probe::on_next_save(probe);
    }
    checked
}

fn check_handoff_during_save(legacy: bool) {
    for retarget in [false, true] {
        let mut fixture = Alias::new(AgentStatus::Working);
        fixture.turn.interrupt = true;
        fixture.turn.wants_catch_up = legacy;
        let state = &fixture.state;
        let agent = &fixture.turn.agent_id;
        if legacy {
            state
                .lock()
                .unwrap()
                .edit_agent_conversation(A, agent, |thread, _| {
                    thread.post_user("legacy input", None, crate::store::now_rfc3339());
                    Ok(())
                })
                .unwrap();
        }
        let checked = probe_handoff_save(&fixture, legacy, retarget);
        let result = crate::app::deliver(state, &fixture.turn, &a_frame(state)).unwrap();
        assert!(checked.load(Ordering::SeqCst));
        assert_eq!(fixture.log.interrupted(), !retarget);
        let sent = fixture.log.turns();
        if retarget {
            assert!(sent.is_empty(), "sent to stale checkout: {sent:?}");
            assert!(matches!(result, DeliveryOutcome::Delivered(None)));
        } else {
            assert_eq!(sent.len(), 1);
            assert!(sent[0].contains(if legacy { "legacy input" } else { "warm" }));
            assert!(matches!(result, DeliveryOutcome::Delivered(Some(_))));
        }
        assert_saved_handoff(&fixture, legacy, retarget);
    }
}

fn assert_saved_handoff(fixture: &Alias, legacy: bool, retarget: bool) {
    let agent = &fixture.turn.agent_id;
    let app = fixture.state.lock().unwrap();
    assert_eq!(
        app.runs[A].agents.by_id(agent).unwrap().name_asked,
        !retarget
    );
    if legacy {
        let stored = app.require_store().unwrap().thread_items(agent).unwrap();
        let thread = app.agent_conversation(A, Some(agent)).unwrap();
        let expected = if retarget {
            None
        } else {
            Some(MessageDeliveryStatus::Sent)
        };
        assert_eq!(legacy_status(&stored), expected);
        assert_eq!(legacy_status(&thread.items), expected);
    }
}

#[tokio::test]
async fn cold_spawn_cannot_follow_a_replacement_at_the_frozen_root() {
    check_cold_spawn(false);
    check_cold_spawn(true);
}

#[tokio::test]
async fn cold_spawn_refuses_a_checkout_replaced_during_transcript_lookup() {
    let (dir, repo) = init_repo();
    let (state, _handler, root) = agent_tab_fixture(&repo, dir.path(), A);
    let frozen = AppState::canonical_root(&root);
    let parked = dir.path().join("parked-checkout");
    let agent = crate::agent::derived_agent_id(A);
    let (address, launches) = {
        let mut app = state.lock().unwrap();
        let address = app.resolve_conversation_address(A, Some(&agent)).unwrap();
        let launches = super::reset::capture_spawns(&mut app, repo.clone());
        let parked = parked.clone();
        let replacement = repo.clone();
        app.session_locator_factory = Arc::new(move |cwd, _| {
            fs::rename(cwd, &parked).unwrap();
            symlink(&replacement, cwd).unwrap();
            None
        });
        (address, launches)
    };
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
    assert!(
        launches.lock().unwrap().is_empty(),
        "cold spawn followed the replacement checkout during transcript lookup"
    );
    assert!(
        !repo.join(".build").exists(),
        "cold spawn scaffolded through the replacement checkout symlink"
    );
    assert!(
        matches!(&result, Err(crate::delivery::StartFailure::Refused(reason)) if reason.contains("checkout")),
        "expected a checkout refusal, got {result:?}"
    );
    assert!(fs::symlink_metadata(&frozen)
        .unwrap()
        .file_type()
        .is_symlink());
    assert!(!parked.join(".build").exists());
    let counts = state.lock().unwrap().session_registry.test_counts();
    assert_eq!((counts.tabs, counts.claims, counts.tokens), (0, 0, 0));
}

#[tokio::test]
async fn cold_spawn_keeps_the_checkout_admitted_before_directory_pinning() {
    let (dir, repo) = init_repo();
    let (state, _handler, root) = agent_tab_fixture(&repo, dir.path(), A);
    let frozen = AppState::canonical_root(&root);
    let parked = dir.path().join("parked-before-pin");
    let agent = crate::agent::derived_agent_id(A);
    let (address, launches) = {
        let mut app = state.lock().unwrap();
        let address = app.resolve_conversation_address(A, Some(&agent)).unwrap();
        let launches = super::reset::capture_spawns(&mut app, repo.clone());
        (address, launches)
    };
    let moved_root = root.clone();
    let moved_to = parked.clone();
    crate::app::runtime::spawning::after_spawn_admission::on_next(move || {
        fs::rename(&moved_root, &moved_to).unwrap();
        fs::create_dir(&moved_root).unwrap();
    });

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

    assert!(
        matches!(&result, Err(crate::delivery::StartFailure::Refused(reason)) if reason.contains("checkout")),
        "expected a checkout refusal, got {result:?}"
    );
    assert!(
        launches.lock().unwrap().is_empty(),
        "spawn launched after the admitted checkout name was replaced"
    );
    assert!(!parked.join(".build").exists());
    assert!(
        !root.join(".build").exists(),
        "spawn followed the real-directory substitute opened after admission"
    );
    let counts = state.lock().unwrap().session_registry.test_counts();
    assert_eq!((counts.tabs, counts.claims, counts.tokens), (0, 0, 0));
}

#[tokio::test]
async fn cold_spawn_uses_its_pinned_checkout_after_revalidation() {
    let (dir, repo) = init_repo();
    let (state, _handler, root) = agent_tab_fixture(&repo, dir.path(), A);
    let frozen = AppState::canonical_root(&root);
    let parked = dir.path().join("parked-after-recheck");
    let agent = crate::agent::derived_agent_id(A);
    let (address, launches) = {
        let mut app = state.lock().unwrap();
        let address = app.resolve_conversation_address(A, Some(&agent)).unwrap();
        let launches = super::reset::capture_spawns(&mut app, repo.clone());
        (address, launches)
    };
    let moved_root = root.clone();
    let moved_to = parked.clone();
    let replacement = repo.clone();
    crate::delivery::after_checkout_recheck::on_next(move || {
        fs::rename(&moved_root, &moved_to).unwrap();
        symlink(&replacement, &moved_root).unwrap();
    });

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

    assert!(matches!(result, Ok(None)));
    assert_eq!(launches.lock().unwrap().len(), 1);
    assert!(parked.join(".build").is_dir());
    assert!(!repo.join(".build").exists());
    assert!(fs::symlink_metadata(&frozen)
        .unwrap()
        .file_type()
        .is_symlink());
    let mut app = state.lock().unwrap();
    app.retire_tab(&TabKey::agent(&frozen, &agent), "test shutdown");
}

#[tokio::test]
async fn cold_spawn_that_cannot_pin_its_checkout_gives_its_reservation_back() {
    let (dir, repo) = init_repo();
    let (state, _handler, root) = agent_tab_fixture(&repo, dir.path(), A);
    let frozen = AppState::canonical_root(&root);
    let agent = crate::agent::derived_agent_id(A);
    let (address, launches) = {
        let mut app = state.lock().unwrap();
        let address = app.resolve_conversation_address(A, Some(&agent)).unwrap();
        let launches = super::reset::capture_spawns(&mut app, repo.clone());
        (address, launches)
    };
    // Gone from disk without a cleanup marker: the pin cannot open it.
    fs::rename(&root, dir.path().join("vanished")).unwrap();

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

    assert!(result.is_err(), "expected a pin failure, got {result:?}");
    assert!(launches.lock().unwrap().is_empty());
    let counts = state.lock().unwrap().session_registry.test_counts();
    assert_eq!(
        (counts.tabs, counts.claims, counts.tokens),
        (0, 0, 0),
        "a pin failure must give back the claim and revoke the pending MCP token"
    );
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

#[test]
fn review_regression_tab_exit_before_native_handoff_leaves_the_operation_queued() {
    check_tab_exit_before_native_handoff(true);
    check_tab_exit_before_native_handoff(false);
}

#[test]
fn older_tab_exit_drains_a_turn_queued_after_redirecting_back() {
    use crate::operation::OperationStatus;

    let fixture = Alias::new(AgentStatus::Working);
    let state = &fixture.state;
    let key = fixture.turn.tab_key();
    fixture.redirect();
    let (older, latest, launches) = {
        let mut app = state.lock().unwrap();
        app.session_registry.test_tab_mut(&key).unwrap().session = Arc::new(
            DictatedSession::reporting(AgentStatus::Working)
                .announcing_model("running-model")
                .applying_model_before_prompt()
                .recording_into(&fixture.log),
        );
        let later = insert_agent_tab(
            &mut app,
            &fixture.other,
            A,
            &fixture.turn.agent_id,
            DictatedSession::reporting(AgentStatus::Waiting),
        );
        let launches = super::reset::capture_spawns(&mut app, fixture.other.clone());
        (
            app.session_registry.agent_snapshot(&key).unwrap(),
            app.session_registry.agent_snapshot(&later).unwrap(),
            launches,
        )
    };
    ActivityProbe::new(state, latest.key, &latest.session, latest.instance.unwrap()).close();
    fs::remove_file(&fixture.alias).unwrap();
    symlink(&key.root, &fixture.alias).unwrap();

    let operation = "turn-back-at-original-checkout";
    let receipt = || {
        state
            .lock()
            .unwrap()
            .operation_receipt(operation)
            .unwrap()
            .unwrap()
    };
    scoped_post(state, operation).unwrap();
    DeliveryRunner::drain(state, &a_frame(state));
    assert_eq!(receipt().status, OperationStatus::Queued);
    assert!(fixture.log.turns().is_empty());
    assert!(launches.lock().unwrap().is_empty());
    assert!(!state
        .lock()
        .unwrap()
        .session_registry
        .has_execution(&fixture.turn.agent_id));

    let instance = older.instance.unwrap();
    let mut status =
        StatusPublicationProbe::new(state, key.clone(), &older.session, instance.clone());
    ActivityProbe::new(state, key, &older.session, instance).close();
    assert!(
        !status.observe(&SessionStatusSnapshot::new(AgentStatus::Ended {
            code: Some(0),
        }))
    );

    let settled = receipt();
    assert_eq!(settled.status, OperationStatus::Delivered);
    assert_eq!(settled.execution_error, None);
    assert_eq!(launches.lock().unwrap().len(), 1);
}

fn check_tab_exit_before_native_handoff(owner_still_open: bool) {
    let fixture = Alias::new(AgentStatus::Waiting);
    let state = &fixture.state;
    let operation = "provider-exit-before-handoff";
    scoped_post(state, operation).unwrap();
    let session = fixture.observe(false, false);
    let peer = Arc::clone(state);
    let key = fixture.turn.tab_key();
    *session.next_admission.lock().unwrap() = Some(Box::new(move || {
        let mut app = peer.lock().unwrap();
        let tab = app.session_registry.test_tab(&key).unwrap();
        let instance = tab.session_instance.clone().unwrap();
        let session = Arc::clone(&tab.session);
        assert!(app
            .session_registry
            .end_agent_stream_if_current(
                &key,
                &session,
                &instance,
                crate::app::runtime::sessions::SessionEndReason::Unknown
            )
            .is_some());
        app.record_agent_session_end(A, &instance.agent_id, &instance);
        if !owner_still_open {
            app.runs.remove(A).unwrap();
        }
    }));
    DeliveryRunner::drain(state, &a_frame(state));
    let app = state.lock().unwrap();
    let receipt = app.operation_receipt(operation).unwrap().unwrap();
    assert!(fixture.log.turns().is_empty());
    assert!(
        !app.session_registry
            .test_tab(&fixture.turn.tab_key())
            .unwrap()
            .live
    );
    if owner_still_open {
        assert_eq!(receipt.status, crate::operation::OperationStatus::Queued);
        assert_eq!(receipt.execution_error, None);
        assert_eq!(app.delivery_queue.queued_len(), 1);
    } else {
        assert_eq!(receipt.status, crate::operation::OperationStatus::Delivered);
        assert_eq!(
            receipt.execution_error.as_deref(),
            Some(AGENT_START_DECLINED_SESSION_OVER)
        );
        assert!(app.delivery_queue.fixture_is_drained());
    }
}
