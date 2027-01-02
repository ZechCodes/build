use super::*;
use crate::mcp::BridgeAction;
use crate::thread::{MessageOutcome, ThreadItem};

fn plain_folder_agent() -> (tempfile::TempDir, AppState, String, String) {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("plain");
    std::fs::create_dir(&folder).unwrap();
    let mut state = qa_state(&folder, dir.path());
    let project = state.project_at(0);
    assert!(!project.is_git);
    let project_id = project.id.clone();
    let workspace = crate::app::tests::project_agent::workspace(&mut state, &project_id, "draft");
    let ensured = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace }),
    ));
    assert_eq!(ensured["ok"], true, "{ensured}");
    let run_id = run_id_of(&ensured);
    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    assert_eq!(added["ok"], true, "{added}");
    let agent_id = primary_agent_id(&state, &run_id);
    (dir, state, run_id, agent_id)
}

fn assert_run_report(active: &ActiveRun, expected: MessageOutcome, body: &str) {
    let thread = &active.agents.primary().unwrap().thread;
    let report = thread.items.iter().rev().find_map(|item| match item {
        ThreadItem::Message(message) if message.outcome.is_some() => Some(message),
        _ => None,
    });
    let report = report.expect("the report is recorded in the agent's conversation");
    assert_eq!(report.body, body);
    assert_eq!(report.outcome, Some(expected));
}

#[test]
fn plain_folder_run_reports_are_recorded_and_advance_the_run() {
    let (_dir, mut state, run_id, agent_id) = plain_folder_agent();

    for (report, outcome, expected_state) in [
        (DoneStatus::Failed, MessageOutcome::Failed, RunState::Failed),
        (
            DoneStatus::Blocked,
            MessageOutcome::Blocked,
            RunState::Blocked,
        ),
        (
            DoneStatus::Completed,
            MessageOutcome::Completed,
            RunState::Review,
        ),
    ] {
        state.runs.get_mut(&run_id).unwrap().run.state = RunState::Building;
        state.done_for_agent(&run_id, &agent_id, DoneReport::new(report, "Agent report"));

        let active = &state.runs[&run_id];
        assert_run_report(active, outcome, "Agent report");
        assert_eq!(active.run.state, expected_state);
        assert_eq!(active.last_summary.as_deref(), Some("Agent report"));
        assert!(active.agents.primary().unwrap().thread.revisions.is_empty());
    }
}

#[test]
fn plain_folder_workspace_records_a_report_at_the_review_gate() {
    let (_dir, mut state, run_id, agent_id) = plain_folder_agent();
    state.done_for_agent(
        &run_id,
        &agent_id,
        DoneReport::new(DoneStatus::Failed, "Provider rejected the turn"),
    );

    let active = &state.runs[&run_id];
    assert_run_report(active, MessageOutcome::Failed, "Provider rejected the turn");
    assert_eq!(active.run.state, RunState::Review);
    assert_eq!(active.last_summary, None);
}

#[test]
fn plain_folder_run_idle_sweep_advances_the_run() {
    let (_dir, mut state, run_id, _) = plain_folder_agent();
    state.runs.get_mut(&run_id).unwrap().run.state = RunState::Building;

    assert_eq!(state.mark_idle_tasks(QUIET_THRESHOLD), vec![run_id.clone()]);
    assert_eq!(state.runs[&run_id].run.state, RunState::IdleUnreported);
}

#[test]
fn git_run_report_still_records_a_diff_revision() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "report-diff");
    let agent_id = primary_agent_id(&state, &run_id);
    let active = state.runs.get_mut(&run_id).unwrap();
    active.run.state = RunState::Building;
    std::fs::write(
        active.worktree.path.join("report.txt"),
        "work from the agent\n",
    )
    .unwrap();

    state.done_for_agent(
        &run_id,
        &agent_id,
        DoneReport::new(DoneStatus::Completed, "Agent report"),
    );

    let active = &state.runs[&run_id];
    assert_run_report(active, MessageOutcome::Completed, "Agent report");
    assert_eq!(active.run.state, RunState::Review);
    let revisions = &active.agents.primary().unwrap().thread.revisions;
    assert_eq!(revisions.len(), 1);
    assert_eq!(revisions[0].artifact, crate::thread::ArtifactKind::Diff);
}

/// A bubble is named twice over: by the topic the agent set, and — until it
/// sets one — by the first line the human opened with. A client painting a
/// conversation list off its cache has something to call every row.
#[test]
fn a_bubble_is_titled_by_its_topic_or_by_the_first_thing_asked_of_it() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-title");
    let agent_id = primary_agent_id(&state, &run_id);
    let bubble = |state: &mut AppState| -> Value {
        let listed = agent_roster(state, json!({ "entity_id": run_id }));
        listed["result"]["agents"][0].clone()
    };
    assert_eq!(
        bubble(&mut state)["title"],
        Value::Null,
        "nothing said and nothing named"
    );

    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "body": "Unify the prompt delivery path\n\nand the rest of it",
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    assert_eq!(
        bubble(&mut state)["title"],
        "Unify the prompt delivery path",
        "the first line of the first thing the human said"
    );

    state
        .on_agent_mcp_action(
            &run_id,
            &agent_id,
            BridgeAction::SetTopic {
                topic: "Align headless carriers".to_string(),
            },
        )
        .unwrap();
    assert_eq!(
        bubble(&mut state)["title"],
        "Align headless carriers",
        "the agent's own word for it wins once it has one"
    );
}

// ==== Agents: one entity, several conversations ==========================

/// The conversation's topic is the agent's own word for what it is doing:
/// set over MCP, kept on the agent record, and carried on the bubble so the
/// header can wear it in place of the harness name. Until one is set the
/// bubble says so with a null, which is what the client reads as "starting".
#[test]
fn set_topic_names_the_conversation_on_the_agents_bubble() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-topic");
    let agent_id = primary_agent_id(&state, &run_id);
    let bubble = |state: &mut AppState| -> Value {
        let listed = agent_roster(state, json!({ "entity_id": run_id }));
        listed["result"]["agents"][0].clone()
    };
    assert_eq!(
        bubble(&mut state)["topic"],
        Value::Null,
        "nothing named yet, and the field is there to say so"
    );

    let set = state
        .on_agent_mcp_action(
            &run_id,
            &agent_id,
            BridgeAction::SetTopic {
                topic: "Unify prompt delivery".to_string(),
            },
        )
        .expect("the agent names its own conversation");
    assert_eq!(set["topic"], "Unify prompt delivery");
    assert_eq!(bubble(&mut state)["topic"], "Unify prompt delivery");

    // Renamed when the objective moves on: the newest word wins.
    state
        .on_agent_mcp_action(
            &run_id,
            &agent_id,
            BridgeAction::SetTopic {
                topic: "Align headless carriers".to_string(),
            },
        )
        .unwrap();
    assert_eq!(bubble(&mut state)["topic"], "Align headless carriers");
    assert_eq!(
        state.runs[&run_id]
            .agents
            .by_id(&agent_id)
            .expect("the agent")
            .topic
            .as_deref(),
        Some("Align headless carriers"),
        "kept on the record, so it survives a restart with the rest of the roster"
    );
}

