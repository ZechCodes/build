use super::super::super::*;
use crate::app::{runtime::agents::records::before_verified_alias_record, AppMutex};
use crate::harness::{test_session_factory, OpenedSession, SessionOutput};
use crate::thread::ThreadEventKind;
use std::time::Duration;

const VERIFIED: &str = "verified-native-session";
const OTHER: &str = "other-native-session";

#[tokio::test]
async fn failed_cold_lineage_save_retires_the_child_without_sending_the_turn() {
    check_failed_lineage(false);
    check_failed_lineage(true);
}

fn check_failed_lineage(parked_project: bool) {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    app.default_harness = AgentProvider::Claude;
    let owner = adopted_run(&mut app, &repo, dir.path(), "lineage-failure");
    let agent = primary_agent_id(&app, &owner);
    let root = app.entity_agent_root(&owner).unwrap();
    let choice = ModelChoice::default();
    app.set_agent_model_choice(&owner, &agent, choice.clone())
        .unwrap();
    app.record_agent_runtime_choice(&owner, &agent, None, None);
    let store = app.require_store().unwrap().clone();
    let fail = store.clone();
    let input = dir.path().join("agent-stdin");
    std::fs::write(&input, []).unwrap();
    let capture = input.clone();
    app.session_locator_factory = Arc::new(|_, _| None);
    app.project_at_mut(0).orch = Orchestrator::new(
        repo,
        app.worktrees_root.clone(),
        Agent::WarmBuilder(Arc::new(move |_, _, _| {
            // The claim is installed. With no resume or model change the next
            // save records the cold session's first lineage entry.
            fail.fail_next_write();
            Ok(HarnessSpec::new("sh")
                .arg("-c")
                .arg("printf '\\033[?2004h'; exec cat >> \"$1\"")
                .arg("lineage-fixture")
                .arg(capture.to_string_lossy()))
        })),
        Templates::default(),
        test_bridge_exe(),
    );
    if parked_project {
        // Force Device admission and the in-place save with rollback.
        app.projects
            .park(json!({"id": "away", "home_path": dir.path().join("missing")}));
    }
    app.initialize_read_context();
    let state = Arc::new(AppMutex::new(app));
    let result = deliver(
        &state,
        &root,
        &owner,
        &agent,
        &choice,
        "start",
        ["never send this", "never reuse"],
    );

    let (counts, persisted_in_memory) = {
        let mut app = state.lock().unwrap();
        let counts = app.session_registry.test_counts();
        // Also clean up the process when this regression fails.
        app.retire_tab(&TabKey::agent(&root, &agent), "test shutdown");
        let thread = app.agent_conversation(&owner, Some(&agent)).unwrap();
        (counts, !thread.sessions.is_empty())
    };
    assert!(
        matches!(&result, Err(error) if error.contains("injected store failure")),
        "{result:?}"
    );
    assert_eq!((counts.tabs, counts.claims, counts.tokens), (0, 0, 0));
    assert!(!persisted_in_memory);
    let run = store
        .load_all_runs()
        .unwrap()
        .into_iter()
        .find(|run| run.id == owner)
        .unwrap();
    let saved = run.agents.iter().find(|entry| entry.id == agent).unwrap();
    assert!(saved.thread.sessions.is_empty());
    assert!(std::fs::read(input).unwrap().is_empty());
}

#[test]
fn reload_resolves_the_verified_opening_before_any_activity() {
    let (fixture, state) = OpeningFixture::new(false);
    fixture.open(&state);
    assert!(fixture.turns.turns().is_empty());
    fixture.assert_saved_id(&state, VERIFIED);
    drop(state);

    let reloaded = fixture.reload();
    fixture.assert_saved_id(&reloaded, VERIFIED);
    fixture.open(&reloaded);
    assert_eq!(fixture.requests(), [None, Some(VERIFIED.into())]);
    assert!(fixture.turns.turns().is_empty());
}

#[test]
fn failed_verified_alias_save_preserves_exact_retry_without_publishing_a_start() {
    let (fixture, state) = OpeningFixture::new(true);
    let owner = fixture.owner.clone();
    let agent = fixture.agent.clone();
    let turns = fixture.turns.clone();
    before_verified_alias_record::on_next(move |app| {
        assert_eq!(app.session_registry.test_counts().tabs, 0);
        assert!(turns.turns().is_empty());
        assert_no_start(app.agent_conversation(&owner, Some(&agent)).unwrap());
        app.require_store().unwrap().fail_next_write();
    });
    let refused = fixture.deliver(&state, "unpublished attempt");
    assert!(
        matches!(&refused, Err(error) if error.contains("injected store failure")),
        "{refused:?}"
    );
    assert_eq!(fixture.requests(), [None]);
    assert!(fixture.turns.turns().is_empty());
    assert!(fixture.turns.ended());
    {
        let app = state.lock().unwrap();
        let counts = app.session_registry.test_counts();
        assert_eq!((counts.tabs, counts.claims, counts.tokens), (0, 0, 0));
        assert_no_start(fixture.thread(&app));
    }
    drop(state);

    assert_alias_retry(&fixture);
}

