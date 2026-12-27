//! What the tracker's six store methods promise (spec: Tasks → Storage).

use super::support::NOW;
use super::*;
use crate::store::TaskFilter;
use crate::tracker::{
    Actor, Assignee, Task, TaskComment, TaskEvent, TaskEventKind, TaskPriority, TaskState,
    TimelineEntry, DEFAULT_STATUS,
};

const PROJECT: &str = "/repo";
const OTHER_PROJECT: &str = "/other-repo";

#[path = "tracker_stalls.rs"]
mod stalls;
#[path = "tracker_timeline.rs"]
mod timeline;
#[path = "tracker_versions.rs"]
mod versions;

fn drafted(title: &str) -> Task {
    Task::drafted(PROJECT, title, Actor::User, NOW)
}

fn created(task: &Task) -> TaskEvent {
    TaskEvent::new(
        &task.id,
        task.created_by.clone(),
        TaskEventKind::Created,
        serde_json::json!({}),
        NOW,
    )
}

fn filed(store: &Store, title: &str) -> Task {
    let draft = drafted(title);
    let event = created(&draft);
    store
        .create_tracker_task(draft, &[event])
        .expect("a task is filed")
}

fn comment(task: &Task, body: &str, at: &str) -> TaskComment {
    TaskComment {
        review_notice: None,
        id: crate::tracker::new_comment_id(),
        task_id: task.id.clone(),
        author: Actor::Agent {
            agent_id: "agent-1".into(),
        },
        body: body.into(),
        anchor: None,
        reply_to: None,
        reply_quote: None,
        opinion: None,
        mentions_user: false,
        ask_pending: false,
        raises: None,
        refs: Vec::new(),
        attachments: Vec::new(),
        created_at: at.into(),
        author_context: None,
    }
}

#[test]
fn terminal_transition_keeps_asks_and_refuses_a_prepared_comment() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let active = filed(&store, "Finish before the reply arrives");
    let mut ask = comment(&active, "Can you decide?", NOW);
    ask.mentions_user = true;
    store
        .save_tracker_task_activity(&active, &[ask.clone()], &[])
        .unwrap();
    assert!(
        store
            .load_tracker_comment(&ask.id)
            .unwrap()
            .unwrap()
            .ask_pending
    );

    let mut done = store.load_tracker_task(&active.id).unwrap().unwrap();
    done.status = "done".into();
    store.save_tracker_task_activity(&done, &[], &[]).unwrap();
    assert!(
        store
            .load_tracker_comment(&ask.id)
            .unwrap()
            .unwrap()
            .ask_pending
    );
    assert_eq!(store.task_ask_resolution(&active.id).unwrap(), None);

    let late = comment(&active, "Prepared while active", NOW);
    let error = store
        .save_tracker_task_activity(&active, std::slice::from_ref(&late), &[])
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "Task #1 is Done. Change its status to an active status before commenting."
    );
    assert!(store.load_tracker_comment(&late.id).unwrap().is_none());

    let mut reopened = store.load_tracker_task(&active.id).unwrap().unwrap();
    reopened.set_status(&active.status, NOW);
    store
        .save_tracker_task_activity(&reopened, &[], &[])
        .unwrap();
    assert!(
        store
            .load_tracker_comment(&ask.id)
            .unwrap()
            .unwrap()
            .ask_pending
    );
    assert_eq!(store.task_ask_resolution(&active.id).unwrap(), None);
    let reopened = store.load_tracker_task(&active.id).unwrap().unwrap();
    store
        .save_tracker_task_activity(&reopened, &[late], &[])
        .unwrap();
}

