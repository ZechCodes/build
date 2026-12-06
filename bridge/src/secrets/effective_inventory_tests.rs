use super::*;
use crate::agent::{Agent, AgentLifecycle};
use crate::secrets::SecretPostBinding;
use crate::store::secrets::inventory::{InventoryPage, InventoryQuery};
use crate::store::secrets::{TaskSecretCreator, TaskSecretOwner};
use serde_json::{json, Value};

fn selection(caller: &SecretCaller) -> Value {
    json!({
        "mode": "agent",
        "project_id": caller.project_id,
        "owner_id": caller.owner_id,
        "agent_id": caller.agent_id,
        "conversation_id": caller.conversation_id,
        "generation": caller.generation,
        "include_environment": true,
        "include_task_attachments": true,
    })
}

fn page(fixture: &Fixture, query: Value) -> Result<InventoryPage> {
    fixture
        .service
        .inventory_page(&serde_json::from_value(query).unwrap(), None)
}

fn audit_count(fixture: &Fixture) -> i64 {
    fixture
        .store
        .writer_for_test()
        .query_row("SELECT count(*) FROM secret_audit", [], |row| row.get(0))
        .unwrap()
}

fn assert_parity(fixture: &Fixture, caller: &SecretCaller, candidates: &[&str], expected: &[&str]) {
    let cursor_before = audit_count(fixture);
    let result = page(fixture, selection(caller)).unwrap();
    let actual: Vec<_> = result
        .secrets
        .iter()
        .map(|row| row.secret_id.as_str())
        .collect();
    let mut expected = expected.to_vec();
    expected.sort_unstable();
    assert_eq!(actual, expected, "{}", caller.agent_id);
    assert!(result.secrets.iter().all(|row| row.status == "available"));
    assert_eq!(audit_count(fixture), cursor_before);
    for id in candidates {
        let result = fixture
            .service
            .release(caller, id, "synthetic-request", || true);
        assert_eq!(
            result.is_ok(),
            expected.contains(id),
            "{} / {id}",
            caller.agent_id
        );
    }
}

fn view_agent(fixture: &Fixture, id: &str) -> Agent {
    let record: String = fixture
        .store
        .writer_for_test()
        .query_row("SELECT record FROM agents WHERE id=?1", [id], |row| {
            row.get(0)
        })
        .unwrap();
    serde_json::from_str(&record).unwrap()
}

fn commit_agent(fixture: &Fixture, agent: &Agent) {
    fixture
        .store
        .writer_for_test()
        .execute(
            "UPDATE agents SET record=?2 WHERE id=?1",
            rusqlite::params![agent.id, serde_json::to_string(agent).unwrap()],
        )
        .unwrap();
}

fn provisional_grant(fixture: &Fixture, recipient: &SecretCaller) -> String {
    let id = format!("sec_{}", uuid::Uuid::new_v4());
    let draft = uuid::Uuid::new_v4().to_string();
    let stage = StageContext {
        owner_id: recipient.owner_id.clone(),
        conversation_id: "synthetic-draft".into(),
        generation: "synthetic-draft-generation".into(),
        draft_id: Some(draft.clone()),
    };
    let context = SecretContext {
        id: id.clone(),
        device_id: recipient.device_id.clone(),
        creator: "synthetic-user".into(),
        name: "SYNTHETIC_AGENT".into(),
        ttl_seconds: None,
        grant: GrantScope::Agent {
            agent_id: "synthetic-draft-agent".into(),
            conversation_id: stage.conversation_id.clone(),
            generation: stage.generation.clone(),
        },
        stage,
    };
    fixture
        .service
        .stage(
            context,
            SecretValue::new(b"synthetic".to_vec()).unwrap(),
            uuid::Uuid::new_v4().to_string(),
            "af".repeat(32),
        )
        .unwrap();
    let binding = SecretPostBinding {
        ids: vec![id.clone()],
        device_id: recipient.device_id.clone(),
        creator: "synthetic-user".into(),
        project_id: recipient.project_id.clone(),
        owner_id: recipient.owner_id.clone(),
        agent_id: recipient.agent_id.clone(),
        conversation_id: recipient.conversation_id.clone(),
        generation: recipient.generation.clone(),
        draft_id: Some(draft),
        attached_at: 1000,
    };
    fixture
        .store
        .writer()
        .durable_transaction_with_barrier(
            |tx| crate::store::secrets::attach_post_in(tx, &binding, "synthetic-post"),
            |_, _| Ok(()),
        )
        .unwrap();
    id
}

