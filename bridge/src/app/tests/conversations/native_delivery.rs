use super::*;

mod batching;
mod history;
use crate::thread::{MessageDeliveryStatus, ThreadItem, ThreadMessage};

fn operation_message<'a>(
    state: &'a AppState,
    owner: &str,
    agent: &str,
    operation: &str,
) -> &'a ThreadMessage {
    state
        .agent_conversation(owner, Some(agent))
        .unwrap()
        .items
        .iter()
        .find_map(|item| match item {
            ThreadItem::Message(message) if message.operation_id.as_deref() == Some(operation) => {
                Some(message)
            }
            _ => None,
        })
        .expect("the operation owns a message")
}

fn post_operation(state: &mut AppState, owner: &str, agent: &str, operation: &str, body: &str) {
    let posted = state.handle(req(
        "thread.post",
        json!({
            "entity_id": owner,
            "agent_id": agent,
            "conversation_id": agent,
            "operation_id": operation,
            "body": body,
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
}

#[test]
fn native_refusal_settles_before_or_after_delivery_writeback() {
    use crate::operation::OperationStatus::{Claimed, Delivered, Queued, Uncertain};
    const REFUSED: &str = "Pi could not select this model. Choose an available model.";
    const EARLY: &str = "refusal-before-writeback";
    const LATE: &str = "refusal-after-writeback";
    const UNCONFIRMED: &str = "unconfirmed-dispatch";
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut app, &repo, dir.path(), "native-refusal");
    let agent = primary_agent_id(&app, &owner);
    for operation in [EARLY, LATE, UNCONFIRMED] {
        post_operation(&mut app, &owner, &agent, operation, operation);
        assert!(app
            .transition_delivery_operation(operation, Queued, Claimed, None)
            .unwrap());
    }
    assert!(app
        .transition_delivery_operation(LATE, Claimed, Delivered, None)
        .unwrap());
    let instance = crate::thread::SessionInstance {
        id: "session".into(),
        entity_id: owner.clone(),
        agent_id: agent.clone(),
        conversation_id: app
            .resolve_conversation_address(&owner, Some(&agent))
            .unwrap()
            .conversation_id,
        checkout: dir.path().display().to_string(),
    };
    let state = app.shared();
    assert!(
        crate::app::runtime::delivery::receipts::record_receipts_for_test(
            &state,
            instance,
            crate::harness::TurnReceiptSnapshot {
                refused_operations: vec![(EARLY.into(), REFUSED), (LATE.into(), REFUSED)],
                uncertain_operation_ids: vec![UNCONFIRMED.into()],
                ..Default::default()
            },
        )
    );
    assert!(!state
        .lock()
        .unwrap()
        .transition_delivery_operation(EARLY, Claimed, Delivered, None)
        .unwrap());
    drop(state);

    let restarted = qa_state(&repo, dir.path());
    for operation in [EARLY, LATE] {
        let receipt = restarted.operation_receipt(operation).unwrap().unwrap();
        assert_eq!(receipt.status, Delivered);
        assert_eq!(receipt.execution_error.as_deref(), Some(REFUSED));
        assert_eq!(
            operation_message(&restarted, &owner, &agent, operation).delivery_status,
            Some(MessageDeliveryStatus::Failed)
        );
    }
    let receipt = restarted.operation_receipt(UNCONFIRMED).unwrap().unwrap();
    assert_eq!(receipt.status, Uncertain);
    assert_eq!(
        operation_message(&restarted, &owner, &agent, UNCONFIRMED).delivery_status,
        Some(MessageDeliveryStatus::Uncertain)
    );
}

#[tokio::test]
async fn dismiss_failed_message_is_scoped_terminal_and_durable() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "dismiss-failed-message");
    let agent = primary_agent_id(&state, &owner);
    let thread_id = state
        .agent_conversation(&owner, Some(&agent))
        .unwrap()
        .id
        .clone();
    state
        .edit_agent_conversation(&owner, &agent, |thread, _| {
            thread.post_agent("earlier reply", None, "2026-12-11T23:30:00Z");
            Ok(())
        })
        .unwrap();
    post_operation(
        &mut state,
        &owner,
        &agent,
        "failed-post",
        "remove from history",
    );
    let sequence = operation_message(&state, &owner, &agent, "failed-post").sequence;
    let params = json!({ "entity_id": owner, "agent_id": agent,
        "conversation_id": agent, "thread_id": thread_id, "sequence": sequence });

    let queued = state.handle(req("thread.dismiss_failed", params.clone()));
    assert_eq!(queued["error_code"], "conflict", "{queued}");
    state
        .record_operation_delivery_status("failed-post", MessageDeliveryStatus::Failed)
        .unwrap();
    let mut stale = params.clone();
    stale["thread_id"] = json!("retired-thread");
    let refused = state.handle(req("thread.dismiss_failed", stale));
    assert_eq!(refused["error_code"], "conflict", "{refused}");
    let dismissed = state.handle(req("thread.dismiss_failed", params.clone()));
    assert_eq!(dismissed["ok"], true, "{dismissed}");
    let result = &dismissed["result"];
    assert_eq!(result["thread_id"], thread_id);
    assert_eq!(result["item"]["data"]["sequence"], sequence);
    assert_eq!(result["item"]["data"]["delivery_status"], "dismissed");
    assert_eq!(result["item"]["data"]["body"], "");
    assert!(result["item"]["data"]["updated_sequence"].as_u64().unwrap() > sequence);

    state
        .record_operation_delivery_status("failed-post", MessageDeliveryStatus::Sent)
        .unwrap();
    drop(state);
    let mut reloaded = qa_state(&repo, dir.path());
    let replay = reloaded.handle(req("thread.dismiss_failed", params.clone()));
    assert_eq!(replay["result"], *result, "{replay}");
    let mut page_params = json!({
        "entity_id": owner, "agent_id": agent, "thread_id": thread_id, "limit": 1,
    });
    let legacy = reloaded.handle(req("thread.page", page_params.clone()));
    assert_eq!(legacy["ok"], true, "{legacy}");
    assert_eq!(
        legacy["result"]["items"][0]["data"]["body"],
        "earlier reply"
    );
    assert!(legacy["result"].get("dismissed_items").is_none());
    assert!(legacy["result"]["oldest_sequence"].as_u64().unwrap() < sequence);
    assert_eq!(legacy["result"]["has_more"], false);
    let legacy_params = page_params.clone();
    page_params["include_dismissals"] = json!(true);
    let opted_in = reloaded.handle(req("thread.page", page_params.clone()));
    assert_eq!(opted_in["result"]["items"], json!([]), "{opted_in}");
    assert_eq!(
        opted_in["result"]["dismissed_items"],
        json!([result["item"]])
    );
    assert_eq!(opted_in["result"]["oldest_sequence"], sequence);
    assert_eq!(opted_in["result"]["has_more"], true);
    let mut older_params = page_params.clone();
    older_params["before_sequence"] = json!(sequence);
    let older = reloaded.handle(req("thread.page", older_params));
    assert_eq!(older["result"]["items"][0]["data"]["body"], "earlier reply");
    assert!(older["result"].get("dismissed_items").is_none());

    let context = reloaded.thread_read_context();
    let mut reader = reloaded.store.as_ref().unwrap().read_pool().acquire().await;
    for (params, response) in [(&legacy_params, &legacy), (&page_params, &opted_in)] {
        let page = reader
            .read(|tx| context.read(Some(tx), "thread.page", params))
            .unwrap()
            .unwrap();
        assert_eq!(page["items"], response["result"]["items"]);
        assert_eq!(
            page["dismissed_items"],
            response["result"]["dismissed_items"]
        );
        assert_eq!(
            page["oldest_sequence"],
            response["result"]["oldest_sequence"]
        );
        assert_eq!(page["has_more"], response["result"]["has_more"]);
    }
}

#[test]
fn dismiss_failed_message_refuses_agent_task_and_build_rows() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "dismiss-attributed-messages");
    let agent = primary_agent_id(&state, &owner);
    let time = "2026-12-11T23:30:00Z";
    let (thread_id, messages) = state
        .edit_agent_conversation(&owner, &agent, |thread, _| {
            let previous = thread.last_sequence();
            thread.post_user_from_agent(
                "agent hand-off",
                crate::thread::AgentIdentity::new("sender"),
                time,
            );
            thread.post_user("task hand-off", None, time);
            thread.wear_task(crate::thread::TaskEnvelope {
                task_id: "task-attributed".into(),
                number: 1480,
                title: "Task hand-off".into(),
                links: Default::default(),
            });
            thread.post_user_from_build("Build notice", time);
            let through = thread.last_sequence();
            thread.set_legacy_delivery_status(previous + 1, through, MessageDeliveryStatus::Failed);
            Ok((thread.id.clone(), previous + 1..=through))
        })
        .unwrap();
    for sequence in messages {
        let response = state.handle(req(
            "thread.dismiss_failed",
            json!({
                "entity_id": owner, "agent_id": agent, "conversation_id": agent,
                "thread_id": thread_id, "sequence": sequence,
            }),
        ));
        assert_eq!(response["error_code"], "conflict", "{response}");
    }
    let page = state.handle(req(
        "thread.page",
        json!({
            "entity_id": owner, "agent_id": agent, "thread_id": thread_id,
        }),
    ));
    assert_eq!(
        page["result"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|item| item["data"]["delivery_status"] == "failed")
            .count(),
        3,
        "{page}"
    );
}

