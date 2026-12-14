use super::*;
use crate::store::webhook_inbox::WebhookTarget;
use crate::store::{Store, StoreError};

fn store() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::new(dir.path()).expect("store opens");
    (dir, store)
}

fn target(agent: &str) -> WebhookTarget {
    WebhookTarget {
        entity_id: format!("run-{agent}"),
        agent_id: agent.into(),
    }
}

fn new_hook(key: &str, project: &str, agent: &str, label: &str) -> NewWebhookHook {
    NewWebhookHook {
        registration_key: key.into(),
        device_id: "dev-1".into(),
        device_epoch: 4,
        project_id: project.into(),
        target: target(agent),
        handler_revision: format!("sha256:{}", "ab".repeat(32)),
        label: label.into(),
        reserved_at_ms: 1_000,
    }
}

fn active(store: &Store, key: &str, project: &str, agent: &str, hook_id: &str, at: u64) {
    store
        .webhook_hook_reserve(&new_hook(key, project, agent, key))
        .expect("reserve");
    store
        .webhook_hook_activate(key, hook_id, at)
        .expect("activate");
}

/// Drive an async registry read on a private runtime, as a sync test.
fn block_on<T>(read: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
        .block_on(read)
}

fn registry_error(result: Result<impl std::fmt::Debug, StoreError>) -> WebhookHookError {
    match result {
        Err(StoreError::WebhookHooks(error)) => error,
        other => panic!("expected a registry error, got {other:?}"),
    }
}

#[test]
fn a_reserved_hook_is_unlisted_until_the_hosted_side_issues_its_id() {
    let (_dir, store) = store();
    let reserved = store
        .webhook_hook_reserve(&new_hook("reg-1", "proj-a", "agent-1", "Deploys"))
        .expect("reserve");
    assert_eq!(reserved.state, WebhookHookState::Registering);
    assert_eq!(reserved.hook_id, None);
    assert!(
        block_on(store.webhook_hooks_page(&WebhookHookPage::first(None, 50)))
            .expect("list")
            .is_empty()
    );

    let hook = store
        .webhook_hook_activate("reg-1", "hook-1", 2_000)
        .expect("activate");
    assert_eq!(hook.state, WebhookHookState::Active);
    assert_eq!(hook.hook_id.as_deref(), Some("hook-1"));
    assert_eq!(hook.created_at_ms, 2_000);
    assert_eq!(
        hook.credential,
        WebhookCredentialMeta {
            key_version: 1,
            rotated_at_ms: 2_000,
            previous_valid_until_ms: None,
        }
    );
    let listed =
        block_on(store.webhook_hooks_page(&WebhookHookPage::first(None, 50))).expect("list");
    assert_eq!(listed, vec![hook]);
}

#[test]
fn a_retried_registration_recovers_the_same_reservation() {
    let (_dir, store) = store();
    let first = store
        .webhook_hook_reserve(&new_hook("reg-1", "proj-a", "agent-1", "Deploys"))
        .expect("reserve");
    // The agent retried after a lost reply: a fresh key, the same hook.
    let again = store
        .webhook_hook_reserve(&new_hook("reg-2", "proj-a", "agent-1", "Deploys"))
        .expect("recover");
    assert_eq!(again.registration_key, first.registration_key);

    store
        .webhook_hook_activate("reg-1", "hook-1", 2_000)
        .expect("activate");
    let recovered = store
        .webhook_hook_reserve(&new_hook("reg-3", "proj-a", "agent-1", "Deploys"))
        .expect("recover active");
    assert_eq!(recovered.hook_id.as_deref(), Some("hook-1"));
    // Activation is idempotent for the same id and refuses another.
    store
        .webhook_hook_activate("reg-1", "hook-1", 9_000)
        .expect("same id again");
    assert_eq!(
        registry_error(store.webhook_hook_activate("reg-1", "hook-2", 9_000)),
        WebhookHookError::Conflict
    );
}

