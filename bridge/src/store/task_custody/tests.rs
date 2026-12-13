use super::{facts, CustodyDelivery, CustodyReceipt};
use crate::store::Store;
use crate::tracker::{Actor, Task};
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use rusqlite::{Connection, StatementStatus};
use std::cell::Cell;

thread_local! {
    static STEPS: Cell<u64> = const { Cell::new(0) };
}

fn count_reads(event: TraceEvent<'_>) {
    if let TraceEvent::Profile(statement, _) = event {
        if statement.sql().trim_start().starts_with("SELECT") {
            STEPS.set(STEPS.get() + statement.get_status(StatementStatus::VmStep) as u64);
        }
    }
}

fn receipt_read_steps(conn: &mut Connection, delivery: &CustodyDelivery<'_>) -> u64 {
    STEPS.set(0);
    conn.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(count_reads));
    let tx = conn.transaction().unwrap();
    delivery.persist(&tx).unwrap();
    tx.rollback().unwrap();
    conn.trace_v2(TraceEventCodes::empty(), None);
    STEPS.get()
}

#[test]
fn custody_receipt_revalidation_does_not_scan_reverse_fanout() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let mut draft = Task::drafted(
        "project",
        "Prerequisite",
        Actor::User,
        "2026-12-13T14:00:00Z",
    );
    draft.status = "in_progress".into();
    let task = store
        .create_tracker_task_waiting_on(draft, &[], &[])
        .unwrap();
    let mut conn = store.writer_for_test();
    let snapshot = facts(&conn, &task.project_path, &task.id, false)
        .unwrap()
        .unwrap();
    let delivery = CustodyDelivery {
        facts: &snapshot,
        receipt: CustodyReceipt {
            episode: "test".into(),
            sent_ms: 1,
            count: 1,
        },
    };
    let small = receipt_read_steps(&mut conn, &delivery);
    conn.execute_batch(
        "WITH RECURSIVE numbers(n) AS (
             VALUES(2) UNION ALL SELECT n+1 FROM numbers WHERE n<10001
         )
         INSERT INTO tracker_tasks(id,project_key,number,state,status,created_at,updated_at,record)
         SELECT 'dependent-'||n,'project',n,'open','backlog','at','at','{}' FROM numbers",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
         SELECT id,?1,0,number FROM tracker_tasks WHERE number>1",
        [&task.id],
    )
    .unwrap();
    let large = receipt_read_steps(&mut conn, &delivery);
    assert!(small > 0, "writer trace was active");
    assert!(
        large < small + 1_000,
        "receipt SQL steps with 0 vs 10000 dependents: {small} vs {large}"
    );
}
