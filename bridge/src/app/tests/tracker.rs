//! The tracker's verbs, through the wire the browser calls (spec: Tasks).
//!
//! The scope rules and the refusals are the point: a task belongs to one
//! project, a link names something of that project, and a typed reference is
//! fenced by what the task is about.

use super::project_agent::{added_project, rooted, workspace};
use super::*;

#[test]
fn ordinary_task_create_keeps_checkpoint_io_off_the_app_lock() {
    use crate::app::AppMutex;
    use rusqlite::Connection;

    let directory = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(directory.path());
    let store = app.store.clone().unwrap();
    let wal_state = |connection: &Connection| -> (i64, i64, i64) {
        connection
            .query_row("PRAGMA main.wal_checkpoint(NOOP)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap()
    };
    let initial_frames = {
        let writer = store.writer_for_test();
        writer
            .execute_batch(
                "CREATE TABLE checkpoint_fixture (data BLOB);
                 CREATE TEMP TABLE create_durability (mode INTEGER NOT NULL);
                 CREATE TEMP TRIGGER observe_create_durability AFTER INSERT ON main.tracker_tasks
                 BEGIN
                    INSERT INTO create_durability SELECT synchronous FROM pragma_synchronous;
                 END;",
            )
            .unwrap();
        let checkpoint: (i64, i64, i64) = writer
            .query_row("PRAGMA main.wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap();
        assert_eq!(checkpoint, (0, 0, 0));
        let page_size: i64 = writer
            .pragma_query_value(None, "page_size", |row| row.get(0))
            .unwrap();
        writer
            .execute(
                "INSERT INTO checkpoint_fixture VALUES (zeroblob(?1))",
                [page_size * 900],
            )
            .unwrap();
        let (busy, frames, backfilled) = wal_state(&writer);
        assert_eq!((busy, backfilled), (0, 0));
        assert!((900..1000).contains(&frames), "seeded {frames} WAL frames");
        frames
    };

    let app = AppMutex::new(app);
    let mut app = app.lock().unwrap();
    let mut previous_frames = initial_frames;
    for index in 0..40 {
        filed(&mut app, &project, &format!("WAL probe task {index}"));
        let writer = store.writer_for_test();
        let mode: i64 = writer
            .query_row(
                "SELECT mode FROM create_durability ORDER BY rowid DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let (busy, frames, backfilled) = wal_state(&writer);
        assert_eq!(mode, 1, "task creation uses synchronous=NORMAL");
        assert_eq!(busy, 0);
        assert!(
            backfilled == 0 && frames >= previous_frames,
            "app-lock-held NORMAL task create checkpointed the WAL: {previous_frames} → {frames} frames, {backfilled} backfilled"
        );
        if frames >= 1000 {
            return;
        }
        previous_frames = frames;
    }
    panic!("tasks did not cross SQLite's default auto-checkpoint threshold");
}

#[test]
fn task_timeline_cursor_refusals_have_a_typed_recovery_reason() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project_id) = tracked(dir.path());
    let task = filed(&mut app, &project_id, "timeline cursor refusal");
    let id = task_id(&task);
    let comment = app.handle(req(
        "tasks.comment",
        json!({"task_id":id,"body":"synthetic cursor context"}),
    ));
    assert_eq!(comment["ok"], true, "{comment}");
    let first = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":true,"limit":1}),
    ));
    let cursor = first["result"]["next_cursor"].as_str().unwrap().to_string();
    let other = filed(&mut app, &project_id, "foreign cursor task");
    for params in [
        json!({"task_id":id,"timeline_paged":true,"before":"malformed-cursor"}),
        json!({"task_id":task_id(&other),"timeline_paged":true,"before":cursor}),
    ] {
        let refused = app.handle(req("tasks.get", params));
        assert_eq!(refused["error_code"], "invalid_params", "{refused}");
        assert_eq!(
            refused["details"]["reason"], "task_timeline_cursor_invalid",
            "{refused}"
        );
    }
    app.tracker_store()
        .unwrap()
        .writer_for_test()
        .execute(
            "UPDATE meta SET value=?1 WHERE key='sync_incarnation'",
            [uuid::Uuid::new_v4().to_string()],
        )
        .unwrap();
    let replaced = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":true,"before":cursor}),
    ));
    assert_eq!(replaced["error_code"], "invalid_params", "{replaced}");
    assert_eq!(
        replaced["details"]["reason"], "task_timeline_cursor_invalid",
        "{replaced}"
    );

    // A real data failure must remain visible; it is not a cursor fence.
    let store = app.tracker_store().unwrap();
    let record = store.load_tracker_task(&id).unwrap().unwrap();
    let bad: crate::tracker::TaskComment = serde_json::from_value(json!({
        "id":crate::tracker::new_comment_id(),"task_id":id,"author":{"kind":"user"},
        "body":"synthetic broken record","created_at":"2099-01-01T00:00:00Z",
    }))
    .unwrap();
    store
        .save_tracker_task_activity(&record, std::slice::from_ref(&bad), &[])
        .unwrap();
    store
        .writer_for_test()
        .execute(
            "UPDATE tracker_comments SET record='invalid synthetic history' WHERE id=?1",
            [bad.id],
        )
        .unwrap();
    let failure = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":true,"limit":1}),
    ));
    assert_eq!(failure["error_code"], "unavailable", "{failure}");
    assert_ne!(
        failure["details"]["reason"], "task_timeline_cursor_invalid",
        "{failure}"
    );
}

