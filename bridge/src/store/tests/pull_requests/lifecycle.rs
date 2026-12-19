use super::*;
use crate::tracker::{ReviewOpinion, ReviewVerdict, TaskComment, TaskEvent, TaskEventKind};

fn opinion(task_id: &str, author: Actor, verdict: ReviewVerdict) -> TaskComment {
    TaskComment {
        review_notice: None,
        id: crate::tracker::new_comment_id(),
        task_id: task_id.into(),
        author,
        body: "Review opinion".into(),
        anchor: None,
        reply_to: None,
        opinion: Some(Box::new(ReviewOpinion {
            snapshot_id: "snapshot-1".into(),
            verdict,
        })),
        mentions_user: false,
        ask_pending: false,
        notifies_user: false,
        refs: vec![],
        attachments: vec![],
        created_at: NOW.into(),
        author_context: None,
    }
}

fn record(
    store: &Store,
    review: &crate::reviews::records::Review,
    author: Actor,
    verdict: ReviewVerdict,
) {
    let task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    store
        .save_tracker_task_activity(&task, &[opinion(&task.id, author, verdict)], &[])
        .unwrap();
}

fn save_assignment(store: &Store, task: &Task) {
    let event = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Assigned,
        serde_json::json!({"assignee":task.assignee}),
        NOW,
    );
    store
        .save_tracker_task_activity(task, &[], &[event])
        .unwrap();
}

fn status(store: &Store, task_id: &str) -> PullRequestStatus {
    store
        .load_review(task_id)
        .unwrap()
        .unwrap()
        .pull_request
        .unwrap()
        .status
}

#[test]
fn opinions_use_latest_per_actor_and_request_changes_wins() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let mut task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    task.assignee = Some(crate::tracker::Assignee::Agent {
        agent_id: "reviewer".into(),
    });
    save_assignment(&store, &task);
    let other = Actor::Agent {
        agent_id: "reviewer".into(),
    };
    record(&store, &review, Actor::User, ReviewVerdict::Approve);
    assert_eq!(status(&store, &review.task_id), PullRequestStatus::Approved);
    record(
        &store,
        &review,
        other.clone(),
        ReviewVerdict::RequestChanges,
    );
    assert_eq!(
        status(&store, &review.task_id),
        PullRequestStatus::ChangesRequested
    );
    assert_eq!(
        store
            .load_tracker_task(&review.task_id)
            .unwrap()
            .unwrap()
            .status,
        "in_progress"
    );
    record(&store, &review, Actor::User, ReviewVerdict::Approve);
    assert_eq!(
        status(&store, &review.task_id),
        PullRequestStatus::ChangesRequested
    );
    record(&store, &review, other, ReviewVerdict::Approve);
    assert_eq!(status(&store, &review.task_id), PullRequestStatus::Approved);
    assert_eq!(
        store
            .load_tracker_task(&review.task_id)
            .unwrap()
            .unwrap()
            .status,
        "in_review"
    );
    assert_eq!(
        store.load_review(&review.task_id).unwrap().unwrap().version,
        review.version + 4
    );
}

#[test]
fn tracker_close_closes_active_pr_atomically() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let mut task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    task.set_status("closed", NOW);
    let event = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Closed,
        serde_json::json!({}),
        NOW,
    );
    store
        .save_tracker_task_activity(&task, &[], &[event])
        .unwrap();
    let closed = store.load_review(&task.id).unwrap().unwrap();
    assert_eq!(
        closed.pull_request.unwrap().status,
        PullRequestStatus::Closed
    );
    assert_eq!(closed.state, ReviewState::Completed);
    assert_eq!(
        store.load_tracker_task(&task.id).unwrap().unwrap().status,
        "closed"
    );
    assert_eq!(closed.completion.unwrap().description, "Task closed");
}

