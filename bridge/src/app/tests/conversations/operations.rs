use super::*;
use crate::app::conversations::operation_ledger::PendingOperationAcceptance;

#[test]
fn thread_reply_preserves_the_quote_in_pages_and_agent_delivery() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "quoted-chat-reply");
    let agent = primary_agent_id(&state, &owner);
    let (target, sequence) = state
        .edit_agent_conversation(&owner, &agent, |thread, _| {
            let target = thread.post_agent("Which\nparser?", None, "2026-12-11T23:30:00Z");
            let sequence = thread.last_message_sequence();
            for _ in 0..250 {
                thread.post_agent("later context", None, "2026-12-11T23:31:00Z");
            }
            Ok((target, sequence))
        })
        .unwrap();
    drop(state);
    let mut state = qa_state(&repo, dir.path());
    assert!(
        state
            .agent_conversation(&owner, Some(&agent))
            .unwrap()
            .resident_from_sequence()
            > sequence
    );
    let params = json!({
        "entity_id": owner, "agent_id": agent, "operation_id": "quoted-reply",
        "body": "The JSON parser", "reply_to": target,
    });
    let posted = state.handle(req("thread.post", params.clone()));
    assert_eq!(posted["ok"], true, "{posted}");
    let quote = json!({
        "message_id": target, "sequence": sequence, "author": "Agent", "excerpt": "Which parser?",
    });
    let said = queued_operation_turn(&state, "quoted-reply").said();
    assert!(said.warm.starts_with("The JSON parser\n"), "{}", said.warm);
    assert!(said.warm.contains("quoted history"), "{}", said.warm);
    assert!(said.warm.contains("Which parser?"), "{}", said.warm);
    let mut changed = params.clone();
    changed["reply_to"] = json!("another-message");
    let conflicting = state.handle(req("thread.post", changed));
    assert_eq!(conflicting["ok"], false, "{conflicting}");
    assert_eq!(
        conflicting["error"],
        "thread.post: operation_id already used with different request"
    );

    drop(state);
    let mut reloaded = qa_state(&repo, dir.path());
    let page = reloaded.handle(req(
        "thread.page",
        json!({
            "entity_id": owner, "agent_id": agent, "limit": 1,
        }),
    ));
    let reply = &page["result"]["items"][0]["data"];
    assert_eq!(reply["body"], "The JSON parser", "{page}");
    assert_eq!(reply["reply_to"], quote, "{page}");
    let replay = reloaded.handle(req("thread.post", params));
    assert_eq!(replay["ok"], true, "{replay}");
    assert_eq!(
        replay["result"]["posted_sequence"],
        posted["result"]["posted_sequence"]
    );
}

#[test]
fn thread_reply_refuses_a_target_in_another_conversation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "foreign-chat-reply");
    let primary = primary_agent_id(&state, &owner);
    let target = state
        .edit_agent_conversation(&owner, &primary, |thread, _| {
            for _ in 0..5 {
                thread.post_agent("earlier message", None, "2026-12-11T23:20:00Z");
            }
            Ok(thread.post_agent("This belongs here", None, "2026-12-11T23:30:00Z"))
        })
        .unwrap();
    let added = state.handle(req("agent.add", json!({ "entity_id": owner })));
    assert_eq!(added["ok"], true, "{added}");
    let other = added["result"]["agent"]["id"].as_str().unwrap();
    let response = state.handle(req(
        "thread.post",
        json!({
            "entity_id": owner, "agent_id": other, "operation_id": "foreign-reply",
            "body": "Do not append this", "reply_to": target,
        }),
    ));
    assert_eq!(response["error_code"], "not_found", "{response}");
    assert!(state.operation_receipt("foreign-reply").unwrap().is_none());
}

#[test]
fn completion_message_correlation_survives_the_control_socket_round_trip() {
    let report = crate::mcp::DoneReport {
        message_id: Some("message-42".to_string()),
        ..crate::mcp::DoneReport::new(crate::mcp::DoneStatus::Completed, "Shipped it")
    };
    let wire = serde_json::to_vec(&report).unwrap();
    let decoded: crate::mcp::DoneReport = serde_json::from_slice(&wire).unwrap();
    assert_eq!(decoded.message_id.as_deref(), Some("message-42"));
}

#[test]
fn first_operation_for_a_user_added_agent_carries_the_cold_start_protocol() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task_id, run_id) = planned_run_in_review(&mut state, "new agent operation");
    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    assert_eq!(added["ok"], true, "{added:?}");
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap();

    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "operation_id": "operation-first",
            "body": "inspect this"
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");

    let queued = state
        .delivery_queue
        .queued_last()
        .expect("operation queued");
    assert_eq!(queued.agent_id, agent_id);
    let said = queued.said();
    assert!(said.cold.contains("`set_topic`"), "{}", said.cold);
    assert!(
        said.cold.contains("reviewer operation `operation-first`"),
        "{}",
        said.cold
    );
    assert!(!said.cold.contains("process every unread Task message"));
    assert!(!said.warm.contains("Build conversation protocol:"));
}

#[test]
fn thread_post_persists_and_delivers_each_messages_viewing_context() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task_id, run_id) = planned_run_in_review(&mut state, "context delivery");
    let context = json!({
        "version": 1,
        "items": [{ "kind": "selection", "path": "src/lib.rs", "text": "chosen", "line_start": 2, "line_end": 2, "side": "new" }]
    });

    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "messages": [
                { "body": "first", "viewing_context": context },
                { "body": "second", "viewing_context": context }
            ]
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");

    let unread = read_unread(&mut state, &run_id);
    let delivered = unread["messages"].as_array().unwrap();
    let contextual: Vec<_> = delivered
        .iter()
        .filter(|message| message["body"] == "first" || message["body"] == "second")
        .collect();
    assert_eq!(contextual.len(), 2);
    assert!(contextual
        .iter()
        .all(|message| message["viewing_context"] == context));
}

#[test]
fn thread_post_refuses_invalid_viewing_context_before_appending() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task_id, run_id) = planned_run_in_review(&mut state, "context validation");
    let before = primary_thread(&state.runs[&run_id].agents).items.len();
    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "body": "do not append",
            "viewing_context": { "version": 1, "items": [{ "kind": "file", "path": "../outside" }] }
        }),
    ));
    assert_eq!(posted["ok"], false, "{posted:?}");
    assert_eq!(
        primary_thread(&state.runs[&run_id].agents).items.len(),
        before
    );
}

// ---- thread.post: the non-dispatching conversation write ---------------

/// An ask that offers these answers.
fn suggested(labels: &[(&str, Option<&str>)]) -> Option<crate::alert::AlertDraft> {
    Some(crate::alert::AlertDraft {
        options: labels
            .iter()
            .map(|(label, message)| crate::thread::MessageOptionDraft {
                label: (*label).to_string(),
                message: message.map(str::to_string),
            })
            .collect(),
        ..crate::alert::AlertDraft::ask()
    })
}