#[test]
fn unopted_task_get_keeps_the_legacy_wire_contract() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project_id) = tracked(dir.path());
    let task = filed(&mut app, &project_id, "legacy task detail params");
    let id = task_id(&task);
    let legacy = app.handle(req("tasks.get", json!({"task_id":id})));
    assert_eq!(legacy["ok"], true, "{legacy}");
    for mut params in [
        json!({"limit":1,"before":"not-a-timeline-cursor","timeline_anchor":"absent"}),
        json!({"before":17,"limit":"future-client-value","timeline_anchor":["future"]}),
        json!({"timeline_paged":false,"before":17,"limit":"future-client-value","timeline_anchor":["future"]}),
    ] {
        params["task_id"] = json!(id);
        let answer = app.handle(req("tasks.get", params));
        assert_eq!(answer["ok"], false, "{answer}");
        assert_eq!(answer["error_code"], "invalid_params", "{answer}");
    }
    let explicit_legacy = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":false}),
    ));
    assert_eq!(explicit_legacy, legacy);
    let paged = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":true,"limit":1}),
    ));
    assert_eq!(paged["ok"], true, "{paged}");
    assert_eq!(paged["result"]["timeline"].as_array().unwrap().len(), 1);
    assert_eq!(paged["result"]["has_more"], false);
    assert!(paged["result"]["next_cursor"].is_null());
    assert_eq!(app.handle(req("tasks.get", json!({"task_id":id}))), legacy);
    let malformed = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":"invalid-mode"}),
    ));
    assert_eq!(malformed["error_code"], "invalid_params", "{malformed}");
}

#[test]
fn negotiated_task_detail_pages_history_and_preserves_the_legacy_contract() {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project_id) = tracked(dir.path());
    let task = filed(&mut app, &project_id, "bounded task open");
    let id = task_id(&task);
    add_task_detail_comments(&mut app, &id, 65);
    let legacy = app.handle(req("tasks.get", json!({"task_id":id})))["result"].clone();
    assert!(legacy.get("has_more").is_none());
    assert!(legacy.get("next_cursor").is_none());
    assert!(legacy["timeline"].as_array().unwrap().len() > 50);
    let first = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":true}),
    ));
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(first["result"]["timeline"].as_array().unwrap().len(), 50);
    assert_eq!(first["result"]["has_more"], true);
    let cursor = first["result"]["next_cursor"].as_str().unwrap();
    let older = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":true,"before":cursor}),
    ));
    assert_eq!(older["ok"], true, "{older}");
    assert_eq!(older["result"]["has_more"], false);
    assert!(older["result"]["next_cursor"].is_null());
    let mut joined = older["result"]["timeline"].as_array().unwrap().clone();
    joined.extend(first["result"]["timeline"].as_array().unwrap().clone());
    assert_eq!(json!(joined), legacy["timeline"]);
    assert_eq!(
        app.handle(req("tasks.get", json!({"task_id":id})))["result"],
        legacy
    );
    assert_invalid_task_paging_selectors(&mut app, &id);
}

fn add_task_detail_comments(app: &mut AppState, id: &str, count: usize) {
    for index in 0..count {
        let answer = app.handle(req(
            "tasks.comment",
            json!({"task_id":id,"body":format!("synthetic comment {index}")}),
        ));
        assert_eq!(answer["ok"], true, "{answer}");
    }
}

fn assert_invalid_task_paging_selectors(app: &mut AppState, id: &str) {
    for params in [
        json!({"task_id":id,"timeline_paged":true,"before":"bad"}),
        json!({"task_id":id,"timeline_paged":true,"limit":101}),
    ] {
        let refused = app.handle(req("tasks.get", params));
        assert_eq!(refused["ok"], false, "{refused}");
        assert_eq!(refused["error_code"], "invalid_params", "{refused}");
    }
}

#[test]
fn long_task_open_reports_bounded_bytes_and_preserves_all_history_unread_counts() {
    let _ = long_task_open_with_history();
}

#[test]
#[ignore = "timing: isolated long task open latency; see timing.yml"]
fn long_task_open_meets_latency_budget() {
    let elapsed = long_task_open_with_history();
    assert!(
        elapsed < std::time::Duration::from_millis(100),
        "bounded task read took {elapsed:?}"
    );
}

#[test]
#[ignore = "timing: run on the timing lane without a build in progress"]
fn v2_task_history_measures_long_open_queries_rows_bytes_and_latency() {
    use crate::api::v2::match_request;

    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(dir.path());
    let task = task_id(&filed(&mut app, &project, "long history"));
    let store = app.tracker_store().unwrap();
    let comments = (0..4096)
        .map(|_| {
            serde_json::from_value::<crate::tracker::TaskComment>(json!({
                "id": crate::tracker::new_comment_id(), "task_id": task,
                "author": {"kind":"agent","agent_id":"fixture-agent"},
                "body": "synthetic timeline body ".repeat(16), "created_at": "2026-11-01T00:00:00Z",
            }))
            .unwrap()
        })
        .collect::<Vec<_>>();
    seed_long_task_history(store, &task, &comments);
    let pool = store.read_pool();
    let reads = app.read_service();
    let v2 = |target: &str, connection| {
        let matched = match_request("GET", target).unwrap();
        (matched.operation.handle)(&reads, matched.input, Some(connection)).unwrap()
    };

    let history = format!("/v2/tasks/{task}/timeline?include=task&limit=50");
    let mut first = Value::Null;
    for (name, paged) in [("v1 full", false), ("v1 paged", true)] {
        let reply = observe_history_read(&pool, name, |connection| {
            reads.call(
                req("tasks.get", json!({"task_id":task,"timeline_paged":paged})),
                Some(connection),
            )
        });
        assert_eq!(reply["ok"], true, "{reply}");
        if paged {
            first = reply["result"]["timeline"].clone();
        }
        let length = reply["result"]["timeline"].as_array().unwrap().len();
        if paged {
            assert_eq!(length, 50);
        } else {
            assert!(length >= comments.len());
        }
    }
    let page = observe_history_read(&pool, "v2 timeline first", |connection| {
        v2(&history, connection)
    });
    assert_eq!(
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .map(|row| &row["id"])
            .collect::<Vec<_>>(),
        first
            .as_array()
            .unwrap()
            .iter()
            .map(|row| &row["id"])
            .collect::<Vec<_>>()
    );
    let cursor = page["next_cursor"].as_str().unwrap();
    let second = observe_history_read(&pool, "v2 timeline older", |connection| {
        v2(&format!("{history}&cursor={cursor}"), connection)
    });
    assert_eq!(second["items"].as_array().unwrap().len(), 50);
    let comments_page = observe_history_read(&pool, "v2 comments", |connection| {
        v2(&format!("/v2/tasks/{task}/comments?limit=50"), connection)
    });
    assert_eq!(comments_page["items"].as_array().unwrap().len(), 50);
    let detail = observe_history_read(&pool, "v2 current record", |connection| {
        v2(&format!("/v2/tasks/{task}"), connection)
    });
    assert_eq!(detail["id"], task);
}

