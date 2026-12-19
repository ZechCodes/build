use super::*;
use crate::store::DeliveryIntent;
use crate::tracker::{Actor, Assignee, Task, TaskEvent, TaskEventKind};
use serde_json::json;

const PROJECT: &str = "/durable-delivery";
const NOW: &str = "2026-10-12T20:00:00Z";

fn assignment(store: &Store) -> (Task, DeliveryIntent) {
    let mut task = store
        .create_tracker_task(Task::drafted(PROJECT, "brief", Actor::User, NOW), &[])
        .unwrap();
    task.assignee = Some(Assignee::Agent {
        agent_id: "agent-1".into(),
    });
    let intent = DeliveryIntent {
        id: String::new(),
        task_id: task.id.clone(),
        project_path: PROJECT.into(),
        generation: 0,
        target: json!({"kind":"agent","agent_id":"agent-1"}),
        actor: Actor::User,
        sender: None,
        note: Some("original note".into()),
        operation_id: String::new(),
        state: "queued".into(),
        reservation: serde_json::Value::Null,
        admitted: None,
        error: None,
    };
    let event = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Assigned,
        json!({}),
        NOW,
    );
    let intent = store
        .accept_delivery_intent(&task, &[event], intent)
        .unwrap();
    (store.load_tracker_task(&task.id).unwrap().unwrap(), intent)
}

pub(super) fn freeze_post(
    store: &Store,
    task: &Task,
    intent: &DeliveryIntent,
    owner: &str,
) -> (PersistedPlan, crate::operation::OperationReceipt) {
    let mut plan = super::support::plan_record(owner);
    let agent = &mut plan.agents[0];
    agent.thread.post_user("frozen assignment", None, NOW);
    let envelope = crate::thread::TaskEnvelope {
        task_id: task.id.clone(),
        number: task.number,
        title: task.title.clone(),
        links: task.links.clone(),
    };
    let crate::thread::ThreadItem::Message(message) = agent.thread.items.last_mut().unwrap() else {
        panic!("fixture posted a message");
    };
    message.from_task = Some(Box::new(envelope.clone()));
    let message = message.clone();
    let mut receipt = super::support::queued_operation(&intent.operation_id, 1);
    receipt.entity_id = owner.into();
    receipt.agent_id = agent.id.clone();
    receipt.conversation_id = agent.conversation_id().into();
    let params = json!({"entity_id":owner,"agent_id":receipt.agent_id,
        "conversation_id":receipt.conversation_id,"thread_id":agent.thread.id,
        "body":"frozen assignment","operation_id":intent.operation_id});
    receipt.request_hash = crate::operation::thread_post_request_hash(
        &params,
        owner,
        &receipt.agent_id,
        &receipt.conversation_id,
    );
    let delivery = receipt.delivery.as_mut().unwrap();
    delivery.owner_id = owner.into();
    delivery.agent_id = receipt.agent_id.clone();
    delivery.payload.as_mut().unwrap().messages = vec![message];
    store
        .checkpoint_delivery_intent(
            &intent.id,
            intent.generation,
            json!({}),
            Some(json!({
                "params":params,"envelope":envelope,"sender":null,"requester":null,
                "intent_id":intent.id,"generation":intent.generation,
            })),
        )
        .unwrap();
    (plan, receipt)
}

#[test]
fn deferred_dispatch_retry_freezes_message() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (mut task, intent) = assignment(&store);
    assert!(store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .is_some());
    let reservation = json!({"workspace_id":"workspace-reserved","agent_id":"agent-1"});
    let admitted = json!({"body":"original brief","thread_id":"thread-1","generation":4,"closed_without_done":["task-closed"]});
    store
        .checkpoint_delivery_intent(
            &intent.id,
            intent.generation,
            reservation.clone(),
            Some(admitted.clone()),
        )
        .unwrap();
    store
        .fail_delivery_intent(&intent.id, intent.generation, "temporary refusal")
        .unwrap();
    task.title = "renamed after admission".into();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    let retry = store.retry_delivery_intent(&intent.id).unwrap();
    assert_eq!(retry.operation_id, intent.operation_id);
    assert_eq!(retry.reservation, reservation);
    assert_eq!(retry.admitted, Some(admitted.clone()));
    assert!(store
        .checkpoint_delivery_intent(
            &intent.id,
            intent.generation,
            json!({"workspace_id":"replacement"}),
            Some(admitted.clone())
        )
        .is_err());
    assert!(store
        .checkpoint_delivery_intent(
            &intent.id,
            intent.generation,
            reservation.clone(),
            Some(json!({"body":"changed"}))
        )
        .is_err());
    store
        .checkpoint_delivery_intent(&intent.id, intent.generation, reservation, Some(admitted))
        .unwrap();
}

