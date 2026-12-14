//! Admission through the local registry: a stored call names the hosted
//! project; only the copy handed to the agents is retargeted at the run.

use super::targets::{call, registry};
use crate::store::webhook_hooks::WebhookHookState;
use crate::store::webhook_inbox::{
    PendingWebhookMessage, SealedWebhookCall, WebhookFailureCode, WebhookSettlement, WebhookTarget,
};
use crate::store::Store;
use crate::webhook_inbox::{
    DrainReport, EnqueueError, TargetCheck, WebhookInbox, WebhookMessageSink, WebhookTargets,
};
use crate::webhook_runner::{drain_resolved, AgentRoster, ClaimTargets, StopSignal};
use std::cell::RefCell;
use std::collections::VecDeque;

const NOW: u64 = 10_000;

fn run_target() -> WebhookTarget {
    WebhookTarget {
        entity_id: "run-1".into(),
        agent_id: "agent-1".into(),
    }
}

/// The agents as the runner sees them, recording what reached them.
struct FakeAgents {
    receipt: Result<bool, String>,
    refusal: Option<WebhookFailureCode>,
    post: Result<(), EnqueueError>,
    asked: RefCell<Vec<(String, WebhookTarget)>>,
    posted: Vec<PendingWebhookMessage>,
    /// Signalled while the receipt is read, as a daemon stop landing there.
    stop_on_receipt: Option<StopSignal>,
}

impl FakeAgents {
    fn healthy() -> Self {
        Self {
            receipt: Ok(false),
            refusal: None,
            post: Ok(()),
            asked: RefCell::default(),
            posted: Vec::new(),
            stop_on_receipt: None,
        }
    }
}

impl AgentRoster for FakeAgents {
    fn webhook_target_refusal(
        &self,
        project_id: &str,
        target: &WebhookTarget,
    ) -> Option<WebhookFailureCode> {
        self.asked
            .borrow_mut()
            .push((project_id.to_owned(), target.clone()));
        self.refusal
    }
}

impl WebhookMessageSink for FakeAgents {
    fn already_enqueued(&self, _operation_id: &str) -> Result<bool, String> {
        if let Some(stop) = &self.stop_on_receipt {
            stop.stop();
        }
        self.receipt.clone()
    }

    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError> {
        self.posted.push(message.clone());
        self.post.clone()
    }
}

struct OpenGate;

impl WebhookTargets for OpenGate {
    fn check(
        &self,
        _id: &crate::store::webhook_inbox::WebhookCallId,
        _binding: &crate::store::webhook_inbox::WebhookBinding,
    ) -> Result<TargetCheck, String> {
        Ok(TargetCheck::Deliver)
    }
}

/// Store the fixture call and run it to a queued message.
fn queued(store: &Store) -> PendingWebhookMessage {
    let (id, binding) = call();
    store
        .webhook_accept(&SealedWebhookCall {
            id,
            binding,
            received_at_ms: 1_000,
            sealed: b"sealed".to_vec(),
        })
        .unwrap();
    let claimed = store.webhook_claim_next(NOW, 60_000).unwrap().unwrap();
    store
        .webhook_settle(
            &claimed.id,
            claimed.attempt,
            WebhookSettlement::Succeeded {
                agent_input: "framed".into(),
            },
            NOW,
        )
        .unwrap();
    store
        .webhook_pending_messages(NOW, 1)
        .unwrap()
        .pop()
        .unwrap()
}

fn post_failures(store: &Store) -> u32 {
    store
        .writer_for_test()
        .query_row("SELECT post_failures FROM webhook_inbox", [], |row| {
            row.get(0)
        })
        .unwrap()
}

fn drain(store: &Store, agents: &mut FakeAgents) -> DrainReport {
    drain_until(store, agents, &StopSignal::default())
}

fn drain_until(store: &Store, agents: &mut FakeAgents, stop: &StopSignal) -> DrainReport {
    drain_through(store, &OpenGate, agents, stop)
}

fn drain_through(
    store: &Store,
    gate: &dyn WebhookTargets,
    agents: &mut FakeAgents,
    stop: &StopSignal,
) -> DrainReport {
    let registry = crate::webhook_runner::LocalRegistry::new(store.clone());
    drain_resolved(
        &WebhookInbox::new(store),
        gate,
        &registry,
        agents,
        stop,
        NOW,
        1,
    )
    .unwrap()
}

