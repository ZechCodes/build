//! Reset drops the dispatch reservation during retirement. Drive that gap
//! explicitly so the competing operation runs with its own grant.
use super::super::super::*;
use crate::app::runtime::agents::scoped::drain;
use crate::app::scopes::{ScopeKey, ScopeLevel, ScopeMode, ScopeSet};
use crate::app::tests::{
    tracker::{filed, tracked},
    tracker_activity::consume_assignment_turns,
};
use crate::app::AppMutex;
use crate::operation::OperationStatus;

const RESET: &str = "conversation.reset";

fn reset_params(app: &AppState, owner: &str, agent: &str) -> Value {
    let address = app
        .resolve_conversation_address(owner, Some(agent))
        .unwrap();
    json!({
        "entity_id": owner, "project_id": app.projects.project_id_of(owner).unwrap(),
        "agent_id": agent, "conversation_id": address.conversation_id,
        "expected_thread_id": app.conversation_at(&address).unwrap().id,
    })
}

fn begin_reset(state: &AppMutex, params: &Value) -> Result<DeferredJob, String> {
    let timer = FrameClock::new().frame(RESET);
    let mut app = state.dispatch_lock(&timer, RESET, params, None)?;
    let (answer, work) = app.dispatch_deferring(RESET, params);
    answer.map_err(|error| error.message().to_owned())?;
    Ok(work.expect("reset retires sessions off the app lock"))
}

fn finish_reset(state: &AppMutex, params: &Value, work: DeferredJob) -> Value {
    let done = work.run();
    let result = state
        .lock()
        .unwrap()
        .apply_deferred(RESET, params, done)
        .unwrap();
    assert_ne!(result["thread_id"], params["expected_thread_id"]);
    result["thread_id"].clone()
}

fn drain_alias(state: &AppMutex) -> PendingTurns {
    let timer = FrameClock::new().frame("agent.deliver");
    let mut app = drain::claim(state, &timer, drain::discover(state, &timer)).unwrap();
    assert!(!app
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive));
    app.take_pending_turns()
}

fn seed_alias_resume(app: &mut AppState, owner: &str, agent: &str) {
    let root = app.entity_agent_root(owner).unwrap();
    let choice = app
        .entity_agents(owner)
        .unwrap()
        .by_id(agent)
        .unwrap()
        .choice
        .clone();
    let instance = app
        .record_agent_session_start(owner, agent, &root, &choice, "build")
        .unwrap();
    app.note_self_report(
        owner,
        agent,
        &instance,
        SelfReport {
            named: Some("before-reset".into()),
            model: None,
            effort: None,
        },
    );
    app.record_agent_session_end(owner, agent, &instance);
    assert_eq!(
        app.resumable_session_id(owner, agent, &root, choice.provider)
            .as_deref(),
        Some("before-reset")
    );
}

#[tokio::test]
async fn alias_delivery_ticket_refuses_reset_then_reset_fences_the_retry() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    app.default_harness = AgentProvider::Claude;
    let owner = adopted_run(&mut app, &repo, dir.path(), "reset-owner");
    let canonical = primary_agent_id(&app, &owner);
    let alias_owner = adopted_run(&mut app, &repo, dir.path(), "reset-alias");
    let alias = primary_agent_id(&app, &alias_owner);
    app.edit_agent_record("bind alias", &alias_owner, &alias, |agent| {
        agent.bind_conversation(&canonical);
    });
    seed_alias_resume(&mut app, &alias_owner, &alias);
    let params = reset_params(&app, &owner, &canonical);
    let post = |app: &mut AppState, thread: &Value, operation: &str| {
        let answer = app.handle(req(
            "thread.post",
            json!({
                "entity_id": alias_owner, "agent_id": alias, "conversation_id": canonical,
                "operation_id": operation, "body": operation, "thread_id": thread,
            }),
        ));
        assert_eq!(answer["ok"], true, "{answer}");
    };
    let launches = capture_spawns(&mut app, repo);
    post(&mut app, &params["expected_thread_id"], "old-delivery");
    app.initialize_read_context();
    let state = app.shared();

    // The drain has released the mutex and has no spawn claim yet.
    let mut pending = drain_alias(&state);
    let (turn, mark) = pending.next_turn().unwrap();
    assert_eq!(turn.agent_id, alias);
    assert_eq!(turn.conversation_id, canonical);
    let refused = begin_reset(&state, &params)
        .err()
        .expect("alias ticket blocks reset");
    assert_eq!(
        refused,
        "conversation.reset: session delivery is in progress; try again shortly"
    );
    {
        let mut app = state.lock().unwrap();
        assert!(app.queued_agent_target_exists(&turn));
        app.delivery_queue.requeue(turn);
        mark.settle(&mut app);
    }

    // Reset now wins. Even a late retry of the old receipt cannot spawn.
    let work = begin_reset(&state, &params).unwrap();
    {
        let mut app = state.lock().unwrap();
        assert!(app.delivery_queue.queued_is_empty());
        let old = app.operation_receipt("old-delivery").unwrap().unwrap();
        let retry = PendingAgentTurn::for_delivery_operation(&old).unwrap();
        assert!(!app.queued_agent_target_exists(&retry));
        app.delivery_queue.requeue(retry);
    }
    let blocked = drain_alias(&state);
    assert!(blocked.is_empty());
    let thread = finish_reset(&state, &params, work);
    {
        let mut app = state.lock().unwrap();
        assert!(app.delivery_queue.fixture_is_drained());
        assert!(app.operation_receipt("old-delivery").unwrap().is_none());
        assert_eq!(app.recorded_resume_id(&alias_owner, &alias), None);
        post(&mut app, &thread, "new-delivery");
    }
    DeliveryRunner::run(&state, drain_alias(&state));
    let sent = state
        .lock()
        .unwrap()
        .operation_receipt("new-delivery")
        .unwrap()
        .unwrap();
    assert_eq!(sent.status, OperationStatus::Delivered);
    assert_eq!(sent.execution_error, None);
    let launches = launches.lock().unwrap();
    assert_eq!(launches.len(), 1);
    let launch = &launches[0];
    assert_eq!(
        launch
            .compaction_policy
            .as_ref()
            .unwrap()
            .launch_identity
            .thread_id,
        thread
    );
    assert_eq!(launch.resume_session_id, None);
    assert!(!launch.continue_session);
}

