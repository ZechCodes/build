//! The webhook inbox draining into real thread posts: the operation ledger
//! is the downstream dedupe, so a lost reply never becomes a second message.
use super::*;
use crate::store::webhook_hooks::NewWebhookHook;
use crate::store::webhook_inbox::*;
use crate::webhook_inbox::{TargetCheck, WebhookInbox, WebhookMessageSink, WebhookTargets};

struct OpenHooks;

impl WebhookTargets for OpenHooks {
    fn check(&self, _: &WebhookCallId, _: &WebhookBinding) -> Result<TargetCheck, String> {
        Ok(TargetCheck::Deliver)
    }
}

fn register_webhook(state: &AppState, store: &Store, hook_id: &str, run: &str, agent: &str) {
    store
        .webhook_hook_reserve(&NewWebhookHook {
            registration_key: format!("reg-{hook_id}"),
            device_id: "dev-1".into(),
            device_epoch: 0,
            project_id: state.projects.project_id_of(run).unwrap().to_owned(),
            target: WebhookTarget {
                entity_id: run.into(),
                agent_id: agent.into(),
            },
            handler_revision: revision(),
            label: hook_id.into(),
            reserved_at_ms: 10,
        })
        .unwrap();
    store
        .webhook_hook_activate(&format!("reg-{hook_id}"), hook_id, 20)
        .unwrap();
}

fn revision() -> String {
    format!("sha256:{}", "00".repeat(32))
}

fn queued_webhook_message(state: &AppState, run_id: &str, agent_id: &str) -> Store {
    let store = state.require_store().unwrap().clone();
    if state.resolve_agent(run_id, Some(agent_id)).is_ok() {
        register_webhook(state, &store, "hook-1", run_id, agent_id);
    }
    let call = SealedWebhookCall {
        id: WebhookCallId {
            device_id: "dev-1".into(),
            device_epoch: 0,
            delivery_id: "d1".into(),
        },
        binding: WebhookBinding {
            hook_id: "hook-1".into(),
            handler_revision: revision(),
            key_version: 1,
            target: WebhookTarget {
                entity_id: run_id.into(),
                agent_id: agent_id.into(),
            },
        },
        received_at_ms: 1_765_000_000_000,
        sealed: b"sealed".to_vec(),
    };
    store.webhook_accept(&call).unwrap();
    let inbox = WebhookInbox::new(&store);
    let claimed = inbox.claim(100, 60_000, &OpenHooks).unwrap().unwrap();
    inbox
        .complete(&claimed, Ok("deploy finished".into()), 200)
        .unwrap();
    store
}

fn webhook_turns(state: &AppState, operation_id: &str) -> usize {
    state
        .delivery_queue
        .queued()
        .filter(|turn| turn.operation_id.as_deref() == Some(operation_id))
        .count()
}

fn primary_agent(state: &AppState, run_id: &str) -> String {
    state.resolve_agent(run_id, None).unwrap().id
}