#[test]
fn durable_delivery_generation_and_live_graph_fence_saved_work() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (task, first) = assignment(&store);
    let blocker = store
        .create_tracker_task(Task::drafted(PROJECT, "blocker", Actor::User, NOW), &[])
        .unwrap();
    store
        .edit_waiting_on(
            PROJECT,
            &task.id,
            std::slice::from_ref(&blocker.id),
            &[],
            &Actor::User,
            NOW,
        )
        .unwrap();
    assert!(!store
        .delivery_intent_is_current(&first.id, first.generation)
        .unwrap());
    let current = store.load_tracker_task(&task.id).unwrap().unwrap();
    let second = store
        .accept_delivery_intent(
            &current,
            &[],
            DeliveryIntent {
                id: String::new(),
                operation_id: String::new(),
                ..first.clone()
            },
        )
        .unwrap();
    assert!(second.generation > first.generation);
    assert!(!store
        .delivery_authority_current(&first.id, first.generation)
        .unwrap());
    assert_eq!(second.state, "waiting");
    store
        .edit_waiting_on(PROJECT, &task.id, &[], &[blocker.id], &Actor::User, NOW)
        .unwrap();
    assert_eq!(store.delivery_intents_ready(1).unwrap().len(), 1);
    assert!(store
        .delivery_intent_is_current(&second.id, second.generation)
        .unwrap());
    let mut unassigned = store.load_tracker_task(&task.id).unwrap().unwrap();
    unassigned.assignee = None;
    store
        .save_tracker_task_activity(&unassigned, &[], &[])
        .unwrap();
    assert!(!store
        .delivery_authority_current(&second.id, second.generation)
        .unwrap());
    assert!(store.delivery_intents_ready(1).unwrap().is_empty());
}

#[test]
fn delivery_receipt_recovery_keeps_reblocked_task_column_and_timeline() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (mut task, intent) = assignment(&store);
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap();
    let (plan, receipt) = freeze_post(&store, &task, &intent, "owner-delivery");
    store
        .accept_thread_post("owner-delivery", &plan.agents, &receipt)
        .unwrap();
    assert!(store
        .transition_operation(
            &intent.operation_id,
            receipt.status,
            crate::operation::OperationStatus::Delivered,
            None,
        )
        .unwrap());
    let accepted = store.operation(&intent.operation_id).unwrap().unwrap();
    assert!(accepted.delivery.is_none());
    let blocker = store
        .create_tracker_task(
            Task::drafted(PROJECT, "reopened blocker", Actor::User, NOW),
            &[],
        )
        .unwrap();
    store
        .edit_waiting_on(PROJECT, &task.id, &[blocker.id], &[], &Actor::User, NOW)
        .unwrap();
    assert!(!store
        .delivery_intent_is_current(&intent.id, intent.generation)
        .unwrap());
    assert_eq!(store.delivery_intents_ready(1).unwrap().len(), 1);
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    let before = task.status.clone();
    task.status = "in_progress".into();
    let moved = TaskEvent::new(
        &task.id,
        Actor::Build,
        TaskEventKind::Moved,
        json!({"from":before,"to":"in_progress"}),
        NOW,
    );
    let dispatched = TaskEvent::new(
        &task.id,
        Actor::Build,
        TaskEventKind::Dispatched,
        json!({"operation_id":intent.operation_id}),
        NOW,
    );
    assert!(store
        .settle_delivery_intent(
            &intent.id,
            intent.generation,
            &task,
            &[moved, dispatched.clone()],
        )
        .unwrap());
    assert!(!store
        .settle_delivery_intent(&intent.id, intent.generation, &task, &[dispatched])
        .unwrap());
    assert_eq!(
        store.operation(&intent.operation_id).unwrap(),
        Some(accepted)
    );
    assert_eq!(
        store.load_tracker_task(&task.id).unwrap().unwrap().status,
        before
    );
    let timeline = store.load_tracker_timeline(&task.id).unwrap();
    assert!(!timeline.iter().any(|entry| matches!(entry, crate::tracker::TimelineEntry::Event(event) if event.kind == TaskEventKind::Moved && event.payload["to"] == "in_progress")), "receipt recovery cannot record a column move it refused");
    assert_eq!(
        timeline
            .iter()
            .filter(
                |entry| matches!(entry, crate::tracker::TimelineEntry::Event(event)
                if event.kind == TaskEventKind::Dispatched)
            )
            .count(),
        1
    );
    assert!(store.delivery_intents_ready(1).unwrap().is_empty());
}

