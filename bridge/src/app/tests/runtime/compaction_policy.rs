use super::*;
use crate::app::runtime::spawning::{
    open_agent_session, publish_agent_tab, OpenedSession, ReservedSpawn,
};
use crate::app::AppMutex;
use crate::compaction::{CompactionScope, CompactionSource};

const OWNER: &str = "run-policy-lifecycle";
const CONTEXT_AT: &str = "2026-10-18T12:00:00Z";

struct PolicyLaunch {
    _dir: tempfile::TempDir,
    state: Arc<AppMutex>,
    handler: FrameHandler,
    key: TabKey,
    agent: String,
    choice: ModelChoice,
    builds: Arc<Mutex<Vec<SpawnOptions>>>,
}

impl PolicyLaunch {
    fn new(fail_open: bool) -> Self {
        let (dir, repo) = init_repo();
        let (state, handler, root) = agent_tab_fixture(&repo, dir.path(), OWNER);
        let agent = crate::agent::derived_agent_id(OWNER);
        let choice = ModelChoice {
            provider: AgentProvider::Claude,
            ..ModelChoice::default()
        };
        let builds = Arc::new(Mutex::new(Vec::new()));
        {
            let recorded = Arc::clone(&builds);
            let input_root = dir.path().to_path_buf();
            let mut app = state.lock().unwrap();
            app.set_agent_model_choice(OWNER, &agent, choice.clone())
                .unwrap();
            app.resume_id_probe = Arc::new(|_, _, _| true);
            app.session_locator_factory = Arc::new(|_, _| None);
            let worktrees = app.worktrees_root.clone();
            app.project_at_mut(0).orch = Orchestrator::new(
                repo,
                worktrees,
                Agent::WarmBuilder(Arc::new(move |_, _, options| {
                    let launch_number = {
                        let mut builds = recorded.lock().unwrap();
                        builds.push(options.clone());
                        builds.len()
                    };
                    Ok(if fail_open {
                        HarnessSpec::new("/nonexistent/build-655-test-harness")
                    } else {
                        HarnessSpec::new("sh")
                            .arg("-c")
                            .arg("printf '\\033[?2004hPOLICY-LAUNCH-READY'; cat > \"$1\"")
                            .arg("policy-launch-fixture")
                            .arg(
                                input_root
                                    .join(format!("launch-{launch_number}.stdin"))
                                    .to_string_lossy(),
                            )
                    })
                })),
                Templates::default(),
                test_bridge_exe(),
            );
        }
        Self {
            _dir: dir,
            state,
            handler,
            key: TabKey::agent(&AppState::canonical_root(&root), &agent),
            agent,
            choice,
            builds,
        }
    }

    fn set_threshold(&self, tokens: u64) {
        self.state
            .lock()
            .unwrap()
            .patch_compaction_thresholds(CompactionScope::Device, &json!({"claude": tokens}))
            .unwrap();
    }

    fn reserve(&self) -> ReservedSpawn {
        reserve_agent_spawn(
            &mut self.state.lock().unwrap(),
            &self.key,
            &AgentSpawnRequest {
                owner: OWNER,
                agent_id: &self.agent,
                conversation_id: &self.agent,
                model_choice: &self.choice,
                force_fresh: false,
                phase: "test",
            },
        )
        .unwrap()
    }

    fn open(&self, reserved: ReservedSpawn) -> OpenedSession {
        open_agent_session(
            &self.state,
            reserved,
            &self.key,
            &self.agent,
            &a_frame(&self.state),
        )
        .unwrap()
        .unwrap()
    }

    fn publish(&self, opened: OpenedSession) -> Option<String> {
        publish_agent_tab(
            &self.state,
            &self.key,
            opened,
            &self.agent,
            &self.choice,
            "test",
            &a_frame(&self.state),
        )
        .unwrap()
        .map(|tab| tab.wire_id)
    }

    fn session(&self) -> Arc<dyn AgentSession> {
        self.state
            .lock()
            .unwrap()
            .session_registry
            .agent_snapshot(&self.key)
            .unwrap()
            .session
    }