/// The rail needs to know whether an agent has a basement to offer, so the
/// digest says it. It is a different question from `working` — one asks
/// what the session can do, the other what it is doing — and the answer to
/// the second must not move when the first is added.
#[test]
fn the_agent_digest_says_whether_its_agent_has_a_terminal() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let terminal_provider = AgentProvider::ALL
        .into_iter()
        .find(|provider| harness_for(*provider).has_terminal())
        .expect("at least one harness exposes a terminal");
    let reporting_provider = AgentProvider::ALL
        .into_iter()
        .find(|provider| !harness_for(*provider).has_terminal())
        .expect("at least one harness reports activity");
    state.default_harness = terminal_provider;
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-basement");
    let agent_id = primary_agent_id(&state, &run_id);
    let root = state
        .entity_agent_root(&run_id)
        .expect("the adopted worktree");
    let bubble = |state: &mut AppState| -> Value {
        let listed = agent_roster(state, json!({ "entity_id": run_id }));
        listed["result"]["agents"][0].clone()
    };

    // Nothing has started yet, so the PROVIDER answers: it knows whether
    // its spawn will open a terminal, before there is a session to ask. This
    // run's provider is the one with a terminal, so the answer is yes —
    // and on a provider without one the rail stops offering a basement the
    // spawn would refuse, with no second place to fix.
    let idle = bubble(&mut state);
    let provider = state.runs[&run_id].model_choice.provider;
    assert_eq!(
        idle["has_terminal"],
        crate::harness::harness_for(provider).has_terminal(),
        "a session-less agent's answer comes from its provider: {idle:?}"
    );
    assert_eq!(idle["working"], false, "{idle:?}");

    state
        .runs
        .get_mut(&run_id)
        .expect("the run")
        .agents
        .resolve_mut(None)
        .expect("its agent")
        .choice
        .provider = reporting_provider;
    assert_eq!(
        bubble(&mut state)["has_terminal"],
        harness_for(reporting_provider).has_terminal()
    );
    state
        .runs
        .get_mut(&run_id)
        .expect("the run")
        .agents
        .resolve_mut(None)
        .expect("its agent")
        .choice
        .provider = terminal_provider;

    // A PTY session answers for itself, and answers yes: today every
    // session does.
    let (tab, _rx) = Tab::spawn_agent(
        run_id.clone(),
        agent_id.clone(),
        test_agent_session_request(
            terminal_provider,
            warm_tui_spec(),
            root.clone(),
            terminal_size(120, 40),
        ),
    )
    .expect("the agent tab spawns");
    let terminal_key = TabKey::agent(&root, &agent_id);
    let terminal_capability = tab.session.terminal().is_some();
    state
        .session_registry
        .test_insert_tab(terminal_key.clone(), tab);
    let running = bubble(&mut state);
    assert_eq!(running["has_terminal"], terminal_capability, "{running:?}");

    // And a session with no terminal answers no, while still reporting the
    // status it is in — `working` keeps its exact meaning.
    let reporting_tab = terminal_free_agent_tab(&root, &run_id, &agent_id);
    let reporting_capability = reporting_tab.session.terminal().is_some();
    state
        .session_registry
        .test_insert_tab(terminal_key, reporting_tab)
        .expect("the PTY tab it replaces")
        .session
        .end();
    let protocol = bubble(&mut state);
    assert_eq!(
        protocol["has_terminal"], reporting_capability,
        "{protocol:?}"
    );
    assert_eq!(
        protocol["working"], true,
        "a session with no terminal still says what it is doing: {protocol:?}"
    );
}

/// A branch can carry more than one agent, and each gets its own
/// conversation. Nothing an agent says lands in another agent's thread —
/// that separation is the whole point of the rail.
#[test]
#[allow(clippy::cognitive_complexity)] // ratchet: agent_add_gives_a_branch_a_second_conversation is at 20, threshold 15 — bring it under, then remove
fn agent_add_gives_a_branch_a_second_conversation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-two-agents");
    let primary_agent = primary_agent_id(&state, &run_id);

    let added = state.handle(req(
        "agent.add",
        json!({ "entity_id": run_id, "provider": "codex", "model": "gpt-5.6-sol" }),
    ));
    assert_eq!(added["ok"], true, "{added:?}");
    let second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    assert_ne!(second_agent, primary_agent);
    assert!(second_agent.starts_with("agent-"), "{second_agent}");
    assert_eq!(added["result"]["agent"]["ordinal"], 2);
    assert_eq!(added["result"]["agent"]["provider"], "codex");
    assert_eq!(added["result"]["agent"]["state"], "idle");

    let listed = agent_roster(&mut state, json!({ "entity_id": run_id }));
    let agents = listed["result"]["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 2, "{listed:?}");
    assert_eq!(agents[0]["id"], primary_agent);
    assert_eq!(agents[1]["id"], second_agent);

    // The rail renders from the entity's row, so the strip has to ride the
    // polled surfaces rather than needing a call of its own.
    let board = state.handle(req("board.list", json!({})));
    let row = board["result"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["run_id"] == json!(run_id.clone()))
        .expect("the branch is on the board");
    let bubbles = row["agents"].as_array().unwrap();
    assert_eq!(bubbles.len(), 2, "{row:?}");
    assert_eq!(bubbles[1]["id"], second_agent);
    assert_eq!(bubbles[1]["provider"], "codex");
    assert_eq!(bubbles[1]["state"], "idle");
    assert_eq!(bubbles[1]["working"], false);
    assert_eq!(bubbles[1]["unread_count"], 0);

    // A message addressed to the second agent lands in the second agent's
    // conversation and nowhere else.
    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "agent_id": second_agent, "body": "only you" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let roster = &state.runs[&run_id].agents;
    assert!(
        roster.primary().unwrap().thread.items.is_empty(),
        "{roster:?}"
    );
    let mailbox = &roster.by_id(&second_agent).unwrap().thread;
    assert_eq!(mailbox.items.len(), 1);
    assert_eq!(mailbox.id, format!("thread:{second_agent}"));
}

