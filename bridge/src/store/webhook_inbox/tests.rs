use super::*;
use crate::store::{Store, StoreError};

fn store() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::new(dir.path()).expect("store opens");
    (dir, store)
}

fn id(delivery_id: &str) -> WebhookCallId {
    WebhookCallId {
        device_id: "dev-1".into(),
        device_epoch: 0,
        delivery_id: delivery_id.into(),
    }
}

fn binding() -> WebhookBinding {
    WebhookBinding {
        hook_id: "hook-1".into(),
        handler_revision: "sha256:00".into(),
        key_version: 7,
        target: WebhookTarget {
            entity_id: "run-1".into(),
            agent_id: "agent-1".into(),
        },
    }
}

fn call(delivery_id: &str, received_at_ms: u64) -> SealedWebhookCall {
    SealedWebhookCall {
        id: id(delivery_id),
        binding: binding(),
        received_at_ms,
        sealed: format!("sealed-{delivery_id}").into_bytes(),
    }
}

fn succeed(store: &Store, claimed: &ClaimedWebhookCall, agent_input: &str, now: u64) {
    store
        .webhook_settle(
            &claimed.id,
            claimed.attempt,
            WebhookSettlement::Succeeded {
                agent_input: agent_input.into(),
            },
            now,
        )
        .unwrap();
}

const LEASE_MS: u64 = 60_000;

fn conflict(result: Result<WebhookAcceptance, StoreError>) -> bool {
    matches!(
        result,
        Err(StoreError::WebhookInbox(WebhookInboxError::Conflict))
    )
}

#[test]
fn a_duplicate_frame_is_acknowledged_without_a_second_row() {
    let (_dir, store) = store();
    assert_eq!(
        store.webhook_accept(&call("d1", 10)).unwrap(),
        WebhookAcceptance::Accepted
    );
    assert_eq!(
        store.webhook_accept(&call("d1", 10)).unwrap(),
        WebhookAcceptance::Duplicate
    );
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    assert_eq!(claimed.sealed, b"sealed-d1");
    assert_eq!(claimed.binding, binding());
    assert!(store.webhook_claim_next(100, LEASE_MS).unwrap().is_none());
}

#[test]
fn a_replayed_frame_after_settlement_is_still_a_duplicate() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    store
        .webhook_settle(
            &claimed.id,
            claimed.attempt,
            WebhookSettlement::ScriptFailed(WebhookFailureCode::HandlerTimedOut),
            200,
        )
        .unwrap();
    assert_eq!(
        store.webhook_accept(&call("d1", 10)).unwrap(),
        WebhookAcceptance::Duplicate
    );
    assert!(store.webhook_claim_next(300, LEASE_MS).unwrap().is_none());
}

#[test]
fn a_replay_that_changes_bytes_hook_revision_key_or_target_conflicts() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let mut variants = vec![call("d1", 10); 5];
    variants[0].sealed = b"tampered".to_vec();
    variants[1].binding.hook_id = "hook-2".into();
    variants[2].binding.handler_revision = "sha256:01".into();
    variants[3].binding.key_version = 8;
    variants[4].binding.target.agent_id = "agent-2".into();
    for conflicting in &variants {
        assert!(
            conflict(store.webhook_accept(conflicting)),
            "{conflicting:?}"
        );
    }
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    assert_eq!(claimed.binding, binding(), "the original row is kept");
    assert_eq!(claimed.sealed, b"sealed-d1");
}

#[test]
fn the_same_delivery_id_on_another_device_or_epoch_is_a_separate_call() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let mut other_epoch = call("d1", 10);
    other_epoch.id.device_epoch = 1;
    let mut other_device = call("d1", 10);
    other_device.id.device_id = "dev-2".into();
    assert_eq!(
        store.webhook_accept(&other_epoch).unwrap(),
        WebhookAcceptance::Accepted
    );
    assert_eq!(
        store.webhook_accept(&other_device).unwrap(),
        WebhookAcceptance::Accepted
    );
}