    fn record_resumable_context(&self, tokens: u64) {
        let mut app = self.state.lock().unwrap();
        let instance = app
            .session_registry
            .agent_snapshot(&self.key)
            .unwrap()
            .instance
            .unwrap();
        app.save_self_report_unchecked(
            OWNER,
            &self.agent,
            &instance,
            SelfReport {
                named: Some("policy-resume-session".into()),
                model: None,
                effort: None,
            },
        );
        app.edit_agent_record("saved context", OWNER, &self.agent, |agent| {
            agent.last_context_tokens = Some(tokens);
            agent.last_context_at = Some(CONTEXT_AT.into());
        });
    }

    fn assert_context(&self, tokens: Option<u64>) {
        let app = self.state.lock().unwrap();
        let agent = app
            .entity_agents(OWNER)
            .unwrap()
            .by_id(&self.agent)
            .unwrap();
        assert_eq!(agent.last_context_tokens, tokens);
        assert_eq!(agent.last_context_at.as_deref(), tokens.map(|_| CONTEXT_AT));
    }
}

#[tokio::test]
async fn admitted_policy_survives_setting_edits_warm_reuse_and_browser_attach() {
    let fixture = PolicyLaunch::new(false);
    fixture.set_threshold(123_456);
    let reserved = fixture.reserve();
    fixture.set_threshold(234_567);
    let opened = fixture.open(reserved);
    let admitted = fixture.builds.lock().unwrap()[0]
        .compaction_policy
        .clone()
        .expect("builder receives the admitted policy");
    assert_eq!(admitted.requested.tokens(), Some(123_456));
    assert_eq!(admitted.requested.source, CompactionSource::Device);
    assert_eq!(admitted.choice, fixture.choice);
    assert_eq!(opened.tab.session.compaction_policy(), Some(&admitted));
    let wire_id = fixture.publish(opened).unwrap();
    let original = fixture.session();
    let (_, reused) = ensure_agent_tab(
        &fixture.state,
        &fixture.key.root,
        OWNER,
        &fixture.agent,
        &fixture.choice,
        "test",
    )
    .unwrap();
    assert_eq!(reused, Spawned::Warm);
    let attached = fixture.handler.call(
        SessionSender::detached("policy-attach"),
        req(
            "agent.attach",
            json!({"id": OWNER, "agent_id": fixture.agent}),
        ),
    );
    assert_eq!(attached["ok"], true, "{attached:?}");
    assert_eq!(attached["result"]["term_id"], wire_id);
    assert!(Arc::ptr_eq(&original, &fixture.session()));
    assert_eq!(fixture.session().compaction_policy(), Some(&admitted));
    assert_eq!(fixture.builds.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn resumed_session_captures_new_policy_and_preserves_previous_context_reading() {
    let fixture = PolicyLaunch::new(false);
    fixture.set_threshold(123_456);
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    let first = fixture.session().compaction_policy().unwrap().clone();
    fixture.record_resumable_context(456_789);
    fixture
        .state
        .lock()
        .unwrap()
        .retire_tab(&fixture.key, "test restart");
    fixture.set_threshold(234_567);
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    let session = fixture.session();
    let next = session.compaction_policy().unwrap();
    assert_eq!(next.requested.tokens(), Some(234_567));
    assert_ne!(next.launch_identity.id, first.launch_identity.id);
    assert_eq!(
        next.launch_identity.thread_id,
        first.launch_identity.thread_id
    );
    let builds = fixture.builds.lock().unwrap();
    assert_eq!(builds.len(), 2);
    assert_eq!(
        builds[1].resume_session_id.as_deref(),
        Some("policy-resume-session")
    );
    fixture.assert_context(Some(456_789));
}

#[test]
fn failed_open_never_publishes_an_active_policy() {
    let fixture = PolicyLaunch::new(true);
    fixture.set_threshold(123_456);
    let result = open_agent_session(
        &fixture.state,
        fixture.reserve(),
        &fixture.key,
        &fixture.agent,
        &a_frame(&fixture.state),
    );
    assert!(result.is_err());
    assert!(fixture.builds.lock().unwrap()[0]
        .compaction_policy
        .is_some());
    let app = fixture.state.lock().unwrap();
    assert!(!app.session_registry.contains(&fixture.key));
    assert!(!app.session_registry.claim_is_held(&fixture.key));
    assert!(app.session_registry.test_token(&fixture.agent).is_none());
}

#[tokio::test]
async fn a_session_opened_for_an_old_thread_cannot_publish_its_policy() {
    let fixture = PolicyLaunch::new(false);
    let mut opened = fixture.open(fixture.reserve());
    opened.recorded_name_is_gone = true;
    let old_thread = opened
        .tab
        .session
        .compaction_policy()
        .unwrap()
        .launch_identity
        .thread_id
        .clone();
    fixture.state.lock().unwrap().edit_agent_record(
        "replace generation during open",
        OWNER,
        &fixture.agent,
        |agent| {
            let revision = agent.thread.generation_revision.saturating_add(1);
            agent.thread = crate::thread::Thread::new(&fixture.agent);
            agent.thread.id = format!("thread:{}:{}", fixture.agent, uuid::Uuid::new_v4());
            agent.thread.generation_revision = revision;
            agent.active_model = Some("new-generation-model".into());
            agent.active_effort = Some("high".into());
            agent.resume_session_id = Some("new-generation-resume".into());
        },
    );
    let waiting = {
        let mut app = fixture.state.lock().unwrap();
        assert_ne!(
            app.agent_conversation(OWNER, Some(&fixture.agent))
                .unwrap()
                .id,
            old_thread,
            "the replacement generation must differ before publication"
        );
        app.test_install_mcp_token(fixture.agent.clone(), "new-generation-token".into());
        app.session_registry.waiting_screen_for_attach(
            fixture.key.clone(),
            "new-generation-screen",
            80,
            24,
        )
    };
    waiting.attach(&SessionSender::detached("new-generation-client"), None);
    assert!(fixture.publish(opened).is_none());
    let app = fixture.state.lock().unwrap();
    assert!(!app.session_registry.contains(&fixture.key));
    assert!(!app.session_registry.claim_is_held(&fixture.key));
    let thread = app.agent_conversation(OWNER, Some(&fixture.agent)).unwrap();
    assert_ne!(thread.id, old_thread);
    assert!(thread.sessions.is_empty());
    let agent = app
        .entity_agents(OWNER)
        .unwrap()
        .by_id(&fixture.agent)
        .unwrap();
    assert_eq!(agent.active_model.as_deref(), Some("new-generation-model"));
    assert_eq!(agent.active_effort.as_deref(), Some("high"));
    assert_eq!(
        agent.resume_session_id.as_deref(),
        Some("new-generation-resume")
    );
    assert_eq!(
        app.session_registry.test_token(&fixture.agent),
        Some("new-generation-token")
    );
    assert!(app
        .session_registry
        .waiting_screen_keys()
        .contains(&fixture.key));
    assert_eq!(waiting.attached(), 1);
}

#[test]
fn router_admission_needs_no_canonical_conversation_or_compaction_policy() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let (owner, agent) = captured(&mut app, "route without a coding conversation");
    let router = app.router_sessions[&owner].clone();
    let key = TabKey::agent(&AppState::canonical_root(router.scratch_dir()), &agent);
    let state = app.shared();
    let reserved = reserve_agent_spawn(
        &mut state.lock().unwrap(),
        &key,
        &AgentSpawnRequest {
            owner: &owner,
            agent_id: &agent,
            conversation_id: &agent,
            model_choice: router.choice(),
            force_fresh: false,
            phase: "route",
        },
    )
    .expect("routers have no conversation policy to resolve");
    assert!(reserved.plan.launch.compaction_policy.is_none());
    reserved.holding.abandon(&state, (), &a_frame(&state));
    let app = state.lock().unwrap();
    assert!(!app.session_registry.claim_is_held(&key));
    assert!(app.session_registry.test_token(&agent).is_none());
}

#[test]
fn frozen_provider_resolves_canonical_alias_scopes_after_the_choice_changes() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let canonical_project = app.project_at(0).id.clone();
    let alias_project = app.add_project(init_repo_named(dir.path(), "alias-policy"), "main".into());
    let (owner, canonical) =
        super::super::project_agent::project_agent(&mut app, &canonical_project);
    let (alias_owner, alias) = super::super::project_agent::project_agent(&mut app, &alias_project);
    app.edit_agent_record("bind alias", &alias_owner, &alias, |agent| {
        agent.bind_conversation(&canonical);
        agent.choice.provider = AgentProvider::CodexAppServer;
        agent.max_context_tokens = Some(1);
    });
    app.patch_compaction_thresholds(
        CompactionScope::Project(canonical_project.clone()),
        &json!({"claude": 123_456, "codex_app_server": 234_567}),
    )
    .unwrap();
    app.patch_compaction_thresholds(
        CompactionScope::Project(alias_project),
        &json!({"claude": 2}),
    )
    .unwrap();
    let captured = app
        .resolve_compaction_policy_for_provider(&alias_owner, &alias, AgentProvider::Claude)
        .unwrap();
    assert_eq!(captured.tokens(), Some(123_456));
    assert_eq!(
        captured.source,
        CompactionSource::Project(canonical_project)
    );
    assert_eq!(
        app.resolve_compaction_policy(&alias_owner, &alias)
            .unwrap()
            .tokens(),
        Some(234_567)
    );
    app.set_conversation_context_limit(
        &owner,
        &canonical,
        Some(crate::compaction::CompactionThreshold::Tokens(345_678)),
    )
    .unwrap();
    assert_eq!(
        app.resolve_compaction_policy_for_provider(&alias_owner, &alias, AgentProvider::Claude,)
            .unwrap()
            .tokens(),
        Some(345_678)
    );
}