/// The whole of a suggested action: the agent offers it, the reviewer
/// presses it, and what comes back to the agent is an ordinary unread
/// message carrying the option's own words.
#[test]
fn pressing_a_suggested_action_answers_the_agent_and_marks_the_offer() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "the tests are red");
    let offer = state
        .on_mcp_action(
            &run_id,
            BridgeAction::PostThreadMessage {
                attachments: Vec::new(),
                body: "Two ways out. Which?".into(),
                still_working: false,
                waiting: false,
                blocked: false,
                alert: suggested(&[
                    (
                        "Revert it",
                        Some("Revert the commit that turned the tests red."),
                    ),
                    ("Fix forward", None),
                ]),
            },
        )
        .unwrap();
    let offer_id = offer["message_id"].as_str().unwrap().to_string();

    let pressed = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "option_reply": { "message_id": offer_id, "option_ids": ["option-1"] },
            "viewing_context": { "version": 1, "items": [{ "kind": "file", "path": "src/lib.rs" }] },
        }),
    ));
    assert_eq!(pressed["ok"], true, "{pressed:?}");

    // The choice is on the offer, which is the only place the chat shows it.
    let items = primary_thread(&state.runs[&run_id].agents).items.clone();
    let crate::thread::ThreadItem::Message(offered) = items
        .iter()
        .find(|item| matches!(item, crate::thread::ThreadItem::Message(message) if message.id == offer_id))
        .unwrap()
    else {
        panic!("the offer is a message");
    };
    assert_eq!(offered.selected_options, vec!["option-1".to_string()]);

    // And the agent hears the option's longer text, as a message like any
    // other — the reason to write one is that this is what survives into a
    // session that no longer remembers the offer.
    let read = read_unread(&mut state, &run_id);
    let unread = read["messages"].as_array().unwrap();
    let last = unread.last().unwrap();
    assert_eq!(last["body"], "Revert the commit that turned the tests red.");
    assert_eq!(last["role"], "user");
    assert_eq!(last["answers_options_of"], offer_id.as_str());
    assert_eq!(last["viewing_context"]["items"][0]["path"], "src/lib.rs");
}

/// The race the disabled chips cannot cover: something is said between the
/// render and the press. The answer is refused rather than sent stale, and
/// the conversation is left exactly as it stood.
#[test]
fn a_choice_made_after_the_conversation_moved_on_is_refused() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "the tests are red");
    let offer = state
        .on_mcp_action(
            &run_id,
            BridgeAction::PostThreadMessage {
                attachments: Vec::new(),
                body: "Two ways out. Which?".into(),
                still_working: false,
                waiting: false,
                blocked: false,
                alert: suggested(&[("Revert it", None), ("Fix forward", None)]),
            },
        )
        .unwrap();
    let offer_id = offer["message_id"].as_str().unwrap().to_string();
    let choice = json!({
        "entity_id": run_id,
        "option_reply": { "message_id": offer_id, "option_ids": ["option-2"] },
    });
    assert_eq!(state.handle(req("thread.post", choice.clone()))["ok"], true);

    let again = state.handle(req("thread.post", choice));
    assert_eq!(again["ok"], false, "{again:?}");
    let thread = primary_thread(&state.runs[&run_id].agents);
    assert_eq!(
        thread
            .items
            .iter()
            .filter(|item| matches!(
                item,
                crate::thread::ThreadItem::Message(message)
                    if message.answers_options_of.is_some()
            ))
            .count(),
        1
    );
}

#[test]
fn an_option_the_agent_never_offered_cannot_be_answered_with() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task_id, run_id) = planned_run_in_review(&mut state, "the tests are red");
    let offer = state
        .on_mcp_action(
            &run_id,
            BridgeAction::PostThreadMessage {
                attachments: Vec::new(),
                body: "Which?".into(),
                still_working: false,
                waiting: false,
                blocked: false,
                alert: suggested(&[("Revert it", None)]),
            },
        )
        .unwrap();

    let pressed = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "option_reply": {
                "message_id": offer["message_id"].as_str().unwrap(),
                "option_ids": ["option-9"],
            },
        }),
    ));
    assert_eq!(pressed["ok"], false, "{pressed:?}");
    // Refused before the entity was checked out of its map, so the run is
    // still there to talk to.
    assert!(state.runs.contains_key(&run_id));
}

/// Talking to the agent you are looking at must reach it, whatever the run
/// happens to be parked as.
///
/// The nudge used to fire only while a run was `Building`, from the era when
/// the agent EXISTED only while building — every other state meant no
/// process to talk to. A worktree's agent now outlives every phase and sits
/// right there in the Agent tab at the review gate, so gating on run state
/// meant typing into a live conversation and having it silently not arrive.
#[tokio::test]
async fn thread_post_reaches_the_live_agent_at_a_review_gate() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = "run-at-the-gate".to_string();
    let key = insert_run_with_agent_tab(
        &mut state,
        &repo,
        &dir.path().join("side"),
        &run_id,
        RunState::Review,
        warm_tui_spec(),
    );
    let pid_before =
        agent_pid(state.session_registry.test_tab(&key).unwrap()).expect("a live agent");
    let mut output = agent_terminal(state.session_registry.test_tab(&key).unwrap()).subscribe();
    let state = state.shared();
    let handler = AppState::handler(Arc::clone(&state));

    let posted = call(
        &handler,
        "thread.post",
        json!({ "entity_id": run_id, "body": "why did you drop the index?" }),
    );
    assert_eq!(posted["ok"], true, "{posted:?}");
    assert_eq!(
        posted["result"]["state"], "review",
        "the gate does not move"
    );
    assert_eq!(
        agent_pid(
            state
                .lock()
                .unwrap()
                .session_registry
                .test_tab(&key)
                .unwrap()
        ),
        Some(pid_before),
        "a post talks to the agent, it never replaces it"
    );

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut echoed = String::new();
    while std::time::Instant::now() < deadline && !echoed.contains("why did you drop the index?") {
        match output.try_recv() {
            Ok(chunk) => echoed.push_str(&String::from_utf8_lossy(&chunk)),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(_) => break,
        }
    }
    assert!(
        echoed.contains("why did you drop the index?") && !echoed.contains("read_unread_messages"),
        "the agent at the gate must hear the message: {echoed:?}"
    );
}

/// The review surface's whole point: a message lands in the run's thread
/// as unread WITHOUT respawning the agent or moving the run's state, and
/// the agent's catch-up tool then drains it.
#[test]
fn thread_post_in_review_posts_unread_and_moves_no_state() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "post-only path");

    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "body": "just a review note" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    // The same Full-thread view shape the dispatching verbs return, so the
    // caller can render optimistically.
    assert_eq!(posted["result"]["state"], "review", "{posted:?}");
    let items = posted["result"]["thread"]["items"].as_array().unwrap();
    let message = items
        .iter()
        .find(|item| item["data"]["body"] == "just a review note")
        .unwrap_or_else(|| panic!("posted message missing: {posted:?}"));
    assert_eq!(message["data"]["role"], "user", "{message:?}");
    assert!(
        message["data"].get("seen_at").is_none(),
        "the post must land unread: {message:?}"
    );

    let active = state.runs.get(&run_id).unwrap();
    assert_eq!(active.run.state, RunState::Review, "no state transition");
    assert!(
        state.session_registry.test_counts().tabs == 0,
        "a post starts no agent"
    );

    let unread = read_unread(&mut state, &run_id);
    assert_eq!(unread["messages"][0]["body"], "just a review note");
}

