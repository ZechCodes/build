use super::*;

const WINDOW: i64 = 30 * 86400;
const NOW: i64 = 2_000_000_000;

fn failed(store: &Store, effect: &str) -> MutationAdmission {
    let mut input = command();
    input.method = "environment.create".into();
    input.params = json!({"body":"private-body"});
    input.acceptance = json!({"creation":{
        "environment_id":"env-1","project_key":"project:key","project_id":"proj-1",
        "failure_intent":{"error":"private-error"},"steps":[{"error":"private-step"}],
        "conversation":{"run_id":"run-1","pinned_agent_id":"agent-1","notes":"private-notes"}
    }});
    let writer = store.writer();
    writer.admit_mutation(&input).unwrap();
    writer.finish_creation("test", &input.operation_id, json!({
        "state":"failed","effect":effect,"error":{"code":"creation_failed",
            "message":"private-message","retryable":false,"details":{"nested":"private-details"}}
    })).unwrap();
    store
        .connection()
        .execute(
            "UPDATE mutation_commands SET terminal_at=?1",
            [NOW - WINDOW],
        )
        .unwrap();
    input
}

fn advance_uptime(store: &Store, seconds: i64) {
    // Advance the persisted elapsed clock between two process lifetimes.
    store
        .connection()
        .execute(
            "UPDATE meta SET value=json_set(value,'$.elapsed',json_extract(value,'$.elapsed')+?1)
         WHERE key='mutation_retention'",
            [seconds],
        )
        .unwrap();
}

#[test]
fn wall_jumps_cannot_expire_an_answer_or_a_new_reconciliation() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let input = failed(&store, "partial");
    let writer = store.writer();
    let before = writer.admit_mutation(&input).unwrap();
    assert_eq!(writer.compact_mutations(i64::MAX).unwrap(), 0);
    drop(writer);
    advance_uptime(&store, WINDOW + 1);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    let writer = store.writer();
    assert_eq!(writer.compact_mutations(i64::MAX).unwrap(), 0);
    assert_eq!(writer.admit_mutation(&input).unwrap(), before);
    let reconciled = writer.reconcile_mutation("test", &input.operation_id,
        json!({"state":"failed","effect":"unapplied","error":{"code":"failed","message":"original","retryable":false}})).unwrap();
    assert_eq!(writer.compact_mutations(i64::MAX).unwrap(), 0);
    assert_eq!(writer.compact_mutations(i64::MIN).unwrap(), 0);
    assert_eq!(writer.admit_mutation(&input).unwrap(), reconciled);
}

#[test]
fn exact_boundary_preserves_full_retry_then_compacts_all_copies() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let input = failed(&store, "unapplied");
    let saved = store.writer().admit_mutation(&input).unwrap();
    assert_eq!(store.writer().compact_mutations(NOW).unwrap(), 0);
    advance_uptime(&store, WINDOW + 1);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    let writer = store.writer();
    assert_eq!(writer.compact_mutations(NOW).unwrap(), 0);
    assert_eq!(writer.admit_mutation(&input).unwrap(), saved);
    assert_eq!(writer.compact_mutations(NOW + 1).unwrap(), 1);
    let expired = writer.admit_mutation(&input).unwrap();
    assert!(expired.expired);
    assert_eq!(expired.owners, saved.owners);
    assert_eq!(expired.intent_hash, saved.intent_hash);
    assert_eq!(
        expired.outcome,
        Some(json!({"state":"failed","effect":"unapplied"}))
    );
    assert_eq!(
        expired.execution,
        json!({"environment_id":"env-1","project_id":"proj-1",
        "project_key":"project:key","conversation":{"run_id":"run-1","pinned_agent_id":"agent-1"}})
    );
    let (intent, raw): (String, String) = store
        .connection()
        .query_row("SELECT intent,record FROM mutation_commands", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert!(intent.is_empty() && !raw.contains("private-"));
    assert_eq!(writer.compact_mutations(NOW + 1).unwrap(), 0);
}

#[test]
fn preexisting_tombstones_lose_diagnostics_without_waiting_again() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let input = failed(&store, "unapplied");
    store
        .connection()
        .execute_batch(
            "UPDATE mutation_commands SET intent='',record=json_set(record,
        '$.expired',json('true'),'$.params',NULL,'$.acceptance',NULL)",
        )
        .unwrap();
    store.writer().maintain_storage_batch().unwrap();
    let record = store.writer().admit_mutation(&input).unwrap();
    assert!(record.expired);
    assert!(!json!(record).to_string().contains("private-"));
}

