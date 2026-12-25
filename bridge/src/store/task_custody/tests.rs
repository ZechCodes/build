use super::{facts, latest_comment_by, page_ids, CustodyDelivery, CustodyPass, CustodyReceipt};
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
    let snapshot = facts(&conn, &task.project_path, &task.id, None)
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
        let parent = facts(&conn, &parent.project_path, &parent.id, None)
            .unwrap()
            .unwrap();
        assert_eq!(
            parent.task.waiting_on_review, expected,
            "{status} / {assignee}"
        );
    }
}

fn traced_steps(conn: &mut Connection, read: impl FnOnce(&Connection)) -> u64 {
    STEPS.set(0);
    conn.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(count_reads));
    read(conn);
    conn.trace_v2(TraceEventCodes::empty(), None);
    STEPS.get()
}

fn insert_backlog(conn: &Connection, prefix: &str, from: i64, to: i64, record: &str) {
    conn.execute(
        &format!(
            "WITH RECURSIVE numbers(n) AS (VALUES({from}) UNION ALL SELECT n+1 FROM numbers WHERE n<{to})
             INSERT INTO tracker_tasks(id,project_key,number,state,status,created_at,updated_at,record)
             SELECT '{prefix}-'||printf('%06d',n),'project',n,'open','backlog','at','at',?1 FROM numbers"
        ),
        [record],
    )
    .unwrap();
}

/// #1571: the parked page is found from the waits, and the locked recheck
/// reads the observed wait by key. Neither grows with unrelated Backlog
/// tasks or with the unheld dependents ahead of the held one.
#[test]
fn custody_parked_page_and_recheck_do_not_scan_unrelated_backlog_or_unheld_waits() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let prerequisite = store
        .create_tracker_task_waiting_on(
            Task::drafted("project", "Parked", Actor::User, "2026-12-13T14:00:00Z"),
            &[],
            &[],
        )
        .unwrap();
    let mut held = Task::drafted("project", "Held", Actor::User, "2026-12-13T14:00:00Z");
    held.status = "in_progress".into();
    let held = store
        .create_tracker_task_waiting_on(held, &[], &[])
        .unwrap();
    let mut conn = store.writer_for_test();
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
         VALUES(?1,?2,0,1000000)",
        [&held.id, &prerequisite.id],
    )
    .unwrap();
    crate::store::task_summaries::dependency_refresh(&conn, &prerequisite.id).unwrap();
    let page = |conn: &Connection| {
        let ids = page_ids(conn, "project", CustodyPass::Parked, "").unwrap();
        assert_eq!(ids, vec![prerequisite.id.clone()]);
    };
    let observed = facts(&conn, "project", &prerequisite.id, None)
        .unwrap()
        .unwrap();
    assert_eq!(
        observed.task.held_wait.as_ref().map(|w| w.waiter.as_str()),
        Some(held.id.as_str())
    );
    let delivery = CustodyDelivery {
        facts: &observed,
        receipt: CustodyReceipt {
            episode: "test".into(),
            sent_ms: 1,
            count: 1,
        },
    };
    let small_page = traced_steps(&mut conn, page);
    let small_recheck = receipt_read_steps(&mut conn, &delivery);

    // Unrelated parked Backlog, sorted before and after the prerequisite.
    insert_backlog(&conn, "0", 10, 5_010, "{}");
    insert_backlog(&conn, "z", 5_011, 10_010, "{}");
    let big_page = traced_steps(&mut conn, page);
    // Unheld dependents ahead of the held one on the reverse index.
    insert_backlog(&conn, "waiter", 10_011, 20_010, "{}");
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
         SELECT id,?1,0,number FROM tracker_tasks WHERE id LIKE 'waiter-%'",
        [&prerequisite.id],
    )
    .unwrap();
    let big_recheck = receipt_read_steps(&mut conn, &delivery);
    assert!(
        big_page < small_page + 2_000 && big_recheck < small_recheck + 1_000,
        "parked page steps {small_page} -> {big_page}; recheck steps {small_recheck} -> {big_recheck}"
    );
}