#[tokio::test]
async fn thread_post_addressed_to_run_nudges_its_live_agent() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "run-addressed post");
    let root = AppState::canonical_root(&state.runs[&run_id].worktree.path);
    let (mut tab, _rx) = Tab::spawn_agent(
        run_id.clone(),
        crate::agent::derived_agent_id(&run_id),
        test_agent_session_request(
            AgentProvider::default(),
            warm_tui_spec(),
            root.clone(),
            terminal_size(120, 40),
        ),
    )
    .expect("implementation agent tab spawns");
    let mut output = agent_terminal(&tab).subscribe();
    let agent_id = crate::agent::derived_agent_id(&run_id);
    let choice = state.runs[&run_id]
        .agents
        .by_id(&agent_id)
        .unwrap()
        .choice
        .clone();
    tab.session_instance =
        state.record_agent_session_start(&run_id, &agent_id, &root, &choice, "build");
    state
        .session_registry
        .test_insert_tab(derived_agent_key(&root, &run_id), tab);
    // `planned_run_in_review` stages lifecycle turns for the real spawn.
    // This test installs that live session by hand, so those cold turns
    // have already happened and only the post's nudge remains deliverable.
    state.delivery_queue.clear_queued();
    let state = state.shared();
    let handler = AppState::handler(Arc::clone(&state));

    let posted = call(
        &handler,
        "thread.post",
        json!({ "entity_id": run_id, "body": "read this in the implementation" }),
    );
    assert_eq!(posted["ok"], true, "{posted:?}");

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut echoed = String::new();
    while std::time::Instant::now() < deadline
        && !echoed.contains("read this in the implementation")
    {
        match output.try_recv() {
            Ok(chunk) => echoed.push_str(&String::from_utf8_lossy(&chunk)),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(_) => break,
        }
    }
    assert!(
        echoed.contains("read this in the implementation")
            && !echoed.contains("read_unread_messages"),
        "the active implementation agent must be nudged: {echoed:?}"
    );
    let unread = read_unread(&mut state.lock().unwrap(), &run_id);
    assert!(unread["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["body"] == "read this in the implementation"));
}

/// Legacy plan conversations remain readable, but posting cannot revive their
/// planning agents after the Task surface is retired.
#[test]
fn thread_post_refuses_a_retired_plan_without_changing_its_state() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    for parked in [
        PlanState::Blocked,
        PlanState::Failed,
        PlanState::IdleUnreported,
    ] {
        let plan_id = file_legacy_task(&mut state, "park me");
        state.plans.get_mut(&plan_id).unwrap().plan.state = parked;

        let posted = state.handle(req(
            "thread.post",
            json!({ "entity_id": plan_id, "body": "here is your answer" }),
        ));
        assert_eq!(posted["ok"], false, "{parked:?}: {posted:?}");
        assert_eq!(posted["error"], crate::app::tasks::TASKS_RETIRED_ERROR);
        let active = state.plans.get(&plan_id).unwrap();
        assert_eq!(active.plan.state, parked, "{parked:?}");
    }
}

/// Same rule on the run side: a post addressed to a parked run resumes
/// building — the message is the reply the Blocked/Failed/Idle arms wait
/// for.
#[test]
fn thread_post_to_a_parked_run_is_the_reply_that_resumes_building() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    for parked in [
        RunState::Blocked,
        RunState::Failed,
        RunState::IdleUnreported,
    ] {
        let (_, run_id) = planned_run_in_review(&mut state, "park the run");
        state.runs.get_mut(&run_id).unwrap().run.state = parked;

        let posted = state.handle(req(
            "thread.post",
            json!({ "entity_id": run_id, "body": "here is your answer" }),
        ));
        assert_eq!(posted["ok"], true, "{parked:?}: {posted:?}");
        assert_eq!(
            posted["result"]["state"], "building",
            "{parked:?}: the reply resumes building: {posted:?}"
        );
        let active = state.runs.get(&run_id).unwrap();
        assert_eq!(active.run.state, RunState::Building, "{parked:?}");
    }
}

/// The Task owns the conversation, but the reply must still unblock the
/// live implementation it wakes: posting to the Task while its run is
/// parked resumes that run.
#[test]
fn thread_post_addressed_to_run_unblocks_it() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "run-addressed unblock");
    state.runs.get_mut(&run_id).unwrap().run.state = RunState::Blocked;

    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "body": "here is your answer" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let active = state.runs.get(&run_id).unwrap();
    assert_eq!(
        active.run.state,
        RunState::Building,
        "the reply resumes the implementation it nudged"
    );
}

#[test]
fn run_post_and_mcp_read_the_same_conversation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "one run thread");
    let run_state = state.runs[&run_id].run.state;
    let execution_agent_id = state.runs[&run_id].agents.primary().unwrap().id.clone();
    state
        .runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .primary_mut()
        .unwrap()
        .choose(ModelChoice {
            provider: AgentProvider::Codex,
            model: Some("gpt-5.6-sol".into()),
            effort: Some("high".into()),
        });
    assert_eq!(
        state.runs[&run_id].agents.primary().unwrap().id,
        execution_agent_id
    );

    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "body": "shared implementation note" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    assert_eq!(state.runs[&run_id].run.state, run_state);
    assert!(primary_thread(&state.runs[&run_id].agents)
        .items
        .iter()
        .any(|item| matches!(item, crate::thread::ThreadItem::Message(message) if message.body == "shared implementation note")));

    let run_view = run_detail(&mut state, json!({ "run_id": run_id }));
    assert!(run_view["result"]["thread"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["data"]["body"] == "shared implementation note"));
    let run_conversation = primary_thread(&state.runs[&run_id].agents).id.clone();
    let unread = read_unread(&mut state, &run_id);
    assert_eq!(unread["thread_id"], run_conversation);
    assert!(unread["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["body"] == "shared implementation note"));
}

#[test]
fn explicit_task_post_is_refused_without_reaching_the_run() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (task_id, run_id) = planned_run_in_review(&mut state, "explicit task address");
    let task_agent = state.plans[&task_id].agents.sole().id.clone();
    let execution_agent = state.runs[&run_id].agents.primary().unwrap().id.clone();
    state.delivery_queue.clear_queued();

    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": task_id,
            "agent_id": task_agent,
            "conversation_id": task_agent,
            "body": "answer the task agent itself",
        }),
    ));

    assert_eq!(posted["ok"], false, "{posted:?}");
    assert!(
        state.delivery_queue.queued_is_empty(),
        "the Task workspace was handed off, so its explicitly addressed agent has no PTY; \
         the post must not silently reach implementation agent {execution_agent}"
    );
    assert!(state
        .agent_conversation(&task_id, Some(&task_agent))
        .unwrap()
        .items
        .iter()
        .all(|item| !matches!(
            item,
            crate::thread::ThreadItem::Message(message)
                if message.body == "answer the task agent itself"
        )));
}

fn queued_operation_turn<'a>(state: &'a AppState, operation_id: &str) -> &'a PendingAgentTurn {
    state
        .delivery_queue
        .queued()
        .find(|turn| turn.operation_id.as_deref() == Some(operation_id))
        .expect("the accepted operation queued its immutable turn")
}

fn assert_operation_payload_snapshots(state: &AppState) {
    let first_receipt = state.operation_receipt("operation-first").unwrap().unwrap();
    let second_receipt = state
        .operation_receipt("operation-second")
        .unwrap()
        .unwrap();
    let first_payload = first_receipt.delivery.unwrap().payload.unwrap();
    let second_payload = second_receipt.delivery.unwrap().payload.unwrap();
    assert_eq!(first_payload.messages.len(), 1);
    assert_eq!(
        first_payload.messages[0].body,
        "only model A may consume this"
    );
    assert_eq!(second_payload.messages.len(), 1);
    assert_eq!(
        second_payload.messages[0].body,
        "only model B may consume this"
    );
    assert!(
        !second_payload
            .prior_context
            .contains("only model A may consume this"),
        "a later operation cannot inherit another unresolved operation as context"
    );
}