#[test]
fn retry_keeps_an_accepted_receipt_discoverable_after_a_failed_settlement_and_reblock() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (intent, receipt) = reblocked_accepted_delivery(&store);
    assert!(store
        .fail_delivery_intent(&intent.id, intent.generation, "settlement save failed")
        .unwrap());

    let retry = store.retry_delivery_intent(&intent.id).unwrap();
    assert_eq!(
        retry.state, "queued",
        "an accepted receipt can settle while reblocked"
    );
    assert_eq!(retry.operation_id, intent.operation_id);
    assert_eq!(retry.generation, intent.generation);
    assert_eq!(store.delivery_intents_ready(1).unwrap()[0].id, intent.id);
    assert_eq!(
        store.operation(&intent.operation_id).unwrap(),
        Some(receipt)
    );
}

#[test]
fn delivery_discovers_a_legacy_waiting_retry_with_an_accepted_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (intent, receipt) = reblocked_accepted_delivery(&store);
    // Older retries rewrote a failed intent to waiting whenever it reblocked,
    // even with an accepted receipt already in the operation journal.
    store
        .writer_for_test()
        .execute(
            "UPDATE tracker_delivery_intents SET state='waiting',
         record=json_set(record, '$.state', 'waiting') WHERE id=?1",
            [&intent.id],
        )
        .unwrap();

    let ready = store.delivery_intents_ready(1).unwrap();
    assert_eq!(
        ready.first().map(|saved| saved.id.as_str()),
        Some(intent.id.as_str())
    );
    let claimed = store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .unwrap();
    assert_eq!(claimed.state, "provisioning");
    assert_eq!(
        store.operation(&intent.operation_id).unwrap(),
        Some(receipt)
    );
}

fn reblocked_accepted_delivery(
    store: &Store,
) -> (DeliveryIntent, crate::operation::OperationReceipt) {
    let (task, intent) = assignment(store);
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap();
    let (plan, receipt) = freeze_post(store, &task, &intent, "owner-recovery");
    store
        .accept_thread_post("owner-recovery", &plan.agents, &receipt)
        .unwrap();
    let blocker = store
        .create_tracker_task(
            Task::drafted(PROJECT, "Reopened blocker", Actor::User, NOW),
            &[],
        )
        .unwrap();
    store
        .edit_waiting_on(PROJECT, &task.id, &[blocker.id], &[], &Actor::User, NOW)
        .unwrap();
    (intent, receipt)
}

#[test]
fn delivery_admission_fences_graph_writes_and_failed_retry() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (task, intent) = assignment(&store);
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap();
    let (plan, receipt) = freeze_post(&store, &task, &intent, "owner-fenced");
    let blocker = store
        .create_tracker_task(Task::drafted(PROJECT, "new blocker", Actor::User, NOW), &[])
        .unwrap();
    store
        .edit_waiting_on(
            PROJECT,
            &task.id,
            std::slice::from_ref(&blocker.id),
            &[],
            &Actor::User,
            NOW,
        )
        .unwrap();
    assert!(store
        .accept_thread_post("owner-fenced", &plan.agents, &receipt)
        .is_err());
    assert!(store.operation(&intent.operation_id).unwrap().is_none());
    assert!(store.thread_items(&plan.agents[0].id).unwrap().is_empty());
    assert!(store.delivery_intents_ready(1).unwrap().is_empty());
    store
        .edit_waiting_on(PROJECT, &task.id, &[], &[blocker.id], &Actor::User, NOW)
        .unwrap();
    store
        .fail_delivery_intent(&intent.id, intent.generation, "target unavailable")
        .unwrap();
    assert!(store
        .accept_thread_post("owner-fenced", &plan.agents, &receipt)
        .is_err());
    store.retry_delivery_intent(&intent.id).unwrap();
    store
        .accept_thread_post("owner-fenced", &plan.agents, &receipt)
        .unwrap();
    let mut unassigned = store.load_tracker_task(&task.id).unwrap().unwrap();
    unassigned.assignee = None;
    store
        .save_tracker_task_activity(&unassigned, &[], &[])
        .unwrap();
    assert_eq!(
        store
            .accept_thread_post("owner-fenced", &plan.agents, &receipt)
            .unwrap(),
        receipt,
        "a revoked generation can reconcile its prior receipt without posting again"
    );
}