#[test]
fn dismissed_legacy_message_stays_out_of_the_unread_mailbox() {
    let mut thread = crate::thread::Thread::new("legacy-thread");
    let time = "2026-12-11T23:30:00Z";
    thread.post_user("failed legacy post", None, time);
    thread.set_legacy_delivery_status(1, 1, MessageDeliveryStatus::Failed);
    assert_eq!(thread.dismiss_failed_message(1), Some(true));
    assert!(!thread.has_unread());
    assert!(thread.read_unread(time).is_empty());
    assert!(thread.read_native_legacy_messages(1, 1, time).is_empty());
    assert_eq!(thread.dismiss_failed_message(1), Some(false));
    assert_eq!(thread.wire_value()["items"], json!([]));
    assert_eq!(thread.wire_value_after(1)["items"], json!([]));
}

fn message_by_body<'a>(
    state: &'a AppState,
    owner: &str,
    agent: &str,
    body: &str,
) -> &'a ThreadMessage {
    state
        .agent_conversation(owner, Some(agent))
        .unwrap()
        .items
        .iter()
        .find_map(|item| match item {
            ThreadItem::Message(message) if message.body == body => Some(message),
            _ => None,
        })
        .expect("the posted message is present")
}

#[test]
fn native_receipt_sees_only_its_exact_queued_operation() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "native-operation-receipt");
    let agent_id = primary_agent_id(&state, &run_id);

    post_operation(&mut state, &run_id, &agent_id, "operation-first", "first");
    post_operation(&mut state, &run_id, &agent_id, "operation-second", "second");
    assert_eq!(
        operation_message(&state, &run_id, &agent_id, "operation-first").delivery_status,
        Some(MessageDeliveryStatus::Queued)
    );
    assert_eq!(
        operation_message(&state, &run_id, &agent_id, "operation-second").delivery_status,
        Some(MessageDeliveryStatus::Queued)
    );

    state
        .record_operation_delivery_status("operation-first", MessageDeliveryStatus::Sent)
        .unwrap();
    assert_eq!(
        operation_message(&state, &run_id, &agent_id, "operation-first").delivery_status,
        Some(MessageDeliveryStatus::Sent),
        "provider handoff alone must not claim that the model saw the turn"
    );

    state
        .record_native_operation_seen(&run_id, &agent_id, "operation-first")
        .unwrap();
    let first = operation_message(&state, &run_id, &agent_id, "operation-first");
    assert_eq!(first.delivery_status, Some(MessageDeliveryStatus::Seen));
    assert!(first.seen_at.is_some());
    assert_eq!(
        operation_message(&state, &run_id, &agent_id, "operation-second").delivery_status,
        Some(MessageDeliveryStatus::Queued),
        "one native receipt cannot acknowledge another queued turn"
    );

    let updated_sequence = first.updated_sequence;
    state
        .record_native_operation_seen(&run_id, &agent_id, "operation-first")
        .unwrap();
    assert_eq!(
        operation_message(&state, &run_id, &agent_id, "operation-first").updated_sequence,
        updated_sequence,
        "repeated receipt observation must be idempotent"
    );
}