#[test]
fn oversized_or_malformed_calls_are_refused_before_storage() {
    let (_dir, store) = store();
    let mut variants = vec![call("d1", 10); 6];
    variants[0].sealed = vec![0; MAX_SEALED_BYTES + 1];
    variants[1].id.delivery_id = "d\n1".into();
    variants[2].binding.hook_id = "h".repeat(MAX_IDENTIFIER_BYTES + 1);
    variants[3].binding.target.agent_id = String::new();
    variants[4].id.device_epoch = u64::MAX;
    variants[5].sealed = Vec::new();
    for refused in &variants {
        assert!(
            matches!(
                store.webhook_accept(refused),
                Err(StoreError::WebhookInbox(WebhookInboxError::Invalid))
            ),
            "{refused:?}"
        );
    }
    assert!(store.webhook_claim_next(100, LEASE_MS).unwrap().is_none());
    let mut largest = call("d1", 10);
    largest.sealed = vec![0; MAX_SEALED_BYTES];
    assert_eq!(
        store.webhook_accept(&largest).unwrap(),
        WebhookAcceptance::Accepted
    );
}

#[test]
fn reordered_frames_are_claimed_in_receipt_order() {
    let (_dir, store) = store();
    store.webhook_accept(&call("late", 30)).unwrap();
    store.webhook_accept(&call("early", 10)).unwrap();
    let first = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    let second = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    assert_eq!(first.id.delivery_id, "early");
    assert_eq!(second.id.delivery_id, "late");
}

#[test]
fn an_accepted_call_survives_a_restart_before_it_is_claimed() {
    let dir = tempfile::tempdir().unwrap();
    {
        let store = Store::new(dir.path()).unwrap();
        store.webhook_accept(&call("d1", 10)).unwrap();
    }
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(
        store.webhook_accept(&call("d1", 10)).unwrap(),
        WebhookAcceptance::Duplicate
    );
    assert!(store.webhook_claim_next(100, LEASE_MS).unwrap().is_some());
}

#[test]
fn a_restart_during_the_script_returns_the_call_then_gives_up_after_the_last_attempt() {
    let dir = tempfile::tempdir().unwrap();
    Store::new(dir.path())
        .unwrap()
        .webhook_accept(&call("d1", 10))
        .unwrap();
    for attempt in 1..=MAX_ATTEMPTS {
        {
            let store = Store::new(dir.path()).unwrap();
            assert_eq!(store.webhook_recover_after_restart(1_000).unwrap(), 0);
            let claimed = store.webhook_claim_next(1_000, LEASE_MS).unwrap().unwrap();
            assert_eq!(claimed.attempt, attempt);
        }
        let store = Store::new(dir.path()).unwrap();
        assert_eq!(store.webhook_recover_after_restart(2_000).unwrap(), 1);
    }
    let store = Store::new(dir.path()).unwrap();
    assert!(store.webhook_claim_next(3_000, LEASE_MS).unwrap().is_none());
    let outcomes = store.webhook_unreported_outcomes(10).unwrap();
    assert_eq!(outcomes.len(), 1);
    assert_eq!(outcomes[0].state, WebhookCallState::ScriptFailed);
    assert_eq!(
        outcomes[0].failure_code,
        Some(WebhookFailureCode::HandlerInterrupted)
    );
    assert_eq!(outcomes[0].settled_at_ms, 2_000);
    assert_eq!(store.webhook_sealed_bytes_for_test(&id("d1")), None);
}

#[test]
fn an_expired_lease_is_recovered_but_a_live_one_is_not() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    assert_eq!(
        store.webhook_recover_expired(100 + LEASE_MS - 1).unwrap(),
        0
    );
    assert_eq!(store.webhook_recover_expired(100 + LEASE_MS).unwrap(), 1);
    let again = store
        .webhook_claim_next(200_000, LEASE_MS)
        .unwrap()
        .unwrap();
    assert_eq!(again.attempt, 2);
}