#[test]
fn the_same_label_with_another_script_is_a_conflict_not_a_second_hook() {
    let (_dir, store) = store();
    store
        .webhook_hook_reserve(&new_hook("reg-1", "proj-a", "agent-1", "Deploys"))
        .expect("reserve");
    let mut changed = new_hook("reg-2", "proj-a", "agent-1", "Deploys");
    changed.handler_revision = format!("sha256:{}", "cd".repeat(32));
    assert_eq!(
        registry_error(store.webhook_hook_reserve(&changed)),
        WebhookHookError::Conflict
    );
}

#[test]
fn an_abandoned_reservation_frees_its_label() {
    let (_dir, store) = store();
    store
        .webhook_hook_reserve(&new_hook("reg-1", "proj-a", "agent-1", "Deploys"))
        .expect("reserve");
    store.webhook_hook_abandon("reg-1").expect("abandon");
    let mut changed = new_hook("reg-2", "proj-a", "agent-1", "Deploys");
    changed.handler_revision = format!("sha256:{}", "cd".repeat(32));
    let fresh = store.webhook_hook_reserve(&changed).expect("reserve again");
    assert_eq!(fresh.registration_key, "reg-2");
    // An active hook is never abandoned.
    store
        .webhook_hook_activate("reg-2", "hook-2", 2_000)
        .expect("activate");
    assert_eq!(
        registry_error(store.webhook_hook_abandon("reg-2")),
        WebhookHookError::Conflict
    );
}

#[test]
fn pages_filter_by_project_and_continue_after_the_cursor() {
    let (_dir, store) = store();
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    active(&store, "reg-2", "proj-b", "agent-2", "hook-2", 3_000);
    active(&store, "reg-3", "proj-a", "agent-1", "hook-3", 4_000);

    let ids = |page: Vec<WebhookHookRecord>| -> Vec<String> {
        page.into_iter().filter_map(|hook| hook.hook_id).collect()
    };
    let first =
        block_on(store.webhook_hooks_page(&WebhookHookPage::first(None, 2))).expect("first page");
    assert_eq!(ids(first.clone()), ["hook-1", "hook-2"]);
    let after = WebhookHookCursor::after(first.last().expect("a row"));
    let rest = block_on(store.webhook_hooks_page(&WebhookHookPage {
        project_id: None,
        after: Some(after),
        limit: 2,
    }))
    .expect("second page");
    assert_eq!(ids(rest), ["hook-3"]);
    let project =
        block_on(store.webhook_hooks_page(&WebhookHookPage::first(Some("proj-a".into()), 50)))
            .expect("project page");
    assert_eq!(ids(project), ["hook-1", "hook-3"]);
}

#[test]
fn every_change_advances_the_registry_revision() {
    let (_dir, store) = store();
    let start = block_on(store.webhook_hooks_revision()).expect("revision");
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    let activated = block_on(store.webhook_hook("hook-1"))
        .expect("read")
        .expect("hook");
    assert!(activated.revision > start);
    store
        .webhook_hook_record_rotation(
            "hook-1",
            &WebhookCredentialMeta {
                key_version: 2,
                rotated_at_ms: 3_000,
                previous_valid_until_ms: Some(3_900),
            },
        )
        .expect("rotate");
    let rotated = block_on(store.webhook_hook("hook-1"))
        .expect("read")
        .expect("hook");
    assert!(rotated.revision > activated.revision);
    assert_eq!(rotated.credential.key_version, 2);
    assert_eq!(
        block_on(store.webhook_hooks_revision()).expect("revision"),
        rotated.revision
    );
}

#[test]
fn a_revoked_hook_stays_listed_and_frees_its_label() {
    let (_dir, store) = store();
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    let revoked = store
        .webhook_hook_set_state("hook-1", WebhookHookState::Revoked)
        .expect("revoke");
    assert_eq!(revoked.state, WebhookHookState::Revoked);
    // A revoked hook is final: it never becomes active again.
    assert_eq!(
        registry_error(store.webhook_hook_set_state("hook-1", WebhookHookState::Active)),
        WebhookHookError::Conflict
    );
    let fresh = store
        .webhook_hook_reserve(&new_hook("reg-9", "proj-a", "agent-1", "reg-1"))
        .expect("the label is free again");
    assert_eq!(fresh.state, WebhookHookState::Registering);
    let listed =
        block_on(store.webhook_hooks_page(&WebhookHookPage::first(None, 50))).expect("list");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].state, WebhookHookState::Revoked);
}