#[test]
fn terminal_startup_repair_uses_the_pr_outcome_over_the_old_board_column() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    store
        .finish_review(&review.task_id, review.version, &Actor::User, "Discarded")
        .unwrap();
    let history = store.load_tracker_timeline(&review.task_id).unwrap();
    let conn = store.connection();
    conn.execute(
        "DELETE FROM meta WHERE key='tracker_terminal_status_v1'",
        [],
    )
    .unwrap();
    conn.execute(
        "UPDATE tracker_tasks SET state='open',status='done',
        record=json_set(record,'$.state','open','$.status','done','$.done_at',?2,'$.closed_at',NULL)
        WHERE id=?1",
        rusqlite::params![review.task_id, NOW],
    )
    .unwrap();
    drop(conn);
    drop(store);

    let store = Store::new(home.path()).unwrap();
    let task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    assert_eq!(status(&store, &task.id), PullRequestStatus::Closed);
    assert_eq!(task.status, "closed");
    assert!(task.done_at.is_none());
    assert_eq!(history, store.load_tracker_timeline(&task.id).unwrap());
    assert!(!store
        .task_query_matches(
            &task.id,
            &crate::store::TaskQueryFilter {
                done_since: Some(0),
                ..Default::default()
            }
        )
        .unwrap());
}

#[test]
fn terminal_startup_repair_releases_a_waiting_assignment_without_a_historical_notice() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    store
        .finish_review(&review.task_id, review.version, &Actor::User, "Integrated")
        .unwrap();
    {
        let db = store.connection();
        db.execute(
            "DELETE FROM meta WHERE key='tracker_terminal_status_v1'",
            [],
        )
        .unwrap();
        db.execute(
            "UPDATE reviews SET record=json_set(record,'$.pull_request.status','merged')
            WHERE task_id=?1",
            [&review.task_id],
        )
        .unwrap();
        db.execute(
            "UPDATE tracker_tasks SET status='ready',state='open',
            record=json_set(record,'$.status','ready','$.state','open','$.closed_at',NULL)
            WHERE id=?1",
            [&review.task_id],
        )
        .unwrap();
    }
    let dependent = store
        .create_tracker_task(
            Task::drafted("/repo", "Waits on legacy review", Actor::User, NOW),
            &[],
        )
        .unwrap();
    store
        .edit_waiting_on(
            "/repo",
            &dependent.id,
            &[review.task_id],
            &[],
            &Actor::User,
            NOW,
        )
        .unwrap();
    let dependent = store.load_tracker_task(&dependent.id).unwrap().unwrap();
    let intent = store
        .accept_delivery_intent(
            &dependent,
            &[],
            crate::store::DeliveryIntent {
                id: String::new(),
                task_id: dependent.id.clone(),
                project_path: dependent.project_path.clone(),
                generation: 0,
                target: serde_json::json!({"kind":"new_agent"}),
                actor: Actor::User,
                sender: None,
                note: Some("Existing assignment".into()),
                operation_id: String::new(),
                state: String::new(),
                reservation: serde_json::Value::Null,
                admitted: None,
                error: None,
            },
        )
        .unwrap();
    assert_eq!(intent.state, "waiting");
    while store.reconcile_waiting_on(20).unwrap().pending {}
    let history = store.load_tracker_timeline(&dependent.id).unwrap();
    let notices = delivery_notice_count(&store);
    drop(store);

    let reopened_store = Store::new(home.path()).unwrap();
    let ready = reopened_store.delivery_intents_ready(10).unwrap();
    assert_eq!(ready.len(), 1);
    assert_eq!(ready[0].operation_id, intent.operation_id);
    assert_eq!(ready[0].state, "queued");
    let blocked: bool = reopened_store
        .connection()
        .query_row(
            "SELECT blocked FROM tracker_dependency_readiness WHERE task_id=?1",
            [&dependent.id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!blocked);
    assert_eq!(
        reopened_store.load_tracker_timeline(&dependent.id).unwrap(),
        history
    );
    assert_eq!(delivery_notice_count(&reopened_store), notices);
}

fn delivery_notice_count(store: &Store) -> i64 {
    store
        .connection()
        .query_row("SELECT COUNT(*) FROM tracker_delivery_notices", [], |row| {
            row.get(0)
        })
        .unwrap()
}

#[test]
fn opinion_on_closed_pr_is_rejected_without_writing_a_comment() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    store
        .finish_review(&review.task_id, review.version, &Actor::User, "Finished")
        .unwrap();
    let task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let before = store.load_tracker_timeline(&task.id).unwrap();
    assert!(store
        .save_tracker_task_activity(
            &task,
            &[opinion(&task.id, Actor::User, ReviewVerdict::Approve)],
            &[]
        )
        .is_err());
    assert_eq!(store.load_tracker_timeline(&task.id).unwrap(), before);
}

