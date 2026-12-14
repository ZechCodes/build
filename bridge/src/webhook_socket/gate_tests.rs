use super::*;
use crate::store::webhook_inbox::PendingWebhookMessage;
use crate::store::webhook_inbox::{SealedWebhookCall, WebhookTarget};
use crate::store::Store;
use crate::webhook_inbox::{EnqueueError, WebhookInbox, WebhookMessageSink};

const DEVICE: &str = "device-1";

fn hook(hook_id: &str, agent: &str) -> Hook {
    Hook {
        hook_id: hook_id.into(),
        project_id: "project-1".into(),
        target_agent_id: agent.into(),
        handler_revision: "rev-1".into(),
    }
}

fn list(epoch: u64, hooks: Vec<Hook>) -> HookList {
    HookList {
        device_epoch: epoch,
        hooks,
    }
}

fn call(delivery_id: &str, hook_id: &str, agent: &str, received_at_ms: u64) -> SealedWebhookCall {
    SealedWebhookCall {
        id: WebhookCallId {
            device_id: DEVICE.into(),
            device_epoch: 1,
            delivery_id: delivery_id.into(),
        },
        binding: WebhookBinding {
            hook_id: hook_id.into(),
            handler_revision: "rev-1".into(),
            key_version: 1,
            target: WebhookTarget {
                entity_id: "project-1".into(),
                agent_id: agent.into(),
            },
        },
        received_at_ms,
        sealed: delivery_id.as_bytes().to_vec(),
    }
}

fn check(gate: &RevocationGate, call: &SealedWebhookCall) -> Result<TargetCheck, String> {
    gate.check(&call.id, &call.binding)
}

#[test]
fn before_any_welcome_every_check_is_transient() {
    let gate = RevocationGate::new();
    let call = call("d", "hook-1", "agent-1", 1);
    assert_eq!(check(&gate, &call), Err(NO_HOOK_LIST.to_owned()));
}

#[test]
fn absent_hooks_and_other_pairings_are_revoked_and_changed_targets_mismatch() {
    let gate = RevocationGate::new();
    gate.update(DEVICE, &list(1, vec![hook("hook-1", "agent-1")]));
    let live = call("d", "hook-1", "agent-1", 1);
    assert_eq!(check(&gate, &live), Ok(TargetCheck::Deliver));

    let revoked = Ok(TargetCheck::Refuse(WebhookFailureCode::HookRevoked));
    assert_eq!(check(&gate, &call("d", "hook-2", "agent-1", 1)), revoked);
    let mut other_epoch = live.clone();
    other_epoch.id.device_epoch = 2;
    assert_eq!(check(&gate, &other_epoch), revoked);
    let mut other_device = live.clone();
    other_device.id.device_id = "device-2".into();
    assert_eq!(check(&gate, &other_device), revoked);

    let mismatch = Ok(TargetCheck::Refuse(WebhookFailureCode::TargetMismatch));
    let mut other_project = live.clone();
    other_project.binding.target.entity_id = "project-2".into();
    assert_eq!(check(&gate, &other_project), mismatch);
    let mut other_agent = live.clone();
    other_agent.binding.target.agent_id = "agent-2".into();
    assert_eq!(check(&gate, &other_agent), mismatch);
    let mut other_revision = live.clone();
    other_revision.binding.handler_revision = "rev-2".into();
    assert_eq!(check(&gate, &other_revision), mismatch);
}

#[test]
fn a_hooks_frame_replaces_the_list_and_a_disconnect_forgets_it() {
    let gate = RevocationGate::new();
    let shared = gate.clone();
    let live = call("d", "hook-1", "agent-1", 1);
    gate.update(DEVICE, &list(1, vec![hook("hook-1", "agent-1")]));
    assert_eq!(check(&shared, &live), Ok(TargetCheck::Deliver));
    gate.update(DEVICE, &list(1, vec![]));
    assert_eq!(
        check(&shared, &live),
        Ok(TargetCheck::Refuse(WebhookFailureCode::HookRevoked))
    );
    gate.update(DEVICE, &list(1, vec![hook("hook-1", "agent-1")]));
    gate.invalidate();
    assert!(!shared.is_current());
    assert_eq!(check(&shared, &live), Err(NO_HOOK_LIST.to_owned()));
}