#[test]
fn terminal_status_migration_resumes_and_repairs_legacy_asks_without_history_events() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = filed(&store, "Parent");
    let mut completed = filed(&store, "Old completed and closed");
    let dependent = filed(&store, "Dependent with a settled release");
    store
        .edit_waiting_on(
            PROJECT,
            &dependent.id,
            std::slice::from_ref(&completed.id),
            &[],
            &Actor::User,
            NOW,
        )
        .unwrap();
    completed.set_status("done", NOW);
    store
        .save_tracker_task_activity(&completed, &[], &[])
        .unwrap();
    while store.reconcile_waiting_on(20).unwrap().pending {}
    let dependency_history = store.load_tracker_timeline(&dependent.id).unwrap();
    let mut discarded = filed(&store, "Old closed");
    discarded.links.parent_task_id = Some(parent.id.clone());
    discarded.watched = true;
    store
        .save_tracker_task_activity(&discarded, &[], &[])
        .unwrap();
    let discarded = store.load_tracker_task(&discarded.id).unwrap().unwrap();
    let active = filed(&store, "Active control");
    let mut old_ask = comment(&discarded, "Old question", NOW);
    old_ask.mentions_user = true;
    let mut active_ask = comment(&active, "Live question", NOW);
    active_ask.mentions_user = true;
    for (task, ask) in [(&discarded, &old_ask), (&active, &active_ask)] {
        store
            .save_tracker_task_activity(task, std::slice::from_ref(ask), &[])
            .unwrap();
    }
    let more_tasks = (0..256).map(|number| {
        let mut task = drafted(&format!("Background task {number}"));
        if number % 2 == 0 {
            task.set_status("done", NOW);
        }
        task
    });
    store.seed_tracker_tasks_for_test(more_tasks).unwrap();
    let parent_history = store.load_tracker_timeline(&parent.id).unwrap();
    let db = store.connection();
    let notices_before: i64 = db
        .query_row("SELECT COUNT(*) FROM tracker_delivery_notices", [], |row| {
            row.get(0)
        })
        .unwrap();
    let schema: i64 = db
        .pragma_query_value(None, "schema_version", |row| row.get(0))
        .unwrap();
    db.execute(
        "UPDATE meta SET value='old-projection' WHERE key='task_summary_v1_definition'",
        [],
    )
    .unwrap();
    db.execute(
        "UPDATE meta SET value='old-projection:' || ?1 WHERE key='task_summary_v1_ready'",
        [schema],
    )
    .unwrap();
    // A completed batch has already advanced past the parent. The remaining
    // rows reproduce old status combinations with a completed asks backfill.
    db.execute(
        "UPDATE meta SET value=?1 WHERE key='tracker_terminal_status_v1'",
        [&parent.id],
    )
    .unwrap();
    db.execute("UPDATE tracker_tasks SET state='closed', status='done',
                record=json_set(record,'$.state','closed','$.status','done','$.closed_at',?2,'$.done_at',?2) WHERE id=?1",
        rusqlite::params![completed.id, NOW]).unwrap();
    db.execute("UPDATE tracker_tasks SET state='closed', record=json_set(record,'$.state','closed','$.closed_at',?2) WHERE id=?1",
        rusqlite::params![discarded.id, NOW]).unwrap();
    drop(db);
    drop(store);

    let first = std::time::Instant::now();
    let store = Store::new(dir.path()).unwrap();
    let first_open = first.elapsed();
    let resolution = assert_repaired_terminal_statuses(
        &store,
        &completed,
        &discarded,
        &parent,
        &old_ask.id,
        &active_ask.id,
        &parent_history,
    );
    while store.reconcile_waiting_on(20).unwrap().pending {}
    assert_eq!(
        store.load_tracker_timeline(&dependent.id).unwrap(),
        dependency_history
    );
    let db = store.connection();
    let notices_after: i64 = db
        .query_row("SELECT COUNT(*) FROM tracker_delivery_notices", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(notices_before, notices_after);
    let task_count: i64 = db
        .query_row("SELECT COUNT(*) FROM tracker_tasks", [], |row| row.get(0))
        .unwrap();
    let first_schema: i64 = db
        .pragma_query_value(None, "schema_version", |row| row.get(0))
        .unwrap();
    assert!(first_schema > schema, "the old projection was rebuilt");
    drop(db);
    drop(store);
    let second = std::time::Instant::now();
    let store = Store::new(dir.path()).unwrap();
    let second_open = second.elapsed();
    let second_schema: i64 = store
        .connection()
        .pragma_query_value(None, "schema_version", |row| row.get(0))
        .unwrap();
    assert_eq!(
        second_schema, first_schema,
        "the clean open skips projection rebuild"
    );
    eprintln!("terminal upgrade fixture tasks={task_count}, first_open_ms={:.1}, second_open_ms={:.1}, dependency_notices={notices_before}->{notices_after}",
        first_open.as_secs_f64() * 1000.0, second_open.as_secs_f64() * 1000.0);
    assert_eq!(
        store.task_ask_resolution(&discarded.id).unwrap(),
        Some(resolution)
    );
}