#[test]
fn new_snapshot_resets_opinions_and_historical_opinions_do_not_change_status() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    record(&store, &review, Actor::User, ReviewVerdict::Approve);
    let approved = store.load_review(&review.task_id).unwrap().unwrap();
    let mut next = snapshot();
    next.id = "snapshot-2".into();
    let fresh = store
        .save_review_received_snapshot(&review.task_id, approved.version, next, &review.bindings)
        .unwrap();
    assert_eq!(status(&store, &review.task_id), PullRequestStatus::Open);
    record(&store, &review, Actor::User, ReviewVerdict::RequestChanges);
    let after = store.load_review(&review.task_id).unwrap().unwrap();
    assert_eq!(after.pull_request.unwrap().status, PullRequestStatus::Open);
    assert_eq!(after.version, fresh.version);
    assert_eq!(after.snapshots.len(), 2);
}

#[test]
fn failed_opinion_write_leaves_review_task_and_timeline_untouched() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let before = store.load_tracker_timeline(&task.id).unwrap();
    store.fail_next_write();
    assert!(store
        .save_tracker_task_activity(
            &task,
            &[opinion(
                &task.id,
                Actor::User,
                ReviewVerdict::RequestChanges
            )],
            &[]
        )
        .is_err());
    assert_eq!(store.load_review(&task.id).unwrap().unwrap(), review);
    assert_eq!(store.load_tracker_task(&task.id).unwrap().unwrap(), task);
    assert_eq!(store.load_tracker_timeline(&task.id).unwrap(), before);
}

#[test]
fn explicit_opinion_checks_version_and_current_snapshot_and_preserves_history() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let approved = store
        .record_review_opinion(
            &review.task_id,
            review.version,
            &opinion(&review.task_id, Actor::User, ReviewVerdict::Approve),
        )
        .unwrap();
    assert!(matches!(
        store.record_review_opinion(
            &review.task_id,
            review.version,
            &opinion(&review.task_id, Actor::User, ReviewVerdict::RequestChanges)
        ),
        Err(StoreError::ReviewVersionConflict { .. })
    ));
    let mut next = snapshot();
    next.id = "snapshot-2".into();
    let fresh = store
        .save_review_received_snapshot(&review.task_id, approved.version, next, &review.bindings)
        .unwrap();
    assert!(store
        .record_review_opinion(
            &review.task_id,
            fresh.version,
            &opinion(&review.task_id, Actor::User, ReviewVerdict::Approve)
        )
        .is_err());
    assert_eq!(
        store.load_review(&review.task_id).unwrap().unwrap().version,
        fresh.version
    );
}

#[test]
fn ordinary_done_and_tracker_close_do_not_relabel_a_merged_pr() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    store
        .in_transaction(|tx| {
            crate::store::reviews::lifecycle::transition_in_tx(
                tx,
                &review.task_id,
                PullRequestStatus::Merged,
                &Actor::User,
                "Verified merge",
            )
        })
        .unwrap();
    let current = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    for next in ["in_progress", "closed"] {
        let mut task = current.clone();
        task.set_status(next, NOW);
        let event = TaskEvent::new(
            &task.id,
            Actor::User,
            TaskEventKind::Moved,
            serde_json::json!({"from":current.status, "to":next}),
            NOW,
        );
        assert!(store
            .save_tracker_task_activity(&task, &[], &[event])
            .is_err());
        assert_eq!(store.load_tracker_task(&task.id).unwrap().unwrap(), current);
    }
    assert_eq!(current.status, "done");
    assert_eq!(status(&store, &review.task_id), PullRequestStatus::Merged);
}

