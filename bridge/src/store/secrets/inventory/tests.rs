use super::*;
use crate::secrets::{GrantScope, SecretRecord};
use crate::store::Store;
use serde_json::json;

const DEVICE: &str = "fixture-device";
const PROJECT: &str = "fixture-project";
const SIBLING: &str = "fixture-sibling";
const ENVIRONMENT: &str = "fixture-environment";
const NOW: i64 = 1_800_000_000;

fn fixture() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    store
        .writer_for_test()
        .execute_batch(
            "INSERT INTO device_project_ids VALUES ('project:fixture','fixture-project'),
             ('project:sibling','fixture-sibling');
         INSERT INTO secret_environments VALUES ('fixture-environment');
         INSERT INTO secret_project_membership VALUES ('fixture-project','fixture-environment',0),
             ('fixture-sibling','fixture-environment',0);
         INSERT INTO device_owner_projects VALUES
             ('synthetic-owner','project:fixture','/same/home'),
             ('sibling-owner','project:sibling','/same/home'),
             ('unverified-owner','/same/home','/same/home');",
        )
        .unwrap();
    (dir, store)
}

fn query(project: &str, tasks: bool, limit: usize, after: Option<&str>) -> InventoryQuery {
    InventoryQuery::Project {
        project_id: project.into(),
        include_task_attachments: tasks,
        secret_ids: None,
        limit,
        after: after.map(str::to_owned),
    }
}

fn environment(limit: usize, after: Option<&str>) -> InventoryQuery {
    InventoryQuery::Environment {
        environment_id: ENVIRONMENT.into(),
        secret_ids: None,
        limit,
        after: after.map(str::to_owned),
    }
}

fn stage(store: &Store, scope: GrantScope, n: u32) -> SecretRecord {
    let mut record = super::super::tests::record("device_user", scope);
    record.context.device_id = DEVICE.into();
    record.context.id = format!("sec_00000000-0000-4000-8000-{n:012}");
    record.context.name = format!("SYNTHETIC_INVENTORY_{n}");
    record.created_at = NOW;
    if n == 10 {
        record.context.stage.owner_id = "sibling-owner".into();
    }
    if n == 11 {
        record.context.stage.owner_id = "unverified-owner".into();
    }
    store.writer().secrets_stage(&record).unwrap();
    record
}

fn project_grant(project_id: &str) -> GrantScope {
    GrantScope::Project {
        project_id: project_id.to_owned(),
    }
}

fn agent_grant() -> GrantScope {
    super::super::tests::agent_grant()
}

fn id(n: u32) -> String {
    format!("sec_00000000-0000-4000-8000-{n:012}")
}

fn ids(page: &InventoryPage) -> Vec<String> {
    page.secrets
        .iter()
        .map(|row| row.secret_id.clone())
        .collect()
}

#[test]
fn project_inventory_includes_canonical_project_grant() {
    let (_dir, store) = fixture();
    let record = stage(&store, project_grant(PROJECT), 1);
    let page = store
        .writer()
        .secret_inventory_page(DEVICE, &query(PROJECT, false, 1, None))
        .unwrap();
    assert_eq!(ids(&page), [record.context.id]);
}

const TASK: &str = "fixture-task";
const COMMENT: &str = "fixture-comment";

fn seed_task_rows(store: &Store) {
    use super::super::TaskSecretCreator;
    store.writer_for_test().execute_batch(
        "INSERT INTO tracker_tasks(id,project_key,number,state,status,created_at,updated_at,record)
         VALUES ('fixture-task','project:fixture',1,'closed','done','fixture','fixture','{}');
         INSERT INTO tracker_comments VALUES ('fixture-comment','fixture-task','fixture','{}');",
    ).unwrap();
    let user = TaskSecretCreator::DeviceUser {
        id: "device_user".into(),
    };
    let agent = TaskSecretCreator::Agent {
        id: "former-agent".into(),
        generation: "fixture-agent-generation".into(),
        incarnation: "fixture-incarnation".into(),
    };
    seed_task_grant(store, 3, user.clone(), Some(None));
    seed_task_grant(store, 4, agent.clone(), Some(Some(COMMENT)));
    seed_task_grant(store, 5, agent, None);
    seed_task_grant(store, 6, user, None);
}

