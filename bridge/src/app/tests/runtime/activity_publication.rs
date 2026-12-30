//! Actual activity admission, persistence and immutable publication.
use super::*;
use crate::app::runtime::pumps::activity_probe::ActivityProbe;
use crate::app::AppMutex;
use crate::harness::{ActivityReport, AgentActivity};

const OWNER: &str = "run-activity-publication";

struct Fixture {
    _directory: tempfile::TempDir,
    state: Arc<AppMutex>,
    session: Arc<dyn AgentSession>,
    key: TabKey,
    agent: String,
    pump: ActivityProbe,
    clock: Arc<crate::timing::FrameClock>,
}

impl Fixture {
    fn new() -> Self {
        Self::with_session(
            DictatedSession::reporting(AgentStatus::Working).named("activity-provider-session"),
        )
    }

    fn with_session(session: DictatedSession) -> Self {
        let (directory, repo) = init_repo();
        let mut app = qa_state_before_admission(&repo, directory.path());
        let root = insert_run(&mut app, &repo, directory.path(), OWNER, RunState::Building);
        let agent = crate::agent::derived_agent_id(OWNER);
        let key = insert_agent_tab(&mut app, &root, OWNER, &agent, session);
        app.delivery_queue.clear_queued();
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        let tab = app.session_registry.test_tab(&key).unwrap();
        let session = Arc::clone(&tab.session);
        let instance = tab.session_instance.clone().unwrap();
        let clock = crate::timing::FrameClock::reporting_to(Arc::new(|_| {}));
        app.frame_clock = Arc::clone(&clock);
        let state = Arc::new(AppMutex::new(app));
        let pump = ActivityProbe::new(&state, key.clone(), &session, instance);
        Self {
            _directory: directory,
            state,
            session,
            key,
            agent,
            pump,
            clock,
        }
    }

    fn report(&self, summary: &str) -> bool {
        self.pump
            .report(&ActivityReport::own_work(AgentActivity::Narration {
                summary: summary.into(),
            }))
    }

    fn end_after_redirect(&self) {
        let root = self._directory.path().join("redirected");
        std::fs::create_dir(&root).unwrap();
        let (key, tab, instance) = {
            let mut app = self.state.lock().unwrap();
            app.runs.get_mut(OWNER).unwrap().worktree.path = root.clone();
            let key = insert_agent_tab(
                &mut app,
                &root,
                OWNER,
                &self.agent,
                DictatedSession::reporting(AgentStatus::Waiting).named("selected-conversation"),
            );
            let tab = app.session_registry.agent_snapshot(&key).unwrap();
            let instance = tab.instance.clone().unwrap();
            assert!(app.session_registry.owns_execution(&instance));
            app.save_self_report_unchecked(
                OWNER,
                &self.agent,
                &instance,
                SelfReport {
                    named: Some("selected-conversation".into()),
                    model: Some("selected-model".into()),
                    effort: Some("high".into()),
                },
            );
            (key, tab, instance)
        };
        ActivityProbe::new(&self.state, key, &tab.session, instance).close();
        let app = self.state.lock().unwrap();
        assert!(app.session_registry.agent_stream_is_open(&self.key));
        assert!(!app.session_registry.has_execution(&self.agent));
    }

    fn durable_agent(&self) -> crate::agent::Agent {
        self.state
            .lock()
            .unwrap()
            .store
            .as_ref()
            .unwrap()
            .load_all_run_rosters()
            .unwrap()
            .into_iter()
            .find(|run| run.id == OWNER)
            .unwrap()
            .agents
            .into_iter()
            .find(|agent| agent.id == self.agent)
            .unwrap()
    }
}