#[test]
fn merged_pr_cannot_reopen_and_done_never_invents_a_merge() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let mut task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    task.status = "done".into();
    let event = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Moved,
        serde_json::json!({"from":"in_review", "to":"done"}),
        NOW,
    );
    store
        .save_tracker_task_activity(&task, &[], &[event])
        .unwrap();
    let closed = store.load_review(&task.id).unwrap().unwrap();
    assert_eq!(
        closed.pull_request.as_ref().unwrap().status,
        PullRequestStatus::Closed
    );
    assert_eq!(
        closed.completion.as_ref().unwrap().description,
        "Marked done"
    );
    let mut fresh = snapshot();
    fresh.id = "reopened-snapshot".into();
    let reopened = store
        .reopen_review_received_snapshot(
            &task.id,
            closed.version,
            fresh,
            &review.bindings,
            &Actor::User,
        )
        .unwrap();
    let (merged, _) = store
        .in_transaction(|tx| {
            crate::store::reviews::lifecycle::transition_in_tx(
                tx,
                &task.id,
                PullRequestStatus::Merged,
                &Actor::User,
                "Verified merge",
            )
        })
        .unwrap();
    let mut refused = snapshot();
    refused.id = "refused-snapshot".into();
    assert!(store
        .reopen_review_received_snapshot(
            &task.id,
            merged.version,
            refused,
            &reopened.bindings,
            &Actor::User
        )
        .is_err());
    assert_eq!(store.load_review(&task.id).unwrap().unwrap(), merged);
}

#[test]
fn stale_ordinary_comment_preserves_concurrent_merge_and_tracker_closure() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let stale = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    store
        .in_transaction(|tx| {
            crate::store::reviews::lifecycle::transition_in_tx(
                tx,
                &review.task_id,
                PullRequestStatus::Merged,
                &Actor::User,
                "Verified merge",
            )
        })
        .unwrap();
    let before = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let mut comment = opinion(&review.task_id, Actor::User, ReviewVerdict::Approve);
    comment.opinion = None;
    let timeline = store.load_tracker_timeline(&stale.id).unwrap();
    assert!(matches!(
        store.save_tracker_task_activity(&stale, std::slice::from_ref(&comment), &[]),
        Err(StoreError::TaskTerminal(_))
    ));
    assert_eq!(store.load_tracker_timeline(&stale.id).unwrap(), timeline);
    let error = store
        .save_tracker_task_activity(&before, std::slice::from_ref(&comment), &[])
        .unwrap_err();
    assert!(matches!(error, StoreError::TaskTerminal(_)));
    assert!(store.load_tracker_comment(&comment.id).unwrap().is_none());
    let after = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    assert_eq!(after.status, before.status);
    assert_eq!(after.done_at, before.done_at);
    assert_eq!(after.state, before.state);
    assert_eq!(after.closed_at, before.closed_at);
    assert_eq!(status(&store, &review.task_id), PullRequestStatus::Merged);
}

#[test]
fn running_merge_blocks_history_deletion_before_any_pin_release() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let intent = store
        .reserve_review_merge("/repo", "merge-1", merge_request(&review))
        .unwrap();
    let releases = std::cell::Cell::new(0);
    assert!(store
        .delete_tracker_tasks_of_project("/repo", |_| {
            releases.set(releases.get() + 1);
            Ok(())
        })
        .is_err());
    assert_eq!(releases.get(), 0);
    assert_eq!(store.load_review(&review.task_id).unwrap().unwrap(), review);
    assert_eq!(
        store.load_review_merge_intent("/repo", "merge-1").unwrap(),
        Some(intent)
    );
    let other = store
        .create_tracker_task(Task::drafted("/other", "Other work", Actor::User, NOW), &[])
        .unwrap();
    store
        .delete_tracker_tasks_of_project("/other", |_| Ok(()))
        .unwrap();
    assert!(store.load_tracker_task(&other.id).unwrap().is_none());
}

#[test]
fn stale_read_backfill_preserves_merge_lifecycle_and_other_live_fields() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let mut stale = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let identity = crate::tracker::TaskAgentIdentity {
        agent_id: "reviewer".into(),
        name: Some("Reviewer".into()),
        project_role: None,
        ordinal: Some(1),
        workspace_id: None,
        workspace_name: None,
        provider: None,
        available: true,
    };
    stale.identities.insert("reviewer".into(), identity.clone());
    stale.done_at = Some("2000-01-01T00:00:00Z".into());
    stale.title = "Stale title".into();
    store
        .in_transaction(|tx| {
            crate::store::reviews::lifecycle::transition_in_tx(
                tx,
                &review.task_id,
                PullRequestStatus::Merged,
                &Actor::User,
                "Verified merge",
            )
        })
        .unwrap();
    let before = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let migrated = store.backfill_tracker_task(&stale).unwrap();
    assert_eq!(migrated.status, before.status);
    assert_eq!(migrated.done_at, before.done_at);
    assert_eq!(migrated.state, before.state);
    assert_eq!(migrated.title, before.title);
    assert_eq!(migrated.updated_at, before.updated_at);
    assert_eq!(migrated.identities.get("reviewer"), Some(&identity));
    assert_eq!(
        store.load_tracker_task(&review.task_id).unwrap().unwrap(),
        migrated
    );
}