#[test]
fn a_stale_attempt_cannot_settle_a_reclaimed_call() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let first = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    store.webhook_recover_expired(100 + LEASE_MS).unwrap();
    let second = store
        .webhook_claim_next(100_000, LEASE_MS)
        .unwrap()
        .unwrap();
    let stale = store.webhook_settle(
        &first.id,
        first.attempt,
        WebhookSettlement::Succeeded {
            agent_input: "late".into(),
        },
        100_001,
    );
    assert!(matches!(
        stale,
        Err(StoreError::WebhookInbox(WebhookInboxError::StaleClaim))
    ));
    succeed(&store, &second, "fresh", 100_002);
    let pending = store.webhook_pending_messages(0, 10).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].agent_input, "fresh");
}

#[test]
fn success_records_the_message_and_its_operation_id_together_and_purges_the_sealed_bytes() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    succeed(&store, &claimed, "hello", 200);
    let pending = store.webhook_pending_messages(0, 10).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].operation_id, webhook_operation_id(&id("d1")));
    assert_eq!(pending[0].binding, binding());
    assert_eq!(store.webhook_sealed_bytes_for_test(&id("d1")), None);
    assert!(
        store.webhook_unreported_outcomes(10).unwrap().is_empty(),
        "a queued message is not yet an outcome"
    );
}

#[test]
fn operation_ids_are_admissible_and_distinct_per_call() {
    let first = webhook_operation_id(&id("d1"));
    let mut other_epoch = id("d1");
    other_epoch.device_epoch = 1;
    assert_ne!(first, webhook_operation_id(&id("d2")));
    assert_ne!(first, webhook_operation_id(&other_epoch));
    assert!(first.starts_with("webhook-"));
    assert!(first.len() <= 64);
    assert!(first
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-'));
}

#[test]
fn an_agent_input_over_the_message_cap_settles_as_output_too_large() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    succeed(
        &store,
        &claimed,
        &"x".repeat(MAX_AGENT_INPUT_BYTES + 1),
        200,
    );
    assert!(store.webhook_pending_messages(0, 10).unwrap().is_empty());
    let outcome = &store.webhook_unreported_outcomes(10).unwrap()[0];
    assert_eq!(outcome.state, WebhookCallState::ScriptFailed);
    assert_eq!(
        outcome.failure_code,
        Some(WebhookFailureCode::HandlerOutputTooLarge)
    );
}

#[test]
fn delivery_is_marked_once_and_clears_the_agent_input() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    succeed(&store, &claimed, "hello", 200);
    let operation_id = webhook_operation_id(&id("d1"));
    store
        .webhook_mark_delivered(&id("d1"), &operation_id, 300)
        .unwrap();
    store
        .webhook_mark_delivered(&id("d1"), &operation_id, 301)
        .unwrap();
    assert!(matches!(
        store.webhook_mark_delivered(&id("d1"), "webhook-other", 302),
        Err(StoreError::WebhookInbox(WebhookInboxError::StaleClaim))
    ));
    assert!(store.webhook_pending_messages(0, 10).unwrap().is_empty());
    assert_eq!(store.webhook_agent_input_for_test(&id("d1")), None);
    let outcomes = store.webhook_unreported_outcomes(10).unwrap();
    assert_eq!(outcomes.len(), 1);
    assert_eq!(outcomes[0].state, WebhookCallState::Delivered);
    assert_eq!(outcomes[0].settled_at_ms, 300);
    assert_eq!(
        outcomes[0].operation_id.as_deref(),
        Some(operation_id.as_str())
    );
}