#[test]
fn removing_a_target_marks_only_its_live_hooks() {
    let (_dir, store) = store();
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    active(&store, "reg-2", "proj-a", "agent-2", "hook-2", 2_000);
    active(&store, "reg-3", "proj-a", "agent-1", "hook-3", 2_000);
    store
        .webhook_hook_set_state("hook-3", WebhookHookState::Revoked)
        .expect("revoke");
    store
        .webhook_hook_reserve(&new_hook("reg-4", "proj-a", "agent-1", "pending"))
        .expect("reserve");

    let affected = store
        .webhook_hooks_target_removed(&target("agent-1"))
        .expect("mark");
    let ids: Vec<_> = affected.iter().filter_map(|h| h.hook_id.clone()).collect();
    assert_eq!(ids, ["hook-1"]);
    let state = |id: &str| {
        block_on(store.webhook_hook(id))
            .expect("read")
            .expect("hook")
            .state
    };
    assert_eq!(state("hook-1"), WebhookHookState::TargetMissing);
    assert_eq!(state("hook-2"), WebhookHookState::Active);
    assert_eq!(state("hook-3"), WebhookHookState::Revoked);
    // The unfinished reservation is kept, marked: its hosted hook may exist.
    let late = store
        .webhook_hook_activate("reg-4", "hook-4", 3_000)
        .expect("a late reply is still recorded");
    assert_eq!(late.state, WebhookHookState::TargetMissing);
}

#[test]
fn removing_an_entity_marks_every_agent_it_held() {
    let (_dir, store) = store();
    let in_run = |key: &str, agent: &str, label: &str| NewWebhookHook {
        target: WebhookTarget {
            entity_id: "run-shared".into(),
            agent_id: agent.into(),
        },
        ..new_hook(key, "proj-a", agent, label)
    };
    for (key, agent, hook_id) in [
        ("reg-1", "agent-1", "hook-1"),
        ("reg-2", "agent-2", "hook-2"),
    ] {
        store
            .webhook_hook_reserve(&in_run(key, agent, key))
            .expect("reserve");
        store
            .webhook_hook_activate(key, hook_id, 2_000)
            .expect("activate");
    }
    store
        .webhook_hook_reserve(&in_run("reg-3", "agent-3", "pending"))
        .expect("reserve");
    active(&store, "reg-4", "proj-a", "agent-1", "hook-4", 2_000);

    let affected = store
        .webhook_hooks_entity_removed("run-shared")
        .expect("mark");
    let ids: Vec<_> = affected.iter().filter_map(|h| h.hook_id.clone()).collect();
    assert_eq!(ids, ["hook-1", "hook-2"]);
    let state = |id: &str| {
        block_on(store.webhook_hook(id))
            .expect("read")
            .expect("hook")
            .state
    };
    assert_eq!(state("hook-1"), WebhookHookState::TargetMissing);
    assert_eq!(state("hook-2"), WebhookHookState::TargetMissing);
    assert_eq!(state("hook-4"), WebhookHookState::Active);
    let late = store
        .webhook_hook_activate("reg-3", "hook-3", 3_000)
        .expect("a late reply is still recorded");
    assert_eq!(late.state, WebhookHookState::TargetMissing);
}