#[test]
fn effective_inventory_uses_committed_alias_and_generation() {
    let fixture = Fixture::new();
    let project = &fixture.caller.project_id;
    let coordinator = fixture.add_member("coordinator", "project-owner", project, true);
    let mut alias = fixture.add_member("alias", "workspace-owner", project, false);
    let mut agent = view_agent(&fixture, &alias.agent_id);
    agent.bind_conversation(&coordinator.conversation_id);
    commit_agent(&fixture, &agent);
    alias.conversation_id = coordinator.conversation_id.clone();
    alias.canonical_owner_id = coordinator.owner_id.clone();
    alias.generation = coordinator.generation.clone();
    alias.thread_id = coordinator.thread_id.clone();
    alias.generation_revision = coordinator.generation_revision;

    let id = provisional_grant(&fixture, &alias);
    for (caller, expected) in [
        (&alias, vec![id.as_str()]),
        (&coordinator, vec![]),
        (&fixture.caller, vec![]),
    ] {
        assert_parity(&fixture, caller, &[&id], &expected);
    }
    let mut wrong = selection(&alias);
    wrong["owner_id"] = json!(coordinator.owner_id);
    assert!(matches!(
        page(&fixture, wrong),
        Err(SecretError::Unavailable)
    ));
    let mut wrong = selection(&alias);
    wrong["agent_id"] = json!("foreign-agent");
    assert!(matches!(
        page(&fixture, wrong),
        Err(SecretError::Unavailable)
    ));
    let mut wrong = selection(&alias);
    wrong["conversation_id"] = json!(fixture.caller.conversation_id);
    assert!(matches!(
        page(&fixture, wrong),
        Err(SecretError::Unavailable)
    ));

    let mut canonical = view_agent(&fixture, &coordinator.agent_id);
    canonical.thread.id = "synthetic-reset-generation".into();
    canonical.thread.generation_revision += 1;
    commit_agent(&fixture, &canonical);
    assert!(matches!(
        page(&fixture, selection(&alias)),
        Err(SecretError::Unavailable)
    ));
    assert!(fixture
        .service
        .release(&alias, &id, "synthetic-request", || true)
        .is_err());

    alias.generation = canonical.thread.id.clone();
    alias.thread_id = canonical.thread.id;
    alias.generation_revision = canonical.thread.generation_revision;
    assert_parity(&fixture, &alias, &[&id], &[]);
    agent.state = AgentLifecycle::Ended;
    commit_agent(&fixture, &agent);
    assert!(matches!(
        page(&fixture, selection(&alias)),
        Err(SecretError::Unavailable)
    ));
}

#[test]
fn effective_inventory_task_coverage_keeps_unassigned_and_closed_grants() {
    let fixture = Fixture::new();
    let project = &fixture.caller.project_id;
    let task = fixture
        .store
        .create_tracker_task(
            crate::tracker::Task::drafted(
                "/synthetic-project",
                "Synthetic task",
                crate::tracker::Actor::User,
                "2026-12-05T00:00:00Z",
            ),
            &[],
        )
        .unwrap();
    let id = fixture.service.seed_task_grant_for_test(
        &fixture.store,
        project,
        Some(TaskSecretOwner {
            project_id: project,
            task_id: &task.id,
            comment_id: None,
        }),
        TaskSecretCreator::from_agent(&fixture.caller),
    );
    let comment = "synthetic-task-comment";
    fixture.store.writer_for_test().execute(
        "INSERT INTO tracker_comments(id,task_id,created_at,record) VALUES (?1,?2,'synthetic','{}')",
        rusqlite::params![comment, task.id],
    ).unwrap();
    let comment_id = fixture.service.seed_task_grant_for_test(
        &fixture.store,
        project,
        Some(TaskSecretOwner {
            project_id: project,
            task_id: &task.id,
            comment_id: Some(comment),
        }),
        TaskSecretCreator::DeviceUser {
            id: "device_user".into(),
        },
    );
    let candidates = [&*id, &*comment_id];
    let caller = &fixture.caller;
    assert_parity(&fixture, caller, &candidates, &candidates);
    fixture
        .store
        .writer_for_test()
        .execute(
            "UPDATE tracker_tasks SET state='closed', status='done' WHERE id=?1",
            [&task.id],
        )
        .unwrap();
    assert_parity(&fixture, caller, &candidates, &candidates);

    let rows = page(&fixture, selection(caller)).unwrap();
    let comment_row = rows
        .secrets
        .iter()
        .find(|row| row.secret_id == comment_id)
        .unwrap();
    assert_eq!(
        serde_json::to_value(comment_row).unwrap()["origin"],
        json!({"kind":"task_comment", "task_id":task.id, "comment_id":comment})
    );

    let mut partial = selection(caller);
    partial["include_task_attachments"] = json!(false);
    assert!(page(&fixture, partial).unwrap().secrets.is_empty());
    fixture.set_time(1000, 10);
    assert_parity(&fixture, caller, &candidates, &[]);
}