#[tokio::test]
async fn boot_roster_delivery_reopens_once_with_the_saved_policy_edit() {
    let fixture = PolicyLaunch::new(false);
    let config = fixture._dir.path().join("policy-config.json");
    fixture.state.lock().unwrap().config_path = Some(config.clone());
    fixture.set_threshold(123_456);
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    let original = fixture.session().compaction_policy().unwrap().clone();
    fixture.record_resumable_context(100_000);
    let roster = {
        let mut app = fixture.state.lock().unwrap();
        app.edit_agent_record("before restart", OWNER, &fixture.agent, |agent| {
            agent.state = crate::agent::AgentLifecycle::Live;
            agent.working_since = None;
        });
        let roster = app.resume_roster("before-restart");
        app.retire_tab(&fixture.key, "test restart");
        roster
    };
    assert_eq!(roster.agents.len(), 1);
    let roster_root = fixture._dir.path().join("restart-roster");
    std::fs::create_dir_all(&roster_root).unwrap();
    roster.save(&roster_root).unwrap();
    fixture.set_threshold(234_567);
    let saved: Value = serde_json::from_slice(&std::fs::read(config).unwrap()).unwrap();
    assert_eq!(saved["compaction_thresholds"]["claude"], 234_567);
    let roster = crate::resume::ResumeRoster::take(&roster_root).unwrap();
    assert!(crate::resume::ResumeRoster::take(&roster_root).is_none());
    {
        let mut app = fixture.state.lock().unwrap();
        assert_eq!(
            app.resume_recorded_agents(&roster, "after-restart"),
            vec![fixture.agent.clone()]
        );
        assert_eq!(app.delivery_queue.queued_len(), 1);
    }
    deliver_pending_agent_turns(&fixture.state);
    let session = fixture.session();
    let applied = session.compaction_policy().unwrap();
    assert_eq!(applied.requested.tokens(), Some(234_567));
    assert_ne!(applied.launch_identity.id, original.launch_identity.id);
    assert_eq!(
        applied.launch_identity.thread_id,
        original.launch_identity.thread_id
    );
    deliver_pending_agent_turns(&fixture.state);
    assert_eq!(fixture.builds.lock().unwrap().len(), 2);
    assert!(fixture
        .state
        .lock()
        .unwrap()
        .delivery_queue
        .queued_is_empty());
    assert_eq!(
        fixture.builds.lock().unwrap()[1]
            .resume_session_id
            .as_deref(),
        Some("policy-resume-session")
    );
    fixture.assert_context(Some(100_000));
}