fn observe_history_read(
    pool: &crate::store::ReadPool,
    name: &str,
    operation: impl FnOnce(crate::store::ReadConnection) -> Value,
) -> Value {
    use rusqlite::trace::{TraceEvent, TraceEventCodes};
    use std::cell::Cell;
    thread_local! {
        static COUNTS: Cell<(usize, usize)> = const { Cell::new((0, 0)) };
    }
    fn trace(event: TraceEvent<'_>) {
        let (statement, query, row) = match event {
            TraceEvent::Profile(statement, _) => (statement, 1, 0),
            TraceEvent::Row(statement) => (statement, 0, 1),
            _ => return,
        };
        let sql = statement.sql();
        if sql.trim_start().starts_with("SELECT") || sql.trim_start().starts_with("WITH") {
            let (queries, rows) = COUNTS.get();
            COUNTS.set((queries + query, rows + row));
        }
    }
    let mut connection = pool.try_acquire().unwrap();
    connection
        .read(|read| {
            read.connection().trace_v2(
                TraceEventCodes::SQLITE_TRACE_PROFILE | TraceEventCodes::SQLITE_TRACE_ROW,
                Some(trace),
            );
        })
        .unwrap();
    COUNTS.set((0, 0));
    let started = std::time::Instant::now();
    let answer = operation(connection);
    let bytes = serde_json::to_vec(&answer).unwrap().len();
    let micros = started.elapsed().as_micros();
    let (queries, rows) = COUNTS.get();
    pool.try_acquire()
        .unwrap()
        .read(|read| {
            read.connection().trace_v2(TraceEventCodes::empty(), None);
        })
        .unwrap();
    eprintln!("{name}: {queries} SQL queries, {rows} result rows, {bytes} bytes, {micros} us");
    if name.starts_with("v2 ") || name == "v1 paged" {
        assert!(rows < 300, "bounded read returned {rows} rows from SQLite");
    }
    answer
}

fn long_task_open_with_history() -> std::time::Duration {
    let dir = tempfile::tempdir().unwrap();
    let (_repo, mut app, project_id) = tracked(dir.path());
    let task = filed(&mut app, &project_id, "long task open");
    let id = task_id(&task);
    let store = app.tracker_store().unwrap();
    let mut record = store.load_tracker_task(&id).unwrap().unwrap();
    record.watched = true;
    let comments = (0..4096).map(|_| serde_json::from_value::<crate::tracker::TaskComment>(json!({
        "id":crate::tracker::new_comment_id(), "task_id":id, "author":{"kind":"agent","agent_id":"synthetic-perf-agent"},
        "body":"synthetic timeline body ".repeat(16), "created_at":"2026-11-01T00:00:00Z"
    })).unwrap()).collect::<Vec<_>>();
    store.save_tracker_task_activity(&record, &[], &[]).unwrap();
    seed_long_task_history(store, &id, &comments);
    let started = std::time::Instant::now();
    let legacy = app.handle(req("tasks.get", json!({"task_id":id})));
    let legacy_micros = started.elapsed().as_micros();
    let started = std::time::Instant::now();
    let bounded = app.handle(req(
        "tasks.get",
        json!({"task_id":id,"timeline_paged":true}),
    ));
    let bounded_elapsed = started.elapsed();
    assert_eq!(bounded["ok"], true, "{bounded}");
    assert_eq!(bounded["result"]["timeline"].as_array().unwrap().len(), 50);
    assert_eq!(
        bounded["result"]["task"]["unread_count"],
        legacy["result"]["task"]["unread_count"]
    );
    assert_eq!(bounded["result"]["task"]["unread_count"], 4096);
    assert_eq!(bounded["result"]["task"]["unread_agent_comments"], 4096);
    let legacy_bytes = serde_json::to_vec(&legacy).unwrap().len();
    let bounded_bytes = serde_json::to_vec(&bounded).unwrap().len();
    eprintln!("task_open entries=4096 legacy_bytes={legacy_bytes} bounded_bytes={bounded_bytes} legacy_rpc=1 bounded_rpc=1 legacy_micros={legacy_micros} bounded_micros={}", bounded_elapsed.as_micros());
    assert!(bounded_bytes < legacy_bytes / 10);
    bounded_elapsed
}

/// Model imported history, then build its materialized view once.
fn seed_long_task_history(
    store: &crate::store::Store,
    id: &str,
    comments: &[crate::tracker::TaskComment],
) {
    let mut writer = store.writer_for_test();
    let transaction = writer.transaction().unwrap();
    {
        let mut insert = transaction
            .prepare(
                "INSERT INTO tracker_comments(id,task_id,created_at,record) VALUES(?1,?2,?3,?4)",
            )
            .unwrap();
        for comment in comments {
            insert
                .execute(rusqlite::params![
                    comment.id,
                    comment.task_id,
                    comment.created_at,
                    serde_json::to_string(comment).unwrap()
                ])
                .unwrap();
        }
    }
    transaction.commit().unwrap();
    drop(writer);
    store.repair_task_summaries(&[id.to_string()]).unwrap();
}