fn seed_task_grant(
    store: &Store,
    n: u32,
    creator: super::super::TaskSecretCreator,
    attached_to: Option<Option<&str>>,
) {
    use super::super::{
        attach_task_secrets_in, stage_task_secret_in, writes, TaskSecretClaim, TaskSecretCreator,
        TaskSecretOwner, TaskSecretRecord,
    };
    use crate::secrets::{SecretContext, TaskStageContext, TaskStageTarget};
    let stage = TaskStageContext::Task(match attached_to.flatten() {
        Some(_) => TaskStageTarget::Comment {
            project_id: PROJECT.into(),
            draft_id: uuid::Uuid::new_v4().to_string(),
            task_id: TASK.into(),
        },
        None => TaskStageTarget::NewBody {
            project_id: PROJECT.into(),
            draft_id: uuid::Uuid::new_v4().to_string(),
        },
    });
    let upload_digest =
        matches!(creator, TaskSecretCreator::DeviceUser { .. }).then(|| "ab".repeat(32));
    let task = TaskSecretRecord {
        record: SecretRecord {
            context: SecretContext {
                id: id(n),
                device_id: DEVICE.into(),
                creator: creator.key(),
                name: "SYNTHETIC_TASK".into(),
                ttl_seconds: None,
                grant: project_grant(PROJECT),
                stage: stage.clone(),
            },
            created_at: NOW,
            attached_at: None,
            expires_at: None,
            revoked_at: None,
            revocation_reason: None,
            revision: 1,
            message_operation_id: None,
            upload_request_id: uuid::Uuid::new_v4().to_string(),
            upload_digest,
            blob_present: true,
        },
        creator,
    };
    writes::durable(&store.writer(), |tx| {
        stage_task_secret_in(tx, &task)?;
        if let Some(comment_id) = attached_to {
            let operation_id = uuid::Uuid::new_v4().to_string();
            let claim = TaskSecretClaim {
                device_id: DEVICE,
                creator: &task.creator,
                operation_id: &operation_id,
                owner: TaskSecretOwner {
                    project_id: PROJECT,
                    task_id: TASK,
                    comment_id,
                },
                stage,
                first_ordinal: 0,
            };
            attach_task_secrets_in(tx, &[id(n)], &claim, NOW)?;
        }
        Ok(())
    })
    .unwrap();
}

fn finish_agent(store: &Store, n: u32, final_project: &str) {
    let connection = store.writer_for_test();
    connection
        .execute(
            "UPDATE secret_records SET stage_draft_id='44444444-4444-4444-8444-444444444444',
             attached_at=?2, expires_at=?2+ttl_seconds, message_operation_id='synthetic-claim'
         WHERE id=?1",
            params![id(n), NOW],
        )
        .unwrap();
    connection.execute(
        "INSERT INTO secret_final_bindings
         (secret_id,operation_id,project_id,owner_id,agent_id,conversation_id,generation)
         VALUES (?1,'synthetic-claim',?2,'final-forgotten-owner','final-agent','final-conversation','final-generation')",
        params![id(n),final_project],
    ).unwrap();
}

fn seed_project_rows(store: &Store) {
    stage(store, project_grant(PROJECT), 1);
    stage(store, project_grant(SIBLING), 2);
    seed_task_rows(store);
    for n in 7..=12 {
        stage(store, agent_grant(), n);
    }
    finish_agent(store, 7, PROJECT);
    finish_agent(store, 8, SIBLING);
    rename_stage_recipient(store);
    store.writer_for_test().execute_batch(
        "UPDATE secret_records SET stage_draft_id='55555555-5555-4555-8555-555555555555',
             attached_at=created_at,expires_at=created_at+ttl_seconds,message_operation_id='unproved-claim'
         WHERE id='sec_00000000-0000-4000-8000-000000000012';",
    ).unwrap();
    store.writer().secrets_revoke(&id(7), NOW + 1).unwrap();
}

fn rename_stage_recipient(store: &Store) {
    let mut agent = crate::agent::Agent::new(
        "synthetic-agent",
        "synthetic-owner",
        crate::models::ModelChoice::default(),
        1,
        "2026-12-05T00:00:00Z",
    );
    agent.bind_conversation("synthetic-conversation");
    agent.thread.id = "synthetic-generation".into();
    let db = store.writer_for_test();
    db.execute(
        "INSERT INTO agents(id,owner_id,ordinal,record) VALUES (?1,?2,?3,?4)",
        params![
            agent.id,
            agent.owner_id,
            agent.ordinal,
            serde_json::to_string(&agent).unwrap()
        ],
    )
    .unwrap();
    agent.name = Some("Renamed synthetic recipient".into());
    db.execute(
        "UPDATE agents SET record=?1 WHERE id=?2",
        params![serde_json::to_string(&agent).unwrap(), agent.id],
    )
    .unwrap();
}