#[test]
fn an_operation_result_is_recorded_once_and_replayed() {
    let (_dir, store) = store();
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    let op = WebhookHookOperation {
        operation_id: "op-1".into(),
        kind: WebhookOperationKind::Delete,
        hook_id: "hook-1".into(),
        result: serde_json::json!({"hook_id": "hook-1", "cancelled_pending": 0}),
    };
    store
        .webhook_hook_finish_operation(&op, Some(WebhookHookState::Revoked), None)
        .expect("finish");
    assert_eq!(
        block_on(store.webhook_hook_operation("op-1")).expect("read"),
        Some(op.clone())
    );
    assert_eq!(
        block_on(store.webhook_hook("hook-1"))
            .expect("read")
            .expect("hook")
            .state,
        WebhookHookState::Revoked
    );
    // The same id for a different change is a conflict, not a replay.
    let other = WebhookHookOperation {
        kind: WebhookOperationKind::Rotate,
        ..op
    };
    assert_eq!(
        registry_error(store.webhook_hook_finish_operation(&other, None, None)),
        WebhookHookError::Conflict
    );
}

fn rotation(operation_id: &str, key_version: u64) -> (WebhookHookOperation, WebhookCredentialMeta) {
    let operation = WebhookHookOperation {
        operation_id: operation_id.into(),
        kind: WebhookOperationKind::Rotate,
        hook_id: "hook-1".into(),
        result: serde_json::json!({"hook_id": "hook-1", "key_version": key_version}),
    };
    let credential = WebhookCredentialMeta {
        key_version,
        rotated_at_ms: 10_000 + key_version,
        previous_valid_until_ms: None,
    };
    (operation, credential)
}

#[test]
fn a_superseded_rotation_reply_never_replaces_the_current_credential() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::new(dir.path()).expect("store opens");
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    let (v3_op, v3) = rotation("op-v3", 3);
    let (v2_op, v2) = rotation("op-v2", 2);

    store
        .webhook_hook_finish_operation(&v3_op, None, Some(&v3))
        .expect("v3 finishes");
    let current = block_on(store.webhook_hook("hook-1"))
        .expect("read")
        .expect("hook");
    store
        .webhook_hook_finish_operation(&v2_op, None, Some(&v2))
        .expect("the late v2 reply is still recorded");
    store
        .webhook_hook_record_rotation("hook-1", &v2)
        .expect("a replayed v2 is accepted");
    drop(store);

    let reopened = Store::new(dir.path()).expect("store reopens");
    let hook = block_on(reopened.webhook_hook("hook-1"))
        .expect("read")
        .expect("hook");
    assert_eq!(hook.credential, v3);
    assert_eq!(hook.revision, current.revision);
    assert!(hook.credential_issued);
    assert_eq!(
        block_on(reopened.webhook_hook_operation("op-v2")).expect("read"),
        Some(v2_op)
    );
    assert_eq!(
        block_on(reopened.webhook_hook_operation("op-v3")).expect("read"),
        Some(v3_op)
    );
}

fn inbox_call(delivery_id: &str, epoch: u64) -> crate::store::webhook_inbox::SealedWebhookCall {
    use crate::store::webhook_inbox::*;
    SealedWebhookCall {
        id: WebhookCallId {
            device_id: "dev-1".into(),
            device_epoch: epoch,
            delivery_id: delivery_id.into(),
        },
        binding: WebhookBinding {
            hook_id: "hk_1".into(),
            handler_revision: format!("sha256:{}", "ab".repeat(32)),
            key_version: 1,
            target: target("agent-1"),
        },
        received_at_ms: 2_000,
        sealed: b"sealed".to_vec(),
    }
}

#[test]
fn call_progress_reads_the_inbox_by_hook_and_delivery_without_its_contents() {
    let (_dir, store) = store();
    store.webhook_accept(&inbox_call("d-1", 4)).unwrap();
    store.webhook_accept(&inbox_call("d-2", 4)).unwrap();
    let claimed = store.webhook_claim_next(3_000, 60_000).unwrap().unwrap();
    assert_eq!(claimed.id.delivery_id, "d-1");

    let ids = ["d-1".to_owned(), "d-2".to_owned(), "d-unknown".to_owned()];
    let progress = block_on(store.webhook_call_progress("hk_1", &ids)).unwrap();
    assert_eq!(progress.len(), 2);
    let running = &progress["d-1"];
    assert_eq!((running.state.as_str(), running.attempt), ("running", 1));
    assert_eq!(progress["d-2"].state, "pending");
    assert!(block_on(store.webhook_call_progress("hk_other", &ids))
        .unwrap()
        .is_empty());
}