#[test]
fn effective_inventory_rejects_mixed_selectors() {
    let fixture = Fixture::new();
    let mut request = selection(&fixture.caller);
    request["environment_id"] = json!("synthetic-environment");
    assert!(serde_json::from_value::<InventoryQuery>(request).is_err());
}

fn environment_grant() -> GrantScope {
    GrantScope::Environment {
        environment_id: "synthetic-environment".into(),
    }
}

fn project_grant(caller: &SecretCaller) -> GrantScope {
    GrantScope::Project {
        project_id: caller.project_id.clone(),
    }
}

fn environment_badge(fixture: &Fixture, id: &str) -> Value {
    let page = page(
        fixture,
        json!({"mode":"environment","environment_id":"synthetic-environment"}),
    )
    .unwrap();
    let row = page.secrets.iter().find(|row| row.secret_id == id).unwrap();
    serde_json::to_value(row).unwrap()["overridden"].clone()
}

#[test]
fn effective_inventory_shadow_expires_when_wall_time_is_frozen() {
    let fixture = Fixture::new();
    let caller = &fixture.caller;
    let shared = fixture.secret_named(environment_grant(), None, "SYNTHETIC_TOKEN", "device_user");
    let shared = shared.context.id.as_str();
    let permanent = fixture.secret_named(
        project_grant(caller),
        None,
        "SYNTHETIC_OTHER",
        "device_user",
    );
    let permanent = permanent.context.id.as_str();
    assert_parity(&fixture, caller, &[shared, permanent], &[shared, permanent]);
    assert_eq!(environment_badge(&fixture, shared), false);

    let local = fixture.secret(project_grant(caller), Some(10));
    let local = local.context.id.as_str();
    assert_parity(
        &fixture,
        caller,
        &[shared, local, permanent],
        &[local, permanent],
    );
    assert_eq!(environment_badge(&fixture, shared), true);
    let mut first = selection(caller);
    first["limit"] = json!(1);
    let cursor = page(&fixture, first.clone()).unwrap().next.unwrap();

    fixture.set_time(1000, 10);
    let count = audit_count(&fixture);
    first["after"] = json!(cursor);
    assert!(matches!(page(&fixture, first), Err(SecretError::Invalid)));
    assert_eq!(environment_badge(&fixture, shared), false);
    assert_eq!(audit_count(&fixture), count);
    assert_parity(
        &fixture,
        caller,
        &[shared, local, permanent],
        &[shared, permanent],
    );
}

#[test]
fn effective_inventory_cursor_restarts_after_project_membership_move() {
    let fixture = Fixture::new();
    let caller = &fixture.caller;
    fixture.secret(project_grant(caller), None);
    fixture.secret(project_grant(caller), None);
    let mut query = selection(caller);
    query["limit"] = json!(1);

    let first = page(&fixture, query.clone()).unwrap();
    let mut resume = query.clone();
    resume["after"] = json!(first.next.as_ref().unwrap());
    let second = page(&fixture, resume.clone()).unwrap();

    fixture
        .store
        .writer_for_test()
        .execute_batch(
            "INSERT INTO secret_environments VALUES ('destination-environment');
         UPDATE secret_project_membership SET environment_id='destination-environment'
         WHERE project_id='synthetic-project';",
        )
        .unwrap();
    assert!(
        matches!(page(&fixture, resume), Err(SecretError::Invalid)),
        "moving the project must invalidate the cursor even when eligible grants stay the same"
    );

    let restarted = page(&fixture, query.clone()).unwrap();
    assert_eq!(restarted.secrets[0].secret_id, first.secrets[0].secret_id);
    query["after"] = json!(restarted.next.as_ref().unwrap());
    let resumed = page(&fixture, query).unwrap();
    assert_eq!(resumed.secrets[0].secret_id, second.secrets[0].secret_id);
}