fn assert_repaired_terminal_statuses(
    store: &Store,
    completed: &Task,
    discarded: &Task,
    parent: &Task,
    old_ask_id: &str,
    active_ask_id: &str,
    parent_history: &[TimelineEntry],
) -> String {
    let done = store.load_tracker_task(&completed.id).unwrap().unwrap();
    assert_eq!(
        (done.status.as_str(), done.state, done.closed_at),
        ("done", TaskState::Open, None)
    );
    assert_eq!(done.done_at.as_deref(), Some(NOW));
    let closed = store.load_tracker_task(&discarded.id).unwrap().unwrap();
    assert_eq!(
        (closed.status.as_str(), closed.state),
        ("closed", TaskState::Closed)
    );
    assert!(closed.watched);
    assert!(
        !store
            .load_tracker_comment(old_ask_id)
            .unwrap()
            .unwrap()
            .ask_pending
    );
    let resolution = store.task_ask_resolution(&discarded.id).unwrap().unwrap();
    assert!(
        store
            .load_tracker_comment(active_ask_id)
            .unwrap()
            .unwrap()
            .ask_pending
    );
    assert_eq!(
        store.load_tracker_timeline(&parent.id).unwrap(),
        parent_history
    );
    assert!(!store
        .task_query_matches(
            &discarded.id,
            &crate::store::TaskQueryFilter {
                attention_rule: Some("asked".into()),
                ..Default::default()
            }
        )
        .unwrap());
    assert_eq!(
        store
            .task_subtask_digest(PROJECT, &parent.id)
            .unwrap()
            .subtasks
            .unwrap()["asks_open"],
        0
    );
    let summary = store
        .task_summary_by_number(PROJECT, discarded.number)
        .unwrap()
        .unwrap();
    assert_eq!(summary.row["status"], "closed");
    assert_eq!(summary.row["has_pending_asks"], false);
    assert_eq!(summary.row["ask_resolution"], resolution);
    let done_since = crate::store::TaskQueryFilter {
        done_since: Some(0),
        ..Default::default()
    };
    assert!(store
        .task_query_matches(&completed.id, &done_since)
        .unwrap());
    assert!(!store
        .task_query_matches(&discarded.id, &done_since)
        .unwrap());
    resolution
}

#[test]
fn stored_review_comment_metadata_ignores_future_fields() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = filed(&store, "forward compatible comments");
    let said = comment(&task, "A review note", NOW);
    store
        .save_tracker_task_activity(&task, std::slice::from_ref(&said), &[])
        .unwrap();
    let mut record = serde_json::to_value(&said).unwrap();
    record["anchor"] = serde_json::json!({
        "snapshot_id": "snap-1", "directory_id": "dir-1", "path": "README.md",
        "side": "new", "line": 1, "future_anchor_field": "later",
    });
    record["opinion"] = serde_json::json!({
        "snapshot_id": "snap-1", "verdict": "approve", "future_opinion_field": "later",
    });
    store
        .connection()
        .execute(
            "UPDATE tracker_comments SET record = ?1 WHERE id = ?2",
            rusqlite::params![record.to_string(), said.id],
        )
        .unwrap();
    let loaded = store.load_tracker_comment(&said.id).unwrap().unwrap();
    assert_eq!(loaded.anchor.as_ref().unwrap().path, "README.md");
    assert_eq!(loaded.opinion.as_ref().unwrap().snapshot_id, "snap-1");
    let timeline = store.load_tracker_timeline(&task.id).unwrap();
    assert!(timeline
        .iter()
        .any(|entry| matches!(entry, TimelineEntry::Comment(comment) if comment.id == said.id)));
}