#[test]
fn a_target_retired_before_its_reservation_cannot_be_reserved() {
    let (_dir, store) = store();
    store
        .webhook_hooks_target_removed(&target("agent-1"))
        .expect("retire");
    assert_eq!(
        registry_error(
            store.webhook_hook_reserve(&new_hook("reg-1", "proj-a", "agent-1", "Deploys"))
        ),
        WebhookHookError::TargetGone
    );
    store
        .webhook_hooks_entity_removed("run-agent-2")
        .expect("retire entity");
    assert_eq!(
        registry_error(
            store.webhook_hook_reserve(&new_hook("reg-2", "proj-a", "agent-2", "Deploys"))
        ),
        WebhookHookError::TargetGone
    );
    // Another agent is untouched.
    store
        .webhook_hook_reserve(&new_hook("reg-3", "proj-a", "agent-3", "Deploys"))
        .expect("a live target reserves");
}

#[test]
fn a_retired_hook_awaits_revocation_until_it_is_revoked() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::new(dir.path()).expect("store opens");
    store
        .webhook_hook_reserve(&new_hook("reg-1", "proj-a", "agent-1", "Deploys"))
        .expect("reserve");
    let announced = store
        .webhook_hooks_target_removed(&target("agent-1"))
        .expect("retire");
    assert!(
        announced.is_empty(),
        "a reservation has no hook to announce"
    );
    drop(store);

    // The cleanup record survives a restart until its hosted hook is revoked.
    let store = Store::new(dir.path()).expect("store reopens");
    let awaiting =
        |device: &str| block_on(store.webhook_hooks_awaiting_revocation(device)).expect("awaiting");
    let pending = awaiting("dev-1");
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].registration_key, "reg-1");
    assert!(awaiting("dev-2").is_empty(), "only this device's hooks");
    let late = store
        .webhook_hook_activate("reg-1", "hook-1", 3_000)
        .expect("activate");
    assert_eq!(late.state, WebhookHookState::TargetMissing);
    assert_eq!(late.hook_id.as_deref(), Some("hook-1"));
    // A recorded hook id is not a revocation: it still awaits one.
    let pending = awaiting("dev-1");
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].hook_id.as_deref(), Some("hook-1"));
    store
        .webhook_hook_set_state("hook-1", WebhookHookState::Revoked)
        .expect("revoked");
    assert!(awaiting("dev-1").is_empty());
    // A conflict on re-registration drops a reservation with no hosted hook.
    store
        .webhook_hook_reserve(&new_hook("reg-2", "proj-a", "agent-9", "Other"))
        .expect("reserve");
    store
        .webhook_hooks_target_removed(&target("agent-9"))
        .expect("retire");
    store.webhook_hook_abandon("reg-2").expect("abandon");
    assert!(awaiting("dev-1").is_empty());
}

#[test]
fn an_active_hook_retired_on_removal_awaits_revocation() {
    let (_dir, store) = store();
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    store
        .webhook_hooks_target_removed(&target("agent-1"))
        .expect("retire");
    let awaiting = block_on(store.webhook_hooks_awaiting_revocation("dev-1")).expect("awaiting");
    let ids: Vec<_> = awaiting
        .iter()
        .filter_map(|h| h.hook_id.as_deref())
        .collect();
    assert_eq!(ids, ["hook-1"]);
}

#[test]
fn a_final_hook_forgets_its_unconfirmed_delete_requests() {
    let (_dir, store) = store();
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    let first = store
        .webhook_hook_delete_request("op-1", "hook-1", 2)
        .expect("recorded");
    assert_eq!(first, 2);
    // While the hook is live, a retry repeats the first request.
    assert_eq!(
        store
            .webhook_hook_delete_request("op-1", "hook-1", 5)
            .expect("kept"),
        2
    );
    store
        .webhook_hook_set_state("hook-1", WebhookHookState::Revoked)
        .expect("revoked elsewhere");
    // Nothing can delete a revoked hook again, so the request was dropped.
    assert_eq!(
        store
            .webhook_hook_delete_request("op-1", "hook-1", 5)
            .expect("fresh"),
        5
    );
}