fn seed_history(store: &Store, count: i64) {
    failed(store, "unapplied");
    store.connection().execute(
        "WITH RECURSIVE ids(n) AS (VALUES(2) UNION ALL SELECT n+1 FROM ids WHERE n<?1)
         INSERT INTO mutation_commands(command_id,principal,operation_id,state,accepted_at,terminal_at,intent,record)
         SELECT n,principal,printf('old-%d',n),state,accepted_at,1,intent,
          json_set(record,'$.operation_id',printf('old-%d',n),'$.command_id',n)
         FROM ids CROSS JOIN mutation_commands WHERE command_id=1", [count]).unwrap();
    store.connection().execute_batch(
        "UPDATE mutation_commands SET terminal_at=1;
         INSERT INTO mutation_outbox(principal,command_id,revision)
         SELECT principal,command_id,json_extract(record,'$.revision') FROM mutation_commands WHERE command_id>1;").unwrap();
    // Finish the existing-tombstone pass before advancing through the first window.
    for _ in 0..=count / 64 {
        store.writer().maintain_storage_batch().unwrap();
    }
    advance_uptime(store, WINDOW + 1);
}

fn expired_count(store: &Store) -> i64 {
    store
        .connection()
        .query_row(
            "SELECT count(*) FROM mutation_commands WHERE intent=''",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn existing_history_is_bounded_and_resumes_after_process_death() {
    const COUNT: i64 = 1025;
    let dir = tempfile::tempdir().unwrap();
    {
        let store = Store::new(dir.path()).unwrap();
        seed_history(&store, COUNT);
        assert_eq!(expired_count(&store), 0);
    }
    let store = Store::new(dir.path()).unwrap();
    store.writer().maintain_storage_batch().unwrap();
    let first = expired_count(&store);
    assert!((1..=64).contains(&first), "first batch cleared {first}");
    drop(store);
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "store::mutations::tests::durable_retention::crash_during_cleanup",
        ])
        .env("MUTATION_RETENTION_TEST_DIR", dir.path())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(73));
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(expired_count(&store), first);
    for _ in 0..COUNT.div_euclid(first) + 2 {
        store.writer().maintain_storage_batch().unwrap();
    }
    assert_eq!(expired_count(&store), COUNT);
    assert_eq!(
        store
            .connection()
            .query_row("SELECT count(*) FROM mutation_outbox", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        COUNT
    );
}

#[test]
fn crash_during_cleanup() {
    let Some(path) = std::env::var_os("MUTATION_RETENTION_TEST_DIR") else {
        return;
    };
    let store = Store::new(path).unwrap();
    {
        let conn = store.connection();
        let updates = std::cell::Cell::new(0);
        conn.create_scalar_function(
            "interrupt_cleanup",
            0,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8,
            move |_| {
                updates.set(updates.get() + 1);
                if updates.get() == 2 {
                    std::process::exit(73);
                }
                Ok(0)
            },
        )
        .unwrap();
        conn.execute_batch(
            "CREATE TEMP TRIGGER crash AFTER UPDATE OF record ON mutation_commands
            BEGIN SELECT interrupt_cleanup(); END;",
        )
        .unwrap();
    }
    store.writer().maintain_storage_batch().unwrap();
    panic!("cleanup never reached the second update");
}

#[test]
fn active_ambiguous_and_cleanup_records_are_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let input = failed(&store, "unapplied");
    store
        .connection()
        .execute_batch(
            "UPDATE mutation_commands SET terminal_at=1,
        record=json_set(record,'$.execution.residue',json_object('root','/owned'))",
        )
        .unwrap();
    for state in [
        "accepted",
        "executing",
        "committed",
        "unknown",
        "reconciling",
    ] {
        let mut cmd = command();
        cmd.operation_id = uuid::Uuid::new_v4().to_string();
        cmd.params = json!({"body":"recover me"});
        let id = store.writer().admit_mutation(&cmd).unwrap().command_id;
        store.connection().execute(
            "UPDATE mutation_commands SET state=?1,record=json_set(record,'$.state',?1) WHERE command_id=?2",
            params![state,id]).unwrap();
    }
    let mut ambiguous = command();
    ambiguous.operation_id = uuid::Uuid::new_v4().to_string();
    store.writer().admit_mutation(&ambiguous).unwrap();
    store
        .writer()
        .fail_mutation(
            "test",
            &ambiguous.operation_id,
            "unknown",
            json!({"code":"uncertain","message":"keep","retryable":false}),
        )
        .unwrap();
    let before = store.writer().admit_mutation(&input).unwrap();
    store.writer().compact_mutations(NOW).unwrap();
    advance_uptime(&store, WINDOW + 1);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    let contents = || {
        store
            .connection()
            .prepare("SELECT intent,record FROM mutation_commands ORDER BY command_id")
            .unwrap()
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    let snapshot = contents();
    assert_eq!(snapshot.len(), 7);
    assert_eq!(store.writer().compact_mutations(NOW).unwrap(), 0);
    assert_eq!(contents(), snapshot);
    assert_eq!(store.writer().admit_mutation(&input).unwrap(), before);
}