/// The number is the tracker's own counter, per project, minted by the store
/// because only the store can read the maximum and write past it atomically.
#[test]
fn numbers_run_from_one_per_project_and_two_projects_do_not_share_them() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();

    let first = filed(&store, "first");
    let second = filed(&store, "second");
    assert_eq!((first.number, second.number), (1, 2));

    let elsewhere = {
        let draft = Task::drafted(OTHER_PROJECT, "elsewhere", Actor::User, NOW);
        let event = created(&draft);
        store.create_tracker_task(draft, &[event]).unwrap()
    };
    assert_eq!(
        elsewhere.number, 1,
        "another project counts from its own start"
    );
    assert_eq!(filed(&store, "third").number, 3, "and this one carries on");
}

/// A closed task keeps its number forever, because nothing takes it away:
/// closing is a state, not a delete.
#[test]
fn closing_a_task_does_not_hand_its_number_to_the_next_one() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut first = filed(&store, "first");
    first.state = TaskState::Closed;
    first.closed_at = Some(NOW.into());
    store.save_tracker_task_activity(&first, &[], &[]).unwrap();

    assert_eq!(filed(&store, "second").number, 2);
    let reloaded = store.load_tracker_task(&first.id).unwrap().unwrap();
    assert_eq!(reloaded.state, TaskState::Closed);
    assert_eq!(reloaded.number, 1);
}

/// Every field survives the round trip, including the ones that only exist
/// inside the record — an assignee and a label list are not columns.
#[test]
fn a_task_reloads_exactly_as_it_was_written() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut task = filed(&store, "Kanban drag does not persist");
    task.body = "Dragging a card to In review puts it back.".into();
    task.status = "in_review".into();
    task.labels = vec!["bug".into(), "ui".into()];
    task.priority = TaskPriority::High;
    task.assignee = Some(Assignee::Agent {
        agent_id: "agent-1".into(),
    });
    task.links.workspace_ids.push("ws-1".into());
    task.links.conversation_ids.push("run-1".into());
    task.links.parent_task_id = Some("task-parent".into());
    task.updated_at = "2026-08-21T11:00:00Z".into();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();

    drop(store);
    let reopened = Store::new(dir.path()).unwrap();
    let stored = reopened.load_tracker_task(&task.id).unwrap().unwrap();
    assert_ne!(stored.row_version, task.row_version);
    assert_eq!(
        serde_json::to_value(stored).unwrap(),
        serde_json::to_value(task).unwrap(),
        "a restart reads back what was written"
    );
}

/// The tracker list survives a restart, and a record written before tracking
/// existed still loads — with nobody watching, which is the true answer for it.
#[test]
fn the_tracker_list_reloads_and_a_record_without_one_still_opens() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut task = filed(&store, "watched");
    task.trackers = vec!["agent-1".into(), "agent-2".into()];
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();

    // A record from before the field existed: the key is simply absent.
    let older = filed(&store, "from before");
    store
        .connection()
        .execute(
            "UPDATE tracker_tasks SET record = json_remove(record, '$.trackers') WHERE id = ?1",
            [&older.id],
        )
        .unwrap();

    drop(store);
    let reopened = Store::new(dir.path()).unwrap();
    assert_eq!(
        reopened
            .load_tracker_task(&task.id)
            .unwrap()
            .unwrap()
            .trackers,
        vec!["agent-1".to_string(), "agent-2".into()]
    );
    assert!(
        reopened
            .load_tracker_task(&older.id)
            .unwrap()
            .unwrap()
            .trackers
            .is_empty(),
        "a task filed before tracking is watched by nobody, not unreadable"
    );
}