#[test]
fn the_boot_reconcile_replaces_other_pairings_and_retires_missing_targets() {
    let (_dir, store) = store();
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    active(&store, "reg-2", "proj-a", "agent-2", "hook-2", 2_000);
    let mut old_pairing = new_hook("reg-3", "proj-a", "agent-1", "Old");
    old_pairing.device_id = "dev-0".into();
    store.webhook_hook_reserve(&old_pairing).expect("reserve");
    store
        .webhook_hook_activate("reg-3", "hook-3", 1_500)
        .expect("activate");
    store
        .webhook_hooks_target_removed(&target("agent-5"))
        .expect("retired last boot");

    let live: std::collections::HashSet<_> = [target("agent-1"), target("agent-5")].into();
    let changed = store
        .webhook_hooks_reconcile_boot("dev-1", &live)
        .expect("reconcile");
    let mut ids: Vec<_> = changed.iter().filter_map(|h| h.hook_id.clone()).collect();
    ids.sort();
    assert_eq!(ids, ["hook-2", "hook-3"]);
    let state = |id: &str| {
        block_on(store.webhook_hook(id))
            .expect("read")
            .expect("hook")
            .state
    };
    assert_eq!(state("hook-1"), WebhookHookState::Active);
    assert_eq!(state("hook-2"), WebhookHookState::TargetMissing);
    // The old pairing's hook stays readable, and final.
    assert_eq!(state("hook-3"), WebhookHookState::PairingReplaced);
    // The markers only guard a registration racing a removal; boot clears them.
    store
        .webhook_hook_reserve(&new_hook("reg-5", "proj-a", "agent-5", "Back"))
        .expect("a recovered target reserves again");
    // A second boot changes nothing.
    assert!(store
        .webhook_hooks_reconcile_boot("dev-1", &live)
        .expect("reconcile")
        .is_empty());
}

#[test]
fn a_delete_request_is_kept_until_its_operation_finishes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let store = Store::new(dir.path()).expect("store opens");
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    assert_eq!(
        store
            .webhook_hook_delete_request("op-1", "hook-1", 3)
            .expect("record"),
        3
    );
    drop(store);
    let store = Store::new(dir.path()).expect("store reopens");
    // A retry repeats the first request, whatever count it now holds.
    assert_eq!(
        store
            .webhook_hook_delete_request("op-1", "hook-1", 0)
            .expect("replay"),
        3
    );
    assert_eq!(
        registry_error(store.webhook_hook_delete_request("op-1", "hook-2", 3)),
        WebhookHookError::Conflict
    );
    // A request the hosted side refused uncommitted may be sent anew.
    store
        .webhook_hook_forget_delete_request("op-1")
        .expect("forget");
    assert_eq!(
        store
            .webhook_hook_delete_request("op-1", "hook-1", 5)
            .expect("record"),
        5
    );
    let op = WebhookHookOperation {
        operation_id: "op-1".into(),
        kind: WebhookOperationKind::Delete,
        hook_id: "hook-1".into(),
        result: serde_json::json!({"cancelled": 5, "deleted_at_ms": 7_000}),
    };
    assert!(store
        .webhook_hook_finish_operation(&op, Some(WebhookHookState::Revoked), None)
        .expect("finish"));
    let left: i64 = store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*) FROM webhook_hook_delete_requests",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(left, 0);
    assert!(!store
        .webhook_hook_finish_operation(&op, Some(WebhookHookState::Revoked), None)
        .expect("replay"));
}