fn assert_alias_retry(fixture: &OpeningFixture) {
    let reloaded = fixture.reload();
    {
        let app = reloaded.lock().unwrap();
        assert_no_start(fixture.thread(&app));
        assert_eq!(app.recorded_resume_id(&fixture.owner, &fixture.agent), None);
        assert_eq!(fixture.resumable_id(&app).as_deref(), Some(VERIFIED));
    }
    fixture
        .deliver(&reloaded, "retry after exact recovery")
        .unwrap();
    assert_eq!(fixture.requests(), [None, Some(VERIFIED.into())]);
    let sent = fixture.turns.turns();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].contains("retry after exact recovery"));
    fixture.assert_saved_id(&reloaded, VERIFIED);
    let app = reloaded.lock().unwrap();
    let thread = fixture.thread(&app);
    assert_eq!(thread.sessions.len(), 1);
    assert_eq!(event_count(thread, ThreadEventKind::SessionStarted), 1);
    assert_eq!(event_count(thread, ThreadEventKind::RunStarted), 1);
}

#[test]
fn explicit_reset_leaves_the_next_verified_opening_fresh() {
    let (fixture, state) = OpeningFixture::new(false);
    fixture.open(&state);
    fixture.assert_saved_id(&state, VERIFIED);
    let params = {
        let app = state.lock().unwrap();
        let address = app
            .resolve_conversation_address(&fixture.owner, Some(&fixture.agent))
            .unwrap();
        json!({
            "entity_id": fixture.owner, "agent_id": fixture.agent,
            "conversation_id": address.conversation_id,
            "project_id": app.projects.project_id_of(&fixture.owner).unwrap(),
            "expected_thread_id": fixture.thread(&app).id,
        })
    };
    let handler = AppState::handler(Arc::clone(&state));
    let answer = call(&handler, "conversation.reset", params);
    assert_eq!(answer["ok"], true, "{answer}");
    {
        let app = state.lock().unwrap();
        assert_no_start(fixture.thread(&app));
        assert!(fixture.resumable_id(&app).is_none());
    }
    fixture.open(&state);
    assert_eq!(fixture.requests(), [None, None]);
    fixture.assert_saved_id(&state, OTHER);
}

fn assert_no_start(thread: &crate::thread::Thread) {
    assert!(thread.sessions.is_empty());
    assert_eq!(event_count(thread, ThreadEventKind::SessionStarted), 0);
    assert_eq!(event_count(thread, ThreadEventKind::RunStarted), 0);
}

fn event_count(thread: &crate::thread::Thread, kind: ThreadEventKind) -> usize {
    thread
        .items
        .iter()
        .filter(
            |item| matches!(item, crate::thread::ThreadItem::Event(event) if event.event == kind),
        )
        .count()
}

struct OpeningFixture {
    _provider: test_session_factory::Installed,
    dir: tempfile::TempDir,
    repo: PathBuf,
    owner: String,
    agent: String,
    root: PathBuf,
    requests: Arc<Mutex<Vec<Option<String>>>>,
    turns: SessionLog,
}