#[test]
fn operation_reads_are_bounded_to_the_exact_agent_and_payload() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "bounded-operation-read");
    let agent_id = primary_agent_id(&state, &run_id);
    state
        .runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .primary_mut()
        .unwrap()
        .choice
        .model = Some("claude-sonnet-5".into());

    let first_post = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "conversation_id": agent_id,
            "operation_id": "operation-first",
            "body": "only model A may consume this",
            "choice_revision": 0,
        }),
    ));
    assert_eq!(first_post["ok"], true, "{first_post:?}");
    let chose_second_model = state.handle(req(
        "agent.choose",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "conversation_id": agent_id,
            "model": "claude-opus-5",
            "expected_choice_revision": 0,
        }),
    ));
    assert_eq!(chose_second_model["ok"], true, "{chose_second_model:?}");
    let second_post = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "conversation_id": agent_id,
            "operation_id": "operation-second",
            "body": "only model B may consume this",
            "choice_revision": 1,
        }),
    ));
    assert_eq!(second_post["ok"], true, "{second_post:?}");
    assert!(first_post["result"]["message_start_sequence"].is_number());
    assert!(second_post["result"]["message_start_sequence"].is_number());
    let first_turn = queued_operation_turn(&state, "operation-first");
    let second_turn = queued_operation_turn(&state, "operation-second");
    assert_eq!(first_turn.agent_id, agent_id);
    assert_eq!(first_turn.choice_revision, 0);
    assert_eq!(
        first_turn.model_choice.model.as_deref(),
        Some("claude-sonnet-5")
    );
    assert_eq!(second_turn.agent_id, agent_id);
    assert_eq!(second_turn.choice_revision, 1);
    assert_eq!(
        second_turn.model_choice.model.as_deref(),
        Some("claude-opus-5")
    );
    assert_operation_payload_snapshots(&state);
}

#[test]
fn operation_payload_preserves_batches_attachments_and_normalized_options() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "rich-operation-payload");
    let agent_id = primary_agent_id(&state, &run_id);
    let attached = state.handle(req(
        "thread.attach",
        json!({
            "entity_id": run_id,
            "filename": "review.png",
            "content_b64": b64encode(ONE_PIXEL_PNG),
        }),
    ));
    assert_eq!(attached["ok"], true, "{attached:?}");

    let batched = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "conversation_id": agent_id,
            "operation_id": "operation-batch",
            "messages": [
                { "body": "first accepted message", "anchor": null },
                { "body": "second accepted message", "anchor": null },
            ],
            "attachments": [attached["result"].clone()],
        }),
    ));
    assert_eq!(batched["ok"], true, "{batched:?}");
    let batch_receipt = state.operation_receipt("operation-batch").unwrap().unwrap();
    let batch = batch_receipt.delivery.unwrap().payload.unwrap().messages;
    assert_eq!(batch.len(), 2);
    assert_eq!(batch[0].body, "first accepted message");
    assert_eq!(batch[1].body, "second accepted message");
    assert!(batch[0].sequence < batch[1].sequence);
    assert!(batch[0].attachments.is_empty());
    assert_eq!(batch[1].attachments.len(), 1);
    assert_eq!(batch[1].attachments[0].name, "review.png");

    let offered = state
        .on_agent_mcp_action(
            &run_id,
            &agent_id,
            BridgeAction::PostThreadMessage {
                attachments: Vec::new(),
                body: "Choose a repair".into(),
                still_working: false,
                waiting: false,
                blocked: false,
                alert: suggested(&[(
                    "Fix forward",
                    Some("Apply the forward repair and retain the migration."),
                )]),
            },
        )
        .unwrap();
    let offer_id = offered["message_id"].as_str().unwrap().to_string();
    let answered = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "conversation_id": agent_id,
            "operation_id": "operation-option",
            "option_reply": {
                "message_id": offer_id,
                "option_ids": ["option-1"],
            },
        }),
    ));
    assert_eq!(answered["ok"], true, "{answered:?}");
    let option_receipt = state
        .operation_receipt("operation-option")
        .unwrap()
        .unwrap();
    let option = option_receipt.delivery.unwrap().payload.unwrap().messages;
    assert_eq!(option.len(), 1);
    assert_eq!(
        option[0].body,
        "Apply the forward repair and retain the migration."
    );
    assert_eq!(
        option[0].answers_options_of.as_deref(),
        Some(offer_id.as_str())
    );
}

#[test]
fn failed_operation_acceptance_rolls_back_history_and_can_retry_once() {
    let (dir, repo) = init_repo();
    let run_id;
    let agent_id;
    let request;
    {
        let mut state = qa_state(&repo, dir.path());
        run_id = adopted_run(&mut state, &repo, dir.path(), "operation-write-failure");
        agent_id = primary_agent_id(&state, &run_id);
        request = json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "conversation_id": agent_id,
            "operation_id": "retry-after-write-failure",
            "body": "append me exactly once",
        });
        let before = state
            .agent_conversation(&run_id, Some(&agent_id))
            .unwrap()
            .clone();
        state.store.as_ref().unwrap().fail_next_write();

        let refused = state.handle(req("thread.post", request.clone()));

        assert_eq!(refused["ok"], false, "{refused:?}");
        assert_eq!(
            state.agent_conversation(&run_id, Some(&agent_id)).unwrap(),
            &before,
            "failed acceptance cannot remain visible in memory"
        );
        assert!(state
            .operation_receipt("retry-after-write-failure")
            .unwrap()
            .is_none());

        let unrelated = state.handle(req(
            "agent.choose",
            json!({
                "entity_id": run_id,
                "agent_id": agent_id,
                "model": "claude-opus-5",
            }),
        ));
        assert_eq!(unrelated["ok"], true, "{unrelated:?}");
    }

    let mut reloaded = qa_state(&repo, dir.path());
    assert!(!reloaded
        .agent_conversation(&run_id, Some(&agent_id))
        .unwrap()
        .items
        .iter()
        .any(|item| matches!(
            item,
            crate::thread::ThreadItem::Message(message)
                if message.body == "append me exactly once"
        )));
    assert!(reloaded
        .operation_receipt("retry-after-write-failure")
        .unwrap()
        .is_none());

    let accepted = reloaded.handle(req("thread.post", request));
    assert_eq!(accepted["ok"], true, "{accepted:?}");
    assert_eq!(accepted["result"]["operation_status"], "queued");
    assert_eq!(
        reloaded
            .agent_conversation(&run_id, Some(&agent_id))
            .unwrap()
            .items
            .iter()
            .filter(|item| matches!(
                item,
                crate::thread::ThreadItem::Message(message)
                    if message.body == "append me exactly once"
            ))
            .count(),
        1
    );
}