#[test]
fn registry_reads_do_not_wait_for_the_writer() {
    let (_dir, store) = store();
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    let held = store.writer_for_test();
    let (hook, progress) = block_on(async {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let hook = store.webhook_hook("hook-1").await;
            let page = store
                .webhook_hooks_page(&WebhookHookPage::first(None, 50))
                .await;
            let revision = store.webhook_hooks_revision().await;
            let operation = store.webhook_hook_operation("op-1").await;
            assert!(page.is_ok() && revision.is_ok() && operation.is_ok());
            (
                hook,
                store.webhook_call_progress("hk_1", &["d-1".into()]).await,
            )
        })
        .await
        .expect("reads finish while the writer is held")
    });
    drop(held);
    assert!(hook.expect("read").is_some());
    assert!(progress.expect("read").is_empty());
}

#[test]
fn call_progress_looks_up_the_inbox_by_its_delivery_index() {
    let (_dir, store) = store();
    let plan: Vec<String> = {
        let writer = store.writer_for_test();
        let mut statement = writer
            .prepare(
                "EXPLAIN QUERY PLAN SELECT state, attempt, failure_code, settled_at_ms
                 FROM webhook_inbox WHERE hook_id=?1 AND delivery_id=?2
                 ORDER BY device_epoch DESC LIMIT 1",
            )
            .unwrap();
        let rows = statement
            .query_map(["hk_1", "d-1"], |row| row.get::<_, String>(3))
            .unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    };
    assert!(
        plan.iter()
            .any(|step| step.contains("webhook_inbox_by_delivery")),
        "{plan:?}"
    );
    assert!(
        !plan.iter().any(|step| step.contains("TEMP B-TREE")),
        "{plan:?}"
    );
}

#[test]
fn the_delivery_lookup_reads_the_hook_as_last_committed() {
    let (_dir, store) = store();
    assert_eq!(
        store.webhook_hook_for_delivery("hook-1").unwrap(),
        DeliveryHook::Absent
    );
    active(&store, "reg-1", "proj-a", "agent-1", "hook-1", 2_000);
    let state = |store: &Store| match store.webhook_hook_for_delivery("hook-1").unwrap() {
        DeliveryHook::Found(hook) => hook.state,
        other => panic!("expected the hook, got {other:?}"),
    };
    assert_eq!(state(&store), WebhookHookState::Active);
    store
        .webhook_hook_set_state("hook-1", WebhookHookState::Revoked)
        .unwrap();
    assert_eq!(state(&store), WebhookHookState::Revoked);
}

/// A stored row whose values cannot be read is that one hook's problem:
/// the lookup answers it as unusable, beside a healthy hook, and the row is
/// left exactly as it was.
#[test]
fn a_hook_row_with_unreadable_values_is_unusable_not_a_lookup_failure() {
    for damage in [
        "UPDATE webhook_hooks SET state='mystery' WHERE hook_id='hook-a'",
        "UPDATE webhook_hooks SET created_at_ms=-1 WHERE hook_id='hook-a'",
        "UPDATE webhook_hooks SET device_epoch=-1 WHERE hook_id='hook-a'",
    ] {
        let (_dir, store) = store();
        active(&store, "reg-a", "proj-a", "agent-a", "hook-a", 2_000);
        active(&store, "reg-b", "proj-a", "agent-b", "hook-b", 2_000);
        store.writer_for_test().execute_batch(damage).unwrap();
        let before = raw_row(&store, "hook-a");

        assert_eq!(
            store.webhook_hook_for_delivery("hook-a").unwrap(),
            DeliveryHook::Unreadable,
            "{damage}"
        );
        assert!(matches!(
            store.webhook_hook_for_delivery("hook-b").unwrap(),
            DeliveryHook::Found(_)
        ));
        assert_eq!(raw_row(&store, "hook-a"), before, "{damage}");
    }
}

fn raw_row(store: &Store, hook_id: &str) -> String {
    store
        .writer_for_test()
        .query_row(
            "SELECT json_array(state, created_at_ms, device_epoch, revision)
             FROM webhook_hooks WHERE hook_id=?1",
            [hook_id],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn a_failed_delivery_lookup_is_an_error_not_a_missing_hook() {
    let (_dir, store) = store();
    store
        .writer_for_test()
        .execute_batch("DROP TABLE webhook_hooks")
        .unwrap();
    assert!(store.webhook_hook_for_delivery("hook-1").is_err());
}