#[test]
fn advisory_opinions_are_saved_without_deciding_status() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    record(
        &store,
        &review,
        Actor::Agent {
            agent_id: "advisory".into(),
        },
        ReviewVerdict::RequestChanges,
    );
    assert_eq!(status(&store, &review.task_id), PullRequestStatus::Open);
    record(&store, &review, Actor::User, ReviewVerdict::Approve);
    assert_eq!(status(&store, &review.task_id), PullRequestStatus::Approved);
    assert_eq!(
        store.load_review(&review.task_id).unwrap().unwrap().version,
        review.version + 2
    );
}

#[test]
fn reject_requires_deciding_reviewer_and_nonempty_reason_atomically() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let before = store.load_tracker_timeline(&review.task_id).unwrap();
    let mut comment = opinion(
        &task.id,
        Actor::Agent {
            agent_id: "advisory".into(),
        },
        ReviewVerdict::Reject,
    );
    assert!(store
        .save_tracker_task_activity(&task, &[comment.clone()], &[])
        .is_err());
    comment.author = Actor::User;
    comment.body = "  ".into();
    assert!(store
        .save_tracker_task_activity(&task, &[comment], &[])
        .is_err());
    assert_eq!(store.load_review(&task.id).unwrap().unwrap(), review);
    assert_eq!(store.load_tracker_timeline(&task.id).unwrap(), before);
}

#[test]
fn assigned_agent_rejects_and_rejected_review_can_reopen() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let mut task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    task.assignee = Some(crate::tracker::Assignee::Agent {
        agent_id: "reviewer".into(),
    });
    save_assignment(&store, &task);
    let task = store.load_tracker_task(&task.id).unwrap().unwrap();
    record_rejection_with_ask(&store, &task);
    let rejected = store.load_review(&task.id).unwrap().unwrap();
    assert_eq!(
        rejected.pull_request.as_ref().unwrap().status,
        PullRequestStatus::Rejected
    );
    assert_eq!(rejected.state, ReviewState::Completed);
    assert_eq!(
        rejected.completion.as_ref().unwrap().description,
        "Review opinion"
    );
    assert_eq!(
        store.load_tracker_task(&task.id).unwrap().unwrap().status,
        "closed"
    );
    assert_eq!(
        store.load_review_summary(&task.id).unwrap().unwrap().status,
        PullRequestStatus::Rejected
    );
    assert_eq!(rejected.bindings, review.bindings);
    assert!(rejected.actions.is_empty());
    let mut request = merge_request(&rejected);
    request.actor = Actor::Agent {
        agent_id: "author".into(),
    };
    let refusal = store
        .reserve_review_merge("/repo", "agent-merge-after-rejection", request)
        .unwrap_err();
    assert!(matches!(
        refusal,
        StoreError::ReviewPullRequestInvalid(message)
            if message.contains("The review is Rejected and must be reopened first.")
                && !message.contains("assign_task")
    ));
    let mut next = snapshot();
    next.id = "after-rejection".into();
    let reopened = store
        .reopen_review_received_snapshot(
            &task.id,
            rejected.version,
            next,
            &rejected.bindings,
            &Actor::User,
        )
        .unwrap();
    assert_eq!(
        reopened.pull_request.unwrap().status,
        PullRequestStatus::Open
    );
    assert!(reopened.completion.is_none());
}

fn record_rejection_with_ask(store: &Store, task: &Task) {
    let mut rejection = opinion(
        &task.id,
        Actor::Agent {
            agent_id: "reviewer".into(),
        },
        ReviewVerdict::Reject,
    );
    rejection.mentions_user = true;
    rejection.notifies_user = true;
    store
        .save_tracker_task_activity(task, std::slice::from_ref(&rejection), &[])
        .unwrap();
    let saved = store.load_tracker_comment(&rejection.id).unwrap().unwrap();
    assert!(saved.mentions_user);
    assert!(!saved.ask_pending);
    assert!(store.task_ask_resolution(&task.id).unwrap().is_some());
}