#[test]
fn the_post_goes_to_the_hooks_run_and_keeps_everything_else() {
    let (_dir, store, _registry) = registry();
    let stored = queued(&store);
    let mut agents = FakeAgents::healthy();
    let report = drain(&store, &mut agents);
    assert_eq!(report.delivered, 1);
    let [posted] = agents.posted.as_slice() else {
        panic!("one post: {:?}", agents.posted);
    };
    assert_eq!(posted.binding.target, run_target());
    let mut expected = stored.clone();
    expected.binding.target = run_target();
    assert_eq!(*posted, expected, "only the target changes");
    assert_eq!(posted.provenance(), stored.provenance());
    assert_eq!(
        agents.asked.borrow().as_slice(),
        [("proj-1".to_owned(), run_target())],
        "admission asks whether the run still belongs to the hook's project"
    );
}

#[test]
fn an_unknown_receipt_posts_nothing_and_charges_nothing() {
    let (_dir, store, _registry) = registry();
    queued(&store);
    let mut agents = FakeAgents::healthy();
    agents.receipt = Err("ledger unreadable".into());
    let report = drain(&store, &mut agents);
    assert_eq!((report.delivered, report.retry), (0, 1));
    assert!(agents.posted.is_empty());
    assert_eq!(post_failures(&store), 0);
    assert_eq!(store.webhook_pending_messages(NOW, 5).unwrap().len(), 1);
}

#[test]
fn a_stop_during_the_admission_reads_posts_nothing_and_charges_nothing() {
    let (_dir, store, _registry) = registry();
    queued(&store);
    let stop = StopSignal::default();
    let mut agents = FakeAgents::healthy();
    agents.stop_on_receipt = Some(stop.clone());
    let report = drain_until(&store, &mut agents, &stop);
    assert_eq!((report.delivered, report.retry), (0, 1));
    assert!(agents.posted.is_empty());
    assert_eq!(post_failures(&store), 0);
    assert_eq!(store.webhook_pending_messages(NOW, 5).unwrap().len(), 1);
}

#[test]
fn a_registry_outage_posts_nothing_and_charges_nothing() {
    let (_dir, store, _registry) = registry();
    let stored = queued(&store);
    store
        .writer_for_test()
        .execute_batch("DROP TABLE webhook_hooks")
        .unwrap();
    let mut agents = FakeAgents::healthy();
    let report = drain(&store, &mut agents);
    assert_eq!((report.delivered, report.retry), (0, 1));
    assert!(agents.posted.is_empty());
    assert!(agents.asked.borrow().is_empty());
    assert_eq!(post_failures(&store), 0);
    assert_eq!(
        store.webhook_pending_messages(NOW, 5).unwrap(),
        vec![stored],
        "the stored row keeps its project binding"
    );
}

#[test]
fn a_failed_post_is_charged_once() {
    let (_dir, store, _registry) = registry();
    queued(&store);
    let mut agents = FakeAgents::healthy();
    agents.post = Err(EnqueueError::Retry("app busy".into()));
    drain(&store, &mut agents);
    assert_eq!(post_failures(&store), 1);
}

#[test]
fn a_hook_revoked_before_admission_is_refused_without_a_post() {
    let (_dir, store, _registry) = registry();
    queued(&store);
    store
        .webhook_hook_set_state("hk_1", WebhookHookState::Revoked)
        .unwrap();
    let mut agents = FakeAgents::healthy();
    let report = drain(&store, &mut agents);
    assert_eq!(report.refused, 1);
    assert!(agents.posted.is_empty());
}

#[test]
fn a_run_that_left_the_project_is_refused_without_a_post() {
    let (_dir, store, _registry) = registry();
    queued(&store);
    let mut agents = FakeAgents::healthy();
    agents.refusal = Some(WebhookFailureCode::TargetMismatch);
    let report = drain(&store, &mut agents);
    assert_eq!(report.refused, 1);
    assert!(agents.posted.is_empty());
}

#[test]
fn a_claim_checks_the_hooks_run_with_the_agents() {
    let (_dir, _store, registry) = registry();
    let (id, binding) = call();
    let agents = FakeAgents::healthy();
    let targets = ClaimTargets::new(&registry, &agents);
    assert_eq!(targets.check(&id, &binding), Ok(TargetCheck::Deliver));
    assert_eq!(
        agents.asked.borrow().as_slice(),
        [("proj-1".to_owned(), run_target())]
    );
    let mut closed = FakeAgents::healthy();
    closed.refusal = Some(WebhookFailureCode::TargetClosed);
    let targets = ClaimTargets::new(&registry, &closed);
    assert_eq!(
        targets.check(&id, &binding),
        Ok(TargetCheck::Refuse(WebhookFailureCode::TargetClosed))
    );
}