/// A project with a store behind it — a tracker needs one, and a bridge
/// without persistence says so rather than losing what the user filed.
///
/// The repository's own temp dir comes back with the state: dropping it would
/// take the checkout the project is registered at out from under the test.
pub(super) fn tracked(state_root: &Path) -> (tempfile::TempDir, AppState, String) {
    let (home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let mut state = rooted(state_root)
        .with_task_store(state_root.join("store"))
        .expect("the store opens");
    let project_id = added_project(&mut state, &repo);
    (home, state, project_id)
}

/// The same, over a repository whose `main` tracks an origin — what a
/// workspace needs before Done will take it, since eligibility is the measure
/// that every commit is already somewhere else.
pub(super) fn tracked_with_origin(state_root: &Path) -> (AppState, String) {
    let repo = init_repo_named(state_root, "tracked");
    let origin = state_root.join("tracked.git");
    git_in(
        state_root,
        &[
            "clone",
            "--bare",
            repo.to_str().unwrap(),
            origin.to_str().unwrap(),
        ],
    );
    git_in(
        &repo,
        &["remote", "add", "origin", origin.to_str().unwrap()],
    );
    git_in(&repo, &["fetch", "origin"]);
    git_in(&repo, &["branch", "--set-upstream-to=origin/main", "main"]);
    let repo = std::fs::canonicalize(&repo).unwrap();
    let mut state = rooted(state_root)
        .with_task_store(state_root.join("store"))
        .expect("the store opens");
    let project_id = added_project(&mut state, &repo);
    (state, project_id)
}

pub(super) fn seed_waiting_tasks(
    state: &AppState,
    project_path: &str,
    fixtures: impl IntoIterator<Item = (String, Vec<String>)>,
) -> Vec<String> {
    let drafts = fixtures.into_iter().map(|(title, blockers)| {
        let draft = crate::tracker::Task::drafted(
            project_path,
            &title,
            crate::tracker::Actor::User,
            &crate::store::now_rfc3339(),
        );
        (draft, blockers)
    });
    state
        .tracker_store()
        .unwrap()
        .seed_tracker_tasks_waiting_on_for_test(drafts)
        .unwrap()
        .into_iter()
        .map(|task| task.id)
        .collect()
}

pub(super) fn filed(state: &mut AppState, project_id: &str, title: &str) -> Value {
    let created = state.handle(req(
        "tasks.create",
        json!({ "project_id": project_id, "title": title }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    created["result"]["task"].clone()
}

fn task_id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

/// The refusal one call answered with, as the client reads it.
pub(super) fn refused(state: &mut AppState, method: &str, params: Value) -> String {
    let answered = state.handle(req(method, params));
    assert_eq!(answered["ok"], false, "{answered:?}");
    answered["error"].as_str().unwrap_or_default().to_string()
}

/// A filed task carries a per-project number, starts in Backlog, is open,
/// belongs to the user, and says so on the wire as a `project_id` — never as
/// the path the record is keyed by.
#[test]
fn a_filed_task_is_numbered_open_and_in_the_first_column() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let task = filed(&mut state, &project_id, "Kanban drag does not persist");
    assert_eq!(task["number"], 1);
    assert_eq!(task["state"], "open");
    assert_eq!(task["status"], "backlog");
    assert_eq!(task["priority"], "none");
    assert_eq!(task["assignee"], Value::Null);
    assert_eq!(task["closed_at"], Value::Null);
    assert_eq!(task["created_by"], json!({ "kind": "user" }));
    assert_eq!(task["project_id"], project_id.as_str());
    assert!(
        task.get("project_path").is_none(),
        "the record's key never reaches the wire: {task:?}"
    );
    assert!(task["id"].as_str().unwrap().starts_with("task-"));

    let second = filed(&mut state, &project_id, "second");
    assert_eq!(second["number"], 2);
}

/// The timeline is the spread form — the record itself with one more key
/// naming which it is — ascending, with the `created` event first.
#[test]
fn a_new_tasks_timeline_opens_with_the_event_that_created_it() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let task = filed(&mut state, &project_id, "one");

    let read = state.handle(req("tasks.get", json!({ "task_id": task_id(&task) })));
    assert_eq!(read["ok"], true, "{read:?}");
    let timeline = read["result"]["timeline"].as_array().unwrap();
    assert_eq!(timeline.len(), 1, "{timeline:?}");
    assert_eq!(timeline[0]["type"], "event");
    assert_eq!(timeline[0]["kind"], "created");
    assert_eq!(timeline[0]["actor"], json!({ "kind": "user" }));
    assert!(
        timeline[0]["id"].as_str().unwrap().starts_with("te-"),
        "the entry carries the record's own fields: {:?}",
        timeline[0]
    );
    assert_eq!(read["result"]["task"]["id"], task["id"]);
}

/// An update applies only what it names, and writes an event only for the
/// changes a timeline has to carry.
#[test]
fn an_update_writes_events_for_the_moves_and_not_for_the_wording() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let task = filed(&mut state, &project_id, "one");
    let id = task_id(&task);

    let worded = state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "title": "one, renamed", "body": "why", "priority": "high" }),
    ));
    assert_eq!(worded["ok"], true, "{worded:?}");
    assert_eq!(worded["result"]["task"]["title"], "one, renamed");
    assert_eq!(worded["result"]["task"]["priority"], "high");
    assert_eq!(
        state.handle(req("tasks.get", json!({ "task_id": id })))["result"]["timeline"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "wording writes no event"
    );

    let moved = state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "status": "In review", "labels": ["bug"] }),
    ));
    assert_eq!(moved["ok"], true, "{moved:?}");
    assert_eq!(
        moved["result"]["task"]["status"], "in_review",
        "a display name normalizes to its slug"
    );
    let timeline = state.handle(req("tasks.get", json!({ "task_id": id })));
    let kinds: Vec<&str> = timeline["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["kind"].as_str().unwrap_or_default())
        .collect();
    assert_eq!(kinds, vec!["created", "labelled", "moved"]);

    // Moving where it already is changes nothing and says nothing.
    state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "status": "in_review" }),
    ));
    assert_eq!(
        state.handle(req("tasks.get", json!({ "task_id": id })))["result"]["timeline"]
            .as_array()
            .unwrap()
            .len(),
        3,
        "a timeline records changes, not requests"
    );
}