#[test]
fn native_receipt_requires_the_operation_owner_and_agent_binding() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "native-receipt-binding");
    let agent_id = primary_agent_id(&state, &run_id);
    post_operation(
        &mut state,
        &run_id,
        &agent_id,
        "bound-operation",
        "private turn",
    );

    let other_agent = state
        .runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .add(&run_id, ModelChoice::default(), &now_rfc3339())
        .id
        .clone();
    assert!(state
        .record_native_operation_seen(&run_id, &other_agent, "bound-operation")
        .unwrap_err()
        .contains("does not belong"));
    assert!(state
        .record_native_operation_seen("wrong-owner", &agent_id, "bound-operation")
        .is_err());
    assert_eq!(
        operation_message(&state, &run_id, &agent_id, "bound-operation").delivery_status,
        Some(MessageDeliveryStatus::Queued)
    );
}

#[test]
fn seen_delivery_is_terminal_and_survives_reload() {
    let (dir, repo) = init_repo();
    let run_id;
    let agent_id;
    {
        let mut state = qa_state(&repo, dir.path());
        run_id = adopted_run(&mut state, &repo, dir.path(), "native-seen-terminal");
        agent_id = primary_agent_id(&state, &run_id);
        post_operation(
            &mut state,
            &run_id,
            &agent_id,
            "terminal-operation",
            "remember me",
        );
        state
            .record_native_operation_seen(&run_id, &agent_id, "terminal-operation")
            .unwrap();
        state
            .record_operation_delivery_status("terminal-operation", MessageDeliveryStatus::Sent)
            .unwrap();
        assert_eq!(
            operation_message(&state, &run_id, &agent_id, "terminal-operation").delivery_status,
            Some(MessageDeliveryStatus::Seen),
            "a late sent callback cannot downgrade an observed turn"
        );
    }

    let reloaded = qa_state(&repo, dir.path());
    let message = operation_message(&reloaded, &run_id, &agent_id, "terminal-operation");
    assert_eq!(message.body, "remember me");
    assert_eq!(message.delivery_status, Some(MessageDeliveryStatus::Seen));
    assert!(message.seen_at.is_some());
}