fn collect_pages(store: &Store, project: &str, tasks: bool, limit: usize) -> Vec<InventoryRow> {
    let mut after = None;
    let mut rows = Vec::new();
    for _ in 0..10 {
        let page = store
            .writer()
            .secret_inventory_page(DEVICE, &query(project, tasks, limit, after.as_deref()))
            .unwrap();
        rows.extend(page.secrets);
        after = page.next;
        if after.is_none() {
            return rows;
        }
    }
    panic!("pagination did not finish");
}

#[test]
fn project_inventory_paginates_final_owners_and_authorized_task_creators() {
    let (_dir, store) = fixture();
    seed_project_rows(&store);
    let rows = collect_pages(&store, PROJECT, true, 2);
    assert_eq!(
        rows.iter()
            .map(|row| row.secret_id.clone())
            .collect::<Vec<_>>(),
        [1, 3, 4, 6, 7, 9].map(id)
    );
    assert_eq!(
        serde_json::to_value(&rows[1].origin).unwrap(),
        json!({"kind":"task_body","task_id":TASK})
    );
    assert_eq!(
        serde_json::to_value(&rows[2].origin).unwrap(),
        json!({"kind":"task_comment","task_id":TASK,"comment_id":COMMENT})
    );
    assert_eq!(rows[2].attaching_agent_id.as_deref(), Some("former-agent"));
    assert_eq!(
        serde_json::to_value(&rows[3].origin).unwrap(),
        json!({"kind":"task_body"})
    );
    assert_eq!(rows[4].status, "revoked");
    assert_eq!(rows[4].recipient.as_ref().unwrap().agent_id, "final-agent");
    assert_eq!(
        rows[5].recipient.as_ref().unwrap().agent_id,
        "synthetic-agent"
    );
    let sibling = collect_pages(&store, SIBLING, true, 1);
    assert_eq!(
        sibling
            .iter()
            .map(|row| row.secret_id.clone())
            .collect::<Vec<_>>(),
        [2, 8, 10].map(id)
    );
    let ordinary = collect_pages(&store, PROJECT, false, 1);
    assert_eq!(
        ordinary
            .iter()
            .map(|row| row.secret_id.clone())
            .collect::<Vec<_>>(),
        [1, 7, 9].map(id)
    );
}

fn seed_move(store: &Store, predecessor: u32, successor: u32) {
    store
        .writer()
        .secrets_attach(&[id(predecessor)], "fixture-thread-claim", NOW)
        .unwrap();
    store
        .writer()
        .secrets_revoke(&id(predecessor), NOW + 1)
        .unwrap();
    store.writer_for_test().execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,grant_scope,grant_environment_id,created_at,attached_at,revision,
            blob_present,stage_kind,origin,active_blob_id,predecessor_id,activation_operation_id,
            activation_actor_id)
         SELECT ?1,device_id,creator,name,'environment','fixture-environment',?2,?2,1,
            1,'settings_move',NULL,'fixture-hidden-physical-version',id,
            '77777777-7777-4777-8777-777777777777','device_user'
         FROM secret_records WHERE id=?3",
        params![id(successor),NOW+1,id(predecessor)],
    ).unwrap();
}