#[test]
fn done_records_on_the_authenticated_agents_canonical_conversation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (task_id, run_id) = planned_run_in_review(&mut state, "route each completion");
    let primary_agent = primary_agent_id(&state, &run_id);
    let added = state.handle(req(
        "agent.add",
        json!({ "entity_id": run_id, "provider": "codex", "model": "gpt-5.6-sol" }),
    ));
    assert_eq!(added["ok"], true, "{added:?}");
    let secondary_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();

    let report = |summary: &str| DoneReport::new(DoneStatus::Completed, summary.to_string());
    state.done_for_agent(
        &run_id,
        &secondary_agent,
        report("secondary finished its instruction"),
    );

    let task_thread = serde_json::to_value(state.plans[&task_id].agents.sole_thread()).unwrap();
    let secondary_thread = serde_json::to_value(
        &state.runs[&run_id]
            .agents
            .by_id(&secondary_agent)
            .unwrap()
            .thread,
    )
    .unwrap();
    assert!(
        !task_thread
            .to_string()
            .contains("secondary finished its instruction"),
        "a secondary report must not be attributed to the Task agent: {task_thread}"
    );
    assert!(
        secondary_thread
            .to_string()
            .contains("secondary finished its instruction"),
        "the reporter's own conversation carries its completion: {secondary_thread}"
    );

    state.done_for_agent(
        &run_id,
        &primary_agent,
        report("primary finished its instruction"),
    );
    let primary_thread = serde_json::to_value(
        &state.runs[&run_id]
            .agents
            .by_id(&primary_agent)
            .unwrap()
            .thread,
    )
    .unwrap();
    assert!(
        primary_thread
            .to_string()
            .contains("primary finished its instruction"),
        "the primary implementation agent's canonical conversation carries its completion: {primary_thread}"
    );

    state.on_run_agent_done(
        &run_id,
        None,
        report("legacy completion kept its Task lineage"),
    );
    let task_thread = serde_json::to_value(state.plans[&task_id].agents.sole_thread()).unwrap();
    assert!(
        task_thread
            .to_string()
            .contains("legacy completion kept its Task lineage"),
        "a legacy report with no authenticated agent keeps the planned-run fallback: {task_thread}"
    );
}

/// Legacy task records stay intact, but their agent roster cannot be changed.
#[test]
fn agent_add_is_refused_on_a_retired_task() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let plan_id = file_legacy_task(&mut state, "one agent only");

    let refused = state.handle(req("agent.add", json!({ "entity_id": plan_id })));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_eq!(refused["error"], crate::app::tasks::TASKS_RETIRED_ERROR);
    assert_eq!(state.plans[&plan_id].agents.len(), 1);
}

#[test]
fn agent_add_refuses_an_unknown_entity_and_an_unrunnable_provider() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-bad-provider");

    let unknown = state.handle(req("agent.add", json!({ "entity_id": "run-nope" })));
    assert_eq!(unknown["ok"], false, "{unknown:?}");

    let bad = state.handle(req(
        "agent.add",
        json!({ "entity_id": run_id, "provider": "hal9000" }),
    ));
    assert_eq!(bad["ok"], false, "{bad:?}");
    assert_eq!(state.runs[&run_id].agents.len(), 1, "nothing was added");
}

#[test]
fn agent_add_retries_one_creation_operation_without_a_duplicate() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "idempotent-agent-add");
    let request = json!({
        "entity_id": run_id,
        "creation_id": "create-agent-1",
        "provider": "codex",
        "model": "gpt-5.6-sol",
    });

    let first = state.handle(req("agent.add", request.clone()));
    let retry = state.handle(req("agent.add", request));

    assert_eq!(first["ok"], true, "{first:?}");
    assert_eq!(retry["ok"], true, "{retry:?}");
    assert_eq!(first["result"]["created"], true);
    assert_eq!(retry["result"]["created"], false);
    assert_eq!(
        first["result"]["agent"]["id"],
        retry["result"]["agent"]["id"]
    );
    assert_eq!(state.runs[&run_id].agents.len(), 2);

    let before_reuse = state.runs[&run_id].agents.clone();
    let reused = state.handle(req(
        "agent.add",
        json!({
            "entity_id": run_id,
            "creation_id": "create-agent-1",
            "provider": "codex",
            "model": "gpt-5.6-terra",
        }),
    ));
    assert_eq!(reused["ok"], false, "{reused:?}");
    assert_eq!(state.runs[&run_id].agents.len(), 2);
    assert_eq!(
        state.runs[&run_id].agents, before_reuse,
        "a conflicting retry cannot remove the run or alter its history"
    );

    let valid_retry = state.handle(req(
        "agent.add",
        json!({
            "entity_id": run_id,
            "creation_id": "create-agent-1",
            "provider": "codex",
            "model": "gpt-5.6-sol",
        }),
    ));
    assert_eq!(valid_retry["ok"], true, "{valid_retry:?}");
    assert_eq!(valid_retry["result"]["created"], false);
    assert_eq!(
        valid_retry["result"]["agent"]["id"],
        first["result"]["agent"]["id"]
    );
    assert_eq!(state.runs[&run_id].agents, before_reuse);
}

#[test]
fn agent_add_persistence_failure_leaves_no_provisional_agent() {
    let (dir, repo) = init_repo();
    let run_id;
    let before;
    {
        let mut state = qa_state(&repo, dir.path());
        run_id = adopted_run(&mut state, &repo, dir.path(), "agent-add-write-failure");
        before = state.runs[&run_id].agents.clone();
        state.store.as_ref().unwrap().fail_next_write();
        let refused = state.handle(req(
            "agent.add",
            json!({
                "entity_id": run_id,
                "creation_id": "create-after-failure",
                "provider": "codex",
                "model": "gpt-5.6-sol",
            }),
        ));
        assert_eq!(refused["ok"], false, "{refused:?}");
        assert_eq!(state.runs[&run_id].agents, before);
    }

    let mut reloaded = qa_state(&repo, dir.path());
    assert_eq!(reloaded.runs[&run_id].agents, before);
    let accepted = reloaded.handle(req(
        "agent.add",
        json!({
            "entity_id": run_id,
            "creation_id": "create-after-failure",
            "provider": "codex",
            "model": "gpt-5.6-sol",
        }),
    ));
    assert_eq!(accepted["ok"], true, "{accepted:?}");
    assert_eq!(accepted["result"]["created"], true);
    assert_eq!(reloaded.runs[&run_id].agents.len(), before.len() + 1);
}