#[test]
fn webhook_retry_posts_once_to_a_busy_coordinator_after_a_conversation_reset() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut state, project) = super::tracker::tracked(dir.path());
    let (run, agent) = super::project_agent::project_agent(&mut state, &project);
    let old = state
        .agent_conversation(&run, Some(&agent))
        .unwrap()
        .id
        .clone();
    let reset = state.handle(req(
        "conversation.reset",
        json!({
            "project_id": project, "entity_id": run, "agent_id": agent,
            "conversation_id": agent, "expected_thread_id": old,
        }),
    ));
    assert_eq!(reset["ok"], true, "{reset:?}");
    state
        .edit_agent_conversation(&run, &agent, |thread, _| {
            assert_ne!(thread.id, old);
            assert!(thread.generation_revision > 0);
            for _ in 0..900 {
                thread.post_agent("earlier reply", None, "2026-12-31T22:00:00Z");
            }
            thread.post_user("check the monitor", None, "2026-12-31T23:58:00Z");
            thread.read_unread("2026-12-31T23:58:01Z");
            assert!(thread.working_since().is_some());
            Ok(())
        })
        .unwrap();
    let root = state.entity_agent_snapshot_root(&run).unwrap();
    insert_agent_tab(
        &mut state,
        &root,
        &run,
        &agent,
        DictatedSession::reporting(crate::harness::AgentStatus::Working),
    );
    let store = queued_webhook_message(&state, &run, &agent);
    let message = store.webhook_pending_messages(0, 1).unwrap().remove(0);
    let before = state
        .agent_conversation(&run, Some(&agent))
        .unwrap()
        .last_sequence();

    // A reset in progress still fences the webhook. No receipt consumes its ID.
    let fence = state.session_registry.fence_reset(&agent);
    assert!(matches!(
        state.enqueue(&message),
        Err(crate::webhook_inbox::EnqueueError::Retry(reason))
            if reason.contains("conversation is being cleared")
    ));
    assert!(!state.already_enqueued(&message.operation_id).unwrap());
    drop(fence);

    // Lose the first reply. A retry with the same operation must find the post.
    state.enqueue(&message).unwrap();
    state.enqueue(&message).unwrap();
    let report = WebhookInbox::new(&store)
        .drain_messages(&OpenHooks, &mut state, 300, 1)
        .unwrap();
    assert_eq!(report.delivered, 1);
    assert_eq!(webhook_turns(&state, &message.operation_id), 1);
    let items = store.thread_page_after(&agent, before, 2).unwrap();
    let [crate::thread::ThreadItem::Message(posted)] = items.as_slice() else {
        panic!("expected exactly one new message");
    };
    assert_eq!(
        posted.operation_id.as_deref(),
        Some(message.operation_id.as_str())
    );
    assert_eq!(posted.from_webhook.as_ref().unwrap().delivery_id, "d1");
}

#[test]
fn a_lost_thread_post_reply_is_recognised_and_never_posted_twice() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task, run_id) = planned_run_in_review(&mut state, "webhook lost reply");
    let agent_id = primary_agent(&state, &run_id);
    let store = queued_webhook_message(&state, &run_id, &agent_id);
    let message = store.webhook_pending_messages(0, 10).unwrap().remove(0);

    // The post lands, but its reply is lost before the inbox records it.
    state.enqueue(&message).unwrap();
    // A blind retry of the same operation is deduplicated by the ledger.
    state.enqueue(&message).unwrap();
    assert_eq!(webhook_turns(&state, &message.operation_id), 1);

    let report = WebhookInbox::new(&store)
        .drain_messages(&OpenHooks, &mut state, 300, 10)
        .unwrap();
    assert_eq!(report.delivered, 1);
    assert_eq!(webhook_turns(&state, &message.operation_id), 1);
    let receipt = state
        .operation_receipt(&message.operation_id)
        .unwrap()
        .expect("one operation receipt");
    assert_eq!(receipt.agent_id, agent_id);
    let outcome = &store.webhook_unreported_outcomes(10).unwrap()[0];
    assert_eq!(outcome.state, WebhookCallState::Delivered);
    assert_eq!(
        outcome.operation_id.as_deref(),
        Some(message.operation_id.as_str())
    );
}

#[test]
fn the_agent_turn_carries_the_handler_output_inside_its_provenance_frame() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task, run_id) = planned_run_in_review(&mut state, "webhook framing");
    let agent_id = primary_agent(&state, &run_id);
    let store = queued_webhook_message(&state, &run_id, &agent_id);
    WebhookInbox::new(&store)
        .drain_messages(&OpenHooks, &mut state, 300, 10)
        .unwrap();
    let bodies: Vec<&str> = state
        .delivery_queue
        .queued()
        .filter_map(|turn| turn.say.as_ref().map(|say| say.warm.as_str()))
        .filter(|body| body.contains("deploy finished"))
        .collect();
    assert_eq!(bodies.len(), 1);
    assert!(bodies[0].contains("untrusted data"), "{}", bodies[0]);
    assert!(bodies[0].contains("Delivery: d1"));
}