#[test]
fn environment_inventory_is_explicit_and_redacts_foreign_origins_and_move_lineage() {
    let (_dir, store) = fixture();
    stage(&store, project_grant(SIBLING), 1);
    seed_move(&store, 1, 2);
    let shared = stage(
        &store,
        GrantScope::Environment {
            environment_id: ENVIRONMENT.into(),
        },
        3,
    );
    stage(&store, project_grant(PROJECT), 4);
    let reader = store.writer();
    store
        .writer_for_test()
        .execute(
            "UPDATE secret_records SET name=?1 WHERE id=?2",
            params![shared.context.name, id(4)],
        )
        .unwrap();
    reader
        .secrets_attach(&[id(4)], "fixture-override", NOW + 2)
        .unwrap();
    let page = reader
        .secret_inventory_page(DEVICE, &environment(5, None))
        .unwrap();
    assert_eq!(ids(&page), [2, 3].map(id));
    let encoded = serde_json::to_value(&page).unwrap();
    assert_eq!(
        encoded["coverage"],
        json!({"mode":"environment","environment_id":ENVIRONMENT})
    );
    assert_eq!(
        encoded["secrets"][0]["origin"],
        json!({"kind":"scope_move"})
    );
    assert_eq!(encoded["secrets"][1]["origin"], json!({"kind":"thread"}));
    let serialized = encoded.to_string();
    for hidden in [
        id(1),
        "fixture-hidden-physical-version".into(),
        "fixture-thread-claim".into(),
        "synthetic-conversation".into(),
        "upload_digest".into(),
        "value".into(),
    ] {
        assert!(!serialized.contains(&hidden), "leaked {hidden}");
    }
    let project = reader
        .secret_inventory_page(DEVICE, &query(PROJECT, true, 5, None))
        .unwrap();
    assert_eq!(ids(&project), [id(4)]);
}

fn assert_invalid(result: Result<InventoryPage>) {
    assert!(matches!(result, Err(SecretError::Invalid)));
}

#[test]
fn inventory_cursor_binds_mode_device_sibling_coverage_and_page_basis() {
    let (_dir, store) = fixture();
    stage(&store, project_grant(PROJECT), 1);
    stage(&store, project_grant(PROJECT), 2);
    let writer = store.writer();
    let first = writer
        .secret_inventory_page(DEVICE, &query(PROJECT, true, 1, None))
        .unwrap();
    let cursor = first.next.as_deref();
    assert!(cursor.is_some());
    for wrong in [
        environment(1, cursor),
        query(SIBLING, true, 1, cursor),
        query(PROJECT, false, 1, cursor),
        query(PROJECT, true, 1, Some("not-a-cursor")),
        query(PROJECT, true, 101, cursor),
    ] {
        assert_invalid(writer.secret_inventory_page(DEVICE, &wrong));
    }
    assert_invalid(
        writer.secret_inventory_page("another-device", &query(PROJECT, true, 1, cursor)),
    );
    stage(&store, project_grant(SIBLING), 3);
    assert!(writer
        .secret_inventory_page(DEVICE, &query(PROJECT, true, 1, cursor))
        .is_ok());
    store.writer().secrets_revoke(&id(2), NOW + 1).unwrap();
    assert_invalid(writer.secret_inventory_page(DEVICE, &query(PROJECT, true, 1, cursor)));
}

#[test]
fn inventory_query_rejects_mixed_selectors() {
    for input in [
        json!({"mode":"environment","environment_id":ENVIRONMENT,"project_id":PROJECT}),
        json!({"mode":"environment","environment_id":ENVIRONMENT,"include_task_attachments":false}),
        json!({"mode":"project","project_id":PROJECT,"include_environment":true}),
        json!({"mode":"agent","project_id":PROJECT}),
    ] {
        assert!(serde_json::from_value::<InventoryQuery>(input).is_err());
    }
}

#[test]
fn project_inventory_exact_ids_keep_partial_coverage_and_scope() {
    let (_dir, store) = fixture();
    stage(&store, project_grant(PROJECT), 1);
    stage(&store, project_grant(PROJECT), 2);
    stage(&store, project_grant(SIBLING), 3);
    let writer = store.writer();
    let exact_query = |ids: Vec<String>, after: Option<&str>| {
        serde_json::from_value::<InventoryQuery>(json!({
            "mode": "project", "project_id": PROJECT, "limit": 1,
            "secret_ids": ids, "after": after
        }))
        .unwrap()
    };
    let exact = [3, 2, 1, 1].map(id).to_vec();
    let first = writer
        .secret_inventory_page(DEVICE, &exact_query(exact.clone(), None))
        .unwrap();
    assert_eq!(ids(&first), [id(1)]);
    let coverage = serde_json::to_value(&first.coverage).unwrap();
    assert_eq!(coverage["secret_ids"], json!([1, 2, 3].map(id)));
    let cursor = first.next.as_deref();
    assert_invalid(writer.secret_inventory_page(DEVICE, &query(PROJECT, false, 1, cursor)));
    let second = writer
        .secret_inventory_page(DEVICE, &exact_query(exact, cursor))
        .unwrap();
    assert_eq!(ids(&second), [id(2)]);
    assert!(second.next.is_none());
    assert_invalid(writer.secret_inventory_page(DEVICE, &exact_query(vec![id(1); 101], None)));
    let empty = writer
        .secret_inventory_page(DEVICE, &exact_query(vec![], None))
        .unwrap();
    assert!(empty.secrets.is_empty());
    assert_eq!(
        serde_json::to_value(empty.coverage).unwrap()["secret_ids"],
        json!([])
    );
}