#[test]
fn legacy_native_receipt_marks_only_operationless_messages_seen() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "legacy-native-receipt");
    let agent_id = primary_agent_id(&state, &run_id);

    let legacy_post = state.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "conversation_id": agent_id,
            "body": "legacy turn",
        }),
    ));
    assert_eq!(legacy_post["ok"], true, "{legacy_post:?}");
    post_operation(
        &mut state,
        &run_id,
        &agent_id,
        "real-operation",
        "managed turn",
    );
    let legacy_sequence = message_by_body(&state, &run_id, &agent_id, "legacy turn").sequence;
    let managed_sequence = operation_message(&state, &run_id, &agent_id, "real-operation").sequence;
    let token = format!("@legacy/{legacy_sequence},{managed_sequence}");

    assert!(state
        .record_legacy_native_receipt(&run_id, &agent_id, &token, MessageDeliveryStatus::Seen,)
        .unwrap());
    let legacy = message_by_body(&state, &run_id, &agent_id, "legacy turn");
    assert_eq!(legacy.delivery_status, Some(MessageDeliveryStatus::Seen));
    assert!(legacy.seen_at.is_some());
    let managed = operation_message(&state, &run_id, &agent_id, "real-operation");
    assert_eq!(managed.delivery_status, Some(MessageDeliveryStatus::Queued));
    assert!(managed.seen_at.is_none());
}