/// The mirror of `agent.add`. An agent the human put on a branch can be
/// taken back off it — off the roster, off the board row, out of the
/// attention map — and it stays off across a restart.
#[test]
fn agent_remove_takes_an_added_agent_back_off_the_branch() {
    let (dir, repo) = init_repo();
    let run_id;
    let primary_agent;
    let second_agent;
    {
        let mut state = qa_state(&repo, dir.path());
        run_id = adopted_run(&mut state, &repo, dir.path(), "feature-remove-agent");
        primary_agent = primary_agent_id(&state, &run_id);
        let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
        assert_eq!(added["ok"], true, "{added:?}");
        second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();

        // Something was said to it and the human read it, so there is both
        // a conversation and a read cursor to take away with the agent.
        let posted = state.handle(req(
            "thread.post",
            json!({ "entity_id": run_id, "agent_id": second_agent, "body": "only you" }),
        ));
        assert_eq!(posted["ok"], true, "{posted:?}");
        state.handle(req("entity.seen", json!({ "entity_id": run_id })));
        assert!(
            state
                .board
                .attention()
                .has_agent_cursor(&run_id, &second_agent),
            "the fixture needs a cursor to remove"
        );

        let removed = state.handle(req(
            "agent.remove",
            json!({ "entity_id": run_id, "agent_id": second_agent }),
        ));
        assert_eq!(removed["ok"], true, "{removed:?}");
        assert_eq!(removed["result"]["agent_id"], second_agent);
        // The rail repaints from the answer, so it carries what is left.
        let left = removed["result"]["agents"].as_array().unwrap();
        assert_eq!(left.len(), 1, "{removed:?}");
        assert_eq!(left[0]["id"], primary_agent);
        assert_eq!(left[0]["ordinal"], 1);

        let listed = agent_roster(&mut state, json!({ "entity_id": run_id }));
        assert_eq!(listed["result"]["agents"].as_array().unwrap().len(), 1);
        assert!(
            state.runs[&run_id].agents.by_id(&second_agent).is_none(),
            "the conversation goes with the agent"
        );
        assert!(
            !state
                .board
                .attention()
                .has_agent_cursor(&run_id, &second_agent),
            "and so does the cursor that tracked it"
        );

        let board = state.handle(req("board.list", json!({})));
        let row = board["result"]["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["run_id"] == json!(run_id.clone()))
            .expect("the branch is on the board")
            .clone();
        assert_eq!(row["agents"].as_array().unwrap().len(), 1, "{row:?}");
    } // daemon dies

    let mut reloaded = qa_state(&repo, dir.path());
    let listed = agent_roster(&mut reloaded, json!({ "entity_id": run_id }));
    let agents = listed["result"]["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 1, "the removal was persisted: {listed:?}");
    assert_eq!(agents[0]["id"], primary_agent);
}

/// A request that retires an agent takes that agent's queued turn with it,
/// and the turn may have been queued before the request began — another
/// worker answered a verb and has not drained yet. When the request then
/// fails, the rule that drops what IT queued must see a queue shorter than
/// the one it measured, and answer the refusal rather than panic under the
/// app mutex.
#[test]
fn a_refused_agent_remove_that_dropped_an_earlier_turn_is_answered_not_a_panic() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-refused-remove");
    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    assert_eq!(added["ok"], true, "{added:?}");
    let second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "agent_id": second_agent, "body": "only you" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    assert!(
        state
            .delivery_queue
            .queued()
            .any(|turn| turn.agent_id == second_agent),
        "the fixture needs a turn queued for the agent before the request starts"
    );
    state.store.as_ref().unwrap().fail_next_write();

    let removed = state.handle(req(
        "agent.remove",
        json!({ "entity_id": run_id, "agent_id": second_agent }),
    ));

    assert_eq!(removed["ok"], false, "{removed:?}");
    assert!(
        removed["error"]
            .as_str()
            .unwrap()
            .contains("injected store failure"),
        "{removed:?}"
    );
    assert!(
        state
            .delivery_queue
            .queued()
            .all(|turn| turn.agent_id != second_agent),
        "the retired agent's turn outlived it"
    );
}

/// A batch has already left the queue when `agent.remove` runs, so pruning
/// `pending_agent_turns` cannot reach it. Delivery must authenticate the
/// frozen owner/agent/conversation again before it reserves a spawn.
#[test]
fn a_drained_turn_cannot_spawn_an_agent_removed_before_delivery() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut app, &repo, dir.path(), "drained-agent-remove");
    let added = app.handle(req("agent.add", json!({ "entity_id": run_id })));
    let removed_agent = added["result"]["agent"]["id"]
        .as_str()
        .expect("the added agent id")
        .to_string();
    let posted = app.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": removed_agent,
            "body": "do not deliver after removal",
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let state = app.shared();
    let drained = state.lock().unwrap().take_pending_turns();

    let removed = state.lock().unwrap().handle(req(
        "agent.remove",
        json!({ "entity_id": run_id, "agent_id": removed_agent }),
    ));
    assert_eq!(removed["ok"], true, "{removed:?}");

    DeliveryRunner::run(&state, drained);

    let s = state.lock().unwrap();
    assert!(s.runs[&run_id].agents.by_id(&removed_agent).is_none());
    assert!(
        s.session_registry
            .test_tabs()
            .map(|(key, _)| key)
            .all(|key| key.tab_id != agent_tab_id(&removed_agent)),
        "the drained turn recreated the deleted agent's tab"
    );
    assert!(
        s.session_registry.test_token(&removed_agent).is_none(),
        "the drained turn minted a provider capability for the deleted agent"
    );
}

/// `agent.remove` refuses exactly what `agent.add` refuses: an unknown
/// agent, an unknown entity, and a task — whose one agent IS the task's
/// conversation. On a branch every agent may go, the primary included.
#[test]
#[allow(clippy::cognitive_complexity)] // ratchet: agent_remove_refuses_a_task_and_an_unknown_agent_but_never_the_primary is at 18, threshold 15 — bring it under, then remove
fn agent_remove_refuses_a_task_and_an_unknown_agent_but_never_the_primary() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-remove-all");
    let primary_agent = primary_agent_id(&state, &run_id);
    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    let second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();

    let unknown_agent = state.handle(req(
        "agent.remove",
        json!({ "entity_id": run_id, "agent_id": "agent-NOPE" }),
    ));
    assert_eq!(unknown_agent["ok"], false, "{unknown_agent:?}");
    assert!(
        unknown_agent["error"]
            .as_str()
            .unwrap()
            .contains("unknown agent_id"),
        "{unknown_agent:?}"
    );

    let unknown_entity = state.handle(req(
        "agent.remove",
        json!({ "entity_id": "run-nope", "agent_id": second_agent }),
    ));
    assert_eq!(unknown_entity["ok"], false, "{unknown_entity:?}");

    // A legacy task is readable, but its roster is frozen.
    let plan_id = file_legacy_task(&mut state, "one agent only");
    let task_agent = primary_agent_id(&state, &plan_id);
    let task = state.handle(req(
        "agent.remove",
        json!({ "entity_id": plan_id, "agent_id": task_agent }),
    ));
    assert_eq!(task["ok"], false, "{task:?}");
    assert_eq!(task["error"], crate::app::tasks::TASKS_RETIRED_ERROR);
    assert_eq!(state.plans[&plan_id].agents.len(), 1);

    // The branch's PRIMARY goes first, and the agent beside it takes its
    // place; then that one goes too, and the branch survives with none.
    let primary_gone = state.handle(req(
        "agent.remove",
        json!({ "entity_id": run_id, "agent_id": primary_agent }),
    ));
    assert_eq!(primary_gone["ok"], true, "{primary_gone:?}");
    assert_eq!(
        state.runs[&run_id].agents.primary().unwrap().id,
        second_agent,
        "the agent beside it is the primary now"
    );

    let last_gone = state.handle(req(
        "agent.remove",
        json!({ "entity_id": run_id, "agent_id": second_agent }),
    ));
    assert_eq!(last_gone["ok"], true, "{last_gone:?}");
    assert!(state.runs[&run_id].agents.is_empty());
    let listed = agent_roster(&mut state, json!({ "entity_id": run_id }));
    assert_eq!(
        listed["result"]["agents"].as_array().unwrap().len(),
        0,
        "the branch is still on the board, with nobody on its rail: {listed:?}"
    );

    // And the next thing said to it creates an agent that hears it, on a
    // conversation of its own — nothing of the removed ones is resumed.
    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "body": "start over here" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let roster = &state.runs[&run_id].agents;
    assert_eq!(roster.len(), 1, "the post minted exactly one agent");
    let minted = roster.primary().unwrap();
    assert_ne!(minted.id, primary_agent);
    assert_ne!(minted.id, second_agent);
    assert_eq!(
        minted.resume_session_id, None,
        "a fresh agent resumes nothing"
    );
    assert!(
        minted.thread.items.iter().any(
            |item| matches!(item, crate::thread::ThreadItem::Message(message)
                if message.body == "start over here")
        ),
        "the message that created it is the first thing on its conversation: {:?}",
        minted.thread.items
    );
}