#[test]
fn agent_merge_requires_current_approval_while_user_merge_is_unchanged() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let mut request = merge_request(&review);
    request.actor = Actor::Agent {
        agent_id: "author".into(),
    };
    let refusal = store
        .reserve_review_merge("/repo", "agent-before-approval", request)
        .unwrap_err();
    assert!(matches!(
        refusal,
        StoreError::ReviewPullRequestInvalid(message)
            if message.contains("The review is Open and needs approval.")
                && message.contains("other agents' opinions are advisory")
                && message.contains("Use assign_task")
    ));
    let user = store
        .reserve_review_merge("/repo", "user-open", merge_request(&review))
        .unwrap();
    let mut finished = user.clone();
    finished.state = ReviewMergeState::Failed;
    store
        .save_review_merge_intent(&finished, user.version)
        .unwrap();
    record(&store, &review, Actor::User, ReviewVerdict::Approve);
    let approved = store.load_review(&review.task_id).unwrap().unwrap();
    let mut request = merge_request(&approved);
    request.actor = Actor::Agent {
        agent_id: "author".into(),
    };
    assert!(store
        .reserve_review_merge("/repo", "agent-approved", request)
        .is_ok());
}

#[test]
fn reassignment_recomputes_which_existing_opinions_decide() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let mut task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    task.assignee = Some(crate::tracker::Assignee::Agent {
        agent_id: "reviewer".into(),
    });
    save_assignment(&store, &task);
    record(
        &store,
        &review,
        Actor::Agent {
            agent_id: "reviewer".into(),
        },
        ReviewVerdict::RequestChanges,
    );
    record(&store, &review, Actor::User, ReviewVerdict::Approve);
    assert_eq!(
        status(&store, &task.id),
        PullRequestStatus::ChangesRequested
    );
    let mut task = store.load_tracker_task(&task.id).unwrap().unwrap();
    task.assignee = Some(crate::tracker::Assignee::User);
    save_assignment(&store, &task);
    assert_eq!(status(&store, &task.id), PullRequestStatus::Approved);
}

#[test]
fn assigning_prior_advisory_approver_enqueues_approval_batch_exactly_once() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let mut task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let author = Actor::Agent {
        agent_id: "prior-approver".into(),
    };
    let mut note = opinion(&task.id, author.clone(), ReviewVerdict::Approve);
    note.id = "comment-01".into();
    note.opinion = None;
    note.anchor = Some(Box::new(crate::tracker::ReviewCommentAnchor {
        snapshot_id: "snapshot-1".into(),
        directory_id: "dir-1".into(),
        path: "src/lib.rs".into(),
        side: crate::tracker::ReviewCommentSide::New,
        line: 12,
        commit: None,
    }));
    let mut approval = opinion(&task.id, author, ReviewVerdict::Approve);
    approval.id = "comment-02".into();
    store
        .save_tracker_task_activity(&task, &[note.clone(), approval.clone()], &[])
        .unwrap();
    assert_eq!(status(&store, &task.id), PullRequestStatus::Open);
    assert!(store
        .load_review_verdict_delivery(&approval.id)
        .unwrap()
        .is_none());
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    task.assignee = Some(crate::tracker::Assignee::Agent {
        agent_id: "prior-approver".into(),
    });
    save_assignment(&store, &task);
    assert_eq!(status(&store, &task.id), PullRequestStatus::Approved);
    let delivery = store
        .load_review_verdict_delivery(&approval.id)
        .unwrap()
        .unwrap();
    assert_eq!(delivery.verdict, ReviewVerdict::Approve);
    assert_eq!(delivery.batch.len(), 1);
    assert_eq!(delivery.batch[0].comment_id, note.id);
    assert_eq!(delivery.batch[0].anchor.line, 12);
    task = store.load_tracker_task(&task.id).unwrap().unwrap();
    save_assignment(&store, &task);
    assert_eq!(
        store.pending_review_verdict_deliveries(100).unwrap().len(),
        1
    );
    assert_eq!(
        store
            .load_review_verdict_delivery(&approval.id)
            .unwrap()
            .unwrap(),
        delivery
    );
}