/// A mid-build post must leave the worktree's agent running (same process,
/// same tab) and nudge it in place through its PTY — the PTY echoes written
/// input back to its reader, so the nudge is observable on the tab's output
/// stream.
#[test]
fn thread_post_in_building_nudges_the_live_session_without_ending_it() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = "run-nudge".to_string();
    let key = insert_run_with_agent_tab(
        &mut state,
        &repo,
        &dir.path().join("side"),
        &run_id,
        RunState::Building,
        warm_tui_spec(),
    );
    let pid_before =
        agent_pid(state.session_registry.test_tab(&key).unwrap()).expect("a live agent");
    let mut output = agent_terminal(state.session_registry.test_tab(&key).unwrap()).subscribe();
    let state = state.shared();
    let handler = AppState::handler(Arc::clone(&state));

    let posted = call(
        &handler,
        "thread.post",
        json!({ "entity_id": run_id, "body": "while you build" }),
    );
    assert_eq!(posted["ok"], true, "{posted:?}");

    let held = state.lock().unwrap();
    let active = held.runs.get(&run_id).unwrap();
    assert_eq!(active.run.state, RunState::Building, "no state transition");
    assert_eq!(
        agent_pid(held.session_registry.test_tab(&key).unwrap()),
        Some(pid_before),
        "the worktree's agent must not be respawned"
    );
    assert!(
        held.session_registry
            .test_tab(&key)
            .unwrap()
            .session_is_live(),
        "the worktree's agent must not be ended"
    );
    drop(held);

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut echoed = String::new();
    while std::time::Instant::now() < deadline && !echoed.contains("while you build") {
        match output.try_recv() {
            Ok(chunk) => echoed.push_str(&String::from_utf8_lossy(&chunk)),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(_) => break,
        }
    }
    assert!(
        echoed.contains("while you build") && !echoed.contains("read_unread_messages"),
        "the live PTY must hear the nudge: {echoed:?}"
    );
}

/// The only test that can prove prompt delivery actually works.
///
/// Everything else in this suite runs against a scripted harness, which by
/// construction cannot tell a delivered prompt from one eaten by a startup
/// dialog or shredded into per-line turns — that blind spot is exactly how
/// three rounds of green suites hid a dispatch that delivered nothing. This
/// spawns the REAL `claude` binary through the REAL adapter, in a fresh
/// worktree-like directory (so the workspace-trust dialog is armed), with a
/// deliberately MULTI-LINE prompt (so bracketed-paste framing is exercised),
/// and asserts the agent acted on the whole prompt.
///
/// Ignored by default: it needs `claude` installed, authenticated, and a
/// network round trip, none of which belong in `cargo test`. Run it by hand
/// after touching anything in the spawn path:
///
/// ```text
/// cargo test --lib real_claude -- --ignored --nocapture
/// BUILD_E2E_TIMING=1     # timestamp every chunk, flag paste-mode/alt-screen
/// BUILD_E2E_TRANSCRIPT=/tmp/e2e.txt   # dump the full raw stream
/// BUILD_E2E_WAIT=45      # shorten the wait while iterating
/// ```
///
/// STATUS: currently FAILS against claude 2.1.219, and that failure is real
/// — warm-TUI dispatch does not deliver. What it has already established:
///   - Workspace trust is fixed. The dialog no longer appears in a brand-new
///     directory, so `pre_trust_worktree_for_claude` works.
///   - Readiness and settle are necessary but not sufficient. With
///     REAL_TUI_SETTLE the write now lands ~750ms after the final startup
///     paint (measured: last paint 2716ms, write 3466ms) instead of into the
///     alternate-screen clear.
///   - The prompt text never appears on screen at all, and the TUI emits
///     ZERO output for the following two minutes. A composer receiving
///     keystrokes would redraw, so the remaining fault is below paste
///     framing and below the submit key — the bytes are not reaching
///     claude's input reader. Cause not yet identified.
///
/// Do not treat the warm-TUI path as working until this passes.
///
/// Shortened via BUILD_E2E_WAIT while iterating on the spawn path.
fn e2e_wait() -> Duration {
    Duration::from_secs(
        std::env::var("BUILD_E2E_WAIT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(180),
    )
}

#[test]
#[ignore = "spawns the real claude binary; needs auth + network"]
fn real_claude_session_receives_the_whole_multiline_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("fresh-worktree");
    std::fs::create_dir_all(&workspace).unwrap();
    // The adapter passes --mcp-config .build/mcp.json,
    // so the file must exist or claude exits before reading a byte of the
    // prompt. Real dispatch scaffolds this (Orchestrator::scaffold_build_dir);
    // mirror the shape here. The server is never called — this test asserts
    // prompt DELIVERY, not the done round trip.
    let build_dir = workspace.join(".build");
    std::fs::create_dir_all(&build_dir).unwrap();
    std::fs::write(
        build_dir.join("mcp.json"),
        serde_json::to_vec_pretty(&json!({ "mcpServers": {} })).unwrap(),
    )
    .unwrap();

    // The marker is split across prompt LINES on purpose: only a prompt that
    // arrived as one turn can reassemble it. A prompt submitted line-by-line
    // leaves the agent acting on a fragment, which is the exact production
    // failure this guards.
    let prompt = "You are being driven by an automated test.\n\
         Do exactly this and nothing else, then stop.\n\
         \n\
         Create a file named `handshake.txt` in the current directory.\n\
         Its only contents must be these two words joined by a hyphen:\n\
         first word: BUILD\n\
         second word: DELIVERED\n\
         \n\
         So the file contains exactly: BUILD-DELIVERED\n";

    let Agent::WarmBuilder(build) = test_build_agent("/tmp/unused-e2e.sock", dir.path()) else {
        panic!("real agent should be a provider-aware warm TUI");
    };
    let choice = ModelChoice {
        provider: AgentProvider::Claude,
        model: Some("haiku".into()),
        effort: None,
    };
    let options = SpawnOptions {
        compaction_policy: None,
        continue_session: false,
        resume_session_id: None,
        owner_id: "e2e".into(),
        mcp_session_token: "e2e-session-token".into(),
        cwd: workspace.clone(),
        scaffold: None,
        mcp_surface: None,
    };
    // Building the spec is what pre-trusts the workspace — the dialog this
    // guards against fires precisely because the directory is brand new.
    let spec = build(prompt, &choice, &options).unwrap();

    // The three lines under test, mirroring what `open_session` waits out
    // and what `deliver` then hands over — spelled out against the concrete
    // PTY, because what is under test here is the terminal mechanics.
    let session = PtySession::spawn(
        &spec,
        Some(workspace.clone()),
        PtySize {
            rows: 40,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        },
    )
    .expect("claude should spawn — is it installed and on PATH?");
    // Capture the session so a failure reports what the harness actually did
    // — a trust dialog, an argv rejection and an unsubmitted prompt all look
    // identical from the filesystem alone.
    let mut output = session.subscribe();
    let transcript = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    {
        let transcript = std::sync::Arc::clone(&transcript);
        let started = std::time::Instant::now();
        std::thread::spawn(move || {
            while let Ok(chunk) = output.blocking_recv() {
                let text = String::from_utf8_lossy(&chunk).into_owned();
                if std::env::var("BUILD_E2E_TIMING").is_ok() {
                    eprintln!(
                        "[{:>6}ms] {:>5}B{}{}",
                        started.elapsed().as_millis(),
                        chunk.len(),
                        if text.contains("\u{1b}[?2004h") {
                            " PASTE-MODE"
                        } else {
                            ""
                        },
                        if text.contains("\u{1b}[?1049h") {
                            " ALT-SCREEN"
                        } else {
                            ""
                        },
                    );
                }
                transcript.lock().unwrap().push_str(&text);
            }
        });
    }

    let ready = session.ready_within(Duration::from_secs(30));
    let written = session.write_prompt(prompt);

    let handshake = workspace.join("handshake.txt");
    let deadline = std::time::Instant::now() + e2e_wait();
    while std::time::Instant::now() < deadline {
        if std::fs::read_to_string(&handshake).is_ok_and(|body| body.contains("BUILD-DELIVERED")) {
            session.kill_and_reap();
            return;
        }
        if session.has_exited() {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }

    let observed = std::fs::read_to_string(&handshake).unwrap_or_default();
    session.kill_and_reap();
    let seen = transcript.lock().unwrap().clone();
    if let Ok(dump) = std::env::var("BUILD_E2E_TRANSCRIPT") {
        let _ = std::fs::write(&dump, &seen);
    }
    panic!(
        "the agent never acted on the delivered prompt.\n\
         ready={ready} write={written:?} handshake={observed:?}\n\
         Either the prompt landed in a startup dialog, was never submitted, \
         or arrived as fragmented turns.\n\
         ---- harness output ----\n{}\n---- end ----",
        &seen[seen.len().saturating_sub(4000)..]
    );
}

/// A post at a review gate reaches the agent, and still moves nothing.
///
/// This used to assert the opposite — that a parked harness was left alone,
/// because waking it produced work whose `done` is an illegal transition
/// from `review`. That reasoning died twice over: an out-of-phase `done` is
/// now RECORDED rather than rejected, and the agent no longer parks at all —
/// it is live in the Agent tab the human is typing into. Withholding the
/// message made the conversation lie about itself, which is worse than a
/// report that moves nothing. What must still hold is everything else: no
/// respawn, no state change, and durability either way.
#[test]
fn thread_post_at_a_review_gate_reaches_the_agent_without_moving_the_run() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = "run-parked".to_string();
    let key = insert_run_with_agent_tab(
        &mut state,
        &repo,
        &dir.path().join("side"),
        &run_id,
        RunState::Review,
        warm_tui_spec(),
    );
    assert!(
        state
            .session_registry
            .test_tab(&key)
            .unwrap()
            .session_is_live(),
        "precondition: the agent is still live at the gate"
    );
    let mut output = agent_terminal(state.session_registry.test_tab(&key).unwrap()).subscribe();
    let state = state.shared();
    let handler = AppState::handler(Arc::clone(&state));

    let posted = call(
        &handler,
        "thread.post",
        json!({ "entity_id": run_id, "body": "a note for later" }),
    );
    assert_eq!(posted["ok"], true, "{posted:?}");

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut echoed = String::new();
    while std::time::Instant::now() < deadline && !echoed.contains("a note for later") {
        match output.try_recv() {
            Ok(chunk) => echoed.push_str(&String::from_utf8_lossy(&chunk)),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty) => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(_) => break,
        }
    }
    assert!(
        echoed.contains("a note for later") && !echoed.contains("read_unread_messages"),
        "the agent the human is looking at must hear them: {echoed:?}"
    );
    assert_eq!(
        state.lock().unwrap().runs[&run_id].run.state,
        RunState::Review,
        "hearing a message is not a state transition"
    );
    assert!(
        state
            .lock()
            .unwrap()
            .session_registry
            .test_tab(&key)
            .unwrap()
            .session_is_live(),
        "the agent is talked to, never replaced"
    );
    // Durable regardless: the next session's catch-up carries it.
    let unread = read_unread(&mut state.lock().unwrap(), &run_id);
    assert_eq!(unread["messages"][0]["body"], "a note for later");
}