fn capture_spawns(app: &mut AppState, repo: PathBuf) -> Arc<Mutex<Vec<SpawnOptions>>> {
    let launches = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&launches);
    app.resume_id_probe = Arc::new(|_, _, _| true);
    app.session_locator_factory = Arc::new(|_, _| None);
    app.project_at_mut(0).orch = Orchestrator::new(
        repo,
        app.worktrees_root.clone(),
        Agent::WarmBuilder(Arc::new(move |_, _, options| {
            recorded.lock().unwrap().push(options.clone());
            Ok(warm_tui_spec())
        })),
        Templates::default(),
        test_bridge_exe(),
    );
    launches
}

#[test]
fn done_consumes_authority_or_reset_clears_it_without_late_revival() {
    for done_first in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let (_home, mut app, project) = tracked(dir.path());
        let task = filed(&mut app, &project, "completion facing reset");
        let assigned = app.handle(req(
            "tasks.assign",
            json!({
                "task_id": task["id"], "assignee": {"kind": "project_agent"},
            }),
        ));
        assert_eq!(assigned["ok"], true, "{assigned}");
        let dispatch = &assigned["result"]["dispatch"];
        let owner = dispatch["entity_id"].as_str().unwrap();
        let agent = dispatch["agent_id"].as_str().unwrap();
        let operation = dispatch["operation_id"].as_str().unwrap();
        consume_assignment_turns(&mut app);
        assert_eq!(app.task_failure_operation(agent), Some(operation));
        let generation = app.mcp_conversation_generation(owner, agent).unwrap();
        let params = reset_params(&app, owner, agent);
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        let chain = app.resolve_scope_owner(None, Some(agent)).unwrap();
        let state = AppMutex::new(app);
        // #9's stand-in takes only the Agent key for the authority maps.
        let writer = || {
            state
                .try_scoped(
                    "tracker.done",
                    ScopeSet::builder()
                        .exclusive(&chain, ScopeLevel::Agent)
                        .build(),
                )
                .unwrap()
        };
        let done = || -> Result<Option<String>, String> {
            let mut app = writer();
            generation.guard(&app)?;
            Ok(app
                .take_task_completion_authority(owner, agent)
                .map(|task| task.id))
        };
        if done_first {
            assert_eq!(done().unwrap().unwrap(), task["id"]);
            let mut app = writer();
            app.consume_task_completion_operation(owner, agent, operation);
            assert!(!app.task_completion_authority.contains_key(agent));
            assert!(app.spent_task_completion_operations[agent].contains(operation));
        }
        let work = begin_reset(&state, &params).unwrap();
        assert_eq!(
            done().unwrap_err(),
            "conversation.reset: conversation is being cleared; try again shortly"
        );
        assert_eq!(
            writer().task_completion_authority.contains_key(agent),
            !done_first
        );
        finish_reset(&state, &params, work);
        assert!(done().unwrap_err().starts_with("stale thread_id"));
        let mut app = writer();
        assert!(!app.task_completion_authority.contains_key(agent));
        assert!(!app.spent_task_completion_operations.contains_key(agent));
        app.consume_task_completion_operation(owner, agent, operation);
        app.begin_task_completion_turn(agent);
        assert!(!app.task_completion_authority.contains_key(agent));
        assert!(!app.pending_task_completion_authority.contains_key(agent));
        assert!(!app.dispatched_task.contains_key(agent));
    }
}