#[test]
fn delivery_admission_binds_frozen_payload_address_and_origin() {
    for changed in [
        "body",
        "owner",
        "agent",
        "conversation",
        "method",
        "requester",
        "envelope",
        "sender",
    ] {
        refused_frozen_change(changed);
    }
}

fn refused_frozen_change(changed: &str) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (task, intent) = assignment(&store);
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap();
    let (plan, original) = freeze_post(&store, &task, &intent, "owner-origin");
    let mut forged = original.clone();
    forge_frozen_receipt(&mut forged, changed);
    assert!(
        store
            .accept_thread_post("owner-origin", &plan.agents, &forged)
            .is_err(),
        "{changed} bypassed immutable admission"
    );
    assert!(store.operation(&intent.operation_id).unwrap().is_none());
    assert!(store.thread_items(&plan.agents[0].id).unwrap().is_empty());
    store
        .accept_thread_post("owner-origin", &plan.agents, &original)
        .unwrap();
    assert_eq!(
        store.operation(&intent.operation_id).unwrap().unwrap(),
        original
    );
}

fn forge_frozen_receipt(receipt: &mut crate::operation::OperationReceipt, changed: &str) {
    match changed {
        "body" => receipt.request_hash = "hash of caller substituted body".into(),
        "owner" => receipt.entity_id = "foreign-owner".into(),
        "agent" => receipt.agent_id = "foreign-agent".into(),
        "conversation" => receipt.conversation_id = "foreign-conversation".into(),
        "method" => receipt.method = "forged.method".into(),
        "requester" => {
            receipt.requested_by = Some(crate::operation::OperationRequester {
                entity_id: "foreign-sender-owner".into(),
                agent_id: "foreign-sender".into(),
                conversation_id: "foreign-sender-conversation".into(),
            })
        }
        other => forge_message_origin(receipt, other),
    }
}

fn forge_message_origin(receipt: &mut crate::operation::OperationReceipt, changed: &str) {
    let message = &mut receipt
        .delivery
        .as_mut()
        .unwrap()
        .payload
        .as_mut()
        .unwrap()
        .messages[0];
    match changed {
        "envelope" => {
            message.from_task.as_mut().unwrap().title = "substituted task envelope".into()
        }
        "sender" => {
            message.from_agent = Some(Box::new(crate::thread::AgentIdentity::new("forged-sender")))
        }
        _ => unreachable!("unknown forged field"),
    }
}

#[test]
fn moving_waiting_creating_assignment_to_ready_preserves_armed_generation() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (mut task, mut blocker, intent) = waiting_creating_assignment(&store);
    assert_eq!(intent.state, "waiting");
    assert!(task.assignee.is_none());
    task.status = "ready".into();
    let moved = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Moved,
        json!({"from":"backlog","to":"ready"}),
        NOW,
    );
    store
        .save_tracker_task_activity(&task, &[], &[moved])
        .unwrap();
    assert_waiting_intent_stays_armed(&store, &intent);
    blocker.status = "done".into();
    store
        .save_tracker_task_activity(&blocker, &[], &[])
        .unwrap();
    while store.reconcile_waiting_on(100).unwrap().pending {}
    assert_eq!(
        store
            .load_delivery_intent(&intent.id)
            .unwrap()
            .unwrap()
            .state,
        "queued"
    );
    assert!(store
        .delivery_authority_current(&intent.id, intent.generation)
        .unwrap());
    let queued = store.delivery_intents_ready(100).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].id, intent.id);
    assert_eq!(queued[0].generation, intent.generation);
    assert_eq!(
        store.load_tracker_task(&task.id).unwrap().unwrap().status,
        "ready"
    );
}