#[test]
fn review1573_parked_page_skips_edges_in_other_projects() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let mut conn = store.writer_for_test();
    let page = |conn: &Connection| {
        let ids = page_ids(conn, "other", CustodyPass::Parked, "").unwrap();
        assert!(ids.is_empty());
    };
    conn.flush_prepared_statement_cache();
    let small = traced_steps(&mut conn, page);
    insert_backlog(&conn, "task", 1, 10_001, "{}");
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
         SELECT id,'task-000001',0,number FROM tracker_tasks WHERE number > 1",
        [],
    )
    .unwrap();
    conn.flush_prepared_statement_cache();
    let large = traced_steps(&mut conn, page);
    assert!(
        large < small + 2_000,
        "empty project's parked page steps {small} -> {large}"
    );
}

#[test]
fn review1573_review_receipt_skips_the_parents_reverse_edges() {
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
    let mut conn = store.writer_for_test();
    conn.execute(
        "INSERT INTO reviews(task_id,workspace_id,version,record) VALUES(?1,'workspace',1,?2)",
        rusqlite::params![child.id, r#"{"mode":"pull_request","state":"open","pull_request":{"status":"approved","latest_published_snapshot_id":"snapshot-1"}}"#],
    ).unwrap();
    let observed = facts(&conn, "project", &child.id, None).unwrap().unwrap();
    assert_eq!(observed.parent.as_ref().unwrap().id, parent.id);
    let delivery = CustodyDelivery {
        facts: &observed,
        receipt: CustodyReceipt {
            episode: "test".into(),
            sent_ms: 1,
            count: 1,
        },
    };
    conn.flush_prepared_statement_cache();
    let small = receipt_read_steps(&mut conn, &delivery);
    insert_backlog(&conn, "waiter", 10, 10_009, "{}");
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
         SELECT id,?1,0,number FROM tracker_tasks WHERE id LIKE 'waiter-%'",
        [&parent.id],
    )
    .unwrap();
    conn.flush_prepared_statement_cache();
    let large = receipt_read_steps(&mut conn, &delivery);
    assert!(
        large < small + 1_000,
        "review receipt steps {small} -> {large}"
    );
}

/// #1571: the holder's quote is read by author, so other authors' comments
/// on the same task cost nothing.
#[test]
fn custody_holder_note_reads_by_author() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let task = store
        .create_tracker_task_waiting_on(
            Task::drafted("project", "Work", Actor::User, "2026-12-13T14:00:00Z"),
            &[],
            &[],
        )
        .unwrap();
    let mut conn = store.writer_for_test();
    conn.execute(
        "INSERT INTO tracker_comments(id,task_id,created_at,record) VALUES('tc-holder',?1,'2026-12-13T14:00:00Z',
           json_object('body','Waiting on #2.','author',json_object('kind','agent','agent_id','holder')))",
        [&task.id],
    )
    .unwrap();
    let read = |conn: &Connection| {
        let note = latest_comment_by(conn, &task.id, "holder").unwrap();
        assert_eq!(note.as_deref(), Some("Waiting on #2."));
    };
    conn.flush_prepared_statement_cache();
    let small = traced_steps(&mut conn, read);
    conn.execute(
        "WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n<10000)
         INSERT INTO tracker_comments(id,task_id,created_at,record)
         SELECT 'tc-other-'||n,?1,'2026-12-13T15:00:00Z',
           json_object('body','other','author',json_object('kind','agent','agent_id','other-'||n))
         FROM numbers",
        [&task.id],
    )
    .unwrap();
    conn.flush_prepared_statement_cache();
    let large = traced_steps(&mut conn, read);
    assert!(large < small + 100, "holder note steps {small} -> {large}");
}