impl OpeningFixture {
    fn new(alias: bool) -> (Self, Arc<AppMutex>) {
        let (dir, repo) = init_repo();
        let mut app = qa_state(&repo, dir.path());
        app.default_harness = AgentProvider::Claude;
        let canonical_owner = adopted_run(&mut app, &repo, dir.path(), "canonical-opening");
        let canonical = primary_agent_id(&app, &canonical_owner);
        let owner = if alias {
            adopted_run(&mut app, &repo, dir.path(), "aliased-opening")
        } else {
            canonical_owner.clone()
        };
        let agent = primary_agent_id(&app, &owner);
        if alias {
            app.edit_agent_record("bind opening alias", &owner, &agent, |agent| {
                agent.bind_conversation(&canonical);
            });
            assert_eq!(
                app.resolve_conversation_address(&owner, Some(&agent))
                    .unwrap()
                    .conversation_entity_id,
                canonical_owner
            );
        }
        let root = app.entity_agent_root(&owner).unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let turns = SessionLog::default();
        let factory_requests = Arc::clone(&requests);
        let factory_turns = turns.clone();
        let provider = test_session_factory::install(
            dir.path().canonicalize().unwrap(),
            Arc::new(move |_, request| {
                let mut requests = factory_requests.lock().unwrap();
                let id = request.resume_session_id.clone().unwrap_or_else(|| {
                    if requests.is_empty() { VERIFIED } else { OTHER }.to_owned()
                });
                requests.push(request.resume_session_id);
                let (activity, output) = tokio::sync::broadcast::channel(16);
                Ok(OpenedSession {
                    session: Arc::new(VerifiedSession {
                        id,
                        inner: DictatedSession::reporting(AgentStatus::Waiting)
                            .reporting_activity(activity)
                            .recording_into(&factory_turns),
                    }),
                    output: SessionOutput::reporting(output, None),
                })
            }),
        );
        let state = prepare_opening_app(app, &repo);
        (
            Self {
                _provider: provider,
                dir,
                repo,
                owner,
                agent,
                root,
                requests,
                turns,
            },
            state,
        )
    }

    fn reload(&self) -> Arc<AppMutex> {
        prepare_opening_app(qa_state(&self.repo, self.dir.path()), &self.repo)
    }

    fn open(&self, state: &Arc<AppMutex>) {
        ensure_agent_tab(
            state,
            &self.root,
            &self.owner,
            &self.agent,
            &ModelChoice::default(),
            "start",
        )
        .unwrap();
    }

    fn deliver(&self, state: &Arc<AppMutex>, body: &str) -> Result<(String, Spawned), String> {
        deliver(
            state,
            &self.root,
            &self.owner,
            &self.agent,
            &ModelChoice::default(),
            "build",
            [body, body],
        )
    }

    fn thread<'a>(&self, app: &'a AppState) -> &'a crate::thread::Thread {
        app.agent_conversation(&self.owner, Some(&self.agent))
            .unwrap()
    }

    fn resumable_id(&self, app: &AppState) -> Option<String> {
        app.resumable_session_id(&self.owner, &self.agent, &self.root, AgentProvider::Claude)
    }

    fn assert_saved_id(&self, state: &Arc<AppMutex>, id: &str) {
        let app = state.lock().unwrap();
        assert_eq!(
            app.recorded_resume_id(&self.owner, &self.agent).as_deref(),
            Some(id)
        );
        assert_eq!(self.resumable_id(&app).as_deref(), Some(id));
        assert_eq!(
            self.thread(&app)
                .sessions
                .last()
                .unwrap()
                .resume_session_id
                .as_deref(),
            Some(id)
        );
    }

    fn requests(&self) -> Vec<Option<String>> {
        self.requests.lock().unwrap().clone()
    }
}

fn prepare_opening_app(mut app: AppState, repo: &Path) -> Arc<AppMutex> {
    app.resume_id_probe = Arc::new(|_, _, _| true);
    app.session_locator_factory = Arc::new(|_, _| None);
    app.project_at_mut(0).orch = Orchestrator::new(
        repo.to_owned(),
        app.worktrees_root.clone(),
        Agent::WarmBuilder(Arc::new(|_, _, _| {
            Ok(HarnessSpec::new("verified-opening-fixture"))
        })),
        Templates::default(),
        test_bridge_exe(),
    );
    app.initialize_read_context();
    Arc::new(AppMutex::new(app))
}

struct VerifiedSession {
    id: String,
    inner: DictatedSession,
}

impl AgentSession for VerifiedSession {
    fn verified_opening_id(&self) -> Option<&str> {
        Some(&self.id)
    }

    fn session_id(&self) -> Option<String> {
        Some(self.id.clone())
    }

    fn send_turn(&self, turn: &Turn) -> Result<(), HarnessError> {
        self.inner.send_turn(turn)
    }

    fn status(&self) -> AgentStatus {
        self.inner.status()
    }

    fn quiet_for(&self) -> Duration {
        self.inner.quiet_for()
    }

    fn exited_within(&self, timeout: Duration) -> bool {
        self.inner.exited_within(timeout)
    }

    fn end(&self) {
        self.inner.end();
    }

    fn activity(&self) -> Option<tokio::sync::broadcast::Receiver<crate::harness::ActivityReport>> {
        self.inner.activity()
    }

    fn backdate_last_output(&self, ago: Duration) {
        self.inner.backdate_last_output(ago);
    }
}
