use super::super::super::*;
use crate::app::AppMutex;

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