#[test]
fn round3_cleanup_cost() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let conn = store.writer_for_test();
    insert_backlog(&conn, "task", 1, 3, "{}");
    conn.execute(
        "UPDATE tracker_tasks SET status='in_progress' WHERE number=3",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        VALUES('task-000003','task-000002',0,1000000)",
        [],
    )
    .unwrap();
    let episode = serde_json::json!([
        serde_json::json!(["parked", "backlog", null, null]).to_string(),
        "recipient"
    ])
    .to_string();
    conn.execute("INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) SELECT id,?1,0,1 FROM tracker_tasks WHERE number<=2", [&episode]).unwrap();
    drop(conn);
    let sweep = || {
        {
            let writer = store.writer_for_test();
            writer.flush_prepared_statement_cache();
            STEPS.set(0);
            writer.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(count_reads));
        }
        store.end_parked_custody("project").unwrap();
        let writer = store.writer_for_test();
        writer.trace_v2(TraceEventCodes::empty(), None);
        let left: String = writer
            .query_row(
                "SELECT group_concat(task_id) FROM task_custody_receipts",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, "task-000002");
        STEPS.get()
    };
    let small = sweep();
    let conn = store.writer_for_test();
    conn.execute("INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) VALUES('task-000001',?1,0,1)", [&episode]).unwrap();
    insert_backlog(&conn, "waiter", 10, 10_009, "{}");
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        SELECT id,'task-000002',0,number FROM tracker_tasks WHERE id LIKE 'waiter-%'",
        [],
    )
    .unwrap();
    drop(conn);
    let large = sweep();
    assert!(
        large < small + 1000,
        "writer cleanup steps {small} -> {large}"
    );
}

/// #1571: a parked episode ends the moment its run of qualifying waits
/// empties, between sweeps too, and only then: a waiter letting go while
/// another still holds keeps the backoff.
#[test]
fn parked_episode_ends_when_the_last_held_wait_lets_go() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let conn = store.writer_for_test();
    insert_backlog(&conn, "task", 1, 1, "{}");
    insert_backlog(&conn, "held", 2, 2, "{}");
    insert_backlog(&conn, "assigned", 3, 3, r#"{"assignee":{"kind":"user"}}"#);
    insert_backlog(&conn, "handoff", 4, 4, "{}");
    conn.execute(
        "UPDATE tracker_tasks SET status='in_progress' WHERE id='held-000002'",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tracker_task_query_sources(task_id,creator_kind,status,status_truncated,
           labels_json,unfinished,in_review,status_done,invalid_markers,pending_held)
         VALUES('handoff-000004','user','backlog',0,'[]',1,0,0,0,1)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
         SELECT id,'task-000001',0,number FROM tracker_tasks WHERE number>1",
        [],
    )
    .unwrap();
    let episode = serde_json::json!([
        serde_json::json!(["parked", "backlog", null, null]).to_string(),
        "recipient"
    ])
    .to_string();
    let receipt = || {
        conn.execute(
            "INSERT OR REPLACE INTO task_custody_receipts(task_id,episode,sent_ms,count)
             VALUES('task-000001',?1,0,2)",
            [&episode],
        )
        .unwrap();
    };
    let parked = || -> bool {
        conn.query_row(
            "SELECT count(*) FROM task_custody_receipts WHERE task_id='task-000001'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
            == 1
    };
    // As the writer does: the write, then the commit-time settle.
    let write = |sql: &str| {
        conn.execute_batch(&format!("BEGIN; {sql};")).unwrap();
        super::settle_wait_ends(&conn).unwrap();
        conn.execute_batch("COMMIT").unwrap();
    };
    receipt();

    write("UPDATE tracker_tasks SET status='done' WHERE id='held-000002'");
    assert!(parked(), "two waits still hold");
    write("UPDATE tracker_tasks SET record='{}' WHERE id='assigned-000003'");
    assert!(parked(), "the handoff still holds");
    write(
        "UPDATE tracker_task_query_sources SET pending_held=0 WHERE task_id='handoff-000004';
         UPDATE tracker_task_query_sources SET pending_held=1 WHERE task_id='handoff-000004'",
    );
    assert!(
        parked(),
        "a handoff replaced in one transaction still holds"
    );
    write("UPDATE tracker_task_query_sources SET pending_held=0 WHERE task_id='handoff-000004'");
    assert!(!parked(), "a lapsed handoff ends the last wait");

    write("UPDATE tracker_tasks SET status='in_progress' WHERE id='held-000002'");
    receipt();
    write("UPDATE tracker_tasks SET status='ready' WHERE id='held-000002'");
    assert!(!parked(), "a waiter moved back ends the last wait");

    write("UPDATE tracker_tasks SET record='{\"assignee\":{\"kind\":\"user\"}}' WHERE id='assigned-000003'");
    receipt();
    write("UPDATE tracker_tasks SET record='{}' WHERE id='assigned-000003'");
    assert!(!parked(), "an unassigned waiter ends the last wait");

    write("UPDATE tracker_tasks SET status='in_review' WHERE id='held-000002'");
    receipt();
    write("DELETE FROM tracker_task_dependencies WHERE task_id='held-000002'");
    assert!(!parked(), "an unlinked edge ends the last wait");

    write(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
           VALUES('held-000002','task-000001',0,2)",
    );
    receipt();
    write("UPDATE tracker_tasks SET status='done' WHERE id='task-000001'");
    assert!(parked(), "nothing marked the prerequisite yet");
    write("INSERT INTO tracker_dependency_reconcile(source_task_id,at) VALUES('task-000001','t')");
    assert!(
        parked(),
        "a change that cannot move resolution marks nothing"
    );
    write(
        "INSERT INTO tracker_dependency_reconcile(source_task_id,at,resolution_changed)
           VALUES('task-000001','t',1)",
    );
    assert!(
        !parked(),
        "a recorded change that resolves the last wait ends it"
    );
}

/// #1571: a database that ran ef5be7db holds `task_custody_parked` on
/// tracker_tasks. The parked page's summary index must not be shadowed by it.
#[test]
fn parked_page_survives_the_ef5be7db_index() {
    let temp = tempfile::tempdir().unwrap();
    {
        let store = Store::new(temp.path()).unwrap();
        let conn = store.writer_for_test();
        conn.execute_batch(
            "DROP INDEX IF EXISTS task_custody_parked_summaries;
             DROP INDEX IF EXISTS task_custody_parked;
             CREATE INDEX task_custody_parked ON tracker_tasks(project_key,id)
             WHERE state='open' AND status IN ('backlog','ready')
             AND CASE WHEN json_valid(record) THEN json_extract(record,'$.assignee') END IS NULL;",
        )
        .unwrap();
    }
    let store = Store::new(temp.path()).unwrap();
    store
        .custody_pass_page("project", CustodyPass::Parked, "")
        .unwrap();
    let stale: i64 = store
        .writer_for_test()
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE name='task_custody_parked'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stale, 0, "the ef5be7db index is dropped");
}