/// A checkbox edit is based on the body the browser rendered. An intervening
/// edit on the bridge must survive even before a push reaches that browser.
#[test]
fn a_task_body_precondition_refuses_an_edit_based_on_an_older_body() {
    use sha2::{Digest, Sha256};

    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "Checklist"));
    let cached_body = "- [ ] Verify";
    let expected_body_hash = format!("{:x}", Sha256::digest(cached_body.as_bytes()));
    let newer_body = "- [ ] Verify\n\nAn edit from another device.";
    let changed = state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "body": newer_body }),
    ));
    assert_eq!(changed["ok"], true, "{changed:?}");
    let before = state.handle(req("tasks.get", json!({ "task_id": id })));

    let refused = state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "body": "- [x] Verify",
                "expected_body_hash": expected_body_hash, "status": "in_review" }),
    ));
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_eq!(refused["error_code"], "stale_body", "{refused:?}");
    assert_eq!(refused["retryable"], false, "{refused:?}");
    let after = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(
        after["result"], before["result"],
        "the refusal writes nothing"
    );
    assert_eq!(after["result"]["task"]["body"], newer_body);
}

#[test]
fn a_task_body_precondition_hashes_the_exact_saved_utf8_body() {
    use sha2::{Digest, Sha256};

    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "Checklist"));
    let body = "Release 🍊\r\n\r\n- [ ] Verify";
    let saved = state.handle(req("tasks.update", json!({ "task_id": id, "body": body })));
    assert_eq!(saved["ok"], true, "{saved:?}");

    // Normalizing line endings would falsely refuse a body that is current.
    let expected_body_hash = format!("{:x}", Sha256::digest(body.as_bytes()));
    let checked = "Release 🍊\r\n\r\n- [x] Verify";
    let answered = state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "body": checked, "expected_body_hash": expected_body_hash }),
    ));
    assert_eq!(answered["ok"], true, "{answered:?}");
    assert_eq!(answered["result"]["task"]["body"], checked);
}

#[test]
fn a_task_body_precondition_requires_a_body_and_a_lowercase_sha256_hash() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "Checklist"));
    let before = state.handle(req("tasks.get", json!({ "task_id": id })));

    for expected in [
        json!(""),
        json!("x".repeat(64)),
        json!("a".repeat(63)),
        json!("A".repeat(64)),
        json!(7),
    ] {
        let answered = state.handle(req(
            "tasks.update",
            json!({ "task_id": id, "body": "- [x] Verify", "expected_body_hash": expected }),
        ));
        assert_eq!(answered["error_code"], "invalid_params", "{answered:?}");
    }
    let without_body = state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "title": "No body", "expected_body_hash": "a".repeat(64) }),
    ));
    assert_eq!(
        without_body["error_code"], "invalid_params",
        "{without_body:?}"
    );
    let after = state.handle(req("tasks.get", json!({ "task_id": id })));
    assert_eq!(after["result"], before["result"]);
}

#[test]
fn legacy_close_alias_moves_to_closed_and_reopen_moves_to_backlog() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "one"));

    let done = state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "status": "done" }),
    ));
    assert_eq!(done["result"]["task"]["state"], "open", "still open");

    let closed = state.handle(req(
        "tasks.close",
        json!({ "task_id": id, "reason": "shipped" }),
    ));
    assert_eq!(closed["ok"], true, "{closed:?}");
    assert_eq!(closed["result"]["task"]["state"], "closed");
    assert_eq!(closed["result"]["task"]["status"], "closed");
    assert!(closed["result"]["task"]["closed_at"].is_string());

    assert!(refused(&mut state, "tasks.close", json!({ "task_id": id })).contains("already closed"));

    let reopened = state.handle(req("tasks.reopen", json!({ "task_id": id })));
    assert_eq!(reopened["result"]["task"]["state"], "open");
    assert_eq!(reopened["result"]["task"]["closed_at"], Value::Null);
    assert_eq!(reopened["result"]["task"]["status"], "backlog");
    assert!(refused(&mut state, "tasks.reopen", json!({ "task_id": id })).contains("already open"));
}

/// Closing a task that is already closed is a conflict rather than a
/// no-op, and the code says so.
#[test]
fn a_refused_state_change_is_a_conflict_and_not_an_internal_error() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "one"));
    state.handle(req("tasks.close", json!({ "task_id": id })));

    let answered = state.handle(req("tasks.close", json!({ "task_id": id })));
    assert_eq!(answered["error_code"], "conflict", "{answered:?}");

    let unknown = state.handle(req("tasks.get", json!({ "task_id": "task-nobody" })));
    assert_eq!(unknown["error_code"], "not_found", "{unknown:?}");

    let bad_column = state.handle(req(
        "tasks.update",
        json!({ "task_id": id, "status": "icebox" }),
    ));
    assert_eq!(bad_column["error_code"], "invalid_params", "{bad_column:?}");
    assert!(
        bad_column["error"]
            .as_str()
            .unwrap()
            .contains("in_progress"),
        "the refusal names the columns there are: {bad_column:?}"
    );
}

/// The list is one project's, newest first, and every filter narrows it.
#[test]
fn the_list_is_one_projects_newest_first_and_every_filter_narrows_it() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let first = task_id(&filed(&mut state, &project_id, "first"));
    let second = task_id(&filed(&mut state, &project_id, "second"));
    state.handle(req(
        "tasks.update",
        json!({ "task_id": first, "labels": ["bug"], "status": "ready" }),
    ));
    state.handle(req("tasks.close", json!({ "task_id": second })));

    let numbers = |answered: &Value| -> Vec<u64> {
        answered["result"]["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|task| task["number"].as_u64().unwrap())
            .collect()
    };

    let all = state.handle(req("tasks.list", json!({ "project_id": project_id })));
    assert_eq!(numbers(&all), vec![2, 1], "newest first");

    let open = state.handle(req(
        "tasks.list",
        json!({ "project_id": project_id, "state": "open" }),
    ));
    assert_eq!(numbers(&open), vec![1]);

    let ready = state.handle(req(
        "tasks.list",
        json!({ "project_id": project_id, "status": "Ready" }),
    ));
    assert_eq!(numbers(&ready), vec![1], "a display name filters too");

    let labelled = state.handle(req(
        "tasks.list",
        json!({ "project_id": project_id, "label": "BUG" }),
    ));
    assert_eq!(numbers(&labelled), vec![1], "labels match as they dedupe");

    let unassigned = state.handle(req(
        "tasks.list",
        json!({ "project_id": project_id, "assignee": "none" }),
    ));
    assert_eq!(numbers(&unassigned), vec![2, 1]);
    let held = state.handle(req(
        "tasks.list",
        json!({ "project_id": project_id, "assignee": "any" }),
    ));
    assert!(numbers(&held).is_empty(), "nobody holds one yet");
}

