//! Admission end to end on a real AppState: the stored call names the
//! hosted project, the local hook names the run, and only the copy handed
//! to the agents carries the run.
use super::*;
use crate::store::webhook_hooks::{NewWebhookHook, WebhookHookState};
use crate::store::webhook_inbox::*;
use crate::webhook_inbox::{
    EnqueueError, TargetCheck, WebhookInbox, WebhookMessageSink, WebhookTargets,
};
use crate::webhook_runner::{drain_resolved, AgentRoster, ClaimTargets, LocalRegistry, StopSignal};

struct OpenGate;

impl WebhookTargets for OpenGate {
    fn check(&self, _: &WebhookCallId, _: &WebhookBinding) -> Result<TargetCheck, String> {
        Ok(TargetCheck::Deliver)
    }
}

fn revision() -> String {
    format!("sha256:{}", "ab".repeat(32))
}

/// A run in review, its project and its primary agent.
struct Fixture {
    _dir: tempfile::TempDir,
    state: AppState,
    store: Store,
    project: String,
    plan: String,
    run: String,
    agent: String,
}

fn fixture(goal: &str) -> Fixture {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (plan, run) = planned_run_in_review(&mut state, goal);
    let agent = state.resolve_agent(&run, None).unwrap().id;
    let project = state
        .projects
        .project_id_of(&run)
        .expect("the run belongs to a project")
        .to_owned();
    assert_ne!(project, run, "the fixture must tell a project from a run");
    let store = state.require_store().unwrap().clone();
    Fixture {
        _dir: dir,
        state,
        store,
        project,
        plan,
        run,
        agent,
    }
}

impl Fixture {
    fn run_target(&self) -> WebhookTarget {
        WebhookTarget {
            entity_id: self.run.clone(),
            agent_id: self.agent.clone(),
        }
    }

    /// Register active hook `hk_1` on this project for the run's agent.
    fn hook(&self) -> LocalRegistry {
        self.store
            .webhook_hook_reserve(&NewWebhookHook {
                registration_key: "reg-1".into(),
                device_id: "dev-1".into(),
                device_epoch: 0,
                project_id: self.project.clone(),
                target: self.run_target(),
                handler_revision: revision(),
                label: "CI".into(),
                reserved_at_ms: 10,
            })
            .unwrap();
        self.store
            .webhook_hook_activate("reg-1", "hk_1", 20)
            .unwrap();
        LocalRegistry::new(self.store.clone())
    }

    /// The call as the socket stores it: bound to the project.
    fn sealed(&self) -> SealedWebhookCall {
        SealedWebhookCall {
            id: WebhookCallId {
                device_id: "dev-1".into(),
                device_epoch: 0,
                delivery_id: "d1".into(),
            },
            binding: WebhookBinding {
                hook_id: "hk_1".into(),
                handler_revision: revision(),
                key_version: 1,
                target: WebhookTarget {
                    entity_id: self.project.clone(),
                    agent_id: self.agent.clone(),
                },
            },
            received_at_ms: 1_000,
            sealed: b"sealed".to_vec(),
        }
    }

    /// Accept, claim through the registry and the agents, and run the
    /// handler to a queued message.
    fn queued(&self, registry: &LocalRegistry) -> PendingWebhookMessage {
        self.store.webhook_accept(&self.sealed()).unwrap();
        let inbox = WebhookInbox::new(&self.store);
        let claim = ClaimTargets::new(registry, &self.state);
        let claimed = inbox.claim(2_000, 60_000, &claim).unwrap().unwrap();
        inbox
            .complete(&claimed, Ok("deploy finished".into()), 2_001)
            .unwrap();
        self.store
            .webhook_pending_messages(3_000, 1)
            .unwrap()
            .remove(0)
    }

    fn turns(&self, operation_id: &str) -> usize {
        self.state
            .delivery_queue
            .queued()
            .filter(|turn| turn.operation_id.as_deref() == Some(operation_id))
            .count()
    }

    fn outcome(&self) -> WebhookOutcome {
        self.store
            .webhook_unreported_outcomes(10)
            .unwrap()
            .remove(0)
    }
}

/// The AppState sink whose post lands but whose reply is lost.
struct LostReply<'a>(&'a mut AppState);

impl WebhookMessageSink for LostReply<'_> {
    fn already_enqueued(&self, operation_id: &str) -> Result<bool, String> {
        self.0.already_enqueued(operation_id)
    }

    fn enqueue(&mut self, message: &PendingWebhookMessage) -> Result<(), EnqueueError> {
        self.0.enqueue(message)?;
        Err(EnqueueError::Retry("reply lost".into()))
    }
}