#[test]
fn name_sweep_skips_persistence_for_an_unchanged_older_tab() {
    let fixture = Fixture::with_session(
        DictatedSession::reporting(AgentStatus::Working)
            .named("older-conversation")
            .announcing_model("older-model"),
    );
    let view = fixture.state.read_view();
    let before = view.load();
    let holds = crate::timing::capture_raw_holds_for_test(|| {
        capture_conversation_names(&fixture.state);
    });
    assert!(holds
        .iter()
        .any(|hold| hold.starts_with("app_lock_hold=agent.self_report.persist/")));
    let published = view.load();
    assert!(!Arc::ptr_eq(&before, &published));
    let agents = published.get_owned("agent.list", OWNER).unwrap();
    let published_agent = agents["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["id"] == fixture.agent)
        .unwrap();
    assert_eq!(published_agent["active_model"], "older-model");
    let agent = fixture.durable_agent();
    assert_eq!(
        agent.resume_session_id.as_deref(),
        Some("older-conversation")
    );
    assert_eq!(agent.active_model.as_deref(), Some("older-model"));

    fixture.end_after_redirect();
    let selected = view.load();
    let holds = crate::timing::capture_raw_holds_for_test(|| {
        capture_conversation_names(&fixture.state);
        capture_conversation_names(&fixture.state);
    });
    assert!(
        holds
            .iter()
            .all(|hold| !hold.starts_with("app_lock_hold=agent.self_report.persist/")),
        "a named older tab must not take the persist lock: {holds:?}"
    );
    assert!(Arc::ptr_eq(&selected, &view.load()));
    let agent = fixture.durable_agent();
    assert_eq!(
        agent.resume_session_id.as_deref(),
        Some("selected-conversation")
    );
    assert_eq!(agent.active_model.as_deref(), Some("selected-model"));
}

#[test]
fn older_tab_without_a_name_cannot_clear_the_selected_sessions_resume_id() {
    let fixture = Fixture::with_session(DictatedSession::reporting(AgentStatus::Working));
    fixture.end_after_redirect();
    fixture.pump.close();

    assert_eq!(
        fixture.durable_agent().resume_session_id.as_deref(),
        Some("selected-conversation")
    );
}

#[test]
fn older_tab_named_at_eof_cannot_overwrite_the_selected_sessions_details() {
    let fixture = Fixture::with_session(
        DictatedSession::reporting(AgentStatus::Working)
            .named("older-conversation")
            .announcing_model("older-model"),
    );
    fixture.end_after_redirect();
    fixture.pump.close();

    let agent = fixture.durable_agent();
    assert_eq!(
        (
            agent.resume_session_id.as_deref(),
            agent.active_model.as_deref(),
            agent.active_effort.as_deref(),
        ),
        (
            Some("selected-conversation"),
            Some("selected-model"),
            Some("high")
        )
    );
    let app = fixture.state.lock().unwrap();
    let instance = app.session_registry.session_instance(&fixture.key).unwrap();
    assert!(app
        .agent_conversation(OWNER, Some(&fixture.agent))
        .unwrap()
        .session_instance_is_named(&instance, "older-conversation"));
}

#[test]
fn the_last_selected_tab_can_save_its_own_details_after_its_execution_is_released() {
    let fixture = Fixture::with_session(
        DictatedSession::reporting(AgentStatus::Working)
            .named("final-conversation")
            .announcing_model("final-model"),
    );
    {
        let mut app = fixture.state.lock().unwrap();
        let instance = app.session_registry.session_instance(&fixture.key).unwrap();
        app.session_registry
            .end_agent_stream_if_current(
                &fixture.key,
                &fixture.session,
                &instance,
                crate::app::runtime::sessions::SessionEndReason::Unknown,
            )
            .unwrap();
        app.record_agent_session_end(OWNER, &fixture.agent, &instance);
        assert!(!app.session_registry.has_execution(&fixture.agent));
    }
    fixture.pump.close();

    let agent = fixture.durable_agent();
    assert_eq!(
        agent.resume_session_id.as_deref(),
        Some("final-conversation")
    );
    assert_eq!(agent.active_model.as_deref(), Some("final-model"));
}

#[test]
fn activity_admission_is_timed_and_named() {
    let fixture = Fixture::new();
    assert!(fixture.report("warm provider identity"));
    let samples = fixture.clock.capture_phases();
    assert!(fixture.report("observed activity"));
    let captured = samples.snapshot();
    assert_eq!(
        captured["agent.activity"]["entered.lock"]["count"], 2,
        "activity admission and installation must join frame timing: {captured}"
    );
    assert_eq!(
        fixture.clock.stats()["methods"]["agent.activity"]["served"],
        2
    );
}

#[test]
fn activity_surfaces_leaves_app_state_available_while_the_writer_is_occupied() {
    let fixture = fixture_with_background_work();
    let before = fixture.durable_agent().last_turn_activity_ms;
    let (current, app_available) =
        with_surface_write_waiting(&fixture, || fixture.state.try_lock().is_ok());
    assert!(current, "the surface session is still current");
    assert!(
        app_available,
        "an unrelated AppState request could not enter"
    );
    let saved = fixture.durable_agent().last_turn_activity_ms;
    let app = fixture.state.lock().unwrap();
    let live = app.runs[OWNER].agents.by_id(&fixture.agent).unwrap();
    assert!(saved > before);
    assert_eq!(live.last_turn_activity_ms, saved);
}

#[test]
fn activity_surfaces_drops_a_stale_stamp_after_waiting_for_the_writer() {
    let fixture = fixture_with_background_work();
    let before = fixture.durable_agent().last_turn_activity_ms;
    // Without published ownership, the pump enters through exclusive Device.
    fixture.state.lock().unwrap().read_context.store(None);
    let (current, removed) = with_surface_write_waiting(&fixture, || {
        fixture
            .state
            .try_lock()
            .ok()
            .and_then(|mut app| app.session_registry.test_remove_tab(&fixture.key))
            .is_some()
    });
    assert!(
        removed,
        "the tab can be removed while the writer is occupied"
    );
    assert!(!current, "the deferred observation outlived its tab");
    assert_eq!(fixture.durable_agent().last_turn_activity_ms, before);
    let app = fixture.state.lock().unwrap();
    let live = app.runs[OWNER].agents.by_id(&fixture.agent).unwrap();
    assert_eq!(live.last_turn_activity_ms, before);
}

fn fixture_with_background_work() -> Fixture {
    use crate::harness::stream_fixtures::recorded_workflow_surfaces;

    Fixture::with_session(
        DictatedSession::reporting(AgentStatus::Waiting)
            .showing_surfaces(recorded_workflow_surfaces()),
    )
}

fn with_surface_write_waiting<T>(
    fixture: &Fixture,
    while_waiting: impl FnOnce() -> T,
) -> (bool, T) {
    use crate::app::scopes::state_guard_held;
    use crate::app::transactions::save_probe;
    use std::sync::mpsc;

    let store = fixture.state.store().unwrap();
    std::thread::scope(|scope| {
        let occupied = store.writer_for_test();
        let (saving, at_writer) = mpsc::channel();
        let surfaces = scope.spawn(move || {
            save_probe::on_next_save(move || saving.send(state_guard_held()).unwrap());
            fixture.pump.surfaces_moved()
        });
        let reached = at_writer.recv_timeout(Duration::from_secs(10));
        let overlap = while_waiting();
        drop(occupied);
        let current = surfaces.join().unwrap();
        assert!(
            !reached.expect("the surface update waited on the writer"),
            "agent.activity_surfaces held AppState while waiting for SQLite"
        );
        (current, overlap)
    })
}

#[test]
fn activity_replacement_refuses_the_old_session_before_persisting() {
    let fixture = Fixture::new();
    let before = {
        let mut app = fixture.state.lock().unwrap();
        app.session_registry.test_remove_tab(&fixture.key);
        app.runs[OWNER]
            .agents
            .by_id(&fixture.agent)
            .unwrap()
            .thread
            .clone()
    };
    assert!(!fixture.report("stale activity"));
    let app = fixture.state.lock().unwrap();
    assert_eq!(
        serde_json::to_value(&app.runs[OWNER].agents.by_id(&fixture.agent).unwrap().thread)
            .unwrap(),
        serde_json::to_value(before).unwrap()
    );
    assert_eq!(
        fixture.session.session_id().as_deref(),
        Some("activity-provider-session")
    );
}

#[test]
fn repeated_session_name_does_not_save_or_prepare_another_owner_candidate() {
    let fixture = Fixture::new();
    let instance = fixture
        .state
        .lock()
        .unwrap()
        .session_registry
        .test_tab(&fixture.key)
        .unwrap()
        .session_instance
        .clone()
        .unwrap();
    let name = || SelfReport {
        named: Some("activity-provider-session".into()),
        model: None,
        effort: None,
    };
    {
        let mut app = fixture.state.lock().unwrap();
        app.save_self_report_unchecked(OWNER, &fixture.agent, &instance, name());
    }
    let samples = fixture.clock.capture_phases();
    let timer = fixture.clock.frame("agent.deliver");
    {
        let mut app = timer.lock(&fixture.state);
        app.save_self_report_unchecked(OWNER, &fixture.agent, &instance, name());
    }
    drop(timer);
    let captured = samples.snapshot();
    assert_eq!(
        captured["agent.deliver"]["entered.finisher.save"]["count"]
            .as_u64()
            .unwrap_or(0),
        0,
        "unchanged session name must not save the owner again: {captured}"
    );
    assert_eq!(
        captured["agent.deliver"]["entered.finisher.snapshot"]["count"]
            .as_u64()
            .unwrap_or(0),
        0
    );
}

#[tokio::test]
async fn activity_overflow_counts_loss_and_continues_with_retained_reports() {
    let fixture = Fixture::new();
    let (sender, receiver) = broadcast::channel(2);
    for index in 0..8 {
        sender
            .send(ActivityReport::own_work(AgentActivity::Narration {
                summary: format!("overflow witness {index}"),
            }))
            .unwrap();
    }
    spawn_activity_pump(&fixture.state, fixture.key.clone(), Some(receiver));
    wait_for(Duration::from_secs(5), || {
        let app = fixture.state.lock().unwrap();
        let thread = &app.runs[OWNER].agents.by_id(&fixture.agent).unwrap().thread;
        serde_json::to_string(thread)
            .unwrap()
            .contains("overflow witness 7")
            .then_some(())
    })
    .await
    .expect("the retained tail must still publish after lag");
    assert_eq!(
        fixture.clock.stats()["activity_lagged_reports"],
        6,
        "overflow must be visible rather than silently pretending all reports persisted"
    );
}

#[test]
fn repeated_activity_saves_and_publishes_its_committed_owner_once() {
    let fixture = Fixture::new();
    assert!(fixture.report("warm provider identity"));
    let retained = fixture.state.lock().unwrap().read_view.load();
    let samples = fixture.clock.capture_phases();
    assert!(fixture.report("single activity commit"));
    let captured = samples.snapshot();
    assert_eq!(
        captured["agent.activity"]["entered.finisher.save"]["count"], 1,
        "{captured}"
    );
    assert_eq!(
        captured["agent.activity"]["entered.publication.install"]["count"], 1,
        "{captured}"
    );
    let app = fixture.state.lock().unwrap();
    let durable = app
        .store
        .as_ref()
        .unwrap()
        .thread_items(&fixture.agent)
        .unwrap();
    assert!(serde_json::to_string(&durable)
        .unwrap()
        .contains("single activity commit"));
    let published = app.read_view.load();
    assert!(serde_json::to_string(
        &published
            .history(&fixture.agent)
            .unwrap()
            .render(&json!({}))
    )
    .unwrap()
    .contains("single activity commit"));
    assert!(
        !serde_json::to_string(&retained.history(&fixture.agent).unwrap().render(&json!({})))
            .unwrap()
            .contains("single activity commit")
    );
}

#[test]
fn activity_failed_save_never_publishes_the_candidate() {
    let fixture = Fixture::new();
    assert!(fixture.report("committed activity"));
    {
        let app = fixture.state.lock().unwrap();
        app.store.as_ref().unwrap().writer_for_test().execute_batch(
            "CREATE TRIGGER reject_activity BEFORE INSERT ON thread_items WHEN instr(NEW.item, 'rejected activity candidate') > 0 BEGIN SELECT RAISE(ABORT, 'injected activity failure'); END;"
        ).unwrap();
    }
    assert!(fixture.report("rejected activity candidate"));
    let app = fixture.state.lock().unwrap();
    let durable = app
        .store
        .as_ref()
        .unwrap()
        .thread_items(&fixture.agent)
        .unwrap();
    assert!(!serde_json::to_string(&durable)
        .unwrap()
        .contains("rejected activity candidate"));
    let published = app.read_view.load();
    assert!(!serde_json::to_string(
        &published
            .history(&fixture.agent)
            .unwrap()
            .render(&json!({}))
    )
    .unwrap()
    .contains("rejected activity candidate"));
    assert!(
        !serde_json::to_string(&app.runs[OWNER].agents.by_id(&fixture.agent).unwrap().thread)
            .unwrap()
            .contains("rejected activity candidate")
    );
}

#[test]
fn matching_resume_name_does_not_bypass_any_session_instance_fence() {
    let fixture = Fixture::new();
    assert!(fixture.report("warm identity"));
    let mut app = fixture.state.lock().unwrap();
    let instance = app
        .session_registry
        .test_tab(&fixture.key)
        .unwrap()
        .session_instance
        .clone()
        .unwrap();
    for field in 0..5 {
        let mut stale = instance.clone();
        match field {
            0 => stale.id.push_str("-stale"),
            1 => stale.entity_id.push_str("-stale"),
            2 => stale.agent_id.push_str("-stale"),
            3 => stale.conversation_id.push_str("-stale"),
            _ => stale.checkout.push_str("-stale"),
        }
        app.save_self_report_unchecked(
            OWNER,
            &fixture.agent,
            &stale,
            SelfReport {
                named: Some("activity-provider-session".into()),
                model: Some("stale-model".into()),
                effort: None,
            },
        );
        assert_ne!(
            app.runs[OWNER]
                .agents
                .by_id(&fixture.agent)
                .unwrap()
                .active_model
                .as_deref(),
            Some("stale-model")
        );
    }
}

#[test]
fn unchanged_session_name_still_commits_runtime_model_changes() {
    let fixture = Fixture::new();
    assert!(fixture.report("named lineage before model change"));
    let samples = fixture.clock.capture_phases();
    let timer = fixture.clock.frame("agent.deliver");
    {
        let mut app = timer.lock(&fixture.state);
        let instance = app
            .session_registry
            .test_tab(&fixture.key)
            .unwrap()
            .session_instance
            .clone()
            .unwrap();
        app.save_self_report_unchecked(
            OWNER,
            &fixture.agent,
            &instance,
            SelfReport {
                named: Some("activity-provider-session".into()),
                model: Some("changed-runtime-model".into()),
                effort: Some("high".into()),
            },
        );
    }
    drop(timer);
    assert_eq!(
        samples.snapshot()["agent.deliver"]["entered.finisher.save"]["count"],
        1,
        "the repeated lineage name is free, but the changed model still commits once"
    );
    let app = fixture.state.lock().unwrap();
    let stored = app
        .store
        .as_ref()
        .unwrap()
        .load_all_runs()
        .unwrap()
        .into_iter()
        .find(|run| run.id == OWNER)
        .unwrap();
    let saved_agent = stored
        .agents
        .iter()
        .find(|agent| agent.id == fixture.agent)
        .unwrap();
    assert_eq!(
        saved_agent.active_model.as_deref(),
        Some("changed-runtime-model")
    );
    assert_eq!(saved_agent.active_effort.as_deref(), Some("high"));
    assert_eq!(
        saved_agent.resume_session_id.as_deref(),
        Some("activity-provider-session")
    );
    let root = app.read_view.load();
    let published = root.get_owned("agent.list", OWNER).unwrap();
    let published_agent = published["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|agent| agent["id"].as_str() == Some(fixture.agent.as_str()))
        .unwrap();
    assert_eq!(published_agent["active_model"], "changed-runtime-model");
    assert_eq!(published_agent["active_effort"], "high");
}

#[test]
fn unchanged_session_name_cannot_bypass_a_reset_reservation() {
    let fixture = Fixture::new();
    assert!(fixture.report("named lineage before reservation"));
    let mut app = fixture.state.lock().unwrap();
    let instance = app
        .session_registry
        .test_tab(&fixture.key)
        .unwrap()
        .session_instance
        .clone()
        .unwrap();
    // The lineage name is already current, but its addressed roster needs repair.
    app.record_agent_resume_id(OWNER, &fixture.agent, None);
    let before = app.read_view.load();
    let saved_before = app
        .store
        .as_ref()
        .unwrap()
        .load_all_runs()
        .unwrap()
        .into_iter()
        .find(|run| run.id == OWNER)
        .unwrap();
    let _fence = app.session_registry.fence_reset(&fixture.agent);
    app.save_self_report_unchecked(
        OWNER,
        &fixture.agent,
        &instance,
        SelfReport {
            named: Some("activity-provider-session".into()),
            model: Some("model-refused-during-reset".into()),
            effort: Some("high".into()),
        },
    );
    assert_eq!(app.recorded_resume_id(OWNER, &fixture.agent), None);
    assert_ne!(
        app.recorded_active_model(OWNER, &fixture.agent).as_deref(),
        Some("model-refused-during-reset")
    );
    let saved_after = app
        .store
        .as_ref()
        .unwrap()
        .load_all_runs()
        .unwrap()
        .into_iter()
        .find(|run| run.id == OWNER)
        .unwrap();
    assert_eq!(
        serde_json::to_value(saved_before).unwrap(),
        serde_json::to_value(saved_after).unwrap()
    );
    assert!(
        Arc::ptr_eq(&before, &app.read_view.load()),
        "the refused no-op name must publish neither roster repair nor model changes"
    );
}

#[test]
fn shared_conversation_activity_commits_history_without_claiming_alias_publication() {
    let fixture = Fixture::new();
    assert!(fixture.report("canonical activity before sharing"));
    let mut app = fixture.state.lock().unwrap();
    let repo = app.project_at(0).repo_path.clone();
    let alias_owner = adopted_run(
        &mut app,
        &repo,
        fixture._directory.path(),
        "activity-shared-alias",
    );
    let alias_agent = primary_agent_id(&app, &alias_owner);
    let mut active = app.take_run(&alias_owner).unwrap();
    active
        .agents
        .by_id_mut(&alias_agent)
        .unwrap()
        .bind_conversation(&fixture.agent);
    app.finish_run_mutation(alias_owner.clone(), active)
        .unwrap();
    let report = ActivityReport::own_work(AgentActivity::Narration {
        summary: "shared canonical activity".into(),
    });
    assert!(
        !record_activity(&mut app, &fixture.key, &alias_owner, &alias_agent, &report),
        "a canonical history save must leave the alias owner's fallback publication required"
    );
    let durable = app
        .store
        .as_ref()
        .unwrap()
        .thread_items(&fixture.agent)
        .unwrap();
    assert_eq!(
        durable
            .iter()
            .filter(|item| matches!(item,
        crate::thread::ThreadItem::Event(event)
            if event.summary.as_deref() == Some("shared canonical activity")))
            .count(),
        1
    );
    let root = app.read_view.load();
    let published = root.history(&fixture.agent).unwrap().render(&json!({}));
    assert_eq!(
        published["items"],
        serde_json::to_value(&durable).unwrap(),
        "the false alias receipt must not suppress the canonical committed history"
    );
    assert_eq!(
        app.agent_conversation(&alias_owner, Some(&alias_agent))
            .unwrap()
            .id,
        app.agent_conversation(OWNER, Some(&fixture.agent))
            .unwrap()
            .id
    );
}