fn waiting_creating_assignment(store: &Store) -> (Task, Task, DeliveryIntent) {
    let task = store
        .create_tracker_task(
            Task::drafted(PROJECT, "waiting for an agent", Actor::User, NOW),
            &[],
        )
        .unwrap();
    let blocker = store
        .create_tracker_task(
            Task::drafted(PROJECT, "prerequisite", Actor::User, NOW),
            &[],
        )
        .unwrap();
    store
        .edit_waiting_on(
            PROJECT,
            &task.id,
            std::slice::from_ref(&blocker.id),
            &[],
            &Actor::User,
            NOW,
        )
        .unwrap();
    let task = store.load_tracker_task(&task.id).unwrap().unwrap();
    let assigned = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Assigned,
        json!({}),
        NOW,
    );
    let intent = store
        .accept_delivery_intent(
            &task,
            &[assigned],
            DeliveryIntent {
                id: String::new(),
                task_id: task.id.clone(),
                project_path: PROJECT.into(),
                generation: 0,
                target: json!({"kind":"new_agent","workspace_id":"existing-workspace"}),
                actor: Actor::User,
                sender: None,
                note: None,
                operation_id: String::new(),
                state: String::new(),
                reservation: serde_json::Value::Null,
                admitted: None,
                error: None,
            },
        )
        .unwrap();
    (
        store.load_tracker_task(&task.id).unwrap().unwrap(),
        blocker,
        intent,
    )
}

fn assert_waiting_intent_stays_armed(store: &Store, intent: &DeliveryIntent) {
    let waiting = store.load_delivery_intent(&intent.id).unwrap().unwrap();
    assert_eq!(waiting.state, "waiting");
    assert_eq!(waiting.generation, intent.generation);
    assert_eq!(waiting.operation_id, intent.operation_id);
    assert_eq!(waiting.target, intent.target);
    assert!(store
        .delivery_authority_current(&intent.id, intent.generation)
        .unwrap());
    assert!(store.delivery_intents_ready(100).unwrap().is_empty());
}

#[tokio::test]
async fn pending_provisioning_does_not_self_wake_idle_reconciliation() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::new(root.path()).unwrap();
    let (_, intent) = assignment(&store);
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .unwrap();
    while store.reconcile_waiting_on(100).unwrap().pending {}
    while !store.take_waiting_on_changes(100).unwrap().is_empty() {}
    let wakeup = &store.waiting_on_wakeup;
    // Drain the legitimate assignment/claim wake before simulating idle polls.
    let _ = tokio::time::timeout(std::time::Duration::from_millis(20), wakeup.notified()).await;
    let mut immediate_polls = 0;
    for _ in 0..8 {
        assert!(!store.reconcile_waiting_on(100).unwrap().pending);
        assert!(store.take_waiting_on_changes(100).unwrap().is_empty());
        if tokio::time::timeout(std::time::Duration::from_millis(20), wakeup.notified())
            .await
            .is_err()
        {
            break;
        }
        immediate_polls += 1;
    }
    assert_eq!(
        immediate_polls, 0,
        "idle polls must wait despite an in-flight provisioning job"
    );
    store
        .in_transaction(|tx| {
            tx.execute(
                "INSERT INTO meta(key,value) VALUES('unrelated-write','1')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(20), wakeup.notified())
            .await
            .is_err(),
        "unrelated committed writes cannot advance provisioning"
    );
    // New assignment work still wakes immediately while the old job is held.
    assignment(&store);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(20), wakeup.notified())
            .await
            .is_ok()
    );
}