#[test]
fn effective_inventory_task_grant_shadows_environment_even_with_partial_coverage() {
    let fixture = Fixture::new();
    let caller = &fixture.caller;
    let shared = fixture.secret_named(environment_grant(), None, "SYNTHETIC_TASK", "device_user");
    let shared = shared.context.id.as_str();
    let task = fixture
        .store
        .create_tracker_task(
            crate::tracker::Task::drafted(
                "/synthetic-project",
                "Synthetic task",
                crate::tracker::Actor::User,
                "2026-12-05T00:00:00Z",
            ),
            &[],
        )
        .unwrap();
    let local = fixture.service.seed_task_grant_for_test(
        &fixture.store,
        &caller.project_id,
        Some(TaskSecretOwner {
            project_id: &caller.project_id,
            task_id: &task.id,
            comment_id: None,
        }),
        TaskSecretCreator::from_agent(caller),
    );
    assert_parity(&fixture, caller, &[shared, &local], &[&local]);
    assert_eq!(environment_badge(&fixture, shared), true);
    let mut partial = selection(caller);
    partial["include_task_attachments"] = json!(false);
    assert!(page(&fixture, partial).unwrap().secrets.is_empty());
    fixture.set_time(1000, 10);
    assert_parity(&fixture, caller, &[shared, &local], &[shared]);
    assert_eq!(environment_badge(&fixture, shared), false);
}

#[test]
fn effective_inventory_fences_environment_and_archived_project() {
    let fixture = Fixture::new();
    let caller = &fixture.caller;
    let shared = fixture.secret_named(environment_grant(), None, "SYNTHETIC_TOKEN", "device_user");
    let shared = shared.context.id.as_str();
    fixture
        .store
        .writer()
        .mark_sync_dirty("secrets", "membership", 1000)
        .unwrap();
    assert!(matches!(
        page(&fixture, selection(caller)),
        Err(SecretError::Unavailable)
    ));
    assert!(matches!(
        fixture.release(shared),
        Err(SecretError::Unavailable)
    ));
    fixture
        .store
        .writer()
        .secrets_cancel_membership_write()
        .unwrap();
    assert_parity(&fixture, caller, &[shared], &[shared]);

    fixture
        .store
        .writer_for_test()
        .execute(
            "UPDATE secret_project_membership SET archived=1 WHERE project_id=?1",
            [&caller.project_id],
        )
        .unwrap();
    assert!(matches!(
        page(&fixture, selection(caller)),
        Err(SecretError::Unavailable)
    ));
    assert!(matches!(
        fixture.release(shared),
        Err(SecretError::ProjectArchived)
    ));
}

#[test]
fn effective_inventory_partial_and_exact_pages_keep_their_coverage() {
    let fixture = Fixture::new();
    let caller = &fixture.caller;
    let shared = fixture.secret_named(environment_grant(), None, "SYNTHETIC_TOKEN", "device_user");
    let local = fixture.secret_named(
        project_grant(caller),
        None,
        "SYNTHETIC_OTHER",
        "device_user",
    );
    let mut request = selection(caller);
    request["include_environment"] = json!(false);
    let result = page(&fixture, request.clone()).unwrap();
    assert_eq!(result.secrets.len(), 1);
    assert_eq!(result.secrets[0].secret_id, local.context.id);
    assert_eq!(
        serde_json::to_value(&result.coverage).unwrap()["include_environment"],
        false
    );

    request["secret_ids"] = json!([shared.context.id]);
    assert!(page(&fixture, request).unwrap().secrets.is_empty());
}

#[test]
fn effective_inventory_refuses_an_unavailable_vault_key() {
    let fixture = Fixture::new();
    let local = fixture.secret(project_grant(&fixture.caller), None);
    let key = fixture._dir.path().join("secrets").join("vault.key");
    std::fs::remove_file(key).unwrap();
    assert!(matches!(
        page(&fixture, selection(&fixture.caller)),
        Err(SecretError::Unavailable | SecretError::Io(_))
    ));
    assert!(fixture.release(&local.context.id).is_err());
}

#[test]
fn effective_inventory_observes_clock_rollback_without_writing_highwater() {
    let fixture = Fixture::new();
    let caller = &fixture.caller;
    let shared = fixture.secret_named(environment_grant(), None, "SYNTHETIC_TOKEN", "device_user");
    let local = fixture.secret(project_grant(caller), Some(10));
    fixture.set_time(1005, 5);
    let result = page(&fixture, selection(caller)).unwrap();
    assert_eq!(result.server_now, 1005);
    assert_eq!(
        fixture.store.writer().secret_clock_highwater().unwrap(),
        1000
    );
    assert!(fixture.release(&local.context.id).is_ok());

    fixture.set_time(1004, 6);
    assert_parity(
        &fixture,
        caller,
        &[&shared.context.id, &local.context.id],
        &[&shared.context.id],
    );
}