#[test]
fn legacy_native_receipt_parser_rejects_false_or_invalid_correlations() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "legacy-receipt-parser");
    let agent_id = primary_agent_id(&state, &run_id);
    post_operation(
        &mut state,
        &run_id,
        &agent_id,
        "real-operation",
        "managed turn",
    );

    assert!(!state
        .record_legacy_native_receipt(
            &run_id,
            &agent_id,
            "real-operation",
            MessageDeliveryStatus::Seen,
        )
        .unwrap());
    for token in [
        "@legacy/",
        "@legacy/0",
        "@legacy/2,1",
        "@legacy/1,1",
        "@legacy/1/2",
    ] {
        assert!(
            state
                .record_legacy_native_receipt(
                    &run_id,
                    &agent_id,
                    token,
                    MessageDeliveryStatus::Seen,
                )
                .is_err(),
            "{token} must not correlate to messages"
        );
    }
    assert_eq!(
        operation_message(&state, &run_id, &agent_id, "real-operation").delivery_status,
        Some(MessageDeliveryStatus::Queued),
        "unrecognized receipts cannot become native MCP reads"
    );
}

#[test]
fn legacy_native_receipt_preserves_unlisted_messages_between_its_sequences() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "legacy-receipt-gaps");
    let agent_id = primary_agent_id(&state, &run_id);
    for body in ["queued first", "separate middle", "queued last"] {
        let posted = state.handle(req(
            "thread.post",
            json!({
                "entity_id": run_id,
                "agent_id": agent_id,
                "conversation_id": agent_id,
                "body": body,
            }),
        ));
        assert_eq!(posted["ok"], true, "{posted:?}");
    }
    let first = message_by_body(&state, &run_id, &agent_id, "queued first").clone();
    let middle = message_by_body(&state, &run_id, &agent_id, "separate middle").clone();
    let last = message_by_body(&state, &run_id, &agent_id, "queued last").clone();
    let mut frozen = state
        .freeze_legacy_delivery(&run_id, &agent_id)
        .unwrap()
        .unwrap();
    frozen.payload.messages = vec![middle.clone()];
    frozen.payload.start_sequence = middle.sequence;
    frozen.payload.end_sequence = middle.sequence;
    state
        .record_legacy_delivery_status(
            &run_id,
            &agent_id,
            &frozen,
            MessageDeliveryStatus::Uncertain,
        )
        .unwrap();

    let token = format!("@legacy/{},{}", first.sequence, last.sequence);
    state
        .record_legacy_native_receipt(&run_id, &agent_id, &token, MessageDeliveryStatus::Seen)
        .unwrap();
    assert_eq!(
        message_by_body(&state, &run_id, &agent_id, "queued first").delivery_status,
        Some(MessageDeliveryStatus::Seen)
    );
    assert_eq!(
        message_by_body(&state, &run_id, &agent_id, "separate middle").delivery_status,
        Some(MessageDeliveryStatus::Uncertain),
        "a receipt must not fill numeric gaps with messages absent from its prompt"
    );
    assert_eq!(
        message_by_body(&state, &run_id, &agent_id, "queued last").delivery_status,
        Some(MessageDeliveryStatus::Seen)
    );
}

