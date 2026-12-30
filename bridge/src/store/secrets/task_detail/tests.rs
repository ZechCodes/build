use super::testing::seed_bindings;
use crate::store::{secrets::TaskSecretOwner, Store};
use crate::tracker::{new_comment_id, Actor, Task, TaskComment, TimelineEntry, MAX_BODY_BYTES};
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use serde_json::json;
use std::cell::Cell;

thread_local! {
    static QUERIES: Cell<usize> = const { Cell::new(0) };
    static STEPS: Cell<usize> = const { Cell::new(0) };
}

fn trace(event: TraceEvent<'_>) {
    if let TraceEvent::Profile(statement, _) = event {
        if statement
            .sql()
            .contains("CROSS JOIN secret_task_bindings b")
        {
            QUERIES.set(QUERIES.get() + 1);
            STEPS.set(
                STEPS.get() + statement.get_status(rusqlite::StatementStatus::VmStep) as usize,
            );
        }
    }
}

#[test]
fn task_secret_detail_batches_bounded_seeks_and_charges_descriptors_to_page_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let (task, comments) = seed_timeline(&store);
    // Eight valid text rows fit without descriptors. The added descriptor
    // bytes force the eighth row onto the next page.
    let legacy = store.task_timeline_page(&task.id, None, 8).unwrap();
    assert_eq!(legacy.timeline.len(), 8);
    // The pool returns its last borrowed connection first. Instrument the
    // reader used by both timeline page requests.
    store
        .read_pool()
        .try_acquire()
        .unwrap()
        .read(|reader| {
            reader
                .connection()
                .trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(trace));
        })
        .unwrap();
    let page = store
        .timeline_page(&task.id, None, None, 8, Some("proj-1"))
        .unwrap();
    assert_eq!(page.timeline.len(), 7);
    assert!(page.has_more);
    assert_eq!(
        QUERIES.get(),
        1,
        "one descriptor query for body and all selected comments"
    );
    assert!(
        (1..4_000).contains(&STEPS.get()),
        "bounded indexed join: {}",
        STEPS.get()
    );
    let next = store
        .timeline_page(
            &task.id,
            page.next_cursor.as_deref(),
            None,
            1,
            Some("proj-1"),
        )
        .unwrap();
    let TimelineEntry::Comment(first) = &next.timeline[0] else {
        panic!("expected comment")
    };
    assert_eq!(first.id, comments[0].id);
    assert_eq!(next.secrets.unwrap().comments[&first.id].len(), 10);
    assert_eq!(QUERIES.get(), 2);
}

fn seed_timeline(store: &Store) -> (Task, Vec<TaskComment>) {
    store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids(path,project_id) VALUES ('/fixture','proj-1')",
            [],
        )
        .unwrap();
    crate::store::secrets::seed_current_project_for_test(store, "proj-1");
    let task = store
        .create_tracker_task(
            Task::drafted(
                "/fixture",
                "Bounded detail",
                Actor::User,
                "2026-12-03T00:00:00Z",
            ),
            &[],
        )
        .unwrap();
    let comments = (0..8)
        .map(|n| {
            serde_json::from_value::<TaskComment>(json!({
                "id":new_comment_id(), "task_id":task.id, "author":{"kind":"user"},
                "body":"x".repeat(MAX_BODY_BYTES), "attachments":[],
                "created_at":format!("2026-12-03T00:01:{n:02}Z")
            }))
            .unwrap()
        })
        .collect::<Vec<_>>();
    store
        .save_tracker_task_activity(&task, &comments, &[])
        .unwrap();
    let mut db = store.writer_for_test();
    for comment in &comments {
        let owner = TaskSecretOwner {
            project_id: "proj-1",
            task_id: &task.id,
            comment_id: Some(&comment.id),
        };
        seed_bindings(&mut db, owner, 10);
    }
    (task, comments)
}