/// A removed agent's harness must not outlive it: it would keep working in
/// the branch's checkout and report `done` for an agent nothing can route
/// to. So the tab goes through the same kill-AND-reap teardown the verbs
/// that remove an owner use, and its MCP capability goes with it — while
/// the agent beside it, sharing the same checkout, keeps running.
#[tokio::test]
async fn agent_remove_kills_and_reaps_the_agents_live_session() {
    let (dir, repo) = init_repo();
    let (state, handler) = shared_state_and_handler(&repo, dir.path());
    let root = insert_run_without_agent(&state, &repo, dir.path().join("side"), "run-retire");
    let primary_agent = state.lock().unwrap().runs["run-retire"]
        .agents
        .primary()
        .unwrap()
        .id
        .clone();
    // Exercise a legacy terminal session whose child PID we can observe.
    let added = call(
        &handler,
        "agent.add",
        json!({ "entity_id": "run-retire", "provider": "claude" }),
    );
    assert_eq!(added["ok"], true, "{added:?}");
    let second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    for agent_id in [&primary_agent, &second_agent] {
        let started = call(
            &handler,
            "agent.start",
            json!({ "id": "run-retire", "agent_id": agent_id }),
        );
        assert_eq!(started["ok"], true, "{started:?}");
    }
    wait_for_deliveries(&state).await;
    let pid = agent_pid(
        state
            .lock()
            .unwrap()
            .session_registry
            .test_tab(&TabKey::agent(&root, &second_agent))
            .unwrap(),
    )
    .unwrap();

    let removed = call(
        &handler,
        "agent.remove",
        json!({ "entity_id": "run-retire", "agent_id": second_agent }),
    );
    assert_eq!(removed["ok"], true, "{removed:?}");

    {
        let s = state.lock().unwrap();
        let tokens: HashMap<_, _> = s.session_registry.test_tokens().collect();
        assert!(
            !s.session_registry
                .contains(&TabKey::agent(&root, &second_agent)),
            "the removed agent's PTY is gone"
        );
        assert!(
            s.session_registry
                .contains(&TabKey::agent(&root, &primary_agent)),
            "the agent beside it kept running"
        );
        assert!(
            s.session_registry.test_token(&second_agent).is_none(),
            "and its capability with it: {:?}",
            tokens
        );
        assert!(s.session_registry.test_token(&primary_agent).is_some());
        assert_eq!(s.runs["run-retire"].agents.len(), 1);
    }
    assert!(process_reaped(pid), "the harness must be killed AND reaped");
}

/// Unread is per agent, and the entry's badge is the union: a message
/// waiting on the second agent makes the branch unread, and reading that
/// agent through clears exactly that much.
#[test]
fn unread_counts_per_agent_and_the_entry_is_their_union() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-unread");
    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    let second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    let primary_agent = primary_agent_id(&state, &run_id);

    // The human has read everything that exists so far.
    state.handle(req("entity.seen", json!({ "entity_id": run_id })));
    let view = run_detail(&mut state, json!({ "run_id": run_id }));
    assert_eq!(view["result"]["unread_count"], 0, "{view:?}");

    // Each agent says something; both are attention-class.
    for agent_id in [&primary_agent, &second_agent] {
        let mut run = state.take_run(&run_id).unwrap();
        run.agents
            .resolve_mut(Some(agent_id))
            .unwrap()
            .thread
            .post_agent("here is what I found", None, now_rfc3339());
        state.finish_run_mutation(run_id.clone(), run).unwrap();
    }

    let view = run_detail(&mut state, json!({ "run_id": run_id }));
    assert_eq!(view["result"]["unread_count"], 2, "{view:?}");
    let digests = view["result"]["agents"].as_array().unwrap();
    assert_eq!(digests.len(), 2, "{digests:?}");
    for digest in digests {
        assert_eq!(digest["unread_count"], 1, "{digest:?}");
    }

    // Reading one agent through clears its badge, and only its badge.
    let seen = state.handle(req(
        "entity.seen",
        json!({ "entity_id": run_id, "agent_id": second_agent }),
    ));
    assert_eq!(seen["ok"], true, "{seen:?}");
    let view = run_detail(&mut state, json!({ "run_id": run_id }));
    assert_eq!(view["result"]["unread_count"], 1, "{view:?}");
    let digests = view["result"]["agents"].as_array().unwrap();
    let unread_of = |agent_id: &str| {
        digests
            .iter()
            .find(|digest| digest["id"] == agent_id)
            .map(|digest| digest["unread_count"].as_u64().unwrap())
            .unwrap()
    };
    assert_eq!(unread_of(&primary_agent), 1);
    assert_eq!(unread_of(&second_agent), 0);
}