#[test]
fn native_receipt_pump_logs_its_store_hold() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut app, &repo, dir.path(), "receipt-hold");
    let agent = primary_agent_id(&app, &owner);
    post_operation(&mut app, &owner, &agent, "receipt-hold", "confirm delivery");
    let instance = crate::thread::SessionInstance {
        id: "session".into(),
        entity_id: owner.clone(),
        agent_id: agent.clone(),
        conversation_id: app
            .resolve_conversation_address(&owner, Some(&agent))
            .unwrap()
            .conversation_id,
        checkout: dir.path().display().to_string(),
    };
    let state = app.shared();
    let lines = crate::timing::capture_raw_holds_for_test(|| {
        assert!(
            crate::app::runtime::delivery::receipts::record_receipts_for_test(
                &state,
                instance,
                crate::harness::TurnReceiptSnapshot {
                    seen_operation_ids: vec!["receipt-hold".into()],
                    ..Default::default()
                },
            )
        );
    });
    assert_eq!(
        operation_message(&state.lock().unwrap(), &owner, &agent, "receipt-hold").delivery_status,
        Some(MessageDeliveryStatus::Seen)
    );
    assert_eq!(lines.len(), 1);
    assert!(lines[0].starts_with("app_lock_hold=agent.delivery.receipts/250.0 cpu_ms="));
}

#[tokio::test]
async fn buffered_native_receipt_survives_the_session_object_being_dropped() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut app, &repo, dir.path(), "buffered-native-receipt");
    let agent_id = primary_agent_id(&app, &run_id);
    post_operation(
        &mut app,
        &run_id,
        &agent_id,
        "buffered-operation",
        "outlives its session",
    );
    let conversation_id = app
        .resolve_conversation_address(&run_id, Some(&agent_id))
        .unwrap()
        .conversation_id;
    let instance = crate::thread::SessionInstance {
        id: "removed-session".into(),
        entity_id: run_id.clone(),
        agent_id: agent_id.clone(),
        conversation_id,
        checkout: dir.path().display().to_string(),
    };
    let (_receipt_tx, receipt_rx) =
        tokio::sync::watch::channel(crate::harness::TurnReceiptSnapshot {
            seen_operation_ids: vec!["buffered-operation".into()],
            ..Default::default()
        });
    let session: Arc<dyn AgentSession> =
        Arc::new(DictatedSession::reporting(AgentStatus::Working).watching_receipts(receipt_rx));
    let state = app.shared();

    crate::app::runtime::delivery::receipts::spawn_receipt_pump(&state, &session, Some(instance));
    drop(session);

    wait_for(Duration::from_secs(2), || {
        let app = state.lock().unwrap();
        (operation_message(&app, &run_id, &agent_id, "buffered-operation").delivery_status
            == Some(MessageDeliveryStatus::Seen))
        .then_some(())
    })
    .await
    .expect("the pump consumed the receipt without a registry or live session object");
}