#[test]
fn a_deleted_target_agent_is_refused_instead_of_posted() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task, run_id) = planned_run_in_review(&mut state, "webhook deleted agent");
    let store = queued_webhook_message(&state, &run_id, "agent-deleted");
    let report = WebhookInbox::new(&store)
        .drain_messages(&OpenHooks, &mut state, 300, 10)
        .unwrap();
    assert_eq!(report.refused, 1);
    let outcome = &store.webhook_unreported_outcomes(10).unwrap()[0];
    assert_eq!(outcome.state, WebhookCallState::Refused);
    assert_eq!(
        outcome.failure_code,
        Some(WebhookFailureCode::TargetMissing)
    );
}

/// Accept one call for `run_id`/`agent_id`, run its handler to `output` and
/// leave its message queued. The reviewer's probe helper.
fn accept_webhook(
    state: &AppState,
    store: &Store,
    delivery: &str,
    run_id: &str,
    agent_id: &str,
    at: u64,
) {
    register_webhook(state, store, delivery, run_id, agent_id);
    let call = SealedWebhookCall {
        id: WebhookCallId {
            device_id: "dev-1".into(),
            device_epoch: 0,
            delivery_id: delivery.into(),
        },
        binding: WebhookBinding {
            hook_id: delivery.into(),
            handler_revision: revision(),
            key_version: 1,
            target: WebhookTarget {
                entity_id: run_id.into(),
                agent_id: agent_id.into(),
            },
        },
        received_at_ms: at,
        sealed: b"sealed".to_vec(),
    };
    store.webhook_accept(&call).unwrap();
    let inbox = WebhookInbox::new(store);
    let claimed = inbox.claim(at, 60_000, &OpenHooks).unwrap().unwrap();
    inbox
        .complete(&claimed, Ok(format!("output {delivery}")), at + 1)
        .unwrap();
}

fn delivered_turn_text(state: &AppState, operation_id: &str) -> String {
    let turn = state
        .delivery_queue
        .queued()
        .find(|turn| turn.operation_id.as_deref() == Some(operation_id))
        .expect("a queued turn for the webhook operation");
    turn.say
        .as_ref()
        .map(|say| say.warm.clone())
        .unwrap_or_default()
}

fn webhook_thread_message(state: &AppState, agent_id: &str) -> crate::thread::ThreadMessage {
    state
        .require_store()
        .unwrap()
        .thread_page(agent_id, None, 1000)
        .unwrap()
        .into_iter()
        .rev()
        .find_map(|item| match item {
            crate::thread::ThreadItem::Message(message)
                if message.body.contains("deploy finished") =>
            {
                Some(message)
            }
            _ => None,
        })
        .expect("the webhook message in the conversation")
}

fn last_user_message(state: &AppState, entity_id: &str) -> Option<String> {
    state
        .board
        .attention()
        .attention(entity_id)
        .and_then(|attention| attention.last_user_message_at.clone())
}