/// A comment and the event that explains it land in the same transaction as
/// the task they are about — one refusal cannot leave a timeline claiming
/// something the record does not say.
#[test]
fn a_save_writes_the_record_its_comments_and_its_events_or_none_of_them() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut task = filed(&store, "one");
    task.status = "in_progress".into();
    let said = comment(&task, "starting on this", "2026-08-21T10:01:00Z");
    let moved = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Moved,
        serde_json::json!({ "from": "backlog", "to": "in_progress" }),
        "2026-08-21T10:01:00Z",
    );

    store.fail_next_write();
    let refused = store.save_tracker_task_activity(
        &task,
        std::slice::from_ref(&said),
        std::slice::from_ref(&moved),
    );
    assert!(refused.is_err(), "the injected failure refuses the write");
    let untouched = store.load_tracker_task(&task.id).unwrap().unwrap();
    assert_eq!(untouched.status, DEFAULT_STATUS, "the record did not move");
    assert_eq!(
        store.load_tracker_timeline(&task.id).unwrap().len(),
        1,
        "and nothing was said about a move that did not happen"
    );

    store
        .save_tracker_task_activity(&task, &[said], &[moved])
        .unwrap();
    assert_eq!(
        store.load_tracker_task(&task.id).unwrap().unwrap().status,
        "in_progress"
    );
    assert_eq!(store.load_tracker_timeline(&task.id).unwrap().len(), 3);
}

/// Comments and events interleave by when they happened, and the id breaks a
/// tie — ids are time-ordered, so the order is the same for every reader.
#[test]
fn a_timeline_interleaves_comments_and_events_in_one_ascending_order() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = filed(&store, "one");

    let later_comment = comment(&task, "and now this", "2026-08-21T10:03:00Z");
    let middle_event = TaskEvent::new(
        &task.id,
        Actor::User,
        TaskEventKind::Labelled,
        serde_json::json!({ "added": ["bug"], "removed": [] }),
        "2026-08-21T10:02:00Z",
    );
    let early_comment = comment(&task, "first word", "2026-08-21T10:01:00Z");
    store
        .save_tracker_task_activity(
            &task,
            &[later_comment, early_comment],
            std::slice::from_ref(&middle_event),
        )
        .unwrap();

    let timeline = store.load_tracker_timeline(&task.id).unwrap();
    let kinds: Vec<String> = timeline
        .iter()
        .map(|entry| match entry {
            TimelineEntry::Comment(said) => format!("comment:{}", said.body),
            TimelineEntry::Event(happened) => format!("event:{}", happened.kind.as_str()),
        })
        .collect();
    assert_eq!(
        kinds,
        vec![
            "event:created".to_string(),
            "comment:first word".to_string(),
            "event:labelled".to_string(),
            "comment:and now this".to_string(),
        ]
    );
}

/// Several tasks with timelines of their own: comments and events out of
/// insertion order, a comment and an event stamped in the same second, and a
/// task with nothing said on it beyond its creation.
fn tasks_with_timelines(store: &Store, count: usize) -> Vec<Task> {
    (0..count)
        .map(|index| {
            let task = filed(store, &format!("task {index}"));
            let minute = |m: usize| format!("2026-08-21T10:{:02}:00Z", (index + m) % 60);
            let comments: Vec<TaskComment> = (0..index % 4)
                .rev()
                .map(|n| comment(&task, &format!("said {n}"), &minute(n * 2 + 1)))
                .collect();
            let events: Vec<TaskEvent> = (0..index % 3)
                .map(|n| {
                    TaskEvent::new(
                        &task.id,
                        Actor::User,
                        TaskEventKind::Labelled,
                        serde_json::json!({ "added": [format!("l{n}")], "removed": [] }),
                        &minute(n * 3 + 1),
                    )
                })
                .collect();
            store
                .save_tracker_task_activity(&task, &comments, &events)
                .unwrap();
            task
        })
        .collect()
}

