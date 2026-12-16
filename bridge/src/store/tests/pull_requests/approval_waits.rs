use super::*;
use crate::store::{
    ApprovalState, ConditionalEdge, DeliveryIntent, DependencyCondition, WaitingOnEdge,
};
use crate::tracker::{Assignee, TaskComment};
use serde_json::json;

const PROJECT: &str = "/repo";

fn task(store: &Store, title: &str) -> Task {
    store
        .create_tracker_task(Task::drafted(PROJECT, title, Actor::User, NOW), &[])
        .unwrap()
}

fn assigned(agent_id: &str) -> Assignee {
    Assignee::Agent {
        agent_id: agent_id.into(),
    }
}

fn agent(agent_id: &str) -> Actor {
    Actor::Agent {
        agent_id: agent_id.into(),
    }
}

fn linked_review(
    store: &Store,
    work: &Task,
    workspace: &str,
    snapshot_id: &str,
) -> crate::reviews::records::Review {
    let mut request = request(workspace);
    request.author = Some("author".into());
    request.for_task_id = Some(work.id.clone());
    request.reviewer = Some(assigned("reviewer"));
    let mut opening = store
        .reserve_review_opening(PROJECT, workspace, request)
        .unwrap();
    let mut bound = binding();
    bound.dedicated_branch_ref = format!("refs/heads/review/{workspace}");
    bound.receiving_ref = bound.dedicated_branch_ref.clone();
    opening.bindings.push(bound);
    let opening = store
        .save_review_opening(&opening, opening.version)
        .unwrap();
    let mut snapshot = snapshot();
    snapshot.id = snapshot_id.into();
    store
        .publish_review_opening(PROJECT, workspace, opening.version, snapshot, &[])
        .unwrap()
}

fn wait(store: &Store, title: &str, prerequisites: &[(&Task, DependencyCondition)]) -> Task {
    let dependent = task(store, title);
    let edges = prerequisites
        .iter()
        .map(|(task, condition)| {
            WaitingOnEdge::Conditional(ConditionalEdge {
                task_id: task.id.clone(),
                condition: *condition,
            })
        })
        .collect::<Vec<_>>();
    store
        .edit_waiting_on_observed(&dependent, &edges, &[], &Actor::User, NOW)
        .unwrap()
        .current
        .task
}

fn opinion(
    store: &Store,
    review: &Task,
    author: Actor,
    snapshot_id: &str,
    comment_id: &str,
    verdict: &str,
) {
    let comment: TaskComment = serde_json::from_value(json!({
        "id":comment_id,"task_id":review.id,"author":author,"body":"Approved",
        "created_at":NOW,"opinion":{"snapshot_id":snapshot_id,"verdict":verdict}
    }))
    .unwrap();
    let current = store.load_tracker_task(&review.id).unwrap().unwrap();
    store
        .save_tracker_task_activity(&current, &[comment], &[])
        .unwrap();
}

fn settle(store: &Store) -> Vec<String> {
    while store.reconcile_waiting_on(10).unwrap().pending {}
    store
        .take_waiting_on_changes(100)
        .unwrap()
        .into_iter()
        .map(|(_, id)| id)
        .collect()
}

fn delivery(store: &Store, mut dependent: Task, assigner: Actor, author: &str) -> DeliveryIntent {
    dependent.assignee = Some(assigned(author));
    store
        .accept_delivery_intent(
            &dependent,
            &[],
            DeliveryIntent {
                id: String::new(),
                task_id: dependent.id.clone(),
                project_path: PROJECT.into(),
                generation: 0,
                target: json!(dependent.assignee),
                actor: assigner,
                sender: None,
                note: None,
                operation_id: String::new(),
                state: String::new(),
                reservation: json!(null),
                admitted: None,
                error: None,
            },
        )
        .unwrap()
}

fn approval(store: &Store, review: &Task, author: Actor, snapshot_id: &str, comment_id: &str) {
    opinion(store, review, author, snapshot_id, comment_id, "approve");
}