/// A link names something of the task's own project, and nothing else.
#[test]
fn a_link_must_name_something_of_this_tasks_project() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "one"));
    let ws = workspace(&mut state, &project_id, "here");

    let linked = link_task(
        &mut state,
        json!({ "task_id": id, "workspace_id": ws, "branch": "build/x" }),
    );
    assert_eq!(linked["ok"], true, "{linked:?}");
    assert_eq!(
        linked["result"]["task"]["links"]["workspace_ids"],
        json!([ws])
    );
    assert_eq!(
        linked["result"]["task"]["links"]["branches"],
        json!(["build/x"])
    );

    // Linking the same workspace again adds nothing and says nothing.
    link_task(&mut state, json!({ "task_id": id, "workspace_id": ws }));
    let kinds: Vec<String> = state.handle(req("tasks.get", json!({ "task_id": id })))["result"]
        ["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["kind"].as_str().unwrap_or_default().to_string())
        .collect();
    assert_eq!(kinds, vec!["created", "linked", "linked"], "{kinds:?}");

    assert!(link_refusal(
        &mut state,
        json!({ "task_id": id, "workspace_id": "ws-nobody" })
    )
    .contains("unknown workspace_id"));
    assert!(
        link_refusal(&mut state, json!({ "task_id": id, "commit": "nothex" }))
            .contains("commit link is invalid")
    );
    assert!(link_refusal(&mut state, json!({ "task_id": id })).contains("name a workspace_id"));
}

/// A parent is one task of the same project, never itself, and never a link
/// that closes a loop.
#[test]
fn a_parent_link_refuses_itself_and_refuses_a_cycle() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let parent = task_id(&filed(&mut state, &project_id, "parent"));
    let child = task_id(&filed(&mut state, &project_id, "child"));

    assert!(link_refusal(
        &mut state,
        json!({ "task_id": child, "parent_task_id": child })
    )
    .contains("its own parent"));

    let linked = link_task(
        &mut state,
        json!({ "task_id": child, "parent_task_id": parent }),
    );
    assert_eq!(linked["ok"], true, "{linked:?}");
    assert_eq!(
        linked["result"]["task"]["links"]["parent_task_id"],
        parent.as_str()
    );

    let cycle = link_refusal(
        &mut state,
        json!({ "task_id": parent, "parent_task_id": child }),
    );
    assert!(cycle.contains("close a loop"), "{cycle}");
}

/// A comment's typed references are fenced twice: by shape, then by what the
/// task is about.
#[test]
fn a_comments_references_are_fenced_by_shape_and_then_by_the_task() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "one"));

    // Shape: a path that climbs out of a checkout is refused wherever it
    // arrives, in the same words a thread message gets.
    let escaping = refused(
        &mut state,
        "tasks.comment",
        json!({ "task_id": id, "body": "look", "refs": [
            { "kind": "file", "path": "../../etc/passwd" }
        ]}),
    );
    assert!(escaping.contains("escapes the worktree"), "{escaping}");

    // Ownership: a file path means nothing until the task says which checkout.
    let unrooted = refused(
        &mut state,
        "tasks.comment",
        json!({ "task_id": id, "body": "look", "refs": [
            { "kind": "file", "path": "bridge/src/app.rs" }
        ]}),
    );
    assert!(unrooted.contains("link the workspace"), "{unrooted}");

    let ws = workspace(&mut state, &project_id, "here");
    link_task(&mut state, json!({ "task_id": id, "workspace_id": ws }));
    let accepted = state.handle(req(
        "tasks.comment",
        json!({ "task_id": id, "body": "look", "refs": [
            { "kind": "file", "path": "bridge/src/app.rs", "line_start": 1, "line_end": 4 }
        ]}),
    ));
    assert_eq!(accepted["ok"], true, "{accepted:?}");
    assert_eq!(
        accepted["result"]["comment"]["author"],
        json!({ "kind": "user" })
    );
    assert_eq!(accepted["result"]["comment"]["task_id"], id.as_str());

    // A commit has to be one the task links.
    let sha = "c8381faa9b1d4e6f2a0c7b5e3d8f1a2c4b6d8e0f";
    let stray = refused(
        &mut state,
        "tasks.comment",
        json!({ "task_id": id, "body": "at", "refs": [{ "kind": "commit", "sha": sha }] }),
    );
    assert!(stray.contains("not one this task links"), "{stray}");
    link_task(&mut state, json!({ "task_id": id, "commit": sha }));
    let now_known = state.handle(req(
        "tasks.comment",
        json!({ "task_id": id, "body": "at", "refs": [{ "kind": "commit", "sha": sha }] }),
    ));
    assert_eq!(now_known["ok"], true, "{now_known:?}");

    // The plan flow's kinds are refused outright: the tracker does not extend it.
    let plan_link = refused(
        &mut state,
        "tasks.comment",
        json!({ "task_id": id, "body": "stage", "refs": [
            { "kind": "run", "run_id": "run-1" }
        ]}),
    );
    assert!(plan_link.contains("plan-flow references"), "{plan_link}");
}

/// A refused comment leaves nothing behind: half a comment is a comment whose
/// references lie about what it read.
#[test]
fn a_refused_comment_writes_neither_the_comment_nor_an_event() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project_id, "one"));

    refused(
        &mut state,
        "tasks.comment",
        json!({ "task_id": id, "body": "look", "refs": [
            { "kind": "file", "path": "../escape" }
        ]}),
    );
    assert_eq!(
        state.handle(req("tasks.get", json!({ "task_id": id })))["result"]["timeline"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "only the created event"
    );
}