#[test]
fn inventory_snapshot_restarts_at_earliest_transition() {
    let (_dir, store) = fixture();
    stage(&store, project_grant(PROJECT), 1);
    stage(&store, project_grant(PROJECT), 2);
    store
        .writer()
        .secrets_attach(&[id(2)], "fixture-expiry", NOW)
        .unwrap();
    let db = store.writer_for_test();
    let first = read_at(&db, None, DEVICE, &query(PROJECT, false, 1, None), NOW + 1).unwrap();
    let next = query(PROJECT, false, 1, first.next.as_deref());
    let last = read_at(&db, None, DEVICE, &next, NOW + 59).unwrap();
    assert_eq!(last.secrets[0].status, "available");
    assert_invalid(read_at(&db, None, DEVICE, &next, NOW + 60));
    assert_invalid(read_at(&db, None, DEVICE, &next, NOW - 1));
    let fresh = read_at(&db, None, DEVICE, &query(PROJECT, false, 2, None), NOW + 60).unwrap();
    assert_eq!(fresh.secrets[1].status, "expired");
}

#[tokio::test]
async fn inventory_read_snapshot_matches_writer_and_fences_environment() {
    let (_dir, store) = fixture();
    stage(
        &store,
        GrantScope::Environment {
            environment_id: ENVIRONMENT.into(),
        },
        1,
    );
    let query = environment(100, None);
    let mut connection = store.read_pool().acquire().await;
    let read = connection
        .read(|snapshot| snapshot.secret_inventory_page(DEVICE, &query))
        .unwrap()
        .unwrap();
    let fallback = store
        .writer()
        .secret_inventory_page(DEVICE, &query)
        .unwrap();
    let normalize = |page| {
        let mut json = serde_json::to_value(page).unwrap();
        json.as_object_mut().unwrap().remove("server_now");
        json
    };
    assert_eq!(normalize(read), normalize(fallback));
    store.writer_for_test().execute(
        "INSERT INTO sync_dirty (kind,key,generation,marked_at_ms) VALUES ('secrets','membership',1,0)",
        [],
    ).unwrap();
    let refused = connection
        .read(|snapshot| snapshot.secret_inventory_page(DEVICE, &query))
        .unwrap();
    assert!(matches!(refused, Err(SecretError::Unavailable)));
}

fn seed_retired_agents(store: &Store, count: i64) {
    store
        .writer_for_test()
        .execute(
            "WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<?1)
         INSERT INTO secret_records (
            id,device_id,creator,name,grant_scope,grant_agent_id,grant_conversation_id,
            grant_generation,stage_owner_id,stage_conversation_id,stage_generation,
            created_at,attached_at,revoked_at,revocation_reason,revision,message_operation_id,
            upload_request_id,upload_digest,blob_present)
         SELECT printf('sec_00000000-0000-4000-8000-%012d',n+100),'fixture-device','device_user',
            'SYNTHETIC_RETIRED','agent','forgotten-agent-'||n,'forgotten-conversation-'||n,
            'fixture-generation','forgotten-owner','forgotten-conversation-'||n,
            'fixture-generation',0,1,2,'revoked',3,'fixture-claim',printf('fixture-%d',n),
            hex(zeroblob(32)),0 FROM numbers",
            [count],
        )
        .unwrap();
    store
        .writer_for_test()
        .execute(
            "INSERT INTO secret_final_bindings
         (secret_id,operation_id,project_id,owner_id,agent_id,conversation_id,generation)
         SELECT id,message_operation_id,CASE WHEN substr(id,-1)='0' THEN 'fixture-project'
            ELSE 'fixture-sibling' END,
            stage_owner_id,grant_agent_id,grant_conversation_id,grant_generation
         FROM secret_records WHERE name='SYNTHETIC_RETIRED'",
            [],
        )
        .unwrap();
}

thread_local! {
    static READ_COST: std::cell::Cell<(usize,i32,i32)> = const { std::cell::Cell::new((0,0,0)) };
}