#[test]
fn a_claim_never_asks_the_agents_about_a_refused_hook() {
    let (_dir, store, registry) = registry();
    store
        .webhook_hook_set_state("hk_1", WebhookHookState::Revoked)
        .unwrap();
    let (id, binding) = call();
    let agents = FakeAgents::healthy();
    let targets = ClaimTargets::new(&registry, &agents);
    assert_eq!(
        targets.check(&id, &binding),
        Ok(TargetCheck::Refuse(WebhookFailureCode::HookRevoked))
    );
    assert!(agents.asked.borrow().is_empty());
}

#[test]
fn a_message_without_its_checked_run_is_never_posted() {
    use crate::webhook_runner::admission::ResolvedSink;
    let (_dir, store, _registry) = registry();
    let message = queued(&store);
    let mut agents = FakeAgents::healthy();
    let empty = RefCell::new(None);
    let refusal = ResolvedSink::for_test(&mut agents, &empty).enqueue(&message);
    assert!(
        matches!(refusal, Err(EnqueueError::Retry(_))),
        "{refusal:?}"
    );
    let mut other = message.id.clone();
    other.delivery_id = "d2".into();
    let stale = RefCell::new(Some(crate::webhook_runner::admission::Resolved {
        call: other,
        run: run_target(),
    }));
    let refusal = ResolvedSink::for_test(&mut agents, &stale).enqueue(&message);
    assert!(
        matches!(refusal, Err(EnqueueError::Retry(_))),
        "{refusal:?}"
    );
    assert!(
        agents.posted.is_empty(),
        "no fallback to the project binding"
    );
    assert!(agents.asked.borrow().is_empty());
}

/// A hook list that answers each read from a script, as the socket's would
/// if the connection ended or a new welcome landed between two reads.
struct ScriptedGate {
    answers: RefCell<VecDeque<Result<TargetCheck, String>>>,
    reads: RefCell<usize>,
}

impl ScriptedGate {
    fn new(answers: impl IntoIterator<Item = Result<TargetCheck, String>>) -> Self {
        Self {
            answers: RefCell::new(answers.into_iter().collect()),
            reads: RefCell::new(0),
        }
    }
}

impl WebhookTargets for ScriptedGate {
    fn check(
        &self,
        _id: &crate::store::webhook_inbox::WebhookCallId,
        _binding: &crate::store::webhook_inbox::WebhookBinding,
    ) -> Result<TargetCheck, String> {
        *self.reads.borrow_mut() += 1;
        self.answers
            .borrow_mut()
            .pop_front()
            .expect("no more reads than scripted")
    }
}

#[test]
fn a_disconnect_during_the_registry_read_posts_nothing_and_charges_nothing() {
    let (_dir, store, _registry) = registry();
    let stored = queued(&store);
    let gate = ScriptedGate::new([Ok(TargetCheck::Deliver), Err("no current hook list".into())]);
    let mut agents = FakeAgents::healthy();
    let report = drain_through(&store, &gate, &mut agents, &StopSignal::default());
    assert_eq!(*gate.reads.borrow(), 2, "read again after the registry");
    assert_eq!((report.delivered, report.retry), (0, 1));
    assert!(agents.posted.is_empty());
    assert_eq!(post_failures(&store), 0);
    assert_eq!(
        store.webhook_pending_messages(NOW, 5).unwrap(),
        vec![stored]
    );
}

#[test]
fn a_new_welcome_without_the_hook_during_the_registry_read_is_refused_without_a_post() {
    let (_dir, store, _registry) = registry();
    queued(&store);
    let gate = ScriptedGate::new([
        Ok(TargetCheck::Deliver),
        Ok(TargetCheck::Refuse(WebhookFailureCode::HookRevoked)),
    ]);
    let mut agents = FakeAgents::healthy();
    let report = drain_through(&store, &gate, &mut agents, &StopSignal::default());
    assert_eq!(*gate.reads.borrow(), 2, "read again after the registry");
    assert_eq!((report.delivered, report.refused), (0, 1));
    assert!(agents.posted.is_empty());
    let outcome = store.webhook_unreported_outcomes(5).unwrap().remove(0);
    assert_eq!(outcome.failure_code, Some(WebhookFailureCode::HookRevoked));
    assert!(store.webhook_pending_messages(NOW, 5).unwrap().is_empty());
}