#[test]
fn approval_waits_fence_frozen_assignment_at_receipt_admission() {
    use crate::reviews::model::ReviewSnapshot;
    use crate::store::{ConditionalEdge, DependencyCondition, WaitingOnEdge};
    use crate::tracker::TaskComment;

    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let review = store
        .create_tracker_task(
            Task::drafted(PROJECT, "Review pending", Actor::User, NOW),
            &[],
        )
        .unwrap();
    let snapshot = ReviewSnapshot {
        publication: None,
        id: "approved-revision".into(),
        number: 0,
        created_at: NOW.into(),
        author: Actor::Build,
        directories: Vec::new(),
    };
    store
        .save_review_snapshot(&review.id, "review-workspace", 0, snapshot.clone())
        .unwrap();
    let approve = |id: &str, snapshot_id: &str| {
        let opinion: TaskComment = serde_json::from_value(json!({
            "id":id,"task_id":review.id,"author":{"kind":"user"},"body":"Approved","created_at":NOW,
            "opinion":{"snapshot_id":snapshot_id,"verdict":"approve"}
        }))
        .unwrap();
        store
            .save_tracker_task_activity(&review, &[opinion], &[])
            .unwrap();
    };
    let (task, intent) = assignment(&store);
    store
        .edit_waiting_on_observed(
            &task,
            &[WaitingOnEdge::Conditional(ConditionalEdge {
                task_id: review.id.clone(),
                condition: DependencyCondition::ReviewApproved,
            })],
            &[],
            &Actor::User,
            NOW,
        )
        .unwrap();
    approve("approval-1", "approved-revision");
    while store.reconcile_waiting_on(100).unwrap().pending {}
    assert!(store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .is_some());
    let (plan, receipt) = freeze_post(&store, &task, &intent, "owner-approval-fence");
    store
        .save_review_snapshot(
            &review.id,
            "review-workspace",
            1,
            ReviewSnapshot {
                id: "replacement-revision".into(),
                ..snapshot
            },
        )
        .unwrap();
    // Check the receipt boundary before the watcher gets a chance to reblock.
    assert!(matches!(
        store.accept_thread_post("owner-approval-fence", &plan.agents, &receipt),
        Err(StoreError::WaitingOnInvalid(_))
    ));
    assert!(store.operation(&intent.operation_id).unwrap().is_none());

    approve("approval-2", "replacement-revision");
    while store.reconcile_waiting_on(100).unwrap().pending {}
    store
        .accept_thread_post("owner-approval-fence", &plan.agents, &receipt)
        .unwrap();
    assert!(store.operation(&intent.operation_id).unwrap().is_some());
}

#[test]
fn delivery_failure_rechecks_a_blocker_that_arrived_after_authorization() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (task, intent) = assignment(&store);
    assert!(store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .is_some());
    assert!(store
        .delivery_intent_is_current(&intent.id, intent.generation)
        .unwrap());

    let blocker = store
        .create_tracker_task(
            Task::drafted(PROJECT, "Late blocker", Actor::User, NOW),
            &[],
        )
        .unwrap();
    store
        .edit_waiting_on(PROJECT, &task.id, &[blocker.id], &[], &Actor::User, NOW)
        .unwrap();
    assert!(store
        .delivery_authority_current(&intent.id, intent.generation)
        .unwrap());
    assert!(store.operation(&intent.operation_id).unwrap().is_none());
    store
        .fail_delivery_intent(&intent.id, intent.generation, "stale worker failure")
        .unwrap();

    let saved = store.load_delivery_intent(&intent.id).unwrap().unwrap();
    assert_eq!(saved.generation, intent.generation);
    assert_eq!(saved.state, "waiting");
    assert!(saved.error.is_none());
    assert!(!store
        .load_tracker_timeline(&task.id)
        .unwrap()
        .iter()
        .any(|entry| matches!(
            entry,
            crate::tracker::TimelineEntry::Event(event)
                if event.kind == TaskEventKind::DispatchFailed
        )));
    assert!(store.delivery_notices_ready(20).unwrap().is_empty());
}