fn measure_sql(event: rusqlite::trace::TraceEvent<'_>) {
    use rusqlite::trace::TraceEvent;
    use rusqlite::StatementStatus::{FullscanStep, VmStep};
    if let TraceEvent::Profile(statement, _) = event {
        READ_COST.with(|counter| {
            let (queries, scans, steps) = counter.get();
            counter.set((
                queries + 1,
                scans + statement.get_status(FullscanStep),
                steps + statement.get_status(VmStep),
            ));
        });
    }
}

#[test]
fn project_inventory_work_is_bounded_with_many_retired_agents() {
    let (_dir, store) = fixture();
    seed_retired_agents(&store, 30_000);
    let db = store.writer_for_test();
    db.trace_v2(
        rusqlite::trace::TraceEventCodes::SQLITE_TRACE_PROFILE,
        Some(measure_sql),
    );
    READ_COST.with(|cost| cost.set((0, 0, 0)));
    let page = read_at(&db, None, DEVICE, &query(PROJECT, true, 100, None), NOW).unwrap();
    let (queries, scan_steps, vm_steps) = READ_COST.with(std::cell::Cell::get);
    let bytes = serde_json::to_vec(&page).unwrap().len();
    eprintln!("inventory cost: {queries} statements, {scan_steps} full-scan steps, {vm_steps} VM steps, {bytes} response bytes");
    assert_eq!(page.secrets.len(), 100);
    assert!(page.next.is_some());
    assert!(queries <= 6, "{queries} SQL statements");
    // Full scans walk only the bounded materializations; VM steps also catch
    // extra index visits (for example, scanning the sibling's retired grants).
    assert!(scan_steps <= 306, "{scan_steps} full-scan steps");
    assert!(vm_steps < 12_000, "{vm_steps} VM steps");
    assert!(bytes < 64 * 1024, "{bytes} response bytes");
}

#[test]
fn project_inventory_backfills_final_and_proven_legacy_ownership_once() {
    let (dir, store) = fixture();
    projection::discard_for_migration(&store.writer_for_test()).unwrap();
    for n in 1..=4 {
        stage(&store, agent_grant(), n);
    }
    finish_agent(&store, 1, PROJECT);
    store
        .writer()
        .secrets_attach(&[id(2)], "fixture-legacy-claim", NOW)
        .unwrap();
    store
        .writer_for_test()
        .execute(
            "UPDATE secret_records SET attached_at=created_at,expires_at=created_at+ttl_seconds,
             message_operation_id='unproved-legacy-claim'
         WHERE id=?1",
            [id(3)],
        )
        .unwrap();
    store
        .writer_for_test()
        .execute(
            "DELETE FROM device_owner_projects WHERE owner_id='synthetic-owner'",
            [],
        )
        .unwrap();
    drop(store);
    let request = query(PROJECT, false, 10, None);
    let reopened = Store::new(dir.path()).unwrap();
    let page = reopened
        .writer()
        .secret_inventory_page(DEVICE, &request)
        .unwrap();
    assert_eq!(ids(&page), [1, 2].map(id));
    let basis = page.basis;
    drop(reopened);
    let reopened = Store::new(dir.path()).unwrap();
    assert_eq!(
        reopened
            .writer()
            .secret_inventory_page(DEVICE, &request)
            .unwrap()
            .basis,
        basis
    );
}

mod management;