#[test]
fn effective_inventory_does_not_open_selected_blobs() {
    let fixture = Fixture::new();
    let local = fixture.secret(project_grant(&fixture.caller), None);
    std::fs::remove_file(fixture._dir.path().join("secrets").join(&local.context.id)).unwrap();
    let count = audit_count(&fixture);
    let result = page(&fixture, selection(&fixture.caller)).unwrap();
    assert_eq!(result.secrets[0].secret_id, local.context.id);
    assert_eq!(audit_count(&fixture), count);
    assert!(fixture.release(&local.context.id).is_err());
}

#[tokio::test]
async fn review_eligibility_task_override_agrees_for_list_post_and_get() {
    let fixture = Fixture::new();
    let caller = &fixture.caller;
    let shared = fixture.secret_named(environment_grant(), None, "SYNTHETIC_TASK", "device_user");
    let mut stage = shared.context.clone();
    stage.id = format!("sec_{}", uuid::Uuid::new_v4());
    fixture
        .service
        .stage(
            stage.clone(),
            SecretValue::new(b"synthetic".to_vec()).unwrap(),
            uuid::Uuid::new_v4().to_string(),
            "af".repeat(32),
        )
        .unwrap();
    let binding = SecretPostBinding {
        ids: vec![stage.id],
        device_id: caller.device_id.clone(),
        creator: "device_user".into(),
        project_id: caller.project_id.clone(),
        owner_id: caller.owner_id.clone(),
        agent_id: caller.agent_id.clone(),
        conversation_id: caller.conversation_id.clone(),
        generation: caller.generation.clone(),
        draft_id: None,
        attached_at: 1000,
    };
    let query = serde_json::from_value(json!({
        "scope": {"project_id": caller.project_id}, "include_environment": true,
        "secret_ids": [&shared.context.id],
    }))
    .unwrap();
    let mut reader = fixture.store.read_pool().acquire().await;
    let mut visible = || {
        let writer = fixture.store.writer();
        let list = writer
            .secret_metadata_page(&caller.device_id, "device_user", &query)
            .unwrap();
        let independent = reader
            .read(|read| read.secret_metadata_page(&caller.device_id, "device_user", &query))
            .unwrap()
            .unwrap();
        assert_eq!(list.secrets.len(), independent.secrets.len());
        (
            !list.secrets.is_empty(),
            writer.secrets_post_preflight(&binding).is_ok(),
            fixture.release(&shared.context.id).is_ok(),
        )
    };
    assert_eq!(
        visible(),
        (true, true, true),
        "(list, post, get) without override"
    );

    let task = fixture
        .store
        .create_tracker_task(
            crate::tracker::Task::drafted(
                "/synthetic-project",
                "Synthetic task",
                crate::tracker::Actor::User,
                "2026-12-05T00:00:00Z",
            ),
            &[],
        )
        .unwrap();
    let local = fixture.service.seed_task_grant_with_ttl_for_test(
        &fixture.store,
        &caller.project_id,
        Some(TaskSecretOwner {
            project_id: &caller.project_id,
            task_id: &task.id,
            comment_id: None,
        }),
        TaskSecretCreator::from_agent(caller),
        Some(10),
    );
    assert_eq!(
        visible(),
        (false, false, false),
        "(list, post, get) with task override"
    );
    assert!(fixture.release(&local).is_ok());
    assert!(matches!(
        commit_environment_post(&fixture, &binding),
        Err(SecretError::Unavailable)
    ));

    fixture.set_time(1000, 10);
    assert_eq!(
        visible(),
        (true, true, true),
        "(list, post, get) after expiry with the wall clock frozen"
    );
    // The override can disappear by the clock alone, with no release or sweep
    // of the overriding task grant to retire its metadata.
    assert!(fixture
        .store
        .writer()
        .task_secret_record(&local)
        .unwrap()
        .unwrap()
        .record
        .revoked_at
        .is_none());
    commit_environment_post(&fixture, &binding).unwrap();
}

fn commit_environment_post(
    fixture: &Fixture,
    binding: &SecretPostBinding,
) -> Result<Vec<SecretRecord>> {
    let clock = fixture.service.state();
    fixture.store.writer().durable_transaction_with_barrier(
        |tx| {
            crate::store::secrets::attach_post_with_clock_in(
                tx,
                binding,
                "synthetic-environment-post",
                Some(&clock),
            )
        },
        |_, _| Ok(()),
    )
}