impl AgentRoster for LostReply<'_> {
    fn webhook_target_refusal(
        &self,
        project_id: &str,
        target: &WebhookTarget,
    ) -> Option<WebhookFailureCode> {
        self.0.webhook_target_refusal(project_id, target)
    }
}

#[test]
fn a_revoked_webhook_cannot_post_to_a_plan_owned_conversation() {
    let mut f = fixture("webhook plan conversation");
    let canonical = primary_agent_id(&f.state, &f.plan);
    f.state
        .edit_agent_record("bind webhook conversation", &f.run, &f.agent, |agent| {
            agent.bind_conversation(&canonical);
        });
    let address = f
        .state
        .resolve_conversation_address(&f.run, Some(&f.agent))
        .unwrap();
    assert_eq!(address.conversation_entity_id, f.plan);
    let before = f
        .state
        .conversation_at(&address)
        .unwrap()
        .total_item_count();
    let registry = f.hook();
    let mut message = f.queued(&registry);
    // The runner has resolved the destination. Revocation now has to be
    // observed by the post transaction itself.
    message.binding.target = f.run_target();
    f.store
        .webhook_hook_set_state("hk_1", WebhookHookState::Revoked)
        .unwrap();

    assert!(matches!(
        f.state.enqueue(&message),
        Err(EnqueueError::Refused(WebhookFailureCode::HookRevoked))
    ));
    assert!(f.store.operation(&message.operation_id).unwrap().is_none());
    assert_eq!(
        f.state
            .conversation_at(&address)
            .unwrap()
            .total_item_count(),
        before
    );
    assert_eq!(f.turns(&message.operation_id), 0);
}

#[test]
fn a_project_bound_call_posts_once_to_the_hooks_run_across_replays() {
    let mut f = fixture("webhook admission");
    let registry = f.hook();
    let message = f.queued(&registry);
    assert_eq!(message.binding.target.entity_id, f.project);
    let inbox = WebhookInbox::new(&f.store);

    // The post lands but its reply is lost: one turn, one charged retry.
    let lost = drain_resolved(
        &inbox,
        &OpenGate,
        &registry,
        &mut LostReply(&mut f.state),
        &StopSignal::default(),
        3_000,
        1,
    )
    .unwrap();
    assert_eq!(lost.retry, 1);
    assert_eq!(f.turns(&message.operation_id), 1);

    // The socket replays the frame and the drain runs again after backoff:
    // the ledger answers, nothing is posted twice.
    assert_eq!(
        f.store.webhook_accept(&f.sealed()).unwrap(),
        WebhookAcceptance::Duplicate
    );
    let replay = drain_resolved(
        &inbox,
        &OpenGate,
        &registry,
        &mut f.state,
        &StopSignal::default(),
        900_000,
        1,
    )
    .unwrap();
    assert_eq!(replay.delivered, 1, "{replay:?}");
    assert_eq!(f.turns(&message.operation_id), 1);

    let receipt = f
        .state
        .operation_receipt(&message.operation_id)
        .unwrap()
        .expect("one operation receipt");
    assert_eq!(receipt.agent_id, f.agent);
    let outcome = f.outcome();
    assert_eq!(outcome.state, WebhookCallState::Delivered);
    assert_eq!(
        outcome.operation_id.as_deref(),
        Some(message.operation_id.as_str())
    );
}

#[test]
fn a_run_moved_to_another_project_before_admission_is_refused_without_a_post() {
    let mut f = fixture("webhook moved run");
    let registry = f.hook();
    let message = f.queued(&registry);
    f.state
        .projects
        .bind_entity(f.run.clone(), "proj-other".into());
    let inbox = WebhookInbox::new(&f.store);
    let report = drain_resolved(
        &inbox,
        &OpenGate,
        &registry,
        &mut f.state,
        &StopSignal::default(),
        3_000,
        1,
    )
    .unwrap();
    assert_eq!(report.refused, 1, "{report:?}");
    assert_eq!(f.turns(&message.operation_id), 0);
    assert_eq!(
        f.outcome().failure_code,
        Some(WebhookFailureCode::TargetMismatch)
    );
}

#[test]
fn a_hook_revoked_before_admission_is_refused_without_a_post() {
    let mut f = fixture("webhook revoked");
    let registry = f.hook();
    let message = f.queued(&registry);
    f.store
        .webhook_hook_set_state("hk_1", WebhookHookState::Revoked)
        .unwrap();
    let inbox = WebhookInbox::new(&f.store);
    let report = drain_resolved(
        &inbox,
        &OpenGate,
        &registry,
        &mut f.state,
        &StopSignal::default(),
        3_000,
        1,
    )
    .unwrap();
    assert_eq!(report.refused, 1, "{report:?}");
    assert_eq!(f.turns(&message.operation_id), 0);
    assert_eq!(
        f.outcome().failure_code,
        Some(WebhookFailureCode::HookRevoked)
    );
}