#[tokio::test]
async fn captured_conversation_mismatch_rejects_a_buffered_legacy_receipt() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut app, &repo, dir.path(), "stale-legacy-receipt");
    let agent_id = primary_agent_id(&app, &run_id);
    let posted = app.handle(req(
        "thread.post",
        json!({
            "entity_id": run_id,
            "agent_id": agent_id,
            "conversation_id": agent_id,
            "body": "belongs to old conversation",
        }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let old_conversation = app
        .resolve_conversation_address(&run_id, Some(&agent_id))
        .unwrap()
        .conversation_id;
    let sequence =
        message_by_body(&app, &run_id, &agent_id, "belongs to old conversation").sequence;
    let replacement = app
        .runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .add(&run_id, ModelChoice::default(), &now_rfc3339())
        .id
        .clone();
    app.runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .by_id_mut(&agent_id)
        .unwrap()
        .bind_conversation(&replacement);
    let instance = crate::thread::SessionInstance {
        id: "stale-session".into(),
        entity_id: run_id.clone(),
        agent_id: agent_id.clone(),
        conversation_id: old_conversation.clone(),
        checkout: dir.path().display().to_string(),
    };
    let (_receipt_tx, receipt_rx) =
        tokio::sync::watch::channel(crate::harness::TurnReceiptSnapshot {
            seen_operation_ids: vec![format!("@legacy/{sequence}")],
            ..Default::default()
        });
    let session: Arc<dyn AgentSession> =
        Arc::new(DictatedSession::reporting(AgentStatus::Working).watching_receipts(receipt_rx));
    let state = app.shared();

    crate::app::runtime::delivery::receipts::spawn_receipt_pump(&state, &session, Some(instance));
    drop(session);
    tokio::time::sleep(Duration::from_millis(20)).await;

    let mut app = state.lock().unwrap();
    app.runs
        .get_mut(&run_id)
        .unwrap()
        .agents
        .by_id_mut(&agent_id)
        .unwrap()
        .bind_conversation(old_conversation);
    let old_message = message_by_body(&app, &run_id, &agent_id, "belongs to old conversation");
    assert!(old_message.seen_at.is_none());
    assert_ne!(
        old_message.delivery_status,
        Some(MessageDeliveryStatus::Seen)
    );
}

#[test]
fn restart_hydrates_delivery_recovery_before_restoring_threads() {
    let (dir, repo) = init_repo();
    let run_id;
    let agent_id;
    {
        let mut state = qa_state(&repo, dir.path());
        run_id = adopted_run(&mut state, &repo, dir.path(), "native-recovery-order");
        agent_id = primary_agent_id(&state, &run_id);
        post_operation(
            &mut state,
            &run_id,
            &agent_id,
            "delivered-before-restart",
            "do not replay me",
        );
        assert!(state
            .store
            .as_ref()
            .unwrap()
            .transition_operation(
                "delivered-before-restart",
                crate::operation::OperationStatus::Queued,
                crate::operation::OperationStatus::Delivered,
                None,
            )
            .unwrap());
    }

    let mut restarted = qa_state(&repo, dir.path());
    let recovered = operation_message(&restarted, &run_id, &agent_id, "delivered-before-restart");
    assert_eq!(
        recovered.delivery_status,
        Some(MessageDeliveryStatus::Uncertain)
    );
    let recovered_sequence = recovered.updated_sequence;

    post_operation(
        &mut restarted,
        &run_id,
        &agent_id,
        "after-recovery",
        "new turn",
    );
    assert!(
        operation_message(&restarted, &run_id, &agent_id, "after-recovery").sequence
            > recovered_sequence,
        "restoration must retain the sequence minted by recovery"
    );
}

#[test]
fn delivered_receipt_updates_status_and_seen_without_payload() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let owner = adopted_run(&mut state, &repo, dir.path(), "trimmed-native-receipt");
    let agent = primary_agent_id(&state, &owner);
    post_operation(
        &mut state,
        &owner,
        &agent,
        "trimmed-operation",
        "delivered message",
    );
    post_operation(
        &mut state,
        &owner,
        &agent,
        "queued-operation",
        "next message",
    );
    state
        .store
        .as_ref()
        .unwrap()
        .writer_for_test()
        .execute(
            "UPDATE operations SET status = 'delivered', delivery = NULL WHERE operation_id = ?1",
            ["trimmed-operation"],
        )
        .unwrap();
    state
        .record_operation_delivery_status("trimmed-operation", MessageDeliveryStatus::Sent)
        .unwrap();
    assert_eq!(
        operation_message(&state, &owner, &agent, "trimmed-operation").delivery_status,
        Some(MessageDeliveryStatus::Sent)
    );
    assert!(state
        .record_native_operation_seen(&owner, "foreign-agent", "trimmed-operation")
        .is_err());
    state
        .record_native_delivery_receipt(
            &owner,
            &agent,
            "trimmed-operation",
            MessageDeliveryStatus::Uncertain,
        )
        .unwrap();
    assert_eq!(
        operation_message(&state, &owner, &agent, "trimmed-operation").delivery_status,
        Some(MessageDeliveryStatus::Sent),
        "a late uncertain observation preserves an established handoff"
    );
    assert_eq!(
        state
            .operation_receipt("trimmed-operation")
            .unwrap()
            .unwrap()
            .status,
        crate::operation::OperationStatus::Uncertain,
        "the later Seen receipt must handle a compacted uncertain operation"
    );
    assert!(
        PendingAgentTurn::for_delivery_operation(
            &state
                .operation_receipt("trimmed-operation")
                .unwrap()
                .unwrap()
        )
        .is_none(),
        "a trimmed uncertain operation has no replay payload"
    );
    state
        .record_native_operation_seen(&owner, &agent, "trimmed-operation")
        .unwrap();
    let seen = operation_message(&state, &owner, &agent, "trimmed-operation");
    assert_eq!(seen.delivery_status, Some(MessageDeliveryStatus::Seen));
    assert!(seen.seen_at.is_some());
    let sequence = seen.updated_sequence;
    state
        .record_native_operation_seen(&owner, &agent, "trimmed-operation")
        .unwrap();
    state
        .record_native_delivery_receipt(
            &owner,
            &agent,
            "trimmed-operation",
            MessageDeliveryStatus::Uncertain,
        )
        .unwrap();
    assert_eq!(
        operation_message(&state, &owner, &agent, "trimmed-operation").updated_sequence,
        sequence
    );
    assert_eq!(
        operation_message(&state, &owner, &agent, "queued-operation").delivery_status,
        Some(MessageDeliveryStatus::Queued)
    );
}

#[test]
fn delivered_forwarded_receipt_preserves_the_execution_target_without_payload() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (plan, owner) = planned_run_in_review(&mut state, "historical forwarded receipt");
    let agent = primary_agent_id(&state, &owner);
    let plan_agent = state.plans[&plan].agents.sole().id.clone();
    post_operation(
        &mut state,
        &owner,
        &agent,
        "forwarded-operation",
        "forwarded message",
    );
    // The retired Task post route accepted an operation at the plan address
    // while delivering it to the implementation sharing its conversation.
    state
        .store
        .as_ref()
        .unwrap()
        .writer_for_test()
        .execute(
            "UPDATE operations SET entity_id = ?1, agent_id = ?2 WHERE operation_id = ?3",
            rusqlite::params![plan, plan_agent, "forwarded-operation"],
        )
        .unwrap();
    state
        .record_operation_delivery_status("forwarded-operation", MessageDeliveryStatus::Sent)
        .unwrap();
    state
        .transition_delivery_operation(
            "forwarded-operation",
            crate::operation::OperationStatus::Queued,
            crate::operation::OperationStatus::Delivered,
            None,
        )
        .unwrap();
    let receipt = state
        .operation_receipt("forwarded-operation")
        .unwrap()
        .unwrap();
    assert_eq!(receipt.delivery_target(), (owner.as_str(), agent.as_str()));
    assert!(receipt.delivery.as_ref().unwrap().payload.is_none());
    assert!(PendingAgentTurn::for_delivery_operation(&receipt).is_none());
    assert!(state
        .record_native_operation_seen(&plan, &plan_agent, "forwarded-operation")
        .is_err());
    state
        .record_native_delivery_receipt(
            &owner,
            &agent,
            "forwarded-operation",
            MessageDeliveryStatus::Uncertain,
        )
        .unwrap();
    state
        .record_native_operation_seen(&owner, &agent, "forwarded-operation")
        .unwrap();
    let message = operation_message(&state, &owner, &agent, "forwarded-operation");
    assert_eq!(message.delivery_status, Some(MessageDeliveryStatus::Seen));
    assert!(message.seen_at.is_some());
    let thread = state
        .agent_conversation(&owner, Some(&agent))
        .unwrap()
        .id
        .clone();
    assert_eq!(
        state
            .failure_operation(&owner, &agent, &thread, None)
            .unwrap()
            .operation_id,
        "forwarded-operation"
    );
}