#[test]
fn effective_inventory_sql_stays_bounded_after_retirement() {
    struct FixedClock;
    impl crate::secrets::Clock for FixedClock {
        fn wall_seconds(&self) -> i64 {
            NOW
        }

        fn monotonic_seconds(&self) -> u64 {
            0
        }
    }

    let (_dir, store) = fixture();
    let agent = crate::agent::Agent::new(
        "fixture-active-agent",
        "synthetic-owner",
        crate::models::ModelChoice::default(),
        1,
        "2026-12-05T00:00:00Z",
    );
    store
        .writer_for_test()
        .execute(
            "INSERT INTO agents(id,owner_id,ordinal,record) VALUES (?1,?2,1,?3)",
            params![
                agent.id,
                agent.owner_id,
                serde_json::to_string(&agent).unwrap()
            ],
        )
        .unwrap();
    for n in 1..=8 {
        stage(&store, project_grant(PROJECT), n);
        store
            .writer()
            .secrets_attach(&[id(n)], &format!("fixture-claim-{n}"), NOW)
            .unwrap();
    }
    seed_retired_agents(&store, 30_000);
    let query = serde_json::from_value(json!({
        "mode":"agent", "project_id":PROJECT, "agent_id":agent.id, "owner_id":agent.owner_id,
        "conversation_id":agent.conversation_id(), "generation":agent.thread.id,
        "include_environment":true, "include_task_attachments":true, "limit":4,
    }))
    .unwrap();
    let clock = ClockState::new(std::sync::Arc::new(FixedClock), NOW).read_source();
    let db = store.writer_for_test();
    db.trace_v2(
        rusqlite::trace::TraceEventCodes::SQLITE_TRACE_PROFILE,
        Some(measure_sql),
    );
    READ_COST.with(|cost| cost.set((0, 0, 0)));
    let result = read_snapshot(&db, None, DEVICE, &query, Some(&clock), NOW).unwrap();
    let (queries, scan_steps, vm_steps) = READ_COST.with(std::cell::Cell::get);
    let bytes = serde_json::to_vec(&result).unwrap().len();
    eprintln!("effective inventory cost: {queries} statements, {scan_steps} full-scan steps, {vm_steps} VM steps, {bytes} response bytes");
    assert_eq!(ids(&result), [id(1), id(2), id(3), id(4)]);
    assert!(result.next.is_some());
    assert!(queries <= 12, "{queries} SQL statements");
    assert!(scan_steps <= 30, "{scan_steps} full-scan steps");
    assert!(vm_steps < 2_000, "{vm_steps} VM steps");
    assert!(bytes < 4 * 1024, "{bytes} response bytes");
}

#[test]
fn review_eligibility_refuses_quota_overflow_before_filtering() {
    use super::super::eligibility::{Audience, OverrideScope, Scope};
    use crate::secrets::MAX_RETAINED_BLOBS;

    let (_dir, store) = fixture();
    let db = store.writer_for_test();
    let seed = |from: usize, through: usize| {
        db.execute(
            "WITH RECURSIVE numbers(n) AS (SELECT ?1 UNION ALL SELECT n+1 FROM numbers WHERE n<?2)
             INSERT INTO secret_records (
               id,device_id,creator,name,ttl_seconds,grant_scope,grant_project_id,stage_owner_id,
               stage_conversation_id,stage_generation,created_at,attached_at,expires_at,revision,
               message_operation_id,upload_request_id,upload_digest,blob_present)
             SELECT printf('sec_00000000-0000-4000-8000-%012d',n),?3,'device_user','SYNTHETIC_QUOTA',
               1,'project',?4,'synthetic-owner','synthetic-conversation','synthetic-generation',
               0,1,2,2,'fixture-claim',printf('fixture-%d',n),hex(zeroblob(32)),1 FROM numbers",
            params![from as i64, through as i64, DEVICE, PROJECT],
        ).unwrap();
    };
    let scope = Scope::resolve(
        &db,
        Audience {
            device: DEVICE,
            project: PROJECT,
            owner: "synthetic-owner",
            agent: "synthetic-agent",
            conversation: "synthetic-conversation",
            generation: "synthetic-generation",
        },
        false,
        false,
    )
    .unwrap();
    let time = ReadTime::inspect(&db, None, NOW).unwrap();
    let overrides =
        || eligibility::overrides(&db, DEVICE, OverrideScope::Project(PROJECT), None, &time);
    seed(1, MAX_RETAINED_BLOBS);
    assert!(scope.keys(&db, &time).unwrap().is_empty());
    assert!(overrides().unwrap().is_empty());

    // All candidates are expired, so the boundary must count even discarded rows.
    seed(MAX_RETAINED_BLOBS + 1, MAX_RETAINED_BLOBS + 1);
    assert_eq!(
        (
            matches!(scope.keys(&db, &time), Err(SecretError::Unavailable)),
            matches!(overrides(), Err(SecretError::Unavailable))
        ),
        (true, true),
        "(effective keys, overrides) must refuse an over-cap scan",
    );
}