/// Abandon must leave no agent behind. Worktree removal is best-effort by
/// contract — a leftover worktree is logged, never a reason to fail the
/// abandon — so when it fails the worktree stays on disk and the orphan
/// reaper (which only sweeps tabs whose root is GONE) never fires. The kill
/// has to be the abandon's own, or the human is left paying for an agent
/// working on something they abandoned.
#[test]
fn abandon_closes_the_agent_even_when_the_worktree_survives() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "abandon me");
    let worktree = state.runs[&run_id].worktree.path.clone();
    let root = AppState::canonical_root(&worktree);
    let (tab, _rx) = Tab::spawn_agent(
        run_id.clone(),
        crate::agent::derived_agent_id(&run_id),
        test_agent_session_request(
            AgentProvider::default(),
            warm_tui_spec(),
            root.clone(),
            terminal_size(120, 40),
        ),
    )
    .expect("the agent tab spawns");
    let agent_pid = agent_pid(&tab).expect("the agent has a pid");
    state
        .session_registry
        .test_insert_tab(derived_agent_key(&root, &run_id), tab);
    primary_thread_mut(&mut state.runs.get_mut(&run_id).unwrap().agents).start_session(
        "claude",
        None,
        None,
        "build",
        &now_rfc3339(),
    );

    // Cleanup will fail before it touches the worktree: the orchestrator's
    // repo is not a repo, so `remove` errors on the very first step and the
    // worktree survives the abandon.
    state.project_at_mut(0).orch = Orchestrator::new(
        dir.path().join("not-a-repo"),
        dir.path().join("wt"),
        Agent::Warm(Box::new(HarnessSpec::new("true"))),
        Templates::default(),
        test_bridge_exe(),
    );

    let abandoned = state.handle(req("run.abandon", json!({ "run_id": run_id })));
    assert_eq!(abandoned["result"]["state"], "abandoned", "{abandoned:?}");
    assert!(
        worktree.exists(),
        "this test is only meaningful while the failed cleanup leaves the worktree behind"
    );
    assert!(
        !state
            .session_registry
            .contains(&derived_agent_key(&root, &run_id)),
        "an abandoned run's agent is gone from the registry"
    );
    assert!(
        process_reaped(agent_pid),
        "an abandoned run's agent process is killed and reaped"
    );
    let session = primary_thread(&state.runs[&run_id].agents)
        .sessions
        .last()
        .expect("the run had a session");
    assert!(
        session.ended_at.is_some(),
        "abandon ends the session it just killed: {session:?}"
    );
}

/// Only entities with no meaningful conversation left refuse a post:
/// terminal states and unknown ids.
#[test]
fn thread_post_refuses_terminal_and_unknown_entities() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());

    let (_, run_id) = planned_run_in_review(&mut state, "goes away");
    state.handle(req("run.abandon", json!({ "run_id": run_id })));
    let refused = state.handle(req(
        "thread.post",
        json!({ "entity_id": run_id, "body": "anyone home?" }),
    ));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(
        refused["error"].as_str().unwrap().contains("abandoned"),
        "{refused:?}"
    );

    let (_, archived_id) = planned_run_in_review(&mut state, "swept away");
    state.runs.get_mut(&archived_id).unwrap().run.state = RunState::Archived;
    let refused_archived = state.handle(req(
        "thread.post",
        json!({ "entity_id": archived_id, "body": "anyone home?" }),
    ));
    assert_eq!(refused_archived["ok"], false, "{refused_archived:?}");
    assert!(
        refused_archived["error"]
            .as_str()
            .unwrap()
            .contains("archived"),
        "{refused_archived:?}"
    );

    let unknown = state.handle(req(
        "thread.post",
        json!({ "entity_id": "nope", "body": "hi" }),
    ));
    assert_eq!(unknown["ok"], false, "{unknown:?}");
    assert!(
        unknown["error"].as_str().unwrap().contains("unknown"),
        "{unknown:?}"
    );
}