/// Reaching the end of a WINDOW is not reading the conversation. A long
/// conversation reaches the client as a page of its newest items, so a
/// `seen` that names where that page starts has to leave the badge up for
/// an agent message waiting below the floor: the reader was never shipped
/// it, let alone shown it. Scrolling back far enough to hold it is what
/// clears it.
#[test]
fn seeing_a_window_leaves_the_message_below_its_floor_unread() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-window");
    let agent_id = primary_agent_id(&state, &run_id);
    state.handle(req("entity.seen", json!({ "entity_id": run_id })));
    let before = state.read_cursor(&run_id, &agent_id);

    // One message that calls the human, then enough conversation after it
    // to push it out of any window the client opens on the newest items.
    let mut run = state.take_run(&run_id).unwrap();
    {
        let thread = &mut run.agents.resolve_mut(Some(&agent_id)).unwrap().thread;
        thread.post_agent("the question nobody has answered", None, now_rfc3339());
        for turn in 0..40 {
            thread.post_user(format!("turn {turn}"), None, now_rfc3339());
        }
    }
    state.finish_run_mutation(run_id.clone(), run).unwrap();

    let window = run_detail(&mut state, json!({ "run_id": run_id, "thread_limit": 10 }));
    assert_eq!(window["result"]["unread_count"], 1, "{window:?}");
    let floor = window["result"]["thread"]["oldest_sequence"]
        .as_u64()
        .expect("a page names where it starts");
    let reached = window["result"]["thread"]["thread_last_sequence"]
        .as_u64()
        .expect("a page names where it ends");

    let seen = state.handle(req(
        "entity.seen",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "read_from_sequence": floor,
            "read_through_sequence": reached,
        }),
    ));
    assert_eq!(seen["ok"], true, "{seen:?}");
    assert_eq!(state.read_cursor(&run_id, &agent_id), before);
    let view = run_detail(&mut state, json!({ "run_id": run_id, "thread_limit": 10 }));
    assert_eq!(
        view["result"]["unread_count"], 1,
        "a window that never held the message cannot have read it: {view:?}"
    );

    // Scrolled back to the start of the conversation: the same report on a
    // window that does hold the message clears it.
    let seen = state.handle(req(
        "entity.seen",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "read_from_sequence": 1,
        }),
    ));
    assert_eq!(seen["ok"], true, "{seen:?}");
    let view = run_detail(&mut state, json!({ "run_id": run_id, "thread_limit": 10 }));
    assert_eq!(view["result"]["unread_count"], 0, "{view:?}");
}

/// Two agents on one checkout are two PTYs, and each reports as itself:
/// the MCP capability is minted per agent, so the second spawn cannot take
/// the first agent's identity.
#[tokio::test]
async fn two_agents_on_one_worktree_get_their_own_ptys_and_tokens() {
    let (dir, repo) = init_repo();
    let (state, handler) = shared_state_and_handler(&repo, dir.path());
    let root = insert_run_without_agent(&state, &repo, dir.path().join("side"), "run-pair");
    let primary_agent = state.lock().unwrap().runs["run-pair"]
        .agents
        .primary()
        .unwrap()
        .id
        .clone();
    let added = call(&handler, "agent.add", json!({ "entity_id": "run-pair" }));
    assert_eq!(added["ok"], true, "{added:?}");
    let second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();

    let one = call(&handler, "agent.start", json!({ "id": "run-pair" }));
    assert_eq!(one["ok"], true, "{one:?}");
    assert_eq!(
        one["result"]["agent_id"], primary_agent,
        "the default is the first agent"
    );
    let two = call(
        &handler,
        "agent.start",
        json!({ "id": "run-pair", "agent_id": second_agent }),
    );
    assert_eq!(two["ok"], true, "{two:?}");
    assert_ne!(two["result"]["term_id"], one["result"]["term_id"]);
    wait_for_deliveries(&state).await;

    let s = state.lock().unwrap();
    let tokens: HashMap<_, _> = s.session_registry.test_tokens().collect();
    assert!(s
        .session_registry
        .contains(&TabKey::agent(&root, &primary_agent)));
    assert!(s
        .session_registry
        .contains(&TabKey::agent(&root, &second_agent)));
    assert_eq!(
        s.session_registry
            .test_tabs()
            .map(|(key, _)| key)
            .filter(|key| key.is_agent())
            .count(),
        2,
        "the one-agent-per-worktree rule is gone for branches"
    );
    assert!(tokens.contains_key(primary_agent.as_str()), "{tokens:?}");
    assert!(tokens.contains_key(second_agent.as_str()), "{tokens:?}");
    assert_ne!(
        tokens[primary_agent.as_str()],
        tokens[second_agent.as_str()]
    );
    // Each agent's harness reports through its own config file.
    assert!(root
        .join(crate::orchestrator::mcp_config_path(&second_agent))
        .is_file());
}

/// The bodies of a detail poll's conversation, in wire order.
fn thread_bodies(view: &Value) -> Vec<String> {
    view["items"]
        .as_array()
        .unwrap_or_else(|| panic!("a thread ships items: {view:?}"))
        .iter()
        .filter_map(|item| item["data"]["body"].as_str().map(str::to_string))
        .collect()
}

/// Whether a conversation holds a message with exactly this body.
fn thread_holds(thread: &crate::thread::Thread, body: &str) -> bool {
    thread.items.iter().any(|item| match item {
        crate::thread::ThreadItem::Message(message) => message.body == body,
        crate::thread::ThreadItem::Event(_) => false,
    })
}

/// A branch with two agents, each with one thing said to it — the setup
/// every per-agent selection test starts from.
fn branch_with_two_conversations(
    state: &mut AppState,
    repo: &std::path::Path,
    dir: &std::path::Path,
    branch: &str,
) -> (String, String, String) {
    let run_id = adopted_run(state, repo, dir, branch);
    let primary_agent = primary_agent_id(state, &run_id);
    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    assert_eq!(added["ok"], true, "{added:?}");
    let second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    for (agent_id, body) in [
        (&primary_agent, "first-agent-marker"),
        (&second_agent, "second-agent-marker"),
    ] {
        let posted = state.handle(req(
            "thread.post",
            json!({ "entity_id": run_id, "agent_id": agent_id, "body": body }),
        ));
        assert_eq!(posted["ok"], true, "{posted:?}");
    }
    (run_id, primary_agent, second_agent)
}

/// A detail poll answers with the conversation of the agent it named. The
/// rail's bubble is the selector, so a run's detail read has to be able
/// to say WHICH conversation — and an id that names no agent on this entity
/// is an error, never a silent fall back to the first one's.
#[test]
fn a_detail_poll_answers_with_the_named_agents_conversation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (run_id, primary_agent, second_agent) =
        branch_with_two_conversations(&mut state, &repo, dir.path(), "feature-two-threads");

    // Named nothing: the conversation every surface before the rail asked
    // for — the entity's first agent's.
    let default_view = run_detail(&mut state, json!({ "run_id": run_id }));
    assert_eq!(
        thread_bodies(&default_view["result"]["thread"]),
        vec!["first-agent-marker".to_string()],
        "{default_view:?}"
    );

    let first_view = run_detail(
        &mut state,
        json!({ "run_id": run_id, "agent_id": primary_agent }),
    );
    assert_eq!(
        thread_bodies(&first_view["result"]["thread"]),
        vec!["first-agent-marker".to_string()],
        "{first_view:?}"
    );

    let second_view = run_detail(
        &mut state,
        json!({ "run_id": run_id, "agent_id": second_agent }),
    );
    assert_eq!(
        thread_bodies(&second_view["result"]["thread"]),
        vec!["second-agent-marker".to_string()],
        "{second_view:?}"
    );

    let unknown = run_detail(
        &mut state,
        json!({ "run_id": run_id, "agent_id": "agent-NOSUCHTHING" }),
    );
    assert_eq!(unknown["ok"], false, "{unknown:?}");
    assert!(
        unknown["error"]
            .as_str()
            .unwrap()
            .contains("unknown agent_id"),
        "{unknown:?}"
    );
}