/// Many tasks' timelines in one read answer, for every task, exactly what
/// reading that task's timeline alone answers — the same entries in the same
/// order — and an id nothing answers to reads as an empty timeline.
#[test]
fn many_timelines_read_together_match_each_read_alone() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let tasks = tasks_with_timelines(&store, 12);
    let mut ids: Vec<String> = tasks.iter().map(|task| task.id.clone()).collect();
    ids.push("task-nobody".into());
    ids.push(tasks[3].id.clone());

    let together = store.load_tracker_timelines(&ids).unwrap();

    assert_eq!(together.len(), tasks.len() + 1, "one timeline per id asked");
    for id in &ids {
        assert_eq!(
            together[id],
            store.load_tracker_timeline(id).unwrap(),
            "{id} reads the same together as alone"
        );
    }
    assert!(together["task-nobody"].is_empty());
    assert!(
        together.values().any(|timeline| timeline.len() > 4),
        "the fixture interleaves more than a creation event"
    );
}

/// A list longer than one statement may bind is read in chunks, and a task
/// on either side of a chunk boundary still gets its whole timeline.
#[test]
fn many_timelines_read_across_the_parameter_limit() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let tasks = tasks_with_timelines(&store, 6);
    let mut ids: Vec<String> = (0..1_200).map(|n| format!("task-absent-{n}")).collect();
    for (slot, task) in [0, 499, 500, 501, 999, 1_199].into_iter().zip(&tasks) {
        ids[slot] = task.id.clone();
    }

    let together = store.load_tracker_timelines(&ids).unwrap();

    assert_eq!(together.len(), ids.len());
    for task in &tasks {
        assert_eq!(
            together[&task.id],
            store.load_tracker_timeline(&task.id).unwrap()
        );
    }
}

/// An append is idempotent by id, so a retry of a write whose answer was lost
/// adds nothing a second time.
#[test]
fn appending_the_same_comment_twice_leaves_one_of_it() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = filed(&store, "one");
    let said = comment(&task, "once", "2026-08-21T10:01:00Z");
    store
        .save_tracker_task_activity(&task, std::slice::from_ref(&said), &[])
        .unwrap();
    store
        .save_tracker_task_activity(&task, &[said], &[])
        .unwrap();
    assert_eq!(
        store.load_tracker_timeline(&task.id).unwrap().len(),
        2,
        "the created event and the one comment"
    );
}

/// The list is one project's, newest first, narrowed by the two filters the
/// store answers in SQL.
#[test]
fn the_list_is_one_projects_newest_first_and_the_filters_narrow_it() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let first = filed(&store, "first");
    let mut second = filed(&store, "second");
    let third = filed(&store, "third");
    {
        let draft = Task::drafted(OTHER_PROJECT, "elsewhere", Actor::User, NOW);
        let event = created(&draft);
        store.create_tracker_task(draft, &[event]).unwrap();
    }
    second.state = TaskState::Closed;
    second.status = "done".into();
    store.save_tracker_task_activity(&second, &[], &[]).unwrap();

    let all = store
        .list_tracker_tasks(PROJECT, TaskFilter::default())
        .unwrap();
    assert_eq!(
        all.iter().map(|task| task.number).collect::<Vec<_>>(),
        vec![3, 2, 1],
        "newest first, and no other project's"
    );
    assert!(all.iter().all(|task| task.project_path == PROJECT));

    let open = store
        .list_tracker_tasks(
            PROJECT,
            TaskFilter {
                state: Some(TaskState::Open),
                status: None,
            },
        )
        .unwrap();
    assert_eq!(
        open.iter().map(|task| task.id.clone()).collect::<Vec<_>>(),
        vec![third.id.clone(), second.id.clone(), first.id.clone()]
    );

    let done = store
        .list_tracker_tasks(
            PROJECT,
            TaskFilter {
                state: None,
                status: Some("done"),
            },
        )
        .unwrap();
    assert_eq!(done.len(), 1);
    assert_eq!(done[0].id, second.id);

    let both = store
        .list_tracker_tasks(
            PROJECT,
            TaskFilter {
                state: Some(TaskState::Open),
                status: Some("done"),
            },
        )
        .unwrap();
    assert_eq!(both.len(), 1);
    assert_eq!(both[0].id, second.id);
    assert_eq!(both[0].closed_at, None);
}