/// Two projects on one device keep two trackers, and neither verb reaches the
/// other's tasks.
#[test]
fn two_projects_keep_two_trackers() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, first) = tracked(&state_root);
    let elsewhere = tempfile::tempdir().unwrap();
    let other_repo = init_repo_named(elsewhere.path(), "other");
    let other_repo = std::fs::canonicalize(&other_repo).unwrap();
    let second = added_project(&mut state, &other_repo);

    let here = filed(&mut state, &first, "here");
    let there = filed(&mut state, &second, "there");
    assert_eq!(here["number"], 1);
    assert_eq!(there["number"], 1, "each project counts from its own start");

    let listed = state.handle(req("tasks.list", json!({ "project_id": first })));
    let ids: Vec<&str> = listed["result"]["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|task| task["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![here["id"].as_str().unwrap()]);

    // A task names its own project whichever project asked for the list.
    assert_eq!(
        state.handle(req("tasks.get", json!({ "task_id": task_id(&there) })))["result"]["task"]
            ["project_id"],
        second.as_str()
    );
}

/// The columns are the board's, in board order, and a project that is not
/// registered is refused rather than answered for.
#[test]
fn the_columns_are_the_boards_and_an_unknown_project_is_refused() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let answered = state.handle(req("tasks.columns", json!({ "project_id": project_id })));
    let slugs: Vec<&str> = answered["result"]["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|column| column["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        slugs,
        vec![
            "backlog",
            "ready",
            "in_progress",
            "in_review",
            "done",
            "closed"
        ]
    );
    assert_eq!(answered["result"]["columns"][2]["name"], "In progress");

    assert!(refused(
        &mut state,
        "tasks.columns",
        json!({ "project_id": "proj-nobody" })
    )
    .contains("unknown project_id"));
}

/// The tracker and the retired plan flow do not touch: filing a task leaves
/// the plan tables alone, and the retirement guard does not catch `tasks.*`.
#[test]
fn the_tracker_does_not_reach_the_retired_plan_flow() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    filed(&mut state, &project_id, "one");

    assert!(state.plans.is_empty(), "a tracker task is not a plan");
}

// ------------------------------------------------- attachments (#57) ---
//
// Files filed WITH a task. The bytes go up first and the task names them,
// exactly as a message's do — so a filed task can never point at an upload
// that failed halfway, and a file that will not land is refused on its own
// rather than failing the filing.

/// One file up, as the composer sends it. Answers the descriptor.
pub(super) fn attached(
    state: &mut AppState,
    project_id: &str,
    filename: &str,
    bytes: &[u8],
) -> Value {
    let answered = state.handle(req(
        "tasks.attach",
        json!({
            "project_id": project_id,
            "filename": filename,
            "content_b64": crate::encoding::b64encode(bytes),
        }),
    ));
    assert_eq!(answered["ok"], true, "{answered:?}");
    answered["result"].clone()
}

/// The upload names the file, types it, sizes it, and puts it somewhere that
/// exists — content-addressed, so the same bytes twice cost one copy.
#[test]
fn a_file_filed_with_a_task_lands_named_typed_and_sized() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let stored = attached(&mut state, &project_id, "board.png", b"\x89PNG\r\n\x1a\nxx");
    assert_eq!(stored["name"], "board.png");
    assert_eq!(stored["mime"], "image/png");
    assert_eq!(stored["size"], 10);
    let path = stored["path"].as_str().unwrap();
    assert!(
        std::path::Path::new(path).is_file(),
        "the bytes are on disk before anything names them: {path}"
    );

    // The same bytes again are the same leaf: one screenshot on three tasks
    // costs one copy.
    let again = attached(&mut state, &project_id, "board.png", b"\x89PNG\r\n\x1a\nxx");
    assert_eq!(again["path"], stored["path"]);
}

/// A name from another machine is a NAME here, never a location.
#[test]
fn a_filename_that_means_a_path_is_flattened_to_a_leaf() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let stored = attached(&mut state, &project_id, "../../etc/passwd", b"root:x:0:0");
    assert_eq!(stored["name"], "passwd");
    let path = stored["path"].as_str().unwrap();
    assert!(
        path.contains("attachments"),
        "it landed in the store and nowhere else: {path}"
    );
}

/// The task carries what was filed with it, described from the bytes on disk
/// rather than from what the client said about them.
#[test]
fn a_task_carries_the_files_it_was_filed_with() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let stored = attached(&mut state, &project_id, "board.png", b"\x89PNG\r\n\x1a\nxx");
    let created = state.handle(req(
        "tasks.create",
        json!({
            "project_id": project_id,
            "title": "Kanban drag does not persist",
            "attachments": [{ "path": stored["path"], "name": "board.png" }],
        }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    let files = created["result"]["task"]["attachments"].as_array().unwrap();
    assert_eq!(files.len(), 1, "{created:?}");
    assert_eq!(files[0]["name"], "board.png");
    assert_eq!(files[0]["mime"], "image/png");
    assert_eq!(files[0]["size"], 10);

    // And it is still there on the next read — the record holds it, not the call.
    let read = state.handle(req(
        "tasks.get",
        json!({ "task_id": created["result"]["task"]["id"] }),
    ));
    assert_eq!(read["result"]["task"]["attachments"], json!(files.clone()));
}

/// A task filed with nothing says so with an empty list rather than with a
/// missing key: a client that sent files and got no key back is looking at a
/// bridge that dropped them.
#[test]
fn a_task_with_no_files_answers_an_empty_list() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let task = filed(&mut state, &project_id, "one");
    assert_eq!(task["attachments"], json!([]));
}

/// A comment carries them too, which is how a file reaches a task that was
/// filed before anybody had it.
#[test]
fn a_comment_carries_the_files_said_with_it() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let task = filed(&mut state, &project_id, "one");

    let stored = attached(&mut state, &project_id, "trace.log", b"thread panicked");
    let said = state.handle(req(
        "tasks.comment",
        json!({
            "task_id": task["id"],
            "body": "Here is the trace.",
            "attachments": [{ "path": stored["path"] }],
        }),
    ));
    assert_eq!(said["ok"], true, "{said:?}");
    let files = said["result"]["comment"]["attachments"].as_array().unwrap();
    assert_eq!(files.len(), 1, "{said:?}");
    assert_eq!(files[0]["size"], 15);
    // A caller that said no name gets the STORED leaf, hash and all — the same
    // fallback `thread.post` makes, kept the same on purpose. Every composer
    // sends the name `tasks.attach` answered, so this is the shape of a caller
    // that passed a bare path.
    let named = files[0]["name"].as_str().unwrap();
    assert!(named.ends_with("-trace.log"), "{named}");

    // And on the timeline, where a reader meets it.
    let read = state.handle(req("tasks.get", json!({ "task_id": task["id"] })));
    let commented = read["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["type"] == "comment")
        .expect("the comment is on the timeline");
    assert_eq!(commented["attachments"], json!(files.clone()));
}

/// The bytes come back to a surface that cannot reach the disk.
#[test]
fn a_tasks_attachment_reads_back_through_the_task() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let stored = attached(&mut state, &project_id, "board.png", b"\x89PNG\r\n\x1a\nxx");
    let created = state.handle(req(
        "tasks.create",
        json!({
            "project_id": project_id,
            "title": "one",
            "attachments": [{ "path": stored["path"] }],
        }),
    ));
    let task_id = created["result"]["task"]["id"].clone();

    let read = state.handle(req(
        "tasks.attachment",
        json!({ "task_id": task_id, "path": stored["path"] }),
    ));
    assert_eq!(read["ok"], true, "{read:?}");
    assert_eq!(read["result"]["mime"], "image/png");
    assert_eq!(read["result"]["size"], 10);
    assert_eq!(
        crate::encoding::b64decode(read["result"]["content_b64"].as_str().unwrap()).unwrap(),
        b"\x89PNG\r\n\x1a\nxx".to_vec(),
        "the bytes that went up are the bytes that come back"
    );
}