/// A workspace adopted from a run is another route to the same conversation,
/// so it must preserve the rail's selected-agent and bounded-page contract.
#[test]
fn workspace_get_carries_the_owned_runs_selected_conversation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (run_id, _, second_agent) =
        branch_with_two_conversations(&mut state, &repo, dir.path(), "feature-workspace-thread");

    let selected = state.handle(req(
        "workspace.get",
        json!({
            "workspace_id": run_id,
            "agent_id": second_agent,
            "thread_limit": 1,
        }),
    ));
    assert_eq!(selected["ok"], true, "{selected:?}");
    assert_eq!(selected["result"]["entity_id"], run_id, "{selected:?}");
    assert_eq!(selected["result"]["run_id"], run_id, "{selected:?}");
    assert_eq!(
        thread_bodies(&selected["result"]["thread"]),
        vec!["second-agent-marker".to_string()],
        "{selected:?}"
    );
    assert_eq!(
        selected["result"]["run"]["thread"], selected["result"]["thread"],
        "the top-level rail contract and nested run detail stay identical"
    );

    let unknown = state.handle(req(
        "workspace.get",
        json!({ "workspace_id": run_id, "agent_id": "agent-NOSUCHTHING" }),
    ));
    assert_eq!(unknown["ok"], false, "{unknown:?}");
    assert!(unknown["error"]
        .as_str()
        .unwrap()
        .contains("unknown agent_id"));
}

/// An external checkout keeps its workspace identity when a later run adopts
/// it. Root ownership reconnects that stable workspace route to the live run;
/// callers must use the returned run id for every conversation mutation.
#[test]
fn workspace_get_resolves_an_external_workspace_to_its_run_by_exact_root() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.project_at(0).id.clone();
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-workspace-owner");
    let root = state.runs[&run_id].worktree.path.clone();
    state.workspaces.adopt_root(
        &project_id,
        "stable-workspace-id".to_string(),
        "feature-workspace-owner".to_string(),
        root,
        "root".to_string(),
        true,
    );

    state.refresh_workspace_snapshot_observation("stable-workspace-id");
    state.publish_snapshot_projection();
    let detail = state.handle(req(
        "workspace.get",
        json!({"workspace_id": "stable-workspace-id"}),
    ));
    assert_eq!(detail["ok"], true, "{detail:?}");
    assert_eq!(detail["result"]["workspace_id"], "stable-workspace-id");
    assert_eq!(detail["result"]["entity_id"], run_id, "{detail:?}");
    assert_eq!(detail["result"]["run_id"], run_id, "{detail:?}");
}

/// The delta cursor is per conversation: a sequence held for one agent's
/// thread must be applied to THAT thread, and the totals it is checked
/// against must be that thread's too. Cursoring one agent can never drain
/// another's.
#[test]
fn the_thread_cursor_is_read_against_the_named_agents_conversation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (run_id, _, second_agent) =
        branch_with_two_conversations(&mut state, &repo, dir.path(), "feature-cursor-threads");
    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "agent_id": second_agent, "body": "and one more" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");

    let full = run_detail(
        &mut state,
        json!({ "run_id": run_id, "agent_id": second_agent }),
    );
    let items = full["result"]["thread"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "{full:?}");
    let cursor = items[0]["data"]["sequence"].as_u64().unwrap();

    let delta = run_detail(
        &mut state,
        json!({
            "run_id": run_id,
            "agent_id": second_agent,
            "thread_after_sequence": cursor
        }),
    );
    assert_eq!(
        thread_bodies(&delta["result"]["thread"]),
        vec!["and one more".to_string()],
        "{delta:?}"
    );
    assert_eq!(delta["result"]["thread"]["thread_total"], 2, "{delta:?}");

    // The same cursor against the FIRST agent's conversation reads its own
    // sequences: its one message is older, so it is already held.
    let other = run_detail(
        &mut state,
        json!({ "run_id": run_id, "thread_after_sequence": cursor }),
    );
    assert!(
        thread_bodies(&other["result"]["thread"]).is_empty(),
        "{other:?}"
    );
    assert_eq!(other["result"]["thread"]["thread_total"], 1, "{other:?}");
}

#[test]
fn per_message_read_reports_preserve_explicit_agent_isolation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (run_id, first_agent, second_agent) =
        branch_with_two_conversations(&mut state, &repo, dir.path(), "scoped-read-report");
    let first_cursor = state.read_cursor(&run_id, &first_agent);
    let reached = state
        .edit_agent_conversation(&run_id, &second_agent, |thread, _| {
            thread.post_agent("first question", None, now_rfc3339());
            let reached = thread.last_sequence();
            thread.post_agent("still unread", None, now_rfc3339());
            Ok(reached)
        })
        .unwrap();

    let read = state.handle(req(
        "entity.seen",
        json!({
            "entity_id": run_id,
            "agent_id": second_agent,
            "conversation_id": second_agent,
            "read_through_sequence": reached,
        }),
    ));
    assert_eq!(read["ok"], true, "{read:?}");
    assert_eq!(state.read_cursor(&run_id, &second_agent), reached);
    assert_eq!(state.read_cursor(&run_id, &first_agent), first_cursor);

    let refused = state.handle(req(
        "entity.seen",
        json!({ "entity_id": run_id, "agent_id": "", "read_through_sequence": u64::MAX }),
    ));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_eq!(state.read_cursor(&run_id, &second_agent), reached);
    assert_eq!(state.read_cursor(&run_id, &first_agent), first_cursor);
}

/// A task carries exactly one agent session, so naming it is a check
/// rather than a choice — but the check has to hold: an id that is not this
/// task's agent is refused instead of answering with the task's own.
#[test]
fn task_get_honors_the_agent_it_was_addressed_to() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let task_id = file_legacy_task(&mut state, "one conversation");
    let agent_id = primary_agent_id(&state, &task_id);

    let named = state.handle(req(
        "task.get",
        json!({ "task_id": task_id, "agent_id": agent_id }),
    ));
    assert_eq!(named["ok"], true, "{named:?}");
    let default_view = state.handle(req("task.get", json!({ "task_id": task_id })));
    assert_eq!(
        named["result"]["thread"]["items"], default_view["result"]["thread"]["items"],
        "the task's one agent IS the task's conversation"
    );

    let unknown = state.handle(req(
        "task.get",
        json!({ "task_id": task_id, "agent_id": "agent-NOSUCHTHING" }),
    ));
    assert_eq!(unknown["ok"], false, "{unknown:?}");
    assert!(
        unknown["error"]
            .as_str()
            .unwrap()
            .contains("unknown agent_id"),
        "{unknown:?}"
    );
}