#[test]
fn a_webhook_post_reaches_the_agent_as_the_webhook_not_as_the_user() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task, run_id) = planned_run_in_review(&mut state, "webhook identity");
    let agent_id = primary_agent(&state, &run_id);
    let store = queued_webhook_message(&state, &run_id, &agent_id);
    let message = store.webhook_pending_messages(0, 10).unwrap().remove(0);
    WebhookInbox::new(&store)
        .drain_messages(&OpenHooks, &mut state, 300, 10)
        .unwrap();

    let text = delivered_turn_text(&state, &message.operation_id);
    assert!(!text.contains("reviewer operation"), "{text}");
    assert!(text.contains("webhook delivery"), "{text}");
    assert!(text.contains("\"from_webhook\""), "{text}");
    assert!(!text.contains("The user wrote this"), "{text}");
    assert!(!text.contains("\"commits\""), "{text}");

    // The conversation keeps the same provenance, so a replay renders it too.
    let stored = webhook_thread_message(&state, &agent_id);
    assert!(stored.from_build);
    let provenance = stored.from_webhook.expect("webhook provenance persisted");
    assert_eq!(provenance.hook_id, "hook-1");
    assert_eq!(provenance.delivery_id, "d1");
    assert_eq!(provenance.handler_revision, revision());
    assert_eq!(provenance.received_at, "2025-12-06T05:46:40Z");
    assert!(stored.from_agent.is_none());
    assert!(stored.metadata.commits.is_empty(), "{:?}", stored.metadata);
}

#[test]
fn a_webhook_post_leaves_the_users_attention_anchor_alone() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task, run_id) = planned_run_in_review(&mut state, "webhook attention");
    let agent_id = primary_agent(&state, &run_id);
    let before = last_user_message(&state, &run_id);
    let store = queued_webhook_message(&state, &run_id, &agent_id);
    let report = WebhookInbox::new(&store)
        .drain_messages(&OpenHooks, &mut state, 300, 10)
        .unwrap();
    assert_eq!(report.delivered, 1);
    assert_eq!(last_user_message(&state, &run_id), before);
}

#[test]
fn a_webhook_post_does_not_resume_a_blocked_run() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task, run_id) = planned_run_in_review(&mut state, "webhook blocked");
    let agent_id = primary_agent(&state, &run_id);
    state.runs.get_mut(&run_id).unwrap().run.state = crate::run::RunState::Blocked;
    let store = queued_webhook_message(&state, &run_id, &agent_id);
    let report = WebhookInbox::new(&store)
        .drain_messages(&OpenHooks, &mut state, 300, 10)
        .unwrap();
    assert_eq!(report.delivered, 1);
    assert_eq!(state.runs[&run_id].run.state, crate::run::RunState::Blocked);
}

#[test]
fn a_post_to_a_closed_run_is_refused_at_once_and_the_live_target_still_delivers() {
    for closed_state in [
        crate::run::RunState::Archived,
        crate::run::RunState::Merged,
        crate::run::RunState::Abandoned,
    ] {
        let (dir, repo) = init_repo();
        let mut state = qa_state(&repo, dir.path());
        let (_t1, closed) = planned_run_in_review(&mut state, "webhook closed");
        let (_t2, live) = planned_run_in_review(&mut state, "webhook live");
        let closed_agent = primary_agent(&state, &closed);
        let live_agent = primary_agent(&state, &live);
        let store = state.require_store().unwrap().clone();
        accept_webhook(&state, &store, "old", &closed, &closed_agent, 1_000);
        accept_webhook(&state, &store, "new", &live, &live_agent, 2_000);
        state.runs.get_mut(&closed).unwrap().run.state = closed_state;

        let inbox = WebhookInbox::new(&store);
        let first = inbox
            .drain_messages(&OpenHooks, &mut state, 3_000, 1)
            .unwrap();
        assert_eq!(first.refused, 1, "{closed_state:?}: {first:?}");
        let second = inbox
            .drain_messages(&OpenHooks, &mut state, 3_001, 1)
            .unwrap();
        assert_eq!(second.delivered, 1, "{closed_state:?}: {second:?}");
        assert!(store.webhook_pending_messages(0, 10).unwrap().is_empty());
        let outcomes = store.webhook_unreported_outcomes(10).unwrap();
        let old = outcomes
            .iter()
            .find(|outcome| outcome.id.delivery_id == "old")
            .unwrap();
        assert_eq!(old.state, WebhookCallState::Refused);
        assert_eq!(old.failure_code, Some(WebhookFailureCode::TargetClosed));
    }
}