#[test]
fn codex_slash_local_refusal_is_durable_idempotent_and_never_delivered() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "local refusal");
    state
        .runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .primary_mut()
        .unwrap()
        .choice
        .provider = AgentProvider::CodexAppServer;
    let before = primary_thread(&state.runs[&run_id].agents).items.len();
    let queued = state.delivery_queue.queued().count();
    let params =
        json!({"entity_id": run_id, "body": " /daybreak ", "operation_id": "local-daybreak"});
    let answer = state.thread_post(&params).unwrap();
    assert_eq!(answer["operation_status"], "delivered");
    assert_eq!(
        answer["operation_error"],
        "`/daybreak` isn't supported on Codex agents yet, so it wasn't sent. Use a Claude agent, or write out what you want."
    );
    state.thread_post(&params).unwrap();
    assert_eq!(state.delivery_queue.queued().count(), queued);
    let thread = primary_thread(&state.runs[&run_id].agents);
    assert_eq!(thread.items.len(), before + 2);
    let messages: Vec<_> = thread.items[before..]
        .iter()
        .filter_map(|item| match item {
            crate::thread::ThreadItem::Message(message) => Some(message),
            _ => None,
        })
        .collect();
    assert!(!messages[0].from_build);
    assert!(messages[1].from_build);
    assert_eq!(messages[0].operation_id.as_deref(), Some("local-daybreak"));
    assert_eq!(
        messages[0].delivery_status,
        Some(crate::thread::MessageDeliveryStatus::Failed)
    );
    assert_eq!(messages[1].role, crate::thread::MessageRole::Agent);
    assert!(messages[1].operation_id.is_none());
    assert!(messages.iter().all(|message| message.seen_at.is_none()));
    let receipt = state.operation_receipt("local-daybreak").unwrap().unwrap();
    assert!(receipt.delivery.is_none());
    let before = thread.items.len();
    let error = state
        .thread_post(&json!({"entity_id":run_id,"body":"/daybreak"}))
        .unwrap_err();
    assert_eq!(error, "`/daybreak` isn't supported on Codex agents yet, so it wasn't sent. Use a Claude agent, or write out what you want.");
    assert_eq!(
        primary_thread(&state.runs[&run_id].agents).items.len(),
        before
    );
}

#[test]
fn codex_slash_refusal_rolls_back_and_survives_reload_without_provider_input() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "daybreak-persist");
    let active = state.runs.get_mut(&run_id).unwrap();
    active.agents.primary_mut().unwrap().choice.provider = AgentProvider::CodexAppServer;
    primary_thread_mut(&mut active.agents).post_agent_progress(
        "Still working",
        None,
        now_rfc3339(),
    );
    let active = state.take_run(&run_id).unwrap();
    state.finish_run_mutation(run_id.clone(), active).unwrap();
    let before = primary_thread(&state.runs[&run_id].agents).clone();
    let params = json!({"entity_id":run_id,"body":"/daybreak","operation_id":"persist-daybreak"});
    state.store.as_ref().unwrap().fail_next_write();
    assert!(state.thread_post(&params).is_err());
    assert_eq!(primary_thread(&state.runs[&run_id].agents), &before);
    assert!(state
        .operation_receipt("persist-daybreak")
        .unwrap()
        .is_none());
    // A later plain save must never resurrect the failed acceptance.
    let unchanged = state.take_run(&run_id).unwrap();
    state
        .finish_run_mutation(run_id.clone(), unchanged)
        .unwrap();
    assert!(state
        .operation_receipt("persist-daybreak")
        .unwrap()
        .is_none());
    state.thread_post(&params).unwrap();
    drop(state);
    let mut reloaded = qa_state(&repo, dir.path());
    let response = reloaded.thread_post(&params).unwrap();
    assert_eq!(
        response["operation_error"],
        "`/daybreak` isn't supported on Codex agents yet, so it wasn't sent. Use a Claude agent, or write out what you want."
    );
    let thread = primary_thread_mut(&mut reloaded.runs.get_mut(&run_id).unwrap().agents);
    assert!(thread
        .read_unread(&now_rfc3339())
        .iter()
        .all(|message| message.body != "/daybreak" && !message.from_build));
    let last = thread.items.last().unwrap();
    assert!(
        matches!(last, crate::thread::ThreadItem::Message(message) if message.from_build && message.still_working)
    );
    assert!(reloaded
        .delivery_queue
        .queued()
        .all(|turn| turn.operation_id.as_deref() != Some("persist-daybreak")));
}

#[test]
fn codex_slash_refusal_does_not_intercept_other_text_or_providers() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "ordinary text");
    for (index, (provider, body)) in [
        (AgentProvider::CodexAppServer, "/compact"),
        (AgentProvider::CodexAppServer, "/compact focus"),
        (AgentProvider::CodexAppServer, "/compact\nfocus"),
        (AgentProvider::CodexAppServer, "/daybreak/file"),
        (AgentProvider::CodexAppServer, "/home/zech"),
        (AgentProvider::CodexAppServer, "/tmp/x"),
        (AgentProvider::CodexAppServer, "/tmp/foo"),
        (AgentProvider::CodexAppServer, "explain /daybreak"),
        (AgentProvider::ClaudeAdk, "/daybreak"),
    ]
    .into_iter()
    .enumerate()
    {
        let operation_id = format!("ordinary-text-{index}");
        state
            .runs
            .get_mut(&run_id)
            .unwrap()
            .agents
            .primary_mut()
            .unwrap()
            .choice
            .provider = provider;
        let answer = state
            .thread_post(&json!({"entity_id":run_id,"body":body,"operation_id":operation_id}))
            .unwrap();
        assert_eq!(answer["operation_status"], "queued", "{body}");
        assert!(answer["operation_error"].is_null(), "{body}");
        assert!(state
            .operation_receipt(&operation_id)
            .unwrap()
            .unwrap()
            .delivery
            .is_some());
    }
}

#[test]
fn codex_slash_unknown_command_names_and_arguments_are_refused() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_, run_id) = planned_run_in_review(&mut state, "unknown commands");
    state
        .runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .primary_mut()
        .unwrap()
        .choice
        .provider = AgentProvider::CodexAppServer;
    for (index, body) in [
        "/goal do this",
        "/clear",
        "/tmp",
        "/daybreak",
        "/future-name arg\nmore",
    ]
    .iter()
    .enumerate()
    {
        let answer = state
            .thread_post(
                &json!({"entity_id":run_id,"body":body,"operation_id":format!("unknown-{index}")}),
            )
            .unwrap();
        assert_eq!(answer["operation_status"], "delivered", "{body}");
        let name = body.split_whitespace().next().unwrap();
        assert_eq!(
            answer["operation_error"],
            format!("`{name}` isn't supported on Codex agents yet, so it wasn't sent. Use a Claude agent, or write out what you want.")
        );
        assert!(state
            .operation_receipt(&format!("unknown-{index}"))
            .unwrap()
            .unwrap()
            .delivery
            .is_none());
    }
}