#[test]
fn approval_waits_release_the_synthetic_chain_without_releasing_done_waiters() {
    use DependencyCondition::{Done, ReviewApproved};
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let work = task(&store, "Prepare revision");
    let first = linked_review(&store, &work, "ws-review", "snapshot-1");
    let review = store.load_tracker_task(&first.task_id).unwrap().unwrap();
    let gate = task(&store, "Independent Done gate");
    let downstream = wait(
        &store,
        "Approval and Done",
        &[(&work, ReviewApproved), (&gate, Done)],
    );
    let exact = wait(&store, "Exact review", &[(&review, ReviewApproved)]);
    let done = wait(&store, "Integration only", &[(&work, Done)]);
    delivery(&store, work.clone(), agent("workspace-assigner"), "author");
    let intent = delivery(
        &store,
        exact.clone(),
        agent("workspace-assigner"),
        "downstream",
    );
    assert_eq!(intent.state, "waiting");
    settle(&store);

    assert_pending_review_custody(&store, &review, &downstream, &exact, &done);
    assert_deciding_approval_releases_only_approval_edges(&store, &review, &downstream, &done);
    let operation_id = supersede_approval_during_delivery(&store, &review, &intent);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    settle(&store);
    assert_eq!(
        store
            .current_delivery_intent(&exact.id)
            .unwrap()
            .unwrap()
            .state,
        "waiting"
    );
    assert!(
        store
            .waiting_on_summary(PROJECT, &exact.id)
            .unwrap()
            .blocked
    );
    approval(
        &store,
        &review,
        agent("reviewer"),
        "snapshot-received",
        "next-approval",
    );
    settle(&store);
    let next_claim = store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .unwrap();
    assert_eq!(next_claim.operation_id, operation_id);
}

fn assert_pending_review_custody(
    store: &Store,
    review: &Task,
    downstream: &Task,
    exact: &Task,
    done: &Task,
) {
    for waiter in [done, downstream, exact] {
        let summary = store.waiting_on_summary(PROJECT, &waiter.id).unwrap();
        assert_eq!(
            summary.waiting_on[0].responsible_actor,
            Some(assigned("reviewer"))
        );
    }
    approval(store, review, agent("author"), "snapshot-1", "advisory");
    assert!(
        store
            .waiting_on_summary(PROJECT, &exact.id)
            .unwrap()
            .blocked
    );
    opinion(
        store,
        review,
        agent("reviewer"),
        "snapshot-1",
        "deciding-1",
        "request_changes",
    );
    let changed = settle(store);
    assert!(changed.contains(&done.id));
    let changes_requested = store.waiting_on_summary(PROJECT, &done.id).unwrap();
    assert!(changes_requested.blocked);
    assert_eq!(
        changes_requested.waiting_on[0].responsible_actor,
        Some(assigned("author"))
    );
}

fn assert_deciding_approval_releases_only_approval_edges(
    store: &Store,
    review: &Task,
    downstream: &Task,
    done: &Task,
) {
    approval(
        store,
        &store.load_tracker_task(&review.id).unwrap().unwrap(),
        agent("reviewer"),
        "snapshot-1",
        "deciding-2",
    );
    let changed = settle(store);
    assert!(changed.contains(&downstream.id));
    assert!(changed.contains(&done.id));
    let mixed = store.waiting_on_summary(PROJECT, &downstream.id).unwrap();
    assert!(mixed.blocked);
    assert_eq!(
        mixed.waiting_on[0].resolved_by.as_deref(),
        Some("review_approved")
    );
    assert!(!mixed.waiting_on[1].resolved);
    let integration = store.waiting_on_summary(PROJECT, &done.id).unwrap();
    assert!(integration.blocked);
    assert_eq!(
        integration.waiting_on[0].approval_state,
        ApprovalState::Approved
    );
    assert_eq!(
        integration.waiting_on[0].owner_candidates[0].as_deref(),
        Some("workspace-assigner")
    );
}

fn supersede_approval_during_delivery(
    store: &Store,
    review: &Task,
    intent: &DeliveryIntent,
) -> String {
    let claimed = store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .unwrap();
    let approved = store.load_review(&review.id).unwrap().unwrap();
    let (next, mut bindings) = received_snapshot();
    bindings[0]
        .dedicated_branch_ref
        .clone_from(&approved.bindings[0].dedicated_branch_ref);
    bindings[0]
        .receiving_ref
        .clone_from(&approved.bindings[0].receiving_ref);
    store
        .save_review_received_snapshot(&review.id, approved.version, next, &bindings)
        .unwrap();
    assert!(matches!(
        store.checkpoint_delivery_intent(
            &claimed.id,
            claimed.generation,
            json!(null),
            Some(json!({}))
        ),
        Err(StoreError::WaitingOnConflict)
    ));
    claimed.operation_id
}

#[test]
fn approval_waits_refuse_ambiguous_linked_reviews() {
    use DependencyCondition::ReviewApproved;
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let work = task(&store, "Two active reviews");
    let first = linked_review(&store, &work, "ws-1", "snapshot-1");
    let second = linked_review(&store, &work, "ws-2", "snapshot-2");
    let review = store.load_tracker_task(&first.task_id).unwrap().unwrap();
    let dependent = wait(&store, "Wait for work review", &[(&work, ReviewApproved)]);
    approval(&store, &review, agent("reviewer"), "snapshot-1", "deciding");
    let ambiguous = store.waiting_on_summary(PROJECT, &dependent.id).unwrap();
    assert!(ambiguous.blocked);
    assert_eq!(
        ambiguous.waiting_on[0].approval_state,
        ApprovalState::Ambiguous
    );
    store
        .finish_review(
            &second.task_id,
            second.version,
            &Actor::User,
            "abandoned extra review",
        )
        .unwrap();
    settle(&store);
    assert!(
        !store
            .waiting_on_summary(PROJECT, &dependent.id)
            .unwrap()
            .blocked
    );
}