/// Project deletion takes the project's whole tracker and leaves every other
/// project's alone.
#[test]
fn deleting_a_projects_tasks_leaves_another_projects_standing() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let going = filed(&store, "going");
    store
        .save_tracker_task_activity(
            &going,
            &[comment(&going, "said", "2026-08-21T10:01:00Z")],
            &[],
        )
        .unwrap();
    let staying = {
        let draft = Task::drafted(OTHER_PROJECT, "staying", Actor::User, NOW);
        let event = created(&draft);
        store.create_tracker_task(draft, &[event]).unwrap()
    };

    store
        .delete_tracker_tasks_of_project(PROJECT, |_| Ok(()))
        .unwrap();

    assert!(store.load_tracker_task(&going.id).unwrap().is_none());
    assert!(
        store.load_tracker_timeline(&going.id).unwrap().is_empty(),
        "its comments and events went with it"
    );
    assert!(store.load_tracker_task(&staying.id).unwrap().is_some());
    assert_eq!(
        store.load_tracker_timeline(&staying.id).unwrap().len(),
        1,
        "the other project's timeline is untouched"
    );
}

/// An id nothing answers to is `None`, not an error: asking about a task
/// that is not there is a legible question.
#[test]
fn an_unknown_task_reads_as_absent() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    assert!(store.load_tracker_task("task-nobody").unwrap().is_none());
    assert!(store
        .load_tracker_timeline("task-nobody")
        .unwrap()
        .is_empty());
    assert!(store
        .list_tracker_tasks("/nowhere", TaskFilter::default())
        .unwrap()
        .is_empty());
}

/// A corrupt row fails the read by name rather than being dropped: a silently
/// missing task is work the user filed that Build would say does not exist.
#[test]
fn a_corrupt_task_row_names_itself_rather_than_vanishing() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = filed(&store, "one");
    store
        .connection()
        .execute(
            "UPDATE tracker_tasks SET record = '{' WHERE id = ?1",
            [&task.id],
        )
        .unwrap();

    let refused = store.load_tracker_task(&task.id).unwrap_err();
    assert!(
        refused.to_string().contains(&task.id),
        "the refusal names the row: {refused}"
    );
}

/// A list page reads no row it throws away in SQL (#85): whatever the list
/// is narrowed by, every column is an equality of the index seek in front of
/// `number`, so the scan bound on a page bounds the whole read. Narrowed by
/// state and status through an index on only one of them, a page of the
/// closed tasks in a column full of open ones would step over every open
/// one before finding nothing.
#[test]
fn every_list_page_seeks_straight_to_the_rows_it_may_answer() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let connection = store.connection();
    let filters = [
        (TaskFilter::default(), vec![]),
        (
            TaskFilter {
                state: Some(TaskState::Closed),
                status: None,
            },
            vec!["state=?"],
        ),
        (
            TaskFilter {
                state: None,
                status: Some("backlog"),
            },
            vec!["status=?"],
        ),
        (
            TaskFilter {
                state: Some(TaskState::Closed),
                status: Some("backlog"),
            },
            vec!["state=?", "status=?"],
        ),
    ];
    for (filter, narrowed) in filters {
        for below in [None, Some(40)] {
            let (statement, _) = crate::store::tracker::stretch_query(PROJECT, filter, below);
            let plan = super::support::query_plan(&connection, &statement);
            let seek = plan
                .iter()
                .find(|step| step.contains("SEARCH tracker_tasks USING"))
                .unwrap_or_else(|| panic!("{statement} does not seek: {plan:?}"));
            let mut constraints = vec!["project_key=?"];
            constraints.extend(narrowed.iter());
            if below.is_some() {
                constraints.push("number<?");
            }
            for constraint in constraints {
                assert!(
                    seek.contains(constraint),
                    "{statement} reads rows it throws away, {constraint} is not in the seek: {plan:?}"
                );
            }
            assert!(
                !plan
                    .iter()
                    .any(|step| step.contains("SCAN") || step.contains("TEMP B-TREE")),
                "{statement} walks or sorts the list: {plan:?}"
            );
        }
    }
}

#[path = "comment_readers.rs"]
mod comment_readers;