/// Over the cap is refused with the number, before the write — a composer can
/// say why on the chip rather than after a slow encode and a round trip.
#[test]
fn a_file_over_the_cap_is_refused_with_its_size() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let huge = vec![0u8; (crate::app::ATTACHMENT_MAX_BYTES + 1) as usize];
    let refusal = refused(
        &mut state,
        "tasks.attach",
        json!({
            "project_id": project_id,
            "filename": "huge.bin",
            "content_b64": crate::encoding::b64encode(&huge),
        }),
    );
    assert!(refusal.contains("the limit is"), "{refusal}");

    let empty = refused(
        &mut state,
        "tasks.attach",
        json!({ "project_id": project_id, "filename": "nothing.txt", "content_b64": "" }),
    );
    assert!(empty.contains("attachment is empty"), "{empty}");
}

/// A path outside the store is not an attachment, whatever it is called.
///
/// The fence is containment after canonicalisation: a prefix check on the
/// string lets `..` walk straight out, and an "attachment" that reads any file
/// on the disk is an arbitrary-file read with a nice name.
#[test]
fn a_path_outside_the_store_is_not_an_attachment() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);
    let task = filed(&mut state, &project_id, "one");

    let outsider = state_root.join("secret.txt");
    std::fs::write(&outsider, b"not yours").unwrap();

    // Filing with it refuses the whole call rather than filing a task whose
    // reason for being filed is missing from it.
    let refusal = refused(
        &mut state,
        "tasks.create",
        json!({
            "project_id": project_id,
            "title": "sneaky",
            "attachments": [{ "path": outsider.display().to_string() }],
        }),
    );
    assert!(refusal.contains("not an attachment"), "{refusal}");

    // And reading one back refuses too, including the `..` spelling of it.
    for path in [
        outsider.display().to_string(),
        "../../../etc/passwd".to_string(),
    ] {
        let refusal = refused(
            &mut state,
            "tasks.attachment",
            json!({ "task_id": task["id"], "path": path }),
        );
        assert!(refusal.contains("not an attachment"), "{path}: {refusal}");
    }
}

/// An agent attaches what the user sent IT: its copy is named relative to a
/// checkout, and the durable copy under the store answers for it.
#[test]
fn a_worktree_relative_path_resolves_to_the_durable_copy() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project_id) = tracked(&state_root);

    let stored = attached(&mut state, &project_id, "board.png", b"\x89PNG\r\n\x1a\nxx");
    let leaf = std::path::Path::new(stored["path"].as_str().unwrap())
        .file_name()
        .unwrap()
        .to_string_lossy()
        .to_string();

    let created = state.handle(req(
        "tasks.create",
        json!({
            "project_id": project_id,
            "title": "one",
            "attachments": [{ "path": format!(".build/attachments/{leaf}") }],
        }),
    ));
    assert_eq!(created["ok"], true, "{created:?}");
    let files = created["result"]["task"]["attachments"].as_array().unwrap();
    assert_eq!(files.len(), 1, "{created:?}");
    assert_eq!(files[0]["size"], 10);
}

#[test]
fn task_secret_receipts_internal_admission_requires_a_live_device_opening() {
    use crate::execution::CallContext;
    use crate::store::TaskSecretMethod;

    let root = tempfile::tempdir().unwrap();
    let (_repo, app, project) = tracked(root.path());
    let app = app
        .with_secret_vault(root.path(), "synthetic-device")
        .unwrap();
    let params = json!({
        "project_id": project,
        "title": "synthetic filing",
        "secret_ids": ["sec_00000000-0000-4000-8000-000000000001"],
        "draft_id": "00000000-0000-4000-8000-000000000002",
        "operation_id": "00000000-0000-4000-8000-000000000003"
    });
    let caller = CallContext::detached("synthetic-opening");
    let intent = app
        .prepare_task_secret_write(&caller, TaskSecretMethod::Create, params.clone())
        .unwrap();
    assert!(app
        .tracker_store()
        .unwrap()
        .replay_task_secret_write(&intent)
        .unwrap()
        .is_none());

    caller.opening_ended();
    let error = app
        .prepare_task_secret_write(&caller, TaskSecretMethod::Create, params)
        .err()
        .expect("a retired opening cannot authorize a receipt");
    assert_eq!(error.code(), "unavailable");
}
