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
    provider_exited: AtomicBool,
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
            provider_exited: AtomicBool::new(false),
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
    fn confirmed_provider_exit(&self) -> bool {
        self.provider_exited.load(Ordering::SeqCst)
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
async fn a_textless_cold_start_publishes_the_live_agent_after_installing_the_tab() {
    let (dir, repo) = init_repo();
    let mut app = qa_state_before_admission(&repo, dir.path());
    let owner = adopted_run(&mut app, &repo, dir.path(), "cold-start-publication");
    let agent = primary_agent_id(&app, &owner);
    let launches = super::reset::capture_spawns(&mut app, repo);
    app.initialize_snapshot_projection();
    let state = app.shared();
    let handler = AppState::handler(Arc::clone(&state));
    let params = json!({"entity_id": owner});
    let before = call(&handler, "agent.list", params.clone());
    assert_eq!(before["ok"], true, "{before}");
    assert_eq!(before["result"]["agents"][0]["id"], agent);
    assert_eq!(before["result"]["agents"][0]["state"], "idle", "{before}");
    assert_eq!(before["result"]["agents"][0]["unread_count"], 0, "{before}");

    let start = call(
        &handler,
        "agent.start",
        json!({"id": owner, "agent_id": agent}),
    );
    assert_eq!(start["ok"], true, "{start}");
    wait_for_deliveries(&state).await;
    assert_eq!(launches.lock().unwrap().len(), 1);
    let (live, published) = {
        let app = state.lock().unwrap();
        let live = app.agent_list(&params).unwrap();
        let snapshot = app.read_view.load();
        let published = snapshot.get("agent.list", &owner).unwrap().into_owned();
        (live, published)
    };
    assert_eq!(live["agents"][0]["state"], "live", "{live}");
    assert_eq!(published["agents"][0]["state"], "live", "{published}");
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

enum StartupEnd {
    ProviderExit,
    RequestedStop,
    BridgeShutdown,
    Unknown,
}

impl Alias {
    fn retry_receipt(&self, operation: &str) -> crate::operation::OperationReceipt {
        self.state
            .lock()
            .unwrap()
            .operation_receipt(operation)
            .unwrap()
            .unwrap()
    }

    fn open_retry_tab(&self) {
        insert_agent_tab(
            &mut self.state.lock().unwrap(),
            &self.turn.root,
            &self.turn.owner,
            &self.turn.agent_id,
            DictatedSession::reporting(AgentStatus::Waiting).recording_into(&self.log),
        );
    }

    fn deliver_retry(&self) {
        DeliveryRunner::drain(&self.state, &a_frame(&self.state));
    }

    fn startup_ends(&self, end: StartupEnd) {
        self.startup_ends_with(end, || true);
    }

    fn startup_ends_with(&self, end: StartupEnd, confirm: impl FnOnce() -> bool + Send + 'static) {
        self.end_at_next_handoff(end, confirm);
        self.deliver_retry();
    }

    fn end_at_next_handoff(
        &self,
        end: StartupEnd,
        confirm: impl FnOnce() -> bool + Send + 'static,
    ) {
        use crate::app::runtime::sessions::SessionEndReason;

        let session = self.observe(false, false);
        let observed_session = Arc::downgrade(&session);
        let peer = Arc::clone(&self.state);
        let key = self.turn.tab_key();
        *session.next_admission.lock().unwrap() = Some(Box::new(move || {
            let tab = peer
                .lock()
                .unwrap()
                .session_registry
                .agent_snapshot(&key)
                .unwrap();
            let expected = match end {
                StartupEnd::ProviderExit => SessionEndReason::ProviderExit,
                StartupEnd::RequestedStop => SessionEndReason::RequestedStop,
                StartupEnd::BridgeShutdown => SessionEndReason::BridgeShutdown,
                StartupEnd::Unknown => SessionEndReason::Unknown,
            };
            if matches!(end, StartupEnd::BridgeShutdown) {
                // Even positive exit evidence cannot override a daemon stop.
                peer.begin_shutdown();
            }
            let confirmed = confirm();
            if matches!(end, StartupEnd::ProviderExit | StartupEnd::BridgeShutdown) {
                observed_session
                    .upgrade()
                    .unwrap()
                    .provider_exited
                    .store(confirmed, Ordering::SeqCst);
            }
            if matches!(end, StartupEnd::RequestedStop) {
                peer.lock()
                    .unwrap()
                    .retire_tab(&key, "requested stop")
                    .unwrap();
            } else {
                ActivityProbe::new(&peer, key, &tab.session, tab.instance.unwrap()).close();
            }
            assert_eq!(tab.end.reason(), Some(expected));
        }));
    }

    fn startup_exits_twice(&self, operation: &str) {
        for _ in 0..2 {
            self.startup_ends(StartupEnd::ProviderExit);
            assert_eq!(
                self.retry_receipt(operation).status,
                crate::operation::OperationStatus::Queued
            );
            self.open_retry_tab();
        }
    }
}

#[test]
fn startup_retry_three_provider_exits_fail_the_visible_message() {
    use crate::operation::OperationStatus;

    let fixture = Alias::new(AgentStatus::Waiting);
    let operation = "exits-until-capped";
    scoped_post(&fixture.state, operation).unwrap();
    fixture.startup_exits_twice(operation);
    fixture.startup_ends(StartupEnd::ProviderExit);

    let settled = fixture.retry_receipt(operation);
    assert_eq!(
        settled.status,
        OperationStatus::Delivered,
        "the third exit settles the operation"
    );
    let reason = settled
        .execution_error
        .expect("the operation carries the start refusal");
    let app = fixture.state.lock().unwrap();
    assert!(app.delivery_queue.fixture_is_drained());
    assert!(fixture.log.turns().is_empty());
    assert_eq!(
        app.entity_agents(A)
            .unwrap()
            .by_id(&fixture.turn.agent_id)
            .unwrap()
            .start_error
            .as_deref(),
        Some(reason.as_str())
    );
    let thread = app
        .agent_conversation(A, Some(&fixture.turn.agent_id))
        .unwrap();
    assert!(thread.items.iter().any(|item| matches!(
        item,
        ThreadItem::Message(message) if message.operation_id.as_deref() == Some(operation)
            && message.delivery_status == Some(MessageDeliveryStatus::Failed)
            && message.body == "parked reply"
    )));
}

#[test]
fn startup_retry_shutdown_after_two_provider_exits_preserves_the_message() {
    let fixture = Alias::new(AgentStatus::Waiting);
    let operation = "stop-after-two-exits";
    scoped_post(&fixture.state, operation).unwrap();
    fixture.startup_exits_twice(operation);
    fixture.startup_ends(StartupEnd::BridgeShutdown);

    let receipt = fixture.retry_receipt(operation);
    assert_eq!(receipt.status, crate::operation::OperationStatus::Queued);
    assert_eq!(receipt.execution_error, None);
    assert!(fixture.log.turns().is_empty());
}

#[test]
fn startup_retry_stop_and_unknown_end_do_not_spend_the_last_attempt() {
    use crate::operation::OperationStatus;

    for end in [StartupEnd::RequestedStop, StartupEnd::Unknown] {
        let fixture = Alias::new(AgentStatus::Waiting);
        let operation = "stop-before-handoff";
        scoped_post(&fixture.state, operation).unwrap();
        fixture.startup_exits_twice(operation);
        fixture.startup_ends(end);

        assert_eq!(
            fixture.retry_receipt(operation).status,
            OperationStatus::Queued
        );
        fixture.open_retry_tab();
        fixture.startup_ends(StartupEnd::ProviderExit);
        assert_eq!(
            fixture.retry_receipt(operation).status,
            OperationStatus::Delivered
        );
        assert!(fixture.retry_receipt(operation).execution_error.is_some());
        assert!(fixture.log.turns().is_empty());
    }
}

#[test]
fn startup_retry_accepted_delivery_clears_the_count() {
    use crate::operation::OperationStatus;

    let fixture = Alias::new(AgentStatus::Waiting);
    let operation = "accepted-after-two-exits";
    scoped_post(&fixture.state, operation).unwrap();
    fixture.startup_exits_twice(operation);
    fixture.deliver_retry();
    let accepted = fixture.retry_receipt(operation);
    assert_eq!(accepted.status, OperationStatus::Delivered);
    assert_eq!(accepted.execution_error, None);
    assert_eq!(fixture.log.turns().len(), 1);

    // The next message can come after an execution replacement too.
    fixture.open_retry_tab();
    let next = "next-input-gets-its-own-attempts";
    scoped_post(&fixture.state, next).unwrap();
    fixture.startup_exits_twice(next);
    fixture.startup_ends(StartupEnd::ProviderExit);
    let failed = fixture.retry_receipt(next);
    assert_eq!(failed.status, OperationStatus::Delivered);
    assert!(failed.execution_error.is_some());
    assert_eq!(fixture.log.turns().len(), 1);
}

#[test]
fn startup_retry_keeps_a_notice_behind_the_message() {
    use crate::operation::OperationStatus;

    let fixture = Alias::new(AgentStatus::Waiting);
    let state = &fixture.state;
    let agent_id = &fixture.turn.agent_id;
    let operation = "queued-before-notice";
    scoped_post(state, operation).unwrap();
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
        assert!(app
            .delivery_queue
            .drain_candidates()
            .any(|turn| turn.phase == "task_notice"));
        super::reset::capture_spawns(&mut app, fixture.other.clone())
    };

    for _ in 0..2 {
        fixture.startup_ends(StartupEnd::ProviderExit);
        assert!(
            launches.lock().unwrap().is_empty(),
            "the notice did not overtake the retry"
        );
        assert_eq!(
            fixture.retry_receipt(operation).status,
            OperationStatus::Queued
        );
        assert!(fixture.log.turns().is_empty());
        fixture.open_retry_tab();
    }

    // Supply a healthy replacement after the third exit, at the settlement
    // boundary. Only the notice can reach the replacement.
    use crate::app::runtime::delivery::runner::settlement_probe;
    std::thread::scope(|threads| {
        let mut gate = settlement_probe::Gate::install(state, operation);
        let fixture = &fixture;
        let delivery = threads.spawn(move || {
            let _background = settlement_probe::background();
            fixture.startup_ends(StartupEnd::ProviderExit);
        });
        gate.entered();
        fixture.open_retry_tab();
        gate.release();
        delivery.join().unwrap();
    });

    let turns = fixture.log.turns();
    assert_eq!(turns.len(), 1, "{turns:?}");
    assert!(turns[0].contains("Tracked work"), "{turns:?}");
    assert!(!turns[0].contains("parked reply"), "{turns:?}");
    let receipt = fixture.retry_receipt(operation);
    assert_eq!(receipt.status, OperationStatus::Delivered);
    assert!(receipt.execution_error.is_some());
    assert!(launches.lock().unwrap().is_empty());
    assert!(state.lock().unwrap().delivery_queue.fixture_is_drained());
}

#[test]
fn startup_retry_eof_before_reap_counts_toward_the_cap() {
    use crate::operation::OperationStatus;

    let fixture = Alias::new(AgentStatus::Waiting);
    let operation = "eof-then-exit";
    scoped_post(&fixture.state, operation).unwrap();

    for attempt in 1..=3 {
        let trigger = fixture.dir.path().join(format!("close-stdout-{attempt}"));
        let spec = HarnessSpec::new("sh")
            .arg("-c")
            .arg(r#"while [ ! -f "$1" ]; do sleep 0.005; done; exec 1>&-; sleep 0.1; exit 7"#)
            .arg("sh")
            .arg(trigger.to_string_lossy().into_owned());
        let provider = AgentProvider::CodexAppServer;
        let opened = crate::harness::open_session(
            provider,
            test_agent_session_request(
                provider,
                spec,
                fixture.turn.root.clone(),
                PtySize::default(),
            ),
        )
        .unwrap();
        fixture.startup_ends_with(StartupEnd::ProviderExit, move || {
            fs::write(trigger, b"exit").unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            while !matches!(opened.session.status(), AgentStatus::Ended { .. })
                && std::time::Instant::now() < deadline
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(
                opened.session.status(),
                AgentStatus::Ended { code: Some(7) }
            );
            opened.session.confirmed_provider_exit()
        });
        let receipt = fixture.retry_receipt(operation);
        if attempt < 3 {
            assert_eq!(receipt.status, OperationStatus::Queued);
            fixture.open_retry_tab();
        } else {
            assert_eq!(receipt.status, OperationStatus::Delivered);
            assert!(receipt.execution_error.is_some());
        }
    }
}

#[test]
fn startup_retry_outside_signal_counts_toward_the_cap() {
    use crate::operation::OperationStatus;

    let fixture = Alias::new(AgentStatus::Waiting);
    let operation = "external-signal";
    scoped_post(&fixture.state, operation).unwrap();

    for attempt in 1..=3 {
        let spec = HarnessSpec::new("sh").arg("-c").arg("exec sleep 30");
        let process = crate::pty::PtySession::spawn(&spec, None, PtySize::default()).unwrap();
        let pid = process.pid().unwrap();
        fixture.startup_ends_with(StartupEnd::ProviderExit, move || {
            assert!(std::process::Command::new("kill")
                .args(["-KILL", &pid.to_string()])
                .status()
                .unwrap()
                .success());
            assert!(process.exited_within(Duration::from_secs(5)));
            process.confirmed_provider_exit()
        });
        let receipt = fixture.retry_receipt(operation);
        if attempt < 3 {
            assert_eq!(receipt.status, OperationStatus::Queued);
            fixture.open_retry_tab();
        } else {
            assert_eq!(receipt.status, OperationStatus::Delivered);
            assert!(receipt.execution_error.is_some());
        }
    }
}

#[test]
fn startup_retry_unknown_eof_pauses_with_visible_error_until_explicit_start() {
    use crate::operation::OperationStatus;

    let fixture = Alias::new(AgentStatus::Waiting);
    let state = &fixture.state;
    let operation = "unattributed-eof";
    scoped_post(state, operation).unwrap();
    let failure = "The selected model is unavailable.";
    for _ in 0..2 {
        fixture.startup_ends(StartupEnd::Unknown);
        assert_eq!(
            fixture.retry_receipt(operation).status,
            OperationStatus::Queued
        );
        fixture.open_retry_tab();
    }
    let peer = Arc::clone(state);
    let agent_id = fixture.turn.agent_id.clone();
    fixture.startup_ends_with(StartupEnd::Unknown, move || {
        let mut app = peer.lock().unwrap();
        crate::app::transactions::AgentWrite::inline(&mut app)
            .record_agent_start_refused(A, &agent_id, failure);
        false
    });
    assert_eq!(
        fixture.retry_receipt(operation).status,
        OperationStatus::Queued
    );

    {
        let app = state.lock().unwrap();
        let agent = app
            .entity_agents(A)
            .unwrap()
            .by_id(&fixture.turn.agent_id)
            .unwrap();
        assert!(agent.start_error.as_ref().is_some_and(
            |error| error.contains(failure) && error.contains("Send another message to retry.")
        ));
        let thread = app
            .agent_conversation(A, Some(&fixture.turn.agent_id))
            .unwrap();
        assert!(thread.items.iter().any(|item| matches!(item,
            ThreadItem::Message(message) if message.operation_id.as_deref() == Some(operation)
                && message.delivery_status != Some(MessageDeliveryStatus::Failed)
        )));
    }

    fixture.open_retry_tab();
    fixture.deliver_retry();
    assert_eq!(
        fixture.retry_receipt(operation).status,
        OperationStatus::Queued
    );
    assert!(fixture.log.turns().is_empty());

    crate::app::agent_start(
        state,
        &SessionSender::detached("start"),
        &json!({"id": A}),
        &a_frame(state),
    )
    .unwrap();
    let receipt = fixture.retry_receipt(operation);
    assert_eq!(receipt.status, OperationStatus::Delivered);
    assert_eq!(receipt.execution_error, None);
    assert_eq!(
        fixture
            .log
            .turns()
            .iter()
            .filter(|turn| turn.contains("parked reply"))
            .count(),
        1
    );
    assert!(state.lock().unwrap().delivery_queue.fixture_is_drained());
}

impl Alias {
    fn paused_project_agent() -> Self {
        use crate::app::tests::project_agent::{added_project, project_agent, rooted};

        let (dir, repo) = init_repo();
        let mut app = rooted(dir.path())
            .with_config(dir.path().join("config.json"))
            .unwrap()
            .with_task_store(dir.path().join("store"))
            .unwrap();
        let project = added_project(&mut app, &repo);
        let (owner, agent_id) = project_agent(&mut app, &project);
        app.set_agent_model_choice(
            &owner,
            &agent_id,
            ModelChoice {
                provider: AgentProvider::CodexAppServer,
                ..Default::default()
            },
        )
        .unwrap();
        let mut turn = PendingAgentTurn::for_run(
            &owner,
            app.runs.get_mut(&owner).unwrap(),
            AgentTurn {
                cold: "cold".into(),
                warm: "warm".into(),
                phase: "test",
            },
        );
        turn.wants_catch_up = false;
        assert_eq!(turn.agent_id, agent_id);
        let alias = turn.root.clone();
        app.delivery_queue.clear_queued();
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        let fixture = Self {
            dir,
            state: Arc::new(AppMutex::new(app)),
            turn,
            alias,
            other: AppState::canonical_root(&repo),
            log: SessionLog::default(),
        };
        fixture.post_project_message("original-project-post", "original words");
        for _ in 0..3 {
            fixture.open_retry_tab();
            fixture.startup_ends(StartupEnd::Unknown);
        }
        assert_eq!(
            fixture.retry_receipt("original-project-post").status,
            crate::operation::OperationStatus::Queued
        );
        fixture.open_retry_tab();
        assert!(fixture
            .state
            .lock()
            .unwrap()
            .session_registry
            .test_tab(&fixture.turn.tab_key())
            .unwrap()
            .session
            .terminal()
            .is_none());
        fixture
    }

    fn start_project_agent(&self) {
        crate::app::agent_start(
            &self.state,
            &SessionSender::detached("start"),
            &json!({"id": self.turn.owner, "agent_id": self.turn.agent_id}),
            &a_frame(&self.state),
        )
        .unwrap();
    }

    fn post_project_message(&self, operation: &str, body: &str) {
        let reply = self.state.lock().unwrap().handle(req(
            "thread.post",
            json!({
                "entity_id": self.turn.owner, "agent_id": self.turn.agent_id,
                "operation_id": operation, "body": body,
            }),
        ));
        assert_eq!(reply["ok"], true, "{reply}");
    }
}

#[test]
fn project_user_post_resumes_paused_startup() {
    check_project_user_post_resume(false);
}

#[test]
fn project_user_post_and_agent_start_share_the_paused_retry() {
    check_project_user_post_resume(true);
}

fn check_project_user_post_resume(explicit_start: bool) {
    let fixture = Alias::paused_project_agent();
    fixture.post_project_message("next-project-post", "new words");
    if explicit_start {
        // The post's drain has reserved the turns but has yet to hand them off.
        let turns = fixture.state.lock().unwrap().take_pending_turns();
        assert!(
            !turns.is_empty(),
            "the post must be able to resume by itself"
        );
        fixture.start_project_agent();
        assert!(
            fixture.log.turns().is_empty(),
            "the start must wait for the post's batch"
        );
        DeliveryRunner::run(&fixture.state, turns);
    } else {
        fixture.deliver_retry();
    }
    fixture.deliver_retry();

    assert_project_posts_delivered(
        &fixture,
        &[
            ("original-project-post", "original words"),
            ("next-project-post", "new words"),
        ],
    );
}

fn assert_project_posts_delivered(fixture: &Alias, posts: &[(&str, &str)]) {
    let turns = fixture.log.turns();
    assert_eq!(turns.len(), posts.len(), "{turns:?}");
    for (turn, (operation, words)) in turns.iter().zip(posts) {
        let receipt = fixture.retry_receipt(operation);
        assert_eq!(receipt.status, crate::operation::OperationStatus::Delivered);
        assert_eq!(receipt.execution_error, None);
        assert!(turn.contains(words), "{turns:?}");
    }
}

#[test]
fn project_agent_post_does_not_resume_paused_startup() {
    let fixture = Alias::paused_project_agent();
    // An idempotent repeat of the original user's post also grants no retry.
    fixture.post_project_message("original-project-post", "original words");
    fixture.deliver_retry();
    assert!(fixture.log.turns().is_empty());

    let operation = "agent-project-post";
    let requester = {
        let mut app = fixture.state.lock().unwrap();
        let root = fixture.other.clone();
        insert_run(&mut app, &root, fixture.dir.path(), B, RunState::Building);
        let sender = crate::agent::derived_agent_id(B);
        let conversation_id = app
            .resolve_conversation_address(B, Some(&sender))
            .unwrap()
            .conversation_id;
        crate::operation::OperationRequester {
            agent_id: sender,
            entity_id: B.to_owned(),
            conversation_id,
        }
    };
    fixture
        .state
        .lock()
        .unwrap()
        .thread_post_from_agent(
            &json!({
                "entity_id": fixture.turn.owner, "agent_id": fixture.turn.agent_id,
                "operation_id": operation, "body": "agent words",
            }),
            requester,
        )
        .unwrap();
    fixture.deliver_retry();

    for operation in ["original-project-post", operation] {
        assert_eq!(
            fixture.retry_receipt(operation).status,
            crate::operation::OperationStatus::Queued
        );
    }
    assert!(fixture.log.turns().is_empty());
}

#[test]
fn project_user_task_dispatch_does_not_resume_paused_startup() {
    use crate::operation::OperationStatus;

    let fixture = Alias::paused_project_agent();
    let operation = {
        let mut app = fixture.state.lock().unwrap();
        let project = app.project_of(&fixture.turn.owner).unwrap();
        let task = crate::app::tests::tracker::filed(&mut app, &project, "Check the task dispatch");
        let task_id = task["id"].as_str().unwrap();
        let reply = app.handle(req(
            "tasks.assign",
            json!({
                "task_id": task_id, "assignee": { "kind": "project_agent" },
            }),
        ));
        assert_eq!(reply["ok"], true, "{reply}");
        let dispatch = &reply["result"]["dispatch"];
        assert_eq!(
            dispatch["agent_id"].as_str(),
            Some(fixture.turn.agent_id.as_str())
        );
        let operation = dispatch["operation_id"].as_str().unwrap();
        let thread = app
            .agent_conversation(&fixture.turn.owner, Some(&fixture.turn.agent_id))
            .unwrap();
        assert!(thread
            .items
            .iter()
            .any(|item| matches!(item, ThreadItem::Message(message)
                if message.operation_id.as_deref() == Some(operation)
                    && message.from_task.as_ref().is_some_and(|task| task.task_id == task_id)
                    && message.from_agent.is_none()
            )));
        operation.to_owned()
    };

    fixture.deliver_retry();
    assert_eq!(
        fixture.retry_receipt(&operation).status,
        OperationStatus::Queued
    );
    assert_eq!(
        fixture.retry_receipt("original-project-post").status,
        OperationStatus::Queued
    );
    assert!(fixture.log.turns().is_empty());
}

#[test]
fn project_agent_start_before_user_post_keeps_the_original_first() {
    let fixture = Alias::paused_project_agent();
    // Let the explicit start spend one unconfirmed attempt before the post.
    fixture.end_at_next_handoff(StartupEnd::Unknown, || false);
    fixture.start_project_agent();
    assert!(fixture.log.turns().is_empty());

    fixture.open_retry_tab();
    fixture.post_project_message("next-project-post", "new words");
    fixture.deliver_retry();

    assert_project_posts_delivered(
        &fixture,
        &[
            ("original-project-post", "original words"),
            ("next-project-post", "new words"),
        ],
    );
}

#[test]
fn project_startup_can_pause_again_after_a_user_post_resumes_it() {
    use crate::operation::OperationStatus;

    let fixture = Alias::paused_project_agent();
    let next = "next-project-post";
    fixture.post_project_message(next, "new words");

    for attempt in 1..=3 {
        fixture.startup_ends(StartupEnd::Unknown);
        assert_eq!(
            fixture.retry_receipt("original-project-post").status,
            OperationStatus::Queued
        );
        assert_eq!(fixture.retry_receipt(next).status, OperationStatus::Queued);
        let error = fixture
            .state
            .lock()
            .unwrap()
            .entity_agents(&fixture.turn.owner)
            .unwrap()
            .by_id(&fixture.turn.agent_id)
            .unwrap()
            .start_error
            .clone();
        if attempt == 3 {
            let error = error.expect("the second pause should be visible");
            assert_eq!(error.matches("Send another message to retry.").count(), 1);
        } else {
            assert_eq!(error, None, "the pause clears while trying the new budget");
        }
        fixture.open_retry_tab();
    }

    fixture.deliver_retry();
    assert!(
        fixture.log.turns().is_empty(),
        "the second pause holds even with a healthy tab"
    );
    fixture.post_project_message("third-project-post", "retry words");
    fixture.deliver_retry();
    assert_project_posts_delivered(
        &fixture,
        &[
            ("original-project-post", "original words"),
            (next, "new words"),
            ("third-project-post", "retry words"),
        ],
    );
}