#[test]
fn a_queued_message_survives_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    {
        let store = Store::new(dir.path()).unwrap();
        store.webhook_accept(&call("d1", 10)).unwrap();
        let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
        succeed(&store, &claimed, "hello", 200);
    }
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(store.webhook_recover_after_restart(300).unwrap(), 0);
    let pending = store.webhook_pending_messages(0, 10).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].agent_input, "hello");
}

#[test]
fn outcomes_are_retried_until_reported_and_carry_no_payload() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    store
        .webhook_settle(
            &claimed.id,
            claimed.attempt,
            WebhookSettlement::Refused(WebhookFailureCode::HookRevoked),
            200,
        )
        .unwrap();
    let first = store.webhook_unreported_outcomes(10).unwrap();
    let second = store.webhook_unreported_outcomes(10).unwrap();
    assert_eq!(first, second, "an unreported outcome stays available");
    assert!(!format!("{first:?}").contains("sealed-d1"));
    store.webhook_mark_outcome_reported(&id("d1")).unwrap();
    store.webhook_mark_outcome_reported(&id("d1")).unwrap();
    assert!(store.webhook_unreported_outcomes(10).unwrap().is_empty());
}

#[test]
fn an_unsettled_call_cannot_be_marked_reported() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    assert!(matches!(
        store.webhook_mark_outcome_reported(&id("d1")),
        Err(StoreError::WebhookInbox(WebhookInboxError::StaleClaim))
    ));
}

#[test]
fn a_queued_message_can_be_refused_when_its_target_is_gone() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    succeed(&store, &claimed, "hello", 200);
    store
        .webhook_refuse_message(&id("d1"), WebhookFailureCode::TargetMissing, 300)
        .unwrap();
    assert!(store.webhook_pending_messages(0, 10).unwrap().is_empty());
    assert_eq!(store.webhook_agent_input_for_test(&id("d1")), None);
    let outcome = &store.webhook_unreported_outcomes(10).unwrap()[0];
    assert_eq!(outcome.state, WebhookCallState::Refused);
    assert_eq!(
        outcome.failure_code,
        Some(WebhookFailureCode::TargetMissing)
    );
    assert_eq!(outcome.operation_id, None);
}

#[test]
fn a_delivered_call_cannot_later_be_refused() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    succeed(&store, &claimed, "hello", 200);
    store
        .webhook_mark_delivered(&id("d1"), &webhook_operation_id(&id("d1")), 300)
        .unwrap();
    assert!(matches!(
        store.webhook_refuse_message(&id("d1"), WebhookFailureCode::TargetMissing, 400),
        Err(StoreError::WebhookInbox(WebhookInboxError::StaleClaim))
    ));
}

#[test]
fn pending_summary_counts_unsettled_work_per_hook() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    store.webhook_accept(&call("d2", 20)).unwrap();
    let mut other_hook = call("d3", 5);
    other_hook.binding.hook_id = "hook-2".into();
    store.webhook_accept(&other_hook).unwrap();
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    assert_eq!(claimed.id.delivery_id, "d3");
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    succeed(&store, &claimed, "hello", 200);
    let summary = store.webhook_pending_summary("dev-1", "hook-1").unwrap();
    assert_eq!(
        summary,
        WebhookPendingSummary {
            count: 2,
            oldest_received_at_ms: Some(10)
        }
    );
    store
        .webhook_mark_delivered(&id("d1"), &webhook_operation_id(&id("d1")), 300)
        .unwrap();
    let summary = store.webhook_pending_summary("dev-1", "hook-1").unwrap();
    assert_eq!(
        summary,
        WebhookPendingSummary {
            count: 1,
            oldest_received_at_ms: Some(20)
        }
    );
    let empty = store.webhook_pending_summary("dev-1", "hook-9").unwrap();
    assert_eq!(
        empty,
        WebhookPendingSummary {
            count: 0,
            oldest_received_at_ms: None
        }
    );
}