#[test]
fn inventory_cursor_restarts_after_project_registry_move() {
    let (_dir, store) = fixture();
    stage(&store, agent_grant(), 1);
    stage(&store, project_grant(PROJECT), 2);
    stage(&store, project_grant(PROJECT), 3);
    store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids VALUES ('project:keep-fixture','fixture-project')",
            [],
        )
        .unwrap();

    let authority_revision = || {
        store
            .writer_for_test()
            .query_row(
                "SELECT revision FROM secret_inventory_versions
         WHERE device_id='' AND lane='project' AND scope_id=?1",
                [PROJECT],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
    };
    let old_revision = authority_revision();
    let writer = store.writer();
    let first = writer
        .secret_inventory_page(DEVICE, &query(PROJECT, false, 1, None))
        .unwrap();
    assert_eq!(ids(&first), [id(1)]);
    store.writer_for_test().execute(
        "UPDATE device_project_ids SET project_id='fixture-sibling' WHERE path='project:fixture'",
        [],
    ).unwrap();

    assert!(
        authority_revision() > old_revision,
        "the old project authority must advance"
    );
    assert!(
        matches!(
            writer.secret_inventory_page(DEVICE, &query(PROJECT, false, 1, first.next.as_deref())),
            Err(SecretError::Invalid)
        ),
        "the old project's cursor must be invalid after its registry path moves"
    );
    let restarted = writer
        .secret_inventory_page(DEVICE, &query(PROJECT, false, 10, None))
        .unwrap();
    assert_eq!(ids(&restarted), [id(2), id(3)]);
}

#[test]
fn inventory_cursor_survives_record_update_outside_the_projection() {
    let (_dir, store) = fixture();
    stage(&store, project_grant(PROJECT), 1);
    stage(&store, project_grant(PROJECT), 2);
    let writer = store.writer();
    let first = writer
        .secret_inventory_page(DEVICE, &query(PROJECT, false, 1, None))
        .unwrap();
    store
        .writer_for_test()
        .execute(
            "UPDATE secret_records SET upload_digest=?1 WHERE id=?2",
            params!["cf".repeat(32), id(1)],
        )
        .unwrap();
    let next = writer
        .secret_inventory_page(DEVICE, &query(PROJECT, false, 1, first.next.as_deref()))
        .expect("upload digest does not change inventory or its cursor basis");
    assert_eq!(ids(&next), [id(2)]);
}

#[test]
fn inventory_cursor_restarts_for_both_environments_on_membership_move() {
    let (_dir, store) = fixture();
    let destination = "destination-environment";
    store
        .writer_for_test()
        .execute("INSERT INTO secret_environments VALUES (?1)", [destination])
        .unwrap();
    for (n, environment_id) in [
        (1, ENVIRONMENT),
        (2, ENVIRONMENT),
        (3, destination),
        (4, destination),
    ] {
        stage(
            &store,
            GrantScope::Environment {
                environment_id: environment_id.into(),
            },
            n,
        );
    }
    let query = |environment_id: &str, after| InventoryQuery::Environment {
        environment_id: environment_id.into(),
        secret_ids: None,
        limit: 1,
        after,
    };
    let writer = store.writer();
    let first_pages = [ENVIRONMENT, destination].map(|e| {
        (
            e,
            writer
                .secret_inventory_page(DEVICE, &query(e, None))
                .unwrap(),
        )
    });
    store
        .writer_for_test()
        .execute(
            "UPDATE secret_project_membership SET environment_id=?1 WHERE project_id=?2",
            params![destination, PROJECT],
        )
        .unwrap();
    for (environment_id, first) in first_pages {
        assert!(
            matches!(
                writer.secret_inventory_page(DEVICE, &query(environment_id, first.next)),
                Err(SecretError::Invalid)
            ),
            "{environment_id} must reject its cursor after the membership changes"
        );
    }
}

#[test]
fn inventory_cursor_restarts_on_stage_expiry_without_a_sweep() {
    let (_dir, store) = fixture();
    stage(&store, project_grant(PROJECT), 1);
    stage(&store, project_grant(PROJECT), 2);
    let db = store.writer_for_test();
    let first = read_at(&db, None, DEVICE, &query(PROJECT, false, 1, None), NOW).unwrap();
    let later = NOW + crate::secrets::STAGED_LIFETIME_SECONDS;
    assert_invalid(read_at(
        &db,
        None,
        DEVICE,
        &query(PROJECT, false, 1, first.next.as_deref()),
        later,
    ));
    let restarted = read_at(&db, None, DEVICE, &query(PROJECT, false, 2, None), later).unwrap();
    assert_eq!(restarted.secrets[0].status, "expired");
}