/// Review comments land in the conversation the reviewer was reading. The
/// Changes surface sits under the rail, so the agent whose bubble is open
/// is the agent the comments are addressed to — and the turn they queue
/// goes to that agent's PTY, not to the branch's first.
#[test]
fn request_changes_lands_on_the_named_agents_conversation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "review-with-two-agents");
    let primary_agent = primary_agent_id(&state, &run_id);
    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    let second_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();

    let addressed = state.handle(req(
        "run.request_changes",
        json!({
            "run_id": run_id,
            "agent_id": second_agent,
            "messages": [{ "body": "second-agent-comment", "anchor": null }]
        }),
    ));
    assert_eq!(addressed["ok"], true, "{addressed:?}");

    // The comments are on the addressed agent's own thread, and nowhere
    // else on the branch.
    let second_thread = &state.runs[&run_id]
        .agents
        .by_id(&second_agent)
        .expect("the added agent is on the roster")
        .thread;
    assert!(
        thread_holds(second_thread, "second-agent-comment"),
        "{second_thread:?}"
    );
    assert!(!thread_holds(
        &state.runs[&run_id]
            .agents
            .by_id(&primary_agent)
            .unwrap()
            .thread,
        "second-agent-comment"
    ));

    let queued = state
        .delivery_queue
        .queued_last()
        .expect("a change request is a turn");
    assert_eq!(queued.agent_id, second_agent);
    assert_ne!(queued.agent_id, primary_agent);
    let delivered =
        state.cold_prompt_with_catch_up(&queued.owner, &queued.agent_id, &queued.said().cold);
    assert!(
        delivered.contains("second-agent-comment"),
        "a cold spawn catches up on ITS conversation: {delivered}"
    );

    // Named nothing, the comments land on the branch's first agent.
    let defaulted = state.handle(req(
        "run.request_changes",
        json!({
            "run_id": run_id,
            "messages": [{ "body": "first-agent-comment", "anchor": null }]
        }),
    ));
    assert_eq!(defaulted["ok"], true, "{defaulted:?}");
    assert!(
        thread_holds(
            &state.runs[&run_id].agents.primary().unwrap().thread,
            "first-agent-comment"
        ),
        "{:?}",
        primary_thread(&state.runs[&run_id].agents).items
    );
    assert_eq!(
        state.delivery_queue.queued_last().unwrap().agent_id,
        primary_agent
    );

    let unknown = state.handle(req(
        "run.request_changes",
        json!({
            "run_id": run_id,
            "agent_id": "agent-NOSUCHTHING",
            "messages": [{ "body": "nowhere", "anchor": null }]
        }),
    ));
    assert_eq!(unknown["ok"], false, "{unknown:?}");
    assert!(
        unknown["error"]
            .as_str()
            .unwrap()
            .contains("unknown agent_id"),
        "{unknown:?}"
    );
}

/// The read-your-messages nudge a change request queues names the reporting
/// tool as the addressed agent's harness does, not as the branch's first
/// agent's: a Pi agent beside a non-Pi one hears the bare name.
#[test]
fn request_changes_names_the_reporting_tool_for_the_addressed_agents_harness() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "review-a-pi-agent");
    assert_ne!(
        state.runs[&run_id].model_choice.provider,
        AgentProvider::Pi,
        "the branch's first agent names its tools the other way"
    );
    let added = state.handle(req(
        "agent.add",
        json!({ "entity_id": run_id, "provider": "pi" }),
    ));
    assert_eq!(added["ok"], true, "{added:?}");
    let pi_agent = added["result"]["agent"]["id"].as_str().unwrap().to_string();

    let requested = state.handle(req(
        "run.request_changes",
        json!({
            "run_id": run_id,
            "agent_id": pi_agent,
            "messages": [{ "body": "tidy the names", "anchor": null }]
        }),
    ));
    assert_eq!(requested["ok"], true, "{requested:?}");

    let queued = state.delivery_queue.queued_last().unwrap();
    assert_eq!(queued.agent_id, pi_agent);
    let warm = &queued.said().warm;
    assert!(warm.contains("`post_thread_message`"), "{warm}");
    assert!(!warm.contains("mcp__build__"), "{warm}");
}

#[tokio::test]
async fn conversation_reset_kills_and_reaps_live_process_and_ignores_its_late_end() {
    let (dir, repo) = init_repo();
    let (state, handler) = shared_state_and_handler(&repo, dir.path());
    let owner = "run-reset-live";
    let root = insert_run_without_agent(&state, &repo, dir.path().join("side"), owner);
    let id = primary_agent_id(&state.lock().unwrap(), owner);
    let sibling = call(&handler, "agent.add", json!({ "entity_id": owner }))["result"]["agent"]
        ["id"]
        .as_str()
        .unwrap()
        .to_string();
    for agent in [&id, &sibling] {
        let reply = call(
            &handler,
            "agent.start",
            json!({ "id": owner, "agent_id": agent }),
        );
        assert_eq!(reply["ok"], true, "{reply:?}");
    }
    wait_for_deliveries(&state).await;
    let key = TabKey::agent(&root, &id);
    let (pid, session, screen, instance, params) = {
        let locked = state.lock().unwrap();
        let tab = locked.session_registry.test_tab(&key).unwrap();
        let agent = locked.entity_agents(owner).unwrap().by_id(&id).unwrap();
        (
            agent_pid(tab).unwrap(),
            Arc::clone(&tab.session),
            screen_of(tab).clone(),
            tab.session_instance.clone().unwrap(),
            json!({
                "project_id": locked.projects.project_id_of(owner).unwrap(),
                "entity_id": owner, "agent_id": id, "conversation_id": agent.conversation_id(), "expected_thread_id": agent.thread.id,
            }),
        )
    };
    let reply = call(&handler, "conversation.reset", params);
    assert_eq!(reply["ok"], true, "{reply:?}");
    assert!(process_reaped(pid));
    end_of_session(&state, &key, &session, Some(&instance), &screen);
    let mut locked = state.lock().unwrap();
    assert!(!locked.session_registry.contains(&key));
    assert!(locked
        .session_registry
        .contains(&TabKey::agent(&root, &sibling)));
    assert!(locked.session_registry.test_token(&id).is_none());
    assert!(locked.session_registry.test_token(&sibling).is_some());
    locked.record_agent_session_end(owner, &id, &instance);
    assert!(locked
        .agent_conversation(owner, Some(&id))
        .unwrap()
        .items
        .is_empty());
    assert_eq!(
        locked
            .entity_agents(owner)
            .unwrap()
            .by_id(&id)
            .unwrap()
            .resume_session_id,
        None
    );
}