fn count_all_steps(event: TraceEvent<'_>) {
    if let TraceEvent::Profile(statement, _) = event {
        STEPS.set(STEPS.get() + statement.get_status(StatementStatus::VmStep) as u64);
    }
}

#[test]
fn review4_cleanup_including_delete() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let conn = store.writer_for_test();
    insert_backlog(&conn, "task", 1, 3, "{}");
    conn.execute(
        "UPDATE tracker_tasks SET status='in_progress' WHERE number=3",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        VALUES('task-000003','task-000002',0,1000000)",
        [],
    )
    .unwrap();
    let episode = serde_json::json!([
        serde_json::json!(["parked", "backlog", null, null]).to_string(),
        "recipient"
    ])
    .to_string();
    conn.execute("INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) SELECT id,?1,0,1 FROM tracker_tasks WHERE number<=2", [&episode]).unwrap();
    drop(conn);
    let sweep = || {
        {
            let writer = store.writer_for_test();
            writer.flush_prepared_statement_cache();
            STEPS.set(0);
            writer.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(count_all_steps));
        }
        store.end_parked_custody("project").unwrap();
        let writer = store.writer_for_test();
        writer.trace_v2(TraceEventCodes::empty(), None);
        let left: String = writer
            .query_row(
                "SELECT group_concat(task_id) FROM task_custody_receipts",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, "task-000002");
        STEPS.get()
    };
    let small = sweep();
    let conn = store.writer_for_test();
    conn.execute("INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) VALUES('task-000001',?1,0,1)", [&episode]).unwrap();
    insert_backlog(&conn, "waiter", 10, 10_009, "{}");
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        SELECT id,'task-000002',0,number FROM tracker_tasks WHERE id LIKE 'waiter-%'",
        [],
    )
    .unwrap();
    drop(conn);
    let large = sweep();
    println!("writer cleanup including delete {small} -> {large}");
    assert!(
        large < small + 1000,
        "writer cleanup steps {small} -> {large}"
    );
}