#[test]
fn only_the_current_welcome_list_counts_never_an_earlier_one() {
    let gate = RevocationGate::new();
    let old = call("d-old", "hook-old", "agent-1", 1);
    let new = call("d-new", "hook-new", "agent-1", 2);
    gate.update(DEVICE, &list(1, vec![hook("hook-old", "agent-1")]));
    assert_eq!(check(&gate, &old), Ok(TargetCheck::Deliver));

    gate.invalidate(); // the socket dropped
    gate.update(DEVICE, &list(1, vec![hook("hook-new", "agent-1")]));
    assert_eq!(
        check(&gate, &old),
        Ok(TargetCheck::Refuse(WebhookFailureCode::HookRevoked)),
        "a hook only an earlier welcome listed is revoked"
    );
    assert_eq!(check(&gate, &new), Ok(TargetCheck::Deliver));
}

/// The registry the runner composes the gate with; here every agent exists.
struct EveryAgent;

impl WebhookTargets for EveryAgent {
    fn check(&self, _: &WebhookCallId, _: &WebhookBinding) -> Result<TargetCheck, String> {
        Ok(TargetCheck::Deliver)
    }
}

#[derive(Default)]
struct Sink {
    posted: Vec<String>,
}

impl WebhookMessageSink for Sink {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String> {
        Ok(self.posted.iter().any(|posted| posted == operation_id))
    }
    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError> {
        self.posted.push(message.operation_id.clone());
        Ok(())
    }
}

const LEASE_MS: u64 = 60_000;

#[test]
fn a_live_hooks_call_behind_a_revoked_one_still_progresses_one_at_a_time() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let inbox = WebhookInbox::new(&store);
    let gate = RevocationGate::new();
    let targets = gate.then(EveryAgent);
    let revoked = call("revoked", "hook-gone", "agent-1", 10);
    let live = call("live", "hook-live", "agent-2", 20);
    store.webhook_accept(&revoked).unwrap();
    store.webhook_accept(&live).unwrap();

    // No welcome yet: nothing is claimed and nothing is charged.
    assert!(inbox.claim(100, LEASE_MS, &targets).is_err());
    assert_eq!(
        store
            .webhook_claim_next(100, LEASE_MS)
            .unwrap()
            .unwrap()
            .attempt,
        1
    );
    store.webhook_recover_after_restart(100).unwrap();

    // The welcome lists only the live hook: one claim refuses the revoked
    // call on the way and hands out the live one.
    gate.update(DEVICE, &list(1, vec![hook("hook-live", "agent-2")]));
    let claimed = inbox.claim(200, LEASE_MS, &targets).unwrap().unwrap();
    assert_eq!(claimed.id, live.id);
    let outcomes = store.webhook_unreported_outcomes(10).unwrap();
    assert_eq!(outcomes.len(), 1);
    assert_eq!(outcomes[0].id, revoked.id);
    assert_eq!(
        outcomes[0].failure_code,
        Some(WebhookFailureCode::HookRevoked)
    );
}

#[test]
fn a_revoked_message_ahead_of_a_live_one_does_not_block_a_one_message_drain() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let inbox = WebhookInbox::new(&store);
    let gate = RevocationGate::new();
    let targets = gate.then(EveryAgent);
    let revoked = call("revoked", "hook-gone", "agent-1", 10);
    let live = call("live", "hook-live", "agent-2", 20);
    gate.update(
        DEVICE,
        &list(
            1,
            vec![hook("hook-gone", "agent-1"), hook("hook-live", "agent-2")],
        ),
    );
    for queued in [&revoked, &live] {
        store.webhook_accept(queued).unwrap();
        let claimed = inbox.claim(100, LEASE_MS, &targets).unwrap().unwrap();
        assert_eq!(claimed.id, queued.id);
        inbox.complete(&claimed, Ok("hello".into()), 100).unwrap();
    }

    gate.update(DEVICE, &list(1, vec![hook("hook-live", "agent-2")]));
    let mut sink = Sink::default();
    let first = inbox.drain_messages(&targets, &mut sink, 200, 1).unwrap();
    assert_eq!((first.refused, first.delivered, first.retry), (1, 0, 0));
    let second = inbox.drain_messages(&targets, &mut sink, 200, 1).unwrap();
    assert_eq!((second.refused, second.delivered, second.retry), (0, 1, 0));
    assert_eq!(sink.posted.len(), 1);
}