#[test]
fn revocation_already_in_the_writer_wins_over_a_webhook_post() {
    use crate::app::transactions::save_probe;
    use crate::store::webhook_hooks::{WebhookHookOperation, WebhookOperationKind};
    use crate::test_support::off_lock::OffLockGate;
    use rusqlite::functions::FunctionFlags;

    let mut f = fixture("webhook concurrent revocation");
    let registry = f.hook();
    let message = f.queued(&registry);
    let inbox = WebhookInbox::new(&f.store);
    let (revoking, revocation) = OffLockGate::new();
    {
        let connection = f.store.writer_for_test();
        connection
            .create_scalar_function(
                "pause_revocation",
                0,
                FunctionFlags::SQLITE_UTF8,
                move |_| {
                    revoking.arrive();
                    Ok(0)
                },
            )
            .unwrap();
        connection
            .execute_batch(
                "CREATE TEMP TRIGGER pause_revocation_after_update
                AFTER UPDATE OF state ON webhook_hooks WHEN NEW.state = 'revoked'
                BEGIN SELECT pause_revocation(); END;",
            )
            .unwrap();
    }

    std::thread::scope(|threads| {
        let revocation = revocation;
        let store = &f.store;
        let revoke = threads.spawn(move || {
            store.webhook_hook_finish_operation(
                &WebhookHookOperation {
                    operation_id: "delete-hook".into(),
                    kind: WebhookOperationKind::Delete,
                    hook_id: "hk_1".into(),
                    result: json!({}),
                },
                Some(WebhookHookState::Revoked),
                None,
            )
        });
        revocation.wait_for_arrival();
        let (posting, post) = OffLockGate::new();
        let state = &mut f.state;
        let drain = threads.spawn(move || {
            save_probe::on_next_save(move || posting.arrive());
            drain_resolved(
                &inbox,
                &OpenGate,
                &registry,
                state,
                &StopSignal::default(),
                3_000,
                1,
            )
        });
        post.wait_for_arrival();
        revocation.release();
        assert!(revoke.join().unwrap().unwrap());
        post.release();
        let report = drain.join().unwrap().unwrap();
        assert_eq!(report.refused, 1, "{report:?}");
        assert_eq!(report.delivered, 0, "{report:?}");
    });

    assert_eq!(f.turns(&message.operation_id), 0);
    assert!(f.store.operation(&message.operation_id).unwrap().is_none());
    assert_eq!(
        f.outcome().failure_code,
        Some(WebhookFailureCode::HookRevoked)
    );
}

#[test]
fn the_roster_names_why_a_run_cannot_take_a_projects_call() {
    let mut f = fixture("webhook roster");
    let project = f.project.clone();
    let live = f.run_target();
    assert_eq!(f.state.webhook_target_refusal(&project, &live), None);
    assert_eq!(
        f.state.webhook_target_refusal("proj-other", &live),
        Some(WebhookFailureCode::TargetMismatch)
    );
    let mut gone_agent = live.clone();
    gone_agent.agent_id = "agent-deleted".into();
    assert_eq!(
        f.state.webhook_target_refusal(&project, &gone_agent),
        Some(WebhookFailureCode::TargetMissing)
    );
    let mut gone_run = live.clone();
    gone_run.entity_id = "run-unknown".into();
    assert_eq!(
        f.state.webhook_target_refusal(&project, &gone_run),
        Some(WebhookFailureCode::TargetMissing)
    );
    f.state.runs.get_mut(&f.run).unwrap().run.state = crate::run::RunState::Merged;
    assert_eq!(
        f.state.webhook_target_refusal(&project, &live),
        Some(WebhookFailureCode::TargetClosed)
    );
}

#[test]
fn a_claim_refuses_a_closed_run_before_any_script() {
    let mut f = fixture("webhook closed at claim");
    let registry = f.hook();
    f.store.webhook_accept(&f.sealed()).unwrap();
    f.state.runs.get_mut(&f.run).unwrap().run.state = crate::run::RunState::Abandoned;
    let claim = ClaimTargets::new(&registry, &f.state);
    let claimed = WebhookInbox::new(&f.store)
        .claim(2_000, 60_000, &claim)
        .unwrap();
    assert!(claimed.is_none());
    assert_eq!(
        f.outcome().failure_code,
        Some(WebhookFailureCode::TargetClosed)
    );
}