#[test]
fn review4_still_held_cost() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let conn = store.writer_for_test();
    insert_backlog(&conn, "task", 1, 3, "{}");
    conn.execute(
        "UPDATE tracker_tasks SET status='ready',number=1000000,record=json_object('assignee',json_object('kind','agent','agent_id','one')) WHERE number=3",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        VALUES('task-000003','task-000002',0,1000000)",
        [],
    )
    .unwrap();
    let episode = serde_json::json!([
        serde_json::json!(["parked", "backlog", null, null]).to_string(),
        "recipient"
    ])
    .to_string();
    conn.execute("INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) SELECT id,?1,0,1 FROM tracker_tasks WHERE number<=2", [&episode]).unwrap();

    let change = |who: &str| {
        STEPS.set(0);
        conn.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(count_all_steps));
        conn.execute("UPDATE tracker_tasks SET record=json_set(record,'$.assignee.agent_id',?1) WHERE id='task-000003'",[who]).unwrap();
        conn.trace_v2(TraceEventCodes::empty(), None);
        STEPS.get()
    };
    let small = change("two");
    insert_backlog(&conn, "waiter", 10, 10_009, "{}");
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        SELECT id,'task-000002',0,number FROM tracker_tasks WHERE id LIKE 'waiter-%'",
        [],
    )
    .unwrap();
    let large = change("three");
    assert!(
        large < small + 1000,
        "still held update steps {small} -> {large}"
    );
}

/// #1571: a waiter that still qualifies after its write marks nothing, so
/// the commit-time settle never walks its prerequisite's other dependents.
#[test]
fn still_held_waiter_marks_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let conn = store.writer_for_test();
    insert_backlog(&conn, "task", 1, 1, "{}");
    insert_backlog(
        &conn,
        "waiter",
        2,
        2,
        r#"{"assignee":{"kind":"agent","agent_id":"one"}}"#,
    );
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
         VALUES('waiter-000002','task-000001',0,2)",
        [],
    )
    .unwrap();
    let episode = serde_json::json!([
        serde_json::json!(["parked", "backlog", null, null]).to_string(),
        "recipient"
    ])
    .to_string();
    conn.execute(
        "INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) VALUES('task-000001',?1,0,1)",
        [&episode],
    )
    .unwrap();
    let marked = |sql: &str| -> i64 {
        conn.execute_batch(sql).unwrap();
        let count = conn
            .query_row("SELECT count(*) FROM task_custody_wait_ends", [], |row| {
                row.get(0)
            })
            .unwrap();
        conn.execute_batch("DELETE FROM task_custody_wait_ends")
            .unwrap();
        count
    };
    assert_eq!(
        marked("UPDATE tracker_tasks SET record=json_set(record,'$.assignee.agent_id','two') WHERE id='waiter-000002'"),
        0,
        "reassigned but still held"
    );
    assert_eq!(
        marked("UPDATE tracker_tasks SET status='in_progress' WHERE id='waiter-000002'"),
        0,
        "moved but still held"
    );
    assert_eq!(
        marked("UPDATE tracker_tasks SET status='ready',record='{}' WHERE id='waiter-000002'"),
        1,
        "unassigned and moved back"
    );
}

fn review5_writer_steps(store: &Store, work: impl FnOnce()) -> u64 {
    {
        let conn = store.writer_for_test();
        conn.flush_prepared_statement_cache();
        STEPS.set(0);
        conn.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(count_all_steps));
    }
    work();
    store
        .writer_for_test()
        .trace_v2(TraceEventCodes::empty(), None);
    STEPS.get()
}