#[test]
fn deferred_reviewer_resolution_recomputes_status_and_returns_lifecycle_events() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let owner = "owner-resolved-reviewer";
    let reviewer = crate::agent::derived_agent_id(owner);
    let verdict = opinion(
        &task.id,
        Actor::Agent {
            agent_id: reviewer.clone(),
        },
        ReviewVerdict::RequestChanges,
    );
    store
        .save_tracker_task_activity(&task, std::slice::from_ref(&verdict), &[])
        .unwrap();
    let task = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let intent = crate::store::DeliveryIntent {
        id: String::new(),
        task_id: task.id.clone(),
        project_path: task.project_path.clone(),
        generation: 0,
        target: serde_json::json!({"kind":"new_agent"}),
        actor: Actor::User,
        sender: None,
        note: None,
        operation_id: String::new(),
        state: String::new(),
        reservation: serde_json::Value::Null,
        admitted: None,
        error: None,
    };
    let event = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Assigned,
        serde_json::json!({"target":intent.target}),
        NOW,
    );
    let intent = store
        .accept_delivery_intent(&task, &[event], intent)
        .unwrap();
    assert_eq!(status(&store, &task.id), PullRequestStatus::Open);
    assert!(store
        .load_review_verdict_delivery(&verdict.id)
        .unwrap()
        .is_none());
    store
        .claim_delivery_intent(&intent.id, intent.generation)
        .unwrap()
        .unwrap();
    let mut task = store.load_tracker_task(&task.id).unwrap().unwrap();
    let (plan, receipt) =
        super::super::delivery_intents::freeze_post(&store, &task, &intent, owner);
    assert_eq!(receipt.agent_id, reviewer);
    store
        .accept_thread_post(owner, &plan.agents, &receipt)
        .unwrap();
    task.assignee = Some(crate::tracker::Assignee::Agent { agent_id: reviewer });
    let dispatched = TaskEvent::new(
        &task.id,
        Actor::Build,
        TaskEventKind::Dispatched,
        serde_json::json!({"operation_id":intent.operation_id}),
        NOW,
    );
    let (observation, additional) = store
        .settle_delivery_intent_observed(&intent.id, intent.generation, &task, &[dispatched])
        .unwrap()
        .unwrap();
    assert_eq!(
        status(&store, &task.id),
        PullRequestStatus::ChangesRequested
    );
    assert_eq!(observation.current.task.status, "in_progress");
    assert!(additional
        .iter()
        .any(|event| event.kind == TaskEventKind::Moved && event.payload["to"] == "in_progress"));
    assert_eq!(
        store
            .load_review_verdict_delivery(&verdict.id)
            .unwrap()
            .unwrap()
            .verdict,
        ReviewVerdict::RequestChanges
    );
    assert!(store
        .settle_delivery_intent_observed(&intent.id, intent.generation, &task, &[])
        .unwrap()
        .is_none());
    assert_eq!(
        store.pending_review_verdict_deliveries(100).unwrap().len(),
        1
    );
}

#[test]
fn reassignment_with_legacy_advisory_rejection_returns_error_without_panicking() {
    let home = tempfile::tempdir().unwrap();
    let store = Store::new(home.path()).unwrap();
    let review = publish(&store);
    let before = store.load_tracker_task(&review.task_id).unwrap().unwrap();
    let actor = Actor::Agent {
        agent_id: "legacy-reviewer".into(),
    };
    let legacy = opinion(&before.id, actor.clone(), ReviewVerdict::Reject);
    // Simulate historical data saved before reject admission was enforced.
    store
        .in_transaction(|tx| crate::store::tracker::append_activity(tx, &[legacy], &[]))
        .unwrap();
    let mut reassigned = before.clone();
    reassigned.assignee = Some(crate::tracker::Assignee::Agent {
        agent_id: "legacy-reviewer".into(),
    });
    let event = TaskEvent::new(
        &before.id,
        Actor::User,
        TaskEventKind::Assigned,
        serde_json::json!({"assignee":reassigned.assignee}),
        NOW,
    );
    let error = store
        .save_tracker_task_activity(&reassigned, &[], &[event])
        .unwrap_err();
    assert!(
        matches!(error, StoreError::ReviewPullRequestInvalid(message) if message.contains("new deciding verdict comment"))
    );
    assert_eq!(
        store.load_tracker_task(&before.id).unwrap().unwrap(),
        before
    );
    assert_eq!(status(&store, &before.id), PullRequestStatus::Open);
}