#[test]
fn a_saved_delivery_receipt_can_settle_while_the_same_intent_has_a_failure() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (task, intent) = assignment(&store);
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap();
    let (plan, receipt) = freeze_post(&store, &task, &intent, "owner-racing-failure");
    store
        .accept_thread_post("owner-racing-failure", &plan.agents, &receipt)
        .unwrap();

    let blocker = store
        .create_tracker_task(
            Task::drafted(PROJECT, "Blocker after the receipt", Actor::User, NOW),
            &[],
        )
        .unwrap();
    store
        .edit_waiting_on(PROJECT, &task.id, &[blocker.id], &[], &Actor::User, NOW)
        .unwrap();
    store
        .fail_delivery_intent(&intent.id, intent.generation, "worker interrupted")
        .unwrap();
    assert_eq!(
        store
            .load_delivery_intent(&intent.id)
            .unwrap()
            .unwrap()
            .state,
        "failed"
    );

    let current = store.load_tracker_task(&task.id).unwrap().unwrap();
    let dispatched = TaskEvent::new(
        &task.id,
        Actor::Build,
        TaskEventKind::Dispatched,
        json!({"operation_id": intent.operation_id}),
        NOW,
    );
    assert!(store
        .settle_delivery_intent(
            &intent.id,
            intent.generation,
            &current,
            std::slice::from_ref(&dispatched),
        )
        .unwrap());
    assert!(store.retry_delivery_intent(&intent.id).is_err());
    store
        .fail_delivery_intent(&intent.id, intent.generation, "another old failure")
        .unwrap();
    assert!(!store
        .settle_delivery_intent(&intent.id, intent.generation, &current, &[dispatched])
        .unwrap());
    let settled = store.load_delivery_intent(&intent.id).unwrap().unwrap();
    assert_eq!(settled.state, "delivered");
    assert!(settled.error.is_none());
    assert_eq!(
        store.operation(&intent.operation_id).unwrap(),
        Some(receipt)
    );
    assert_eq!(
        store
            .load_tracker_timeline(&task.id)
            .unwrap()
            .iter()
            .filter(|entry| {
                matches!(entry, crate::tracker::TimelineEntry::Event(event)
            if event.kind == TaskEventKind::Dispatched)
            })
            .count(),
        1
    );
}

#[test]
fn frozen_delivery_cannot_settle_before_the_receipt_is_durable() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (task, intent) = assignment(&store);
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap();
    let (plan, receipt) = freeze_post(&store, &task, &intent, "owner-no-receipt");
    let event = TaskEvent::new(
        &task.id,
        Actor::Build,
        TaskEventKind::Dispatched,
        json!({"operation_id": intent.operation_id}),
        NOW,
    );

    let dispatched = || {
        store
            .load_tracker_timeline(&task.id)
            .unwrap()
            .iter()
            .filter(|entry| {
                matches!(entry, crate::tracker::TimelineEntry::Event(event)
                    if event.kind == TaskEventKind::Dispatched)
            })
            .count()
    };
    let early = store.settle_delivery_intent(
        &intent.id,
        intent.generation,
        &task,
        std::slice::from_ref(&event),
    );
    let saved = store.load_delivery_intent(&intent.id).unwrap().unwrap();
    assert_eq!(saved.state, "provisioning", "{early:?}");
    assert!(saved.admitted.is_some());
    assert_eq!(dispatched(), 0);
    assert!(store.operation(&intent.operation_id).unwrap().is_none());
    assert!(early.is_err());

    store
        .accept_thread_post("owner-no-receipt", &plan.agents, &receipt)
        .unwrap();
    assert!(store
        .settle_delivery_intent(
            &intent.id,
            intent.generation,
            &task,
            std::slice::from_ref(&event)
        )
        .unwrap());
    assert!(!store
        .settle_delivery_intent(&intent.id, intent.generation, &task, &[event])
        .unwrap());
    assert_eq!(dispatched(), 1);
}

#[test]
fn delivery_failure_refreshes_an_assessment_changed_without_reblocking() {
    use crate::store::{ConditionalEdge, DependencyCondition, WaitingOnEdge};

    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (task, intent) = assignment(&store);
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap();
    freeze_post(&store, &task, &intent, "owner-stale-assessment");
    assert!(store
        .reset_stale_assessment(&intent.id, intent.generation)
        .unwrap()
        .is_none());

    let mut draft = Task::drafted(PROJECT, "Unmerged prerequisite", Actor::User, NOW);
    draft.state = crate::tracker::TaskState::Closed;
    let prerequisite = store.create_tracker_task(draft, &[]).unwrap();
    let edge = WaitingOnEdge::Conditional(ConditionalEdge {
        task_id: prerequisite.id,
        condition: DependencyCondition::ReviewApproved,
    });
    store
        .edit_waiting_on_observed(&task, &[edge], &[], &Actor::User, NOW)
        .unwrap();
    assert!(store
        .delivery_intent_is_current(&intent.id, intent.generation)
        .unwrap());

    assert!(!store
        .fail_delivery_intent(&intent.id, intent.generation, "stale assessment")
        .unwrap());
    let saved = store.load_delivery_intent(&intent.id).unwrap().unwrap();
    assert_eq!(saved.state, "provisioning");
    assert!(saved.admitted.is_none());
    assert!(store.delivery_notices_ready(1).unwrap().is_empty());
}