#[test]
fn codex_slash_refuses_attached_commands_but_preserves_batches_and_agent_posts() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "slash-boundaries");
    let agent_id = primary_agent_id(&state, &run_id);
    state
        .runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .primary_mut()
        .unwrap()
        .choice
        .provider = AgentProvider::CodexAppServer;
    let attached = state.handle(req(
        "thread.attach",
        json!({"entity_id":run_id,"filename":"review.png","content_b64":b64encode(ONE_PIXEL_PNG)}),
    ));
    assert_eq!(attached["ok"], true, "{attached:?}");
    let answer = state.thread_post(&json!({"entity_id":run_id,"body":"/future","operation_id":"attached-command","attachments":[attached["result"].clone()]})).unwrap();
    assert_eq!(answer["operation_status"], "delivered");
    let original = primary_thread(&state.runs[&run_id].agents)
        .items
        .iter()
        .find_map(|item| match item {
            crate::thread::ThreadItem::Message(message)
                if message.operation_id.as_deref() == Some("attached-command") =>
            {
                Some(message)
            }
            _ => None,
        })
        .unwrap();
    assert_eq!(original.attachments.len(), 1);
    let batch = state.thread_post(&json!({"entity_id":run_id,"messages":[{"body":"/future"},{"body":"context"}],"operation_id":"slash-batch"})).unwrap();
    assert_eq!(batch["operation_status"], "queued");
    let offer = primary_thread_mut(&mut state.runs.get_mut(&run_id).unwrap().agents)
        .post_agent_offering(
            "Choose",
            crate::thread::numbered_message_options(
                &suggested(&[("Run", Some("/future"))]).unwrap().options,
            )
            .unwrap(),
            now_rfc3339(),
            false,
        );
    let choice = state.thread_post(&json!({"entity_id":run_id,"operation_id":"slash-option","option_reply":{"message_id":offer,"option_ids":["option-1"]}})).unwrap();
    assert_eq!(choice["operation_status"], "queued");
    let requester = crate::operation::OperationRequester {
        entity_id: run_id.clone(),
        agent_id: agent_id.clone(),
        conversation_id: agent_id,
    };
    let agent = state
        .thread_post_from_agent(
            &json!({"entity_id":run_id,"body":"/future","operation_id":"agent-command"}),
            requester,
        )
        .unwrap();
    assert_eq!(agent["operation_status"], "queued");
}

#[test]
fn codex_slash_refusal_uses_addressed_choice_and_canonical_history() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let canonical_owner = adopted_run(&mut state, &repo, dir.path(), "slash-canonical");
    let alias_owner = adopted_run(&mut state, &repo, dir.path(), "slash-alias");
    let canonical = primary_agent_id(&state, &canonical_owner);
    let alias = primary_agent_id(&state, &alias_owner);
    let agent = state
        .runs
        .get_mut(&alias_owner)
        .unwrap()
        .agents
        .primary_mut()
        .unwrap();
    agent.bind_conversation(&canonical);
    agent.choice.provider = AgentProvider::CodexAppServer;
    agent.choice_revision = 9;
    let before = primary_thread(&state.runs[&canonical_owner].agents)
        .items
        .len();
    let response = state.thread_post(&json!({"entity_id":alias_owner,"agent_id":alias,"conversation_id":canonical,"choice_revision":9,"body":"/future","operation_id":"alias-refusal"})).unwrap();
    assert_eq!(response["operation_status"], "delivered");
    let receipt = state.operation_receipt("alias-refusal").unwrap().unwrap();
    assert_eq!(receipt.choice_revision, 9);
    assert_eq!(receipt.agent_id, alias);
    assert_eq!(receipt.conversation_id, canonical);
    assert_eq!(receipt.posted_sequence, receipt.message_start_sequence);
    assert_eq!(
        primary_thread(&state.runs[&canonical_owner].agents)
            .items
            .len(),
        before + 2
    );
}

/// Split a post at the acceptance/save boundary so the second post can
/// intervene even on paths that currently serialize both phases.
fn staged_run_post(
    state: &AppState,
    owner: &str,
    operation: &str,
) -> (ActiveRun, PendingOperationAcceptance) {
    let address = state.resolve_conversation_address(owner, None).unwrap();
    let mut active = ActiveRun::reattach(
        &state.committed_run_snapshot(owner).unwrap(),
        state.runs[owner].plan_path.clone(),
    );
    let agent = active.agents.primary_mut().unwrap();
    let thread = &mut agent.thread;
    let previous = thread.last_sequence();
    thread.post_user(operation, None, now_rfc3339());
    let sequence = thread.last_sequence();
    thread.bind_operation_messages(operation, previous, sequence);
    let delivery = crate::operation::DeliveryIntent {
        root: active.worktree.path.clone(),
        owner_id: owner.into(),
        agent_id: agent.id.clone(),
        model_choice: agent.choice.clone(),
        choice_revision: agent.choice_revision,
        interrupt: false,
        payload: None,
    };
    let acceptance = AppState::stage_post_acceptance(
        &json!({"entity_id":owner, "body":operation, "operation_id":operation}),
        crate::app::conversations::PostOrigin::human(Some(operation.into())),
        &address,
        agent.choice_revision,
        Some(sequence),
        Some(delivery),
        None,
    )
    .unwrap()
    .unwrap();
    (active, acceptance)
}

fn interleaved_post_failure(same_owner: bool) {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let b = adopted_run(&mut state, &repo, dir.path(), "post-b");
    let a = if same_owner {
        b.clone()
    } else {
        adopted_run(&mut state, &repo, dir.path(), "post-a")
    };
    let (sender, _receiver, _) = SessionSender::observable("interleaved-posts");
    state.changes.subscribe(
        &sender,
        crate::changes::SubscriptionSpec {
            id: "post-b".into(),
            scope: crate::changes::Scope::Entity(b.clone()),
            kinds: [crate::changes::Kind::Thread].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    state.changes.flush();
    assert!(!state.changes.has_pending());
    let failed = state.delivery_queue.checkpoint();
    let (post_b, acceptance_b) = staged_run_post(&state, &b, "operation-b");
    let (post_a, acceptance_a) = staged_run_post(&state, &a, "operation-a");
    {
        let _successful = state.delivery_queue.checkpoint();
        state.take_run(&b).unwrap();
        state
            .finish_run_post(b.clone(), post_b, Some(&acceptance_b))
            .unwrap();
        let receipt = &acceptance_b.receipt;
        state.queue_message_delivery(receipt.delivery.as_ref().unwrap(), Some(receipt));
    }
    assert!(state.changes.has_pending());
    state.take_run(&a).unwrap();
    state.store.as_ref().unwrap().fail_next_write();
    let error = state
        .finish_run_post(a, post_a, Some(&acceptance_a))
        .unwrap_err();
    assert!(error.contains("injected store failure"), "{error}");

    state.delivery_queue.refuse_since(failed);
    assert!(state.changes.has_pending());
    assert_eq!(
        state
            .delivery_queue
            .queued_last()
            .and_then(|t| t.operation_id.as_deref()),
        Some("operation-b")
    );
    assert_eq!(
        state.operation_receipt("operation-b").unwrap(),
        Some(acceptance_b.receipt)
    );
    assert!(state.operation_receipt("operation-a").unwrap().is_none());
    assert!(primary_thread(&state.runs[&b].agents).items.iter().any(|item|
        matches!(item, crate::thread::ThreadItem::Message(m) if m.operation_id.as_deref() == Some("operation-b"))
    ));
}

#[test]
fn interleaved_posts_keep_the_successful_receipt_in_one_run() {
    interleaved_post_failure(true);
}

#[test]
fn interleaved_posts_keep_the_successful_receipt_in_two_runs() {
    interleaved_post_failure(false);
}

#[test]
fn interleaved_posts_do_not_accept_on_an_unrelated_in_memory_save() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "unrelated-save");
    state.store = None;
    let (post, acceptance) = staged_run_post(&state, &owner, "operation");
    let ordinary = state.take_run(&owner).unwrap();
    state.finish_run_mutation(owner.clone(), ordinary).unwrap();
    assert!(state.operation_receipt("operation").unwrap().is_none());
    state.take_run(&owner).unwrap();
    state
        .finish_run_post(owner, post, Some(&acceptance))
        .unwrap();
    assert_eq!(
        state.operation_receipt("operation").unwrap(),
        Some(acceptance.receipt)
    );
}