#[test]
fn retained_key_versions_cover_only_calls_that_still_hold_sealed_bytes() {
    let (_dir, store) = store();
    let mut older_key = call("d1", 10);
    older_key.binding.key_version = 3;
    store.webhook_accept(&older_key).unwrap();
    store.webhook_accept(&call("d2", 20)).unwrap();
    store.webhook_accept(&call("d3", 30)).unwrap();
    assert_eq!(
        store.webhook_retained_key_versions().unwrap(),
        std::collections::BTreeSet::from([3, 7])
    );
    let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
    assert_eq!(
        store.webhook_retained_key_versions().unwrap(),
        std::collections::BTreeSet::from([3, 7]),
        "a running call still needs its key"
    );
    succeed(&store, &claimed, "hello", 200);
    assert_eq!(
        store.webhook_retained_key_versions().unwrap(),
        std::collections::BTreeSet::from([7])
    );
}

#[test]
fn reported_outcomes_can_be_pruned_after_retention_but_unreported_ones_stay() {
    let (_dir, store) = store();
    for delivery in ["d1", "d2"] {
        store.webhook_accept(&call(delivery, 10)).unwrap();
        let claimed = store.webhook_claim_next(100, LEASE_MS).unwrap().unwrap();
        store
            .webhook_settle(
                &claimed.id,
                claimed.attempt,
                WebhookSettlement::Refused(WebhookFailureCode::HookRevoked),
                200,
            )
            .unwrap();
    }
    store.webhook_mark_outcome_reported(&id("d1")).unwrap();
    assert_eq!(store.webhook_prune_reported(200).unwrap(), 0);
    assert_eq!(store.webhook_prune_reported(201).unwrap(), 1);
    assert_eq!(store.webhook_unreported_outcomes(10).unwrap().len(), 1);
    assert_eq!(
        store.webhook_accept(&call("d2", 10)).unwrap(),
        WebhookAcceptance::Duplicate
    );
}

#[test]
fn a_failed_key_version_read_is_an_error_not_an_empty_set() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    store
        .writer_for_test()
        .execute_batch("DROP TABLE webhook_inbox")
        .unwrap();
    assert!(store.webhook_retained_key_versions().is_err());
}

#[test]
fn a_corrupt_key_version_is_an_error_not_a_skipped_row() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    store
        .writer_for_test()
        .execute_batch("UPDATE webhook_inbox SET key_version=-1")
        .unwrap();
    assert!(store.webhook_retained_key_versions().is_err());
}

#[test]
fn a_key_prune_sees_the_retained_versions_and_holds_acceptance_until_it_returns() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    let late = {
        let mut late = call("d2", 20);
        late.binding.key_version = 4;
        late
    };
    let (accepted_tx, accepted_rx) = std::sync::mpsc::channel();
    let seen = store
        .webhook_with_retained_key_versions(|versions| {
            let accepting = store.clone();
            let late = late.clone();
            let accepted_tx = accepted_tx.clone();
            std::thread::spawn(move || {
                accepting.webhook_accept(&late).unwrap();
                accepted_tx.send(()).unwrap();
            });
            assert!(
                accepted_rx
                    .recv_timeout(std::time::Duration::from_millis(300))
                    .is_err(),
                "a receipt waits until the prune has finished"
            );
            versions.clone()
        })
        .unwrap();
    assert_eq!(seen, std::collections::BTreeSet::from([7]));
    accepted_rx
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("the receipt commits after the prune");
    assert_eq!(
        store.webhook_retained_key_versions().unwrap(),
        std::collections::BTreeSet::from([4, 7])
    );
}

#[test]
fn a_failed_retention_read_never_runs_the_prune() {
    let (_dir, store) = store();
    store.webhook_accept(&call("d1", 10)).unwrap();
    store
        .writer_for_test()
        .execute_batch("UPDATE webhook_inbox SET key_version=-1")
        .unwrap();
    let mut ran = false;
    assert!(store
        .webhook_with_retained_key_versions(|_| ran = true)
        .is_err());
    assert!(!ran);
}