fn review5_measure_update(sql: &str) -> (u64, u64) {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let conn = store.writer_for_test();
    insert_backlog(&conn, "task", 1, 3, "{}");
    conn.execute(
        "UPDATE tracker_tasks SET status='ready',number=1000000,record=json_object('assignee',json_object('kind','agent','agent_id','one')) WHERE number=3",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        VALUES('task-000003','task-000002',0,1000000)",
        [],
    )
    .unwrap();
    let episode = serde_json::json!([
        serde_json::json!(["parked", "backlog", null, null]).to_string(),
        "recipient"
    ])
    .to_string();
    conn.execute("INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) SELECT id,?1,0,1 FROM tracker_tasks WHERE number=2", [&episode]).unwrap();

    conn.execute("INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number) VALUES('task-000001','task-000002',0,1)",[]).unwrap();
    drop(conn);

    let change = |value: &str| {
        review5_writer_steps(&store, || {
            store
                .in_transaction(|tx| {
                    tx.execute(sql, [value])?;
                    Ok(())
                })
                .unwrap()
        })
    };
    let small = change("two");
    let conn = store.writer_for_test();
    insert_backlog(&conn, "waiter", 10, 10_009, "{}");
    conn.execute(
        "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        SELECT id,'task-000002',0,number FROM tracker_tasks WHERE id LIKE 'waiter-%'",
        [],
    )
    .unwrap();

    drop(conn);
    let large = change("three");
    let conn = store.writer_for_test();
    assert_eq!(
        conn.query_row("SELECT count(*) FROM task_custody_receipts", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        conn.query_row("SELECT count(*) FROM task_custody_wait_ends", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    println!("full writer steps {sql}: {small} -> {large}");
    (small, large)
}

#[test]
fn review5_reassign_real_writer_cost() {
    let (small,large)=review5_measure_update("UPDATE tracker_tasks SET record=json_set(record,'$.assignee.agent_id',?1) WHERE id='task-000003'");
    assert!(
        large < small + 1000,
        "reassignment commit steps {small} -> {large}"
    );
}

#[test]
fn review5_unheld_body_real_writer_cost() {
    let (small, large) = review5_measure_update(
        "UPDATE tracker_tasks SET record=json_set(record,'$.body',?1) WHERE id='task-000001'",
    );
    assert!(
        large < small + 1000,
        "body-only commit steps {small} -> {large}"
    );
}

#[test]
fn review5_empty_writer_cost() {
    let (small, large) = review5_measure_update("UPDATE tracker_tasks SET status=?1 WHERE 0");
    assert!(
        large < small + 1000,
        "empty commit steps {small} -> {large}"
    );
}

#[test]
fn review5_requeue_by_task_cost() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let measure = || {
        review5_writer_steps(&store, || {
            store
                .in_transaction(|tx| {
                    crate::store::delivery_intents::notices::requeue_held(tx, "unrelated")?;
                    Ok(())
                })
                .unwrap()
        })
    };
    let small = measure();
    {
        let conn = store.writer_for_test();
        insert_backlog(&conn, "other", 1, 10_000, "{}");
        conn.execute(
            "INSERT INTO tracker_delivery_notices(id,task_id,project_key,state,record)
        SELECT 'notice-'||id,id,'project','waiting','{}' FROM tracker_tasks",
            [],
        )
        .unwrap();
    }
    let large = measure();
    println!("requeue by task {small} -> {large}");
    assert!(
        large < small + 1000,
        "unrelated waiting notices, requeue steps {small} -> {large}"
    );
}

#[test]
fn review5_trigger_cookie_and_repair() {
    let temp = tempfile::tempdir().unwrap();
    let inspect = || {
        let store = Store::new(temp.path()).unwrap();
        let conn = store.writer_for_test();
        for (name, sql) in super::wait_end_triggers() {
            let stored: String = conn
                .query_row(
                    "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?1",
                    [name],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(stored, sql);
        }
        conn.query_row("PRAGMA schema_version", [], |r| r.get::<_, i64>(0))
            .unwrap()
    };
    let a = inspect();
    let b = inspect();
    assert_eq!(a, b);
    {
        let store = Store::new(temp.path()).unwrap();
        store.writer_for_test().execute_batch("DROP TRIGGER task_custody_wait_unlinked;
          CREATE TRIGGER task_custody_wait_unlinked AFTER DELETE ON tracker_task_dependencies BEGIN SELECT 1; END;
          DROP TRIGGER task_custody_prerequisite_changed;").unwrap();
    }
    let c = inspect();
    assert!(c > b);
    assert_eq!(c, inspect());
    println!("schema cookies {a}, {b}, {c}, {c}");
}

#[test]
fn review5_release_read_while_writer_busy() {
    use std::sync::mpsc::channel;
    use std::time::Duration;
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let reader = store.clone();
    let (ready, started) = channel();
    let (done, finished) = channel();
    let guard = store.writer_for_test();
    let handle = std::thread::spawn(move || {
        ready.send(()).unwrap();
        let _ = reader.unblocked_release_standing("project", "task", "event");
        done.send(()).unwrap();
    });
    started.recv().unwrap();
    let result = finished.recv_timeout(Duration::from_millis(500));
    drop(guard);
    handle.join().unwrap();
    assert!(result.is_ok(), "release read waited for writer mutex");
}

#[test]
fn review5_pending_replacement_writer_cost() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let now = "2026-12-13T14:00:00Z";
    let p = store
        .create_tracker_task_waiting_on(
            Task::drafted("project", "Parked", Actor::User, now),
            &[],
            &[],
        )
        .unwrap();
    insert_backlog(&store.writer_for_test(), "older", 2, 10001, "{}");
    let mut draft = Task::drafted("project", "Pending", Actor::User, now);
    draft.status = "ready".into();
    let task = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&p.id))
        .unwrap();
    let replace = || {
        let task = store.load_tracker_task(&task.id).unwrap().unwrap();
        let assigned = store
            .accept_delivery_intent(
                &task,
                &[],
                crate::store::DeliveryIntent {
                    id: String::new(),
                    task_id: task.id.clone(),
                    project_path: task.project_path.clone(),
                    generation: 0,
                    actor: Actor::User,
                    sender: None,
                    note: None,
                    target: serde_json::json!({"kind":"new_workspace"}),
                    operation_id: String::new(),
                    state: String::new(),
                    reservation: serde_json::Value::Null,
                    admitted: None,
                    error: None,
                },
            )
            .unwrap();
        assert_eq!(assigned.state, "waiting");
    };
    replace();
    let episode = serde_json::json!([
        serde_json::json!(["parked", "backlog", null, null]).to_string(),
        "recipient"
    ])
    .to_string();
    store
        .writer_for_test()
        .execute(
            "INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) VALUES(?1,?2,0,1)",
            [&p.id, &episode],
        )
        .unwrap();
    let small = review5_writer_steps(&store, replace);
    store
        .writer_for_test()
        .execute(
            "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        SELECT id,?1,0,number FROM tracker_tasks WHERE id LIKE 'older-%'",
            [&p.id],
        )
        .unwrap();
    let large = review5_writer_steps(&store, replace);
    let conn = store.writer_for_test();
    assert_eq!(
        conn.query_row("SELECT count(*) FROM task_custody_receipts", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    println!("pending replacement {small} -> {large}");
    assert!(
        large < small + 2000,
        "pending replacement commit steps {small} -> {large}"
    );
}

#[test]
fn review6_prerequisite_rename_writer_cost() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::new(temp.path()).unwrap();
    let now = "2026-12-13T14:00:00Z";
    let p = store
        .create_tracker_task_waiting_on(
            Task::drafted("project", "Parked", Actor::User, now),
            &[],
            &[],
        )
        .unwrap();
    insert_backlog(&store.writer_for_test(), "older", 2, 10001, "{}");
    let mut draft = Task::drafted("project", "Pending", Actor::User, now);
    draft.status = "ready".into();
    let task = store
        .create_tracker_task_waiting_on(draft, &[], std::slice::from_ref(&p.id))
        .unwrap();
    let replace = || {
        let task = store.load_tracker_task(&task.id).unwrap().unwrap();
        let assigned = store
            .accept_delivery_intent(
                &task,
                &[],
                crate::store::DeliveryIntent {
                    id: String::new(),
                    task_id: task.id.clone(),
                    project_path: task.project_path.clone(),
                    generation: 0,
                    actor: Actor::User,
                    sender: None,
                    note: None,
                    target: serde_json::json!({"kind":"new_workspace"}),
                    operation_id: String::new(),
                    state: String::new(),
                    reservation: serde_json::Value::Null,
                    admitted: None,
                    error: None,
                },
            )
            .unwrap();
        assert_eq!(assigned.state, "waiting");
    };
    replace();
    let episode = serde_json::json!([
        serde_json::json!(["parked", "backlog", null, null]).to_string(),
        "recipient"
    ])
    .to_string();
    store
        .writer_for_test()
        .execute(
            "INSERT INTO task_custody_receipts(task_id,episode,sent_ms,count) VALUES(?1,?2,0,1)",
            [&p.id, &episode],
        )
        .unwrap();

    let change = |title: &str| {
        let mut task = store.load_tracker_task(&p.id).unwrap().unwrap();
        task.title = title.into();
        review5_writer_steps(&store, || {
            store.save_tracker_task_activity(&task, &[], &[]).unwrap()
        })
    };
    let small = change("Parked A");
    store
        .writer_for_test()
        .execute(
            "INSERT INTO tracker_task_dependencies(task_id,waiting_on_task_id,position,task_number)
        SELECT id,?1,0,number FROM tracker_tasks WHERE id LIKE 'older-%'",
            [&p.id],
        )
        .unwrap();
    let large = change("Parked B");
    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER IF EXISTS task_custody_prerequisite_changed")
        .unwrap();
    let without = change("Parked C");
    println!("rename with prerequisite trigger disabled {without}");
    let conn = store.writer_for_test();
    assert_eq!(
        conn.query_row("SELECT count(*) FROM task_custody_receipts", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    println!("prerequisite rename {small} -> {large}");
    assert!(
        large < without + 2000,
        "prerequisite rename with trigger {large}, without {without}"
    );
}

/// A store written by dev `f546a438` has no wait-end table or triggers; it
/// upgrades in place and task writes work.
#[test]
fn review6_upgrade_from_dev_without_wait_ends() {
    let temp = tempfile::tempdir().unwrap();
    {
        let store = Store::new(temp.path()).unwrap();
        let conn = store.writer_for_test();
        for (name, _) in super::wait_end_triggers() {
            conn.execute_batch(&format!("DROP TRIGGER IF EXISTS {name};"))
                .unwrap();
        }
        conn.execute_batch("DROP TABLE task_custody_wait_ends;")
            .unwrap();
    }
    let store = Store::new(temp.path()).unwrap();
    let now = "2026-12-13T14:00:00Z";
    let p = store
        .create_tracker_task_waiting_on(
            Task::drafted("project", "Prerequisite", Actor::User, now),
            &[],
            &[],
        )
        .unwrap();
    let mut t = store
        .create_tracker_task_waiting_on(
            Task::drafted("project", "Waiter", Actor::User, now),
            &[],
            std::slice::from_ref(&p.id),
        )
        .unwrap();
    t.body = "first edit".into();
    store.save_tracker_task_activity(&t, &[], &[]).unwrap();
}

/// #476: tasks already in a store when custody notices arrive are old; a new
/// store has none.
#[test]
fn the_custody_baseline_is_saved_once() {
    let temp = tempfile::tempdir().unwrap();
    let saved = |store: &Store| -> i64 {
        store
            .writer_for_test()
            .query_row(
                "SELECT CAST(value AS INTEGER) FROM meta WHERE key='task_custody_baseline_ms'",
                [],
                |row| row.get(0),
            )
            .unwrap()
    };
    let store = Store::new(temp.path()).unwrap();
    assert_eq!(saved(&store), 0);
    drop(store);
    let store = Store::new(temp.path()).unwrap();
    assert_eq!(saved(&store), 0, "a restart is not an upgrade");

    store
        .writer_for_test()
        .execute("DELETE FROM meta WHERE key='task_custody_baseline_ms'", [])
        .unwrap();
    drop(store);
    let before = crate::agent::now_ms() as i64;
    let store = Store::new(temp.path()).unwrap();
    let baseline = saved(&store);
    assert!((before..=crate::agent::now_ms() as i64).contains(&baseline));
    drop(store);
    std::thread::sleep(std::time::Duration::from_millis(5));
    assert_eq!(saved(&Store::new(temp.path()).unwrap()), baseline);
}
