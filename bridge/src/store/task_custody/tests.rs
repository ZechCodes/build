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
fn custody_receipt_revalidation_does_not_scan_reverse_edges_or_later_children() {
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
    let many_dependents = receipt_read_steps(&mut conn, &delivery);

    conn.execute(
        "WITH RECURSIVE numbers(n) AS (
             VALUES(10002) UNION ALL SELECT n+1 FROM numbers WHERE n<20001
         )
         INSERT INTO tracker_tasks(id,project_key,number,state,status,created_at,updated_at,record)
         SELECT 'child-'||n,'project',n,'open','in_progress','at','at',
                json_object('title','Later child','later',json('true'),'links',json_object('parent_task_id',?1))
         FROM numbers",
        [&task.id],
    ).unwrap();
    conn.execute_batch(
        "INSERT INTO tracker_task_summaries(task_id,project_key,number,record,identities)
         SELECT id,project_key,number,json_set(record,'$.state',state,'$.status',status),'{}'
         FROM tracker_tasks WHERE number>10001",
    )
    .unwrap();
    let many_children = receipt_read_steps(&mut conn, &delivery);
    assert!(small > 0, "writer trace was active");
    assert!(
        many_dependents < small + 1_000 && many_children < small + 1_000,
        "receipt SQL steps with 0 dependents, 10000 dependents, and 10000 Later children: {small}, {many_dependents}, {many_children}"
    );
}

#[test]
fn custody_linked_review_wait_tracks_status_and_reviewer() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let parent = Task::drafted("project", "Work", Actor::User, "2026-12-13T14:00:00Z");
    let parent = store
        .create_tracker_task_waiting_on(parent, &[], &[])
        .unwrap();
    let mut child = Task::drafted("project", "Review", Actor::User, "2026-12-13T14:00:00Z");
    child.status = "in_review".into();
    child.links.parent_task_id = Some(parent.id.clone());
    let child = store
        .create_tracker_task_waiting_on(child, &[], &[])
        .unwrap();
    let conn = store.writer_for_test();

    for (status, assignee, expected) in [
        ("open", "user", true),
        ("approved", "user", true),
        ("changes_requested", "agent", true),
        ("changes_requested", "user", false),
        ("closed", "agent", false),
    ] {
        conn.execute(
            "UPDATE tracker_task_summaries
             SET record=json_set(record,'$.review_summary',json_object('status',?2),
                                 '$.assignee',json_object('kind',?3))
             WHERE task_id=?1",
            rusqlite::params![child.id, status, assignee],
        )
        .unwrap();
        let parent = facts(&conn, &parent.project_path, &parent.id, false)
            .unwrap()
            .unwrap();
        assert_eq!(
            parent.task.waiting_on_review, expected,
            "{status} / {assignee}"
        );
    }
}