#[test]
fn approval_waits_terminal_review_outcomes_preserve_merge_and_assess_closures() {
    use crate::tracker::{TaskEventKind, TimelineEntry};
    use DependencyCondition::{Done, ReviewApproved};
    for (terminal, exact_resolution) in [
        (PullRequestStatus::Closed, "close"),
        (PullRequestStatus::Rejected, "close"),
        (PullRequestStatus::Merged, "done"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let work = task(&store, "Open work");
        delivery(&store, work.clone(), agent("workspace-lead"), "author");
        let published = linked_review(&store, &work, "review-workspace", "revision");
        let review = store
            .load_tracker_task(&published.task_id)
            .unwrap()
            .unwrap();
        let exact = wait(&store, "Exact approval", &[(&review, ReviewApproved)]);
        let linked = wait(&store, "Linked approval", &[(&work, ReviewApproved)]);
        let done = wait(&store, "Legacy Done", &[(&review, Done)]);
        let work_done = wait(&store, "Finish the underlying work", &[(&work, Done)]);
        approval(&store, &review, Actor::User, "revision", "user-approval");
        settle(&store);
        assert!(
            !store
                .waiting_on_summary(PROJECT, &linked.id)
                .unwrap()
                .blocked
        );

        store
            .in_transaction(|tx| {
                crate::store::reviews::lifecycle::transition_in_tx(
                    tx,
                    &review.id,
                    terminal,
                    &Actor::User,
                    "Test terminal outcome",
                )
            })
            .unwrap();
        settle(&store);
        let exact = store.waiting_on_summary(PROJECT, &exact.id).unwrap();
        assert_eq!(
            exact.waiting_on[0].resolved_by.as_deref(),
            Some(exact_resolution)
        );
        assert_eq!(
            store
                .waiting_on_summary(PROJECT, &done.id)
                .unwrap()
                .waiting_on[0]
                .resolved_by
                .as_deref(),
            Some(exact_resolution)
        );
        if terminal != PullRequestStatus::Merged {
            let history = store.load_tracker_timeline(&done.id).unwrap();
            assert!(history.iter().any(|entry| matches!(
                entry, TimelineEntry::Event(event)
                    if event.kind == TaskEventKind::Unblocked
                    && event.payload["closed_without_done_task_ids"] == json!([review.id])
            )));
        }
        if terminal == PullRequestStatus::Merged {
            let remaining = store.waiting_on_summary(PROJECT, &work_done.id).unwrap();
            assert!(remaining.blocked);
            assert_eq!(
                remaining.waiting_on[0].approval_state,
                ApprovalState::Merged
            );
            assert_eq!(
                remaining.waiting_on[0].responsible_actor,
                Some(assigned("author"))
            );
            assert!(remaining.waiting_on[0]
                .owner_candidates
                .iter()
                .all(Option::is_none));
            assert_eq!(
                store.load_tracker_task(&work.id).unwrap().unwrap().status,
                work.status
            );
            assert!(
                !store
                    .waiting_on_summary(PROJECT, &linked.id)
                    .unwrap()
                    .blocked
            );
            let blocks = store.load_tracker_timeline(&linked.id).unwrap().into_iter()
                .filter(|entry| matches!(entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::Blocked))
                .count();
            assert_eq!(blocks, 1, "merge must not introduce a second blocked event");
        }
    }
}

#[test]
fn approval_waits_user_reviewer_hands_off_to_linked_work_assigner() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let work = task(&store, "Agent-held work");
    delivery(&store, work.clone(), agent("workspace-lead"), "author");
    let published = linked_review(&store, &work, "review", "revision");
    let mut review = store
        .load_tracker_task(&published.task_id)
        .unwrap()
        .unwrap();
    review.assignee = Some(Assignee::User);
    store.save_tracker_task_activity(&review, &[], &[]).unwrap();
    let dependent = wait(
        &store,
        "Wait for landing",
        &[(&review, DependencyCondition::Done)],
    );
    let pending = store.waiting_on_summary(PROJECT, &dependent.id).unwrap();
    assert_eq!(
        pending.waiting_on[0].responsible_actor,
        Some(Assignee::User)
    );
    approval(&store, &review, Actor::User, "revision", "user-approval");
    let approved = store.waiting_on_summary(PROJECT, &dependent.id).unwrap();
    assert!(approved.blocked);
    assert_eq!(
        approved.waiting_on[0].owner_candidates[0].as_deref(),
        Some("workspace-lead")
    );
}
