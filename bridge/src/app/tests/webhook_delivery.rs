//! The webhook inbox draining into real thread posts: the operation ledger
//! is the downstream dedupe, so a lost reply never becomes a second message.
use super::*;
use crate::store::webhook_inbox::*;
use crate::webhook_inbox::{TargetCheck, WebhookInbox, WebhookMessageSink, WebhookTargets};

struct OpenHooks;

impl WebhookTargets for OpenHooks {
    fn check(&self, _: &WebhookCallId, _: &WebhookBinding) -> Result<TargetCheck, String> {
        Ok(TargetCheck::Deliver)
    }
}

fn queued_webhook_message(state: &AppState, run_id: &str, agent_id: &str) -> Store {
    let store = state.require_store().unwrap().clone();
    let call = SealedWebhookCall {
        id: WebhookCallId {
            device_id: "dev-1".into(),
            device_epoch: 0,
            delivery_id: "d1".into(),
        },
        binding: WebhookBinding {
            hook_id: "hook-1".into(),
            handler_revision: "sha256:00".into(),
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
fn a_lost_thread_post_reply_is_recognised_and_never_posted_twice() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (_task, run_id) = planned_run_in_review(&mut state, "webhook lost reply");
    let agent_id = primary_agent(&state, &run_id);
    let store = queued_webhook_message(&state, &run_id, &agent_id);
    let message = store.webhook_pending_messages(10).unwrap().remove(0);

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