#[tokio::test]
async fn idle_demotion_keeps_the_live_policy_until_a_real_reopen() {
    let fixture = PolicyLaunch::new(false);
    fixture.set_threshold(123_456);
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    let original = fixture.session();
    let policy = original.compaction_policy().unwrap().clone();
    fixture.set_threshold(234_567);
    original.backdate_last_output(Duration::from_secs(600));
    {
        let mut app = fixture.state.lock().unwrap();
        app.session_registry
            .test_tab_mut(&fixture.key)
            .unwrap()
            .last_delivered_at = Some(std::time::Instant::now() - QUIET_THRESHOLD);
        assert_eq!(
            app.mark_idle_tasks(QUIET_THRESHOLD),
            vec![OWNER.to_string()]
        );
        assert_eq!(app.runs[OWNER].run.state, RunState::IdleUnreported);
    }
    assert!(Arc::ptr_eq(&original, &fixture.session()));
    assert_eq!(fixture.session().compaction_policy(), Some(&policy));
    assert_eq!(fixture.builds.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn idle_retirement_then_exact_reopen_preserves_context_with_the_new_policy() {
    let fixture = PolicyLaunch::new(false);
    fixture.set_threshold(123_456);
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    fixture.record_resumable_context(100_000);
    let original = fixture.session();
    original.backdate_last_output(Duration::from_secs(600));
    {
        let mut app = fixture.state.lock().unwrap();
        app.session_registry
            .test_tab_mut(&fixture.key)
            .unwrap()
            .last_delivered_at = Some(std::time::Instant::now() - QUIET_THRESHOLD);
        assert_eq!(
            app.mark_idle_tasks(QUIET_THRESHOLD),
            vec![OWNER.to_string()]
        );
        app.retire_tab(&fixture.key, "test idle eviction");
        assert!(!app.session_registry.contains(&fixture.key));
    }
    fixture.assert_context(Some(100_000));
    fixture.set_threshold(234_567);
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    assert!(!Arc::ptr_eq(&original, &fixture.session()));
    assert_eq!(
        fixture
            .session()
            .compaction_policy()
            .unwrap()
            .requested
            .tokens(),
        Some(234_567)
    );
    assert_eq!(
        fixture.builds.lock().unwrap()[1]
            .resume_session_id
            .as_deref(),
        Some("policy-resume-session")
    );
    fixture.assert_context(Some(100_000));
}

#[tokio::test]
async fn missing_recorded_resume_starts_fresh_and_clears_the_old_context() {
    let fixture = PolicyLaunch::new(false);
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    fixture.record_resumable_context(456_789);
    {
        let mut app = fixture.state.lock().unwrap();
        app.retire_tab(&fixture.key, "test restart");
        app.resume_id_probe = Arc::new(|_, _, _| false);
    }
    let opened = fixture.open(fixture.reserve());
    assert!(
        opened.recorded_name_is_gone,
        "the exact provider history is missing"
    );
    fixture.publish(opened).unwrap();
    assert_eq!(fixture.builds.lock().unwrap()[1].resume_session_id, None);
    fixture.assert_context(None);
}

#[tokio::test]
async fn first_user_turn_after_exact_reopen_delegates_compaction_to_claude_native() {
    let fixture = PolicyLaunch::new(false);
    fixture.set_threshold(234_567);
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    fixture.record_resumable_context(456_789);
    fixture
        .state
        .lock()
        .unwrap()
        .retire_tab(&fixture.key, "test restart");
    // Explicitly reopen before the user's turn, as agent.start/attach does.
    // This preserves the existing distinction between cold and warm delivery.
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    let screen =
        wait_for_agent_screen(&fixture.state, &fixture.key.root, "POLICY-LAUNCH-READY").await;
    assert!(screen.contains("POLICY-LAUNCH-READY"));
    // PTY startup paint counts as Working for 30 seconds. Age that fake
    // paint only after observing it, so this is the first eligible user turn.
    let resumed = fixture.session();
    resumed.backdate_last_output(AGENT_WORKING_WINDOW + Duration::from_secs(1));
    assert_eq!(resumed.status(), AgentStatus::Waiting);
    fixture.assert_context(Some(456_789));
    const USER_TURN: &str = "first-user-turn-after-policy-resume";
    {
        let mut app = fixture.state.lock().unwrap();
        let agent = app
            .entity_agents(OWNER)
            .unwrap()
            .by_id(&fixture.agent)
            .unwrap();
        assert!(agent.working_since.is_none());
        let turn = PendingAgentTurn {
            operation_id: None,
            root: fixture.key.root.clone(),
            owner: OWNER.into(),
            agent_id: fixture.agent.clone(),
            conversation_id: agent.conversation_id().to_string(),
            model_choice: fixture.choice.clone(),
            choice_revision: agent.choice_revision,
            interrupt: false,
            say: Some(TurnText {
                attachments: Default::default(),
                kind: None,
                cold: USER_TURN.into(),
                warm: USER_TURN.into(),
            }),
            phase: "build",
            wants_catch_up: false,
            survives_refusal: false,
        };
        app.delivery_queue.enqueue(turn);
    }
    deliver_pending_agent_turns(&fixture.state);
    let captured = fixture._dir.path().join("launch-2.stdin");
    let input = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let input = std::fs::read_to_string(&captured).unwrap_or_default();
            if input.contains("/compact") || input.contains(USER_TURN) {
                break input;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the fake child receives a turn");
    assert!(
        !input.contains("/compact"),
        "Build must never precede Claude's native recovery: {input:?}"
    );
    assert_eq!(
        input.matches(USER_TURN).count(),
        1,
        "the waking turn is delivered once"
    );
    let app = fixture.state.lock().unwrap();
    assert_eq!(app.delivery_queue.queued_len(), 0);
    assert_eq!(
        app.session_registry
            .agent_snapshot(&fixture.key)
            .unwrap()
            .session
            .compaction_policy()
            .unwrap()
            .enforcement,
        crate::harness::compaction::CompactionEnforcement::Native
    );
}

#[test]
fn claude_native_window_observation_preserves_intent_without_claiming_an_exact_trigger() {
    let fixture = PolicyLaunch::new(false);
    for tokens in [1, 150_000, 200_000, 1_000_000, 1_000_001] {
        fixture.set_threshold(tokens);
        let policy = crate::harness::harness_for(AgentProvider::Claude)
            .prepare_compaction_policy(
                crate::compaction::ResolvedCompactionPolicy::at(tokens, CompactionSource::Device),
                ModelChoice {
                    model: Some("claude-haiku-4-5".into()),
                    ..fixture.choice.clone()
                },
                None,
                crate::harness::compaction::CompactionLaunchIdentity::new("native-observation"),
            )
            .unwrap();
        let observation = fixture.state.lock().unwrap().agent_compaction_observation(
            OWNER,
            &fixture.agent,
            Some(&policy),
            None,
        );
        assert_eq!(observation["configured"]["tokens"], tokens);
        assert_eq!(observation["active"]["tokens"], tokens);
        assert_eq!(observation["enforcement"], "native");
        assert_eq!(observation["active"]["translated_trigger"], Value::Null);
        assert_eq!(observation["active"]["native_trigger"]["exact"], false);
        if (100_000..=1_000_000).contains(&tokens) {
            assert_eq!(observation["active"]["native_window"], tokens);
            assert_eq!(
                observation["active"]["native_trigger"]["catalog_window_estimate"]["min_tokens"],
                tokens.min(200_000) - 33_000
            );
        } else {
            assert_eq!(observation["active"]["native_window"], "auto");
            assert_eq!(
                observation["active"]["native_trigger"]["catalog_window_estimate"],
                Value::Null
            );
        }
    }
}

#[test]
fn cold_agent_wire_reports_admitted_fallback_without_promoting_an_unopened_native_policy() {
    use crate::harness::compaction::{CompactionEnforcement, PolicySession};
    let fixture = PolicyLaunch::new(false);
    let choice = ModelChoice {
        provider: AgentProvider::ClaudeAdk,
        ..fixture.choice.clone()
    };
    let mut app = fixture.state.lock().unwrap();
    app.set_agent_model_choice(OWNER, &fixture.agent, choice.clone())
        .unwrap();
    for enforcement in [
        CompactionEnforcement::BetweenTurn,
        CompactionEnforcement::Native,
    ] {
        let mut policy = crate::harness::harness_for(choice.provider)
            .prepare_compaction_policy(
                crate::compaction::ResolvedCompactionPolicy::at(200_000, CompactionSource::Device),
                choice.clone(),
                None,
                crate::harness::compaction::CompactionLaunchIdentity::new("cold-wire"),
            )
            .unwrap();
        policy.enforcement = enforcement;
        policy.reason = Some("best effort, managed policy present: DISABLE_COMPACT".into());
        if enforcement == CompactionEnforcement::BetweenTurn {
            policy.capabilities.between_turn_compact = false;
            policy.native_settings = None;
        }
        insert_agent_tab(
            &mut app,
            &fixture.key.root,
            OWNER,
            &fixture.agent,
            DictatedSession::reporting(AgentStatus::Starting),
        );
        let mut tab = app.session_registry.test_tab_mut(&fixture.key).unwrap();
        tab.session = PolicySession::attach(Arc::clone(&tab.session), policy);
        assert!(tab.session.compaction_policy().is_none());
        drop(tab);
        let wire = app.agent_list(&json!({"entity_id": OWNER})).unwrap();
        let observation = &wire["agents"][0]["compaction"];
        assert_eq!(observation["active"], Value::Null);
        assert_eq!(observation["pending_change"], Value::Null);
        if enforcement == CompactionEnforcement::BetweenTurn {
            assert_eq!(observation["enforcement"], "between_turn");
            assert_eq!(
                observation["reason"],
                "best effort, managed policy present: DISABLE_COMPACT"
            );
        } else {
            assert_eq!(observation["enforcement"], "unsupported");
            assert_eq!(observation["reason"], "active_policy_unknown");
        }
    }
}

/// Switching a scope to or from the harness default is for the next opening.
#[tokio::test]
async fn a_running_session_keeps_its_policy_when_the_scope_switches_to_and_from_harness_default() {
    let fixture = PolicyLaunch::new(false);
    let choose = |value: Value| {
        fixture
            .state
            .lock()
            .unwrap()
            .patch_compaction_thresholds(CompactionScope::Device, &json!({"claude": value}))
            .unwrap();
    };
    let reopen = || {
        fixture
            .state
            .lock()
            .unwrap()
            .retire_tab(&fixture.key, "test restart");
        fixture.publish(fixture.open(fixture.reserve())).unwrap();
    };
    let running = || {
        fixture
            .session()
            .compaction_policy()
            .unwrap()
            .requested
            .clone()
    };
    fixture.publish(fixture.open(fixture.reserve())).unwrap();
    assert!(running().is_harness_default(), "a fresh device defers");
    choose(json!(123_456));
    assert!(
        running().is_harness_default(),
        "the running session keeps it"
    );
    reopen();
    assert_eq!(running().tokens(), Some(123_456));
    choose(json!("harness_default"));
    assert_eq!(running().tokens(), Some(123_456));
    reopen();
    assert!(running().is_harness_default());
    let builds = fixture.builds.lock().unwrap();
    let launched: Vec<_> = builds
        .iter()
        .map(|options| {
            options
                .compaction_policy
                .as_ref()
                .unwrap()
                .requested
                .tokens()
        })
        .collect();
    assert_eq!(launched, [None, Some(123_456), None]);
}
