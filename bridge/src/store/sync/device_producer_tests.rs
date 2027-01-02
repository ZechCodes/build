use crate::agent::AgentRoster;
use crate::attention::Attention;
use crate::capture::Capture;
use crate::models::ModelChoice;
use crate::run::RunState;
use crate::session_summary::UserSession;
use crate::store::sync::GC_ROWS;
use crate::store::{DeliveryIntent, PersistedRun, Store};
use crate::tracker::{Actor, Task};
use std::collections::{HashMap, HashSet};

const NOW: i64 = 1_800_000_000_000;
const AT: &str = "2026-01-01T00:00:00Z";

thread_local! {static ATTENTION_DEVICE_TOUCHES:std::cell::Cell<usize>=const{std::cell::Cell::new(0)};}
fn attention_device_touches(event: rusqlite::trace::TraceEvent<'_>) {
    if let rusqlite::trace::TraceEvent::Profile(statement, _) = event {
        if statement
            .sql()
            .contains("INSERT OR IGNORE INTO temp.sync_device_agent_touches")
        {
            ATTENTION_DEVICE_TOUCHES.with(|count| count.set(count.get() + 1));
        }
    }
}
fn journal_head(store: &Store) -> i64 {
    store
        .writer_for_test()
        .query_row("SELECT head FROM sync_state", [], |row| row.get(0))
        .unwrap()
}
fn assert_only_agent_journaled(store: &Store, after: i64, id: &str) {
    let conn = store.writer_for_test();
    let keys = conn
        .prepare("SELECT entity_key FROM sync_journal WHERE seq>?1")
        .unwrap()
        .query_map([after], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(
        !keys.is_empty(),
        "an actual attention transition must publish"
    );
    assert!(
        keys.iter().all(|key| key == id),
        "unrelated owner was projected: {keys:?}"
    );
}

#[test]
fn device_fix_round_attention_unchanged_save_journals_nothing_and_only_changed_owners_are_touched()
{
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut first = run_record("attention-first");
    let mut second = run_record("attention-second");
    for run in [&mut first, &mut second] {
        run.agents[0].thread.post_agent("answer", None, AT);
        store.save_run(run).unwrap();
    }
    let live = HashSet::from([first.id.clone(), second.id.clone()]);
    let mut attention = HashMap::from([
        (first.id.clone(), Attention::default()),
        (second.id.clone(), Attention::default()),
    ]);
    store.save_attention(&attention, &live).unwrap();
    let before = journal_head(&store);
    ATTENTION_DEVICE_TOUCHES.with(|count| count.set(0));
    store.writer_for_test().trace_v2(
        rusqlite::trace::TraceEventCodes::SQLITE_TRACE_PROFILE,
        Some(attention_device_touches),
    );
    store.save_attention(&attention, &live).unwrap();
    store
        .writer_for_test()
        .trace_v2(rusqlite::trace::TraceEventCodes::empty(), None);
    assert_eq!(
        journal_head(&store),
        before,
        "unchanged save must not append"
    );
    assert_eq!(
        ATTENTION_DEVICE_TOUCHES.with(|count| count.get()),
        0,
        "unchanged save must not re-project every owner behind journal deduplication"
    );
    attention
        .get_mut(&first.id)
        .unwrap()
        .read_through(&first.agents[0].id, 1);
    store.save_attention(&attention, &live).unwrap();
    assert_only_agent_journaled(&store, before, &first.agents[0].id);
    let before = journal_head(&store);
    attention.remove(&first.id);
    store.save_attention(&attention, &live).unwrap();
    assert_only_agent_journaled(&store, before, &first.agents[0].id);
    let before = journal_head(&store);
    let mut added = Attention::default();
    added.read_through(&first.agents[0].id, 1);
    attention.insert(first.id.clone(), added);
    store.save_attention(&attention, &live).unwrap();
    assert_only_agent_journaled(&store, before, &first.agents[0].id);
}

fn run_record(id: &str) -> PersistedRun {
    PersistedRun {
        id: id.into(),
        plan_id: None,
        goal: "synthetic run".into(),
        project_path: "/device-producers".into(),
        base_branch: "main".into(),
        state: RunState::Building,
        branch: format!("build/{id}"),
        worktree_name: id.into(),
        worktree_path: format!("/worktrees/{id}"),
        base_sha: None,
        stages: vec![],
        current_stage_id: None,
        revising_stage_id: None,
        auto_advance: false,
        adopted: false,
        publication_attempt: None,
        provider: Default::default(),
        model: None,
        effort: None,
        agents: AgentRoster::with_first(id, ModelChoice::default(), AT)
            .agents()
            .to_vec(),
        legacy_thread: Default::default(),
        pinned_agent_id: None,
        first_agent_level: None,
        last_summary: None,
        last_error: None,
        created_at: AT.into(),
        updated_at: AT.into(),
        state_changed_at: None,
    }
}

async fn device_rows(store: &Store) -> Vec<serde_json::Value> {
    let lease = store
        .writer()
        .admit_device_lease("producer-test", "epoch", NOW)
        .unwrap();
    let mut read = store.read_pool().acquire_sync().await;
    let answer = read
        .read(|tx| tx.sync_device_snapshot(&lease.id, None, 500, "epoch", NOW + 1))
        .unwrap()
        .unwrap();
    answer["records"].as_array().unwrap().clone()
}

#[tokio::test]
async fn task_capture_and_user_session_writers_publish_device_rows_and_deletions() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut task = Task::drafted(
        "/device-producers",
        "watched task",
        Actor::User,
        "2026-01-01T00:00:00Z",
    );
    task.watched = true;
    let mut task = store.create_tracker_task(task, &[]).unwrap();
    let capture = Capture::new(
        "capture-one",
        "private body must not enter the device row",
        "2026-01-01T00:00:00Z",
    );
    store.save_capture(&capture).unwrap();
    let session = UserSession::default().updated(NOW);
    store.save_user_session(&session).unwrap();

    let rows = device_rows(&store).await;
    let mut kinds = rows
        .iter()
        .map(|row| row["kind"].as_str().unwrap())
        .collect::<Vec<_>>();
    kinds.sort_unstable();
    assert_eq!(kinds, ["inbox_capture", "inbox_task", "user_session"]);
    let capture = rows
        .iter()
        .find(|row| row["kind"] == "inbox_capture")
        .unwrap();
    assert!(capture["row"].get("text").is_none());
    assert_eq!(capture["row"]["id"], "capture-one");
    let task_row = rows.iter().find(|row| row["kind"] == "inbox_task").unwrap();
    assert_eq!(task_row["row"]["id"], task.id);
    assert_eq!(task_row["row"]["selection"]["pending_present"], false);

    store
        .accept_delivery_intent(
            &task,
            &[],
            DeliveryIntent {
                id: String::new(),
                task_id: task.id.clone(),
                project_path: task.project_path.clone(),
                generation: 0,
                target: serde_json::json!({"kind":"agent","agent_id":"Actual\u{0}suffix"}),
                actor: Actor::User,
                sender: None,
                note: None,
                operation_id: String::new(),
                state: "queued".into(),
                reservation: serde_json::json!(null),
                admitted: None,
                error: None,
            },
        )
        .unwrap();
    let rows = device_rows(&store).await;
    let task_row = rows.iter().find(|row| row["kind"] == "inbox_task").unwrap();
    assert_eq!(task_row["row"]["selection"]["pending_present"], true);
    assert_eq!(
        task_row["row"]["deferred_assignment"]["target"]["agent_id"],
        "Actual\u{0}suffix"
    );

    task.watched = false;
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    store.delete_capture("capture-one").unwrap();
    let rows = device_rows(&store).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["kind"], "user_session");

    let device_deletes: i64 = store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*) FROM sync_journal j JOIN sync_routes r ON r.seq=j.seq
             WHERE r.stream_kind='device' AND j.operation='delete'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(device_deletes, 2);
}

#[tokio::test]
async fn agent_and_conversation_writers_publish_current_rows_and_roster_deletions() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids VALUES('/device-producers','proj-registry')",
            [],
        )
        .unwrap();
    let mut run = run_record("run-one");
    let agent_id = run.agents[0].id.clone();
    store.save_run(&run).unwrap();

    let rows = device_rows(&store).await;
    assert_eq!(
        rows.iter()
            .map(|row| row["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["agent", "identity", "inbox_conversation", "owner_session"]
    );
    // Wire3.34 publishes the recorded owner pin even before any activity.
    let owner = rows
        .iter()
        .find(|row| row["kind"] == "owner_session")
        .unwrap();
    assert_eq!(owner["key"], run.id);
    for field in ["pinned_agent_id", "session_started_ms", "last_activity_ms"] {
        assert!(owner["row"][field].is_null(), "{field}");
    }
    let agent = rows.iter().find(|row| row["kind"] == "agent").unwrap();
    assert_eq!(agent["key"], agent_id);
    assert_eq!(agent["row"]["owner_id"], "run-one");
    assert_eq!(agent["row"]["project_id"], "proj-registry");
    for ephemeral in ["active_model", "state", "working", "available"] {
        assert!(
            agent["row"].get(ephemeral).is_none(),
            "process-lifetime field escaped: {ephemeral}"
        );
    }
    let identity = rows.iter().find(|row| row["kind"] == "identity").unwrap();
    assert!(identity["row"].get("available").is_none());
    let conversation = rows
        .iter()
        .find(|row| row["kind"] == "inbox_conversation")
        .unwrap();
    assert_eq!(conversation["row"]["last_sequence"], "0");

    run.agents[0].thread.post_user("hello", None, AT);
    store.save_run(&run).unwrap();
    let rows = device_rows(&store).await;
    let conversation = rows
        .iter()
        .find(|row| row["kind"] == "inbox_conversation")
        .unwrap();
    assert_eq!(conversation["row"]["last_sequence"], "1");

    let mut attention = Attention::default();
    attention.read_through(&agent_id, 1);
    store
        .save_seen_attention("run-one", &attention, Some(&agent_id))
        .unwrap();
    let rows = device_rows(&store).await;
    let conversation = rows
        .iter()
        .find(|row| row["kind"] == "inbox_conversation")
        .unwrap();
    assert_eq!(conversation["row"]["read_through_sequence"], "1");

    run.agents.clear();
    store.save_run(&run).unwrap();
    let retained = device_rows(&store).await;
    assert_eq!(
        retained
            .iter()
            .map(|row| row["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["owner_session", "project_session"],
        "roster deletion preserves owner and project pooled activity"
    );
    assert_eq!(retained[0]["row"]["owner_id"], run.id);
    assert_eq!(retained[0]["row"]["project_id"], "proj-registry");
    assert!(retained[0]["row"]["retained_last_activity_ms"].is_i64());
    let activity = crate::session_summary::message_millis(AT).unwrap();
    for row in &retained {
        assert_eq!(row["row"]["session_started_ms"], activity);
        assert_eq!(row["row"]["last_activity_ms"], activity);
    }
    assert_eq!(retained[1]["key"], "proj-registry");
    let deletes: i64 = store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*) FROM sync_journal j JOIN sync_routes r ON r.seq=j.seq
             WHERE r.stream_kind='device' AND j.operation='delete'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(deletes, 3);
}

#[test]
fn committed_conversation_items_have_linear_or_better_journal_amplification() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("run-amplification");
    store.save_run(&run).unwrap();
    let baseline: i64 = store
        .writer_for_test()
        .query_row("SELECT COUNT(*) FROM sync_journal", [], |row| row.get(0))
        .unwrap();

    store.save_run(&run).unwrap();
    assert_eq!(
        store
            .writer_for_test()
            .query_row("SELECT COUNT(*) FROM sync_journal", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        baseline,
        "an unchanged roster save must add no device entries"
    );

    // The first message creates one owner activity fact in wire3.34. There
    // is no registry mapping here, so no project_session row is published.
    let before_first = journal_head(&store);
    run.agents[0].thread.post_user("first activity", None, AT);
    store.save_run(&run).unwrap();
    let first: Vec<String> = store
        .writer_for_test()
        .prepare("SELECT entity_kind FROM sync_journal WHERE seq>?1 ORDER BY entity_kind")
        .unwrap()
        .query_map([before_first], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(first, ["agent", "inbox_conversation", "owner_session"]);
    let baseline = journal_head(&store);
    const COMMITTED: i64 = 32;
    let mut previous = baseline;
    let started = std::time::Instant::now();
    for index in 0..COMMITTED {
        run.agents[0]
            .thread
            .post_user(format!("committed {index}"), None, AT);
        store.save_run(&run).unwrap();
        let current = journal_head(&store);
        assert!(
            current - previous <= 2,
            "same-time append {index} republished pooled activity"
        );
        previous = current;
    }
    eprintln!(
        "device committed writes={COMMITTED} elapsed_us={} mean_us={}",
        started.elapsed().as_micros(),
        started.elapsed().as_micros() / COMMITTED as u128
    );
    let added: i64 = store
        .writer_for_test()
        .query_row("SELECT COUNT(*) FROM sync_journal", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
        - baseline;
    assert!(
        added <= 2 * COMMITTED,
        "{COMMITTED} committed items added {added} journal entries"
    );

    let owner_updates: i64 = store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*) FROM sync_journal WHERE seq>?1 AND entity_kind='owner_session'",
            [baseline],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        owner_updates, 0,
        "unchanged pooled timestamps publish nothing"
    );

    let mut batched = run_record("run-batched-amplification");
    store.save_run(&batched).unwrap();
    let before_batch: i64 = store
        .writer_for_test()
        .query_row("SELECT COUNT(*) FROM sync_journal", [], |row| row.get(0))
        .unwrap();
    for index in 0..COMMITTED {
        batched.agents[0]
            .thread
            .post_user(format!("batched {index}"), None, AT);
    }
    store.save_run(&batched).unwrap();
    let batch_added: i64 = store
        .writer_for_test()
        .query_row("SELECT COUNT(*) FROM sync_journal", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
        - before_batch;
    assert_eq!(
        batch_added, 3,
        "the batch publishes agent, inbox, and exactly one first owner activity fact"
    );
    let batch_owner_updates: i64 = store.writer_for_test().query_row("SELECT COUNT(*) FROM sync_journal WHERE seq>?1 AND entity_kind='owner_session' AND entity_key=?2",rusqlite::params![before_batch,batched.id],|row|row.get(0)).unwrap();
    assert_eq!(batch_owner_updates, 1);
}

#[test]
fn device_sql_source_and_projection_share_rollback_and_identical_writes_are_quiet() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER reject_device_publication BEFORE INSERT ON sync_journal
             BEGIN SELECT RAISE(ABORT,'synthetic device publication failure'); END;",
        )
        .unwrap();
    let capture = Capture::new("capture-rollback", "private", AT);
    assert!(store.save_capture(&capture).is_err());
    let conn = store.writer_for_test();
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM captures WHERE id='capture-rollback'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        0
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM sync_projection", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        0
    );
    conn.execute_batch("DROP TRIGGER reject_device_publication")
        .unwrap();
    drop(conn);

    let session = UserSession::default().updated(NOW);
    store.save_user_session(&session).unwrap();
    store.save_user_session(&session).unwrap();
    assert_eq!(
        store
            .writer_for_test()
            .query_row("SELECT COUNT(*) FROM sync_journal", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
        1,
        "an identical committed source row must not advance the device stream"
    );
}

#[test]
fn implemented_device_sql_writers_have_common_transactional_hooks() {
    let entities = include_str!("../entities.rs");
    for owner in [
        "touch_device_agent(tx, gone)",
        "touch_device_agent(tx, &agent.id)",
        "touch_device_owner(tx, run_id)",
        "Entity::new(\"inbox_capture\"",
    ] {
        assert!(entities.contains(owner), "missing device owner: {owner}");
    }
    let session = include_str!("../user_session.rs");
    assert!(session.contains("Entity::new(\"user_session\", \"current\")"));
    let task = include_str!("task_publication.rs");
    assert!(task.contains("Entity::new(\"inbox_task\", &id)"));
}

fn projection(store: &Store, kind: &str, id: &str) -> serde_json::Value {
    let raw: String = store
        .writer_for_test()
        .query_row(
            "SELECT record FROM sync_projection WHERE kind=?1 AND key=?2 AND deleted=0",
            rusqlite::params![kind, id],
            |row| row.get(0),
        )
        .unwrap();
    serde_json::from_str(&raw).unwrap()
}

#[test]
fn device_rows_carry_a_snooze_with_or_without_the_watch() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("snoozed-rows");
    store.save_run(&run).unwrap();
    let id = run.agents[0].id.clone();
    assert!(projection(&store, "agent", &id).get("snooze").is_none());

    run.agents[0].snooze = Some(crate::snooze::Snooze { until: None });
    store.save_run(&run).unwrap();
    let snoozed = serde_json::json!({"until": null});
    for kind in ["agent", "inbox_conversation"] {
        assert_eq!(projection(&store, kind, &id)["snooze"], snoozed, "{kind}");
    }
    run.agents[0].watched = false;
    store.save_run(&run).unwrap();
    assert_eq!(projection(&store, "agent", &id)["snooze"], snoozed);

    run.agents[0].snooze = None;
    store.save_run(&run).unwrap();
    assert!(projection(&store, "agent", &id).get("snooze").is_none());
}

#[test]
fn device_summary_ignores_status_progress_and_still_working() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("summary-stability");
    run.agents[0].thread.post_user("durable question", None, AT);
    store.save_run(&run).unwrap();
    let id = run.agents[0].id.clone();
    let before = projection(&store, "inbox_conversation", &id);
    run.agents[0]
        .thread
        .post_agent_progress("progress", None, "2026-01-01T01:00:00Z");
    run.agents[0].thread.push_event(
        crate::thread::ThreadEventKind::ToolUse,
        Some("work".into()),
        None,
        None,
        "2026-01-01T02:00:00Z",
    );
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id),
        before,
        "ephemeral work changed summary"
    );
    run.agents[0]
        .thread
        .post_agent("durable answer", None, "2026-01-01T03:00:00Z");
    store.save_run(&run).unwrap();
    let after = projection(&store, "inbox_conversation", &id);
    assert_ne!(
        after, before,
        "negative control: handback must change summary"
    );
    assert_eq!(after["last_message_summary"], "durable answer");
    assert_eq!(after["unread_reason"], "agent_message");
    assert_eq!(after["last_activity_ms"], 1_767_236_400_000_i64);
    assert_eq!(after["session_started_ms"], 1_767_225_600_000_i64);
    assert_eq!(after["unread_count"], 1);
}

#[test]
fn device_canonical_thread_changes_reach_every_alias_and_reset_transactionally() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("canonical");
    let canonical = run.agents[0].id.clone();
    store.save_run(&run).unwrap();
    let mut alias = run_record("alias");
    alias.agents[0].conversation_id = Some(canonical.clone());
    let alias_id = alias.agents[0].id.clone();
    store.save_run(&alias).unwrap();
    let before = projection(&store, "inbox_conversation", &alias_id);
    run.agents[0].thread.post_agent("answer", None, AT);
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &alias_id)["unread_count"],
        1
    );
    assert_ne!(projection(&store, "inbox_conversation", &alias_id), before);
    let mut unrelated = run_record("unrelated");
    store.save_run(&unrelated).unwrap();
    let quiet = projection(&store, "inbox_conversation", &alias_id);
    unrelated.agents[0].thread.post_user("unrelated", None, AT);
    store.save_run(&unrelated).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &alias_id),
        quiet,
        "negative control: unrelated transcript leaked"
    );
    run.agents[0].thread = crate::thread::Thread::new(&canonical);
    store
        .reset_conversation(
            &canonical,
            &run.agents,
            &HashMap::new(),
            &HashSet::from([run.id.clone()]),
        )
        .unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &alias_id)["unread_count"],
        0
    );
}

#[test]
fn device_unread_counters_are_incremental_and_last_summary_uses_indexed_seek() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("counter");
    run.agents[0].thread.post_agent("first", None, AT);
    run.agents[0].thread.post_agent("second", None, AT);
    store.save_run(&run).unwrap();
    let id = run.agents[0].id.clone();
    let nodes: i64 = store
        .writer_for_test()
        .query_row("SELECT COUNT(*) FROM device_attention_counts", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(nodes > 0);
    let mut attention = Attention::default();
    attention.read_through(&id, 1);
    store
        .save_attention(
            &HashMap::from([(run.id.clone(), attention)]),
            &HashSet::from([run.id.clone()]),
        )
        .unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["unread_count"],
        1
    );
    let plan:String=store.writer_for_test().query_row("EXPLAIN QUERY PLAN SELECT sequence,summary FROM device_summary_items WHERE conversation_id=?1 AND generation=0 ORDER BY sequence DESC LIMIT 1",[&id],|row|row.get(3)).unwrap();
    assert!(plan.contains("SEARCH"), "{plan}");
    run.agents[0].thread.items.clear();
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["unread_count"],
        0,
        "negative control: deleting attention must subtract"
    );
}

#[test]
fn device_upgrade_backfills_existing_sql_sources_before_leases() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let run = run_record("old-sql");
    store.save_run(&run).unwrap();
    {
        let conn = store.writer_for_test();
        conn.execute("DELETE FROM sync_projection", []).unwrap();
        conn.execute("DELETE FROM sync_projection_keys", [])
            .unwrap();
        conn.execute("DELETE FROM meta WHERE key LIKE 'device_backfill%'", [])
            .unwrap();
    }
    drop(store);
    let reopened = Store::new(directory.path()).unwrap();
    assert_eq!(
        projection(&reopened, "agent", &run.agents[0].id)["id"],
        run.agents[0].id
    );
    assert!(reopened
        .writer()
        .admit_device_lease("upgrade", "epoch", NOW)
        .is_ok());
    let head: i64 = reopened
        .writer_for_test()
        .query_row("SELECT head FROM sync_state", [], |row| row.get(0))
        .unwrap();
    drop(reopened);
    let unchanged = Store::new(directory.path()).unwrap();
    assert_eq!(
        unchanged
            .writer_for_test()
            .query_row("SELECT head FROM sync_state", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        head,
        "negative control: completed backfill must be quiet"
    );
}

#[test]
fn device_delivery_ack_and_terminal_attention_publish_durable_summary_changes() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("delivery");
    run.agents[0].thread.post_user("queued question", None, AT);
    let id = run.agents[0].id.clone();
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["pending"],
        true
    );
    store
        .set_legacy_delivery_status(&id, 1, 1, crate::thread::MessageDeliveryStatus::Sent)
        .unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["pending"],
        false
    );
    store
        .acknowledge_native_legacy_messages(&id, 1, 1, "2026-01-01T00:01:00Z")
        .unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["pending"],
        false,
        "negative control: seen messages do not become pending"
    );
    store
        .save_terminal_interaction(&run.id, "2026-01-01T01:00:00Z", Some(AT), true, None)
        .unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["last_interaction_at"],
        "2026-01-01T01:00:00Z"
    );
}

#[test]
fn device_followup_watch_floor_and_muting_do_not_resurrect_old_attention() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("watch-floor");
    let id = run.agents[0].id.clone();
    run.agents[0].thread.post_agent("old answer", None, AT);
    run.agents[0].watch_started_after = 1;
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["unread_count"],
        0
    );
    run.agents[0].thread.post_agent("new answer", None, AT);
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["unread_count"],
        1
    );
    let attention = Attention {
        muted: true,
        ..Default::default()
    };
    store
        .save_attention(
            &HashMap::from([(run.id.clone(), attention)]),
            &HashSet::from([run.id.clone()]),
        )
        .unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["unread_count"],
        0
    );
}

#[test]
fn device_followup_counter_reset_has_constant_writer_work_and_bounded_cleanup() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let run = run_record("reset-cost");
    store.save_run(&run).unwrap();
    let id = &run.agents[0].id;
    {
        let conn = store.writer_for_test();
        conn.execute("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) INSERT INTO device_attention_counts(conversation_id,node,total) SELECT ?1,x,1 FROM n",[id]).unwrap();
    }
    let before = store.total_changes();
    store
        .reset_conversation(
            id,
            &run.agents,
            &HashMap::new(),
            &HashSet::from([run.id.clone()]),
        )
        .unwrap();
    assert!(
        store.total_changes() - before < 50,
        "counter reset must fence a generation, not erase history"
    );
    let progress = store.writer().sync_gc_batch(NOW).unwrap();
    assert!(progress.changed_rows <= GC_ROWS as u64);
}

#[test]
fn device_followup_build_notices_do_not_advance_session_timing() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("session-notice");
    let id = run.agents[0].id.clone();
    run.agents[0].thread.post_user("human", None, AT);
    store.save_run(&run).unwrap();
    let before = projection(&store, "inbox_conversation", &id);
    run.agents[0]
        .thread
        .post_user_from_build("notice", "2026-01-03T00:00:00Z");
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["last_activity_ms"],
        before["last_activity_ms"]
    );
}

#[test]
fn device_followup_archived_worktree_and_workspace_lifecycle_publish_durable_rows() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let archive = crate::store::PersistedArchivedWorktree {
        status: Default::default(),
        project_path: "/device-producers".into(),
        worktree_id: "archived".into(),
        worktree_name: "retained".into(),
        worktree_path: "/synthetic/archive".into(),
        branch: None,
        head_sha: "synthetic".into(),
        upstream: None,
        unpushed: None,
        dirty_files: 0,
        uncommitted_files: 0,
        uncommitted_insertions: 0,
        uncommitted_deletions: 0,
        action: crate::store::WorktreeFinishAction::Cleanup,
        archived_at: Some(AT.into()),
    };
    store.save_archived_worktree(&archive).unwrap();
    assert_eq!(
        projection(&store, "archived_worktree", "archived")["id"],
        "archived"
    );
    let lifecycle = crate::reclaim::LifecycleRecord::default();
    store
        .save_workspace_lifecycle(&HashMap::from([("workspace".to_string(), lifecycle)]))
        .unwrap();
    let row = projection(&store, "workspace_lifecycle", "workspace");
    assert!(row.is_object());
    assert!(row.get("idle").is_none());
    assert!(row.get("holds").is_none());
    let before: i64 = store
        .writer_for_test()
        .query_row("SELECT head FROM sync_state", [], |row| row.get(0))
        .unwrap();
    let observed = crate::reclaim::LifecycleRecord {
        idle: true,
        reclaimable: true,
        measured_at_ms: 100,
        holds: vec!["live process".into()],
        ..Default::default()
    };
    store
        .save_workspace_lifecycle(&HashMap::from([("workspace".into(), observed)]))
        .unwrap();
    let after: i64 = store
        .writer_for_test()
        .query_row("SELECT head FROM sync_state", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        before, after,
        "liveness alone must not append device history"
    );
    store.save_workspace_lifecycle(&HashMap::new()).unwrap();
    let deleted:bool=store.writer_for_test().query_row("SELECT deleted FROM sync_projection WHERE kind='workspace_lifecycle' AND key='workspace'",[],|row|row.get(0)).unwrap();
    assert!(deleted, "removed metadata members need a device tombstone");
}

#[test]
fn device_followup_workspace_lifecycle_syncs_size_upper_limit() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    for (size, upper_limit) in [(1024, Some(true)), (2048, Some(false)), (4096, None)] {
        let lifecycle = crate::reclaim::LifecycleRecord {
            size_bytes: Some(size),
            size_upper_limit: upper_limit,
            ..Default::default()
        };
        store
            .save_workspace_lifecycle(&HashMap::from([("workspace".into(), lifecycle)]))
            .unwrap();
        let row = projection(&store, "workspace_lifecycle", "workspace");
        assert_eq!(row["size_bytes"], size);
        assert_eq!(row["size_upper_limit"], serde_json::json!(upper_limit));
    }
}

#[test]
fn device_followup_pending_only_receipts_refresh_all_canonical_aliases() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let run = run_record("receipt-owner");
    let canonical = run.agents[0].id.clone();
    store.save_run(&run).unwrap();
    let mut alias = run_record("receipt-alias");
    alias.agents[0].conversation_id = Some(canonical.clone());
    store.save_run(&alias).unwrap();
    let alias_id = alias.agents[0].id.clone();
    let receipt = crate::operation::OperationReceipt {
        operation_id: "device-pending-only".into(),
        method: "thread.post".into(),
        entity_id: alias.id.clone(),
        agent_id: alias_id.clone(),
        conversation_id: canonical.clone(),
        choice_revision: alias.agents[0].choice_revision,
        posted_sequence: 0,
        message_start_sequence: 0,
        status: crate::operation::OperationStatus::Queued,
        execution_error: None,
        request_hash: "synthetic".into(),
        delivery: None,
        requested_by: None,
    };
    store
        .writer()
        .sync_transaction(|tx, _| crate::store::operations::insert_operation(tx, &receipt))
        .unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &canonical)["pending"],
        true
    );
    assert_eq!(
        projection(&store, "inbox_conversation", &alias_id)["pending"],
        true
    );
    let before: i64 = store
        .writer_for_test()
        .query_row("SELECT head FROM sync_state", [], |row| row.get(0))
        .unwrap();
    store.recover_operations().unwrap();
    let after: i64 = store
        .writer_for_test()
        .query_row("SELECT head FROM sync_state", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        before, after,
        "startup queued-to-uncertain remains pending and must stay quiet"
    );
    store
        .transition_operation(
            &receipt.operation_id,
            crate::operation::OperationStatus::Uncertain,
            crate::operation::OperationStatus::Delivered,
            None,
        )
        .unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &alias_id)["pending"],
        false
    );
}

thread_local! {static DEVICE_SQL_COST:std::cell::Cell<(u64,u64)>=const{std::cell::Cell::new((0,0))};}
fn measure_device_sql(event: rusqlite::trace::TraceEvent<'_>) {
    if let rusqlite::trace::TraceEvent::Profile(statement, _) = event {
        let sql = statement.sql();
        let legacy_scan = sql.contains("SELECT json_extract(item, '$.data.created_at')")
            || sql.contains("SELECT json_extract(t.item, '$.data.created_at')");
        let device = sql.contains("device_")
            || sql.contains("sync_")
            || (sql.contains("thread_items") && sql.starts_with("SELECT") && !legacy_scan);
        if device {
            DEVICE_SQL_COST.with(|cost| {
                let (count, steps) = cost.get();
                cost.set((
                    count + 1,
                    steps + statement.get_status(rusqlite::StatementStatus::VmStep) as u64,
                ));
            });
        }
    }
}
fn retained_deletion_cost(items: usize, remove_agent: bool) -> (u64, u64) {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("retention-cost");
    for index in 0..items {
        run.agents[0]
            .thread
            .post_agent(format!("message {index}"), None, AT);
    }
    store.save_run(&run).unwrap();
    {
        let conn = store.writer_for_test();
        conn.flush_prepared_statement_cache();
        conn.trace_v2(
            rusqlite::trace::TraceEventCodes::SQLITE_TRACE_PROFILE,
            Some(measure_device_sql),
        );
    }
    DEVICE_SQL_COST.with(|cost| cost.set((0, 0)));
    if remove_agent {
        run.agents.clear();
        store.save_run(&run).unwrap();
    } else {
        store
            .delete_run_retaining_inbox_messages(
                &run.id,
                "proj-registry",
                &crate::tracker::Actor::Build,
            )
            .unwrap();
    }
    let measured = DEVICE_SQL_COST.with(|cost| cost.get());
    store
        .writer_for_test()
        .trace_v2(rusqlite::trace::TraceEventCodes::empty(), None);
    measured
}
#[test]
fn device_followup_retained_owner_deletion_has_no_history_dependent_producer_cost() {
    for remove_agent in [false, true] {
        let short = retained_deletion_cost(8, remove_agent);
        let long = retained_deletion_cost(1024, remove_agent);
        assert!(
            long.0 <= short.0 + 10,
            "producer statements grew with transcript: {short:?} -> {long:?}"
        );
        assert!(
            long.1 <= short.1 * 4 + 100,
            "producer VM work grew with transcript: {short:?} -> {long:?}"
        );
    }
}

#[test]
fn device_followup_backfill_resumes_after_a_committed_chunk_and_refuses_partial_admission() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("backfill-restart");
    let id = run.agents[0].id.clone();
    for index in 0..270 {
        run.agents[0]
            .thread
            .post_agent(format!("answer {index}"), None, AT);
    }
    store.save_run(&run).unwrap();
    {
        let conn = store.writer_for_test();
        conn.execute("DELETE FROM meta WHERE key='device_backfill_position'", [])
            .unwrap();
        conn.execute("DELETE FROM sync_projection", []).unwrap();
        conn.execute("DELETE FROM sync_projection_keys", [])
            .unwrap();
        conn.execute_batch("CREATE TRIGGER interrupt_device_backfill BEFORE UPDATE OF value ON meta WHEN NEW.key='device_backfill_position' AND json_extract(NEW.value,'$.phase')=2 AND json_extract(NEW.value,'$.seq')>=256 BEGIN SELECT RAISE(ABORT,'synthetic interrupted backfill'); END;").unwrap();
    }
    drop(store);
    assert!(
        Store::new(directory.path()).is_err(),
        "a partial backfill cannot hand out a StoreWriter or admit a lease"
    );
    let conn = rusqlite::Connection::open(directory.path().join("build.db")).unwrap();
    let position: String = conn
        .query_row(
            "SELECT value FROM meta WHERE key='device_backfill_position'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&position).unwrap()["seq"],
        128
    );
    conn.execute_batch("DROP TRIGGER interrupt_device_backfill")
        .unwrap();
    drop(conn);
    let store = Store::new(directory.path()).unwrap();
    assert_eq!(
        projection(&store, "inbox_conversation", &id)["unread_count"],
        270
    );
    store
        .writer()
        .admit_device_lease("opening", "epoch", NOW)
        .unwrap();
}

#[test]
fn device_followup_retained_summaries_use_saved_facts_after_owner_history_is_removed() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids VALUES('/device-producers','proj-registry')",
            [],
        )
        .unwrap();
    let mut run = run_record("retained-summary");
    run.agents[0].thread.post_agent("last answer", None, AT);
    store.save_run(&run).unwrap();
    let last =
        projection(&store, "inbox_conversation", &run.agents[0].id)["last_activity_ms"].clone();
    run.agents.clear();
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "owner_session", &run.id)["retained_last_activity_ms"],
        last
    );
    store
        .delete_run_retaining_inbox_messages(
            &run.id,
            "proj-registry",
            &crate::tracker::Actor::Build,
        )
        .unwrap();
    assert_eq!(
        projection(&store, "project_session", "proj-registry")["retained_last_activity_ms"],
        last
    );
    drop(store);
    let store = Store::new(directory.path()).unwrap();
    assert_eq!(
        projection(&store, "project_session", "proj-registry")["retained_last_activity_ms"],
        last
    );
    store
        .clear_retained_project_messages("proj-registry")
        .unwrap();
    let deleted:bool=store.writer_for_test().query_row("SELECT deleted FROM sync_projection WHERE kind='project_session' AND key='proj-registry'",[],|row|row.get(0)).unwrap();
    assert!(
        deleted,
        "clearing retained authority must tombstone its summary"
    );
}

#[test]
fn device_followup_summary_keyset_contains_only_committed_visible_items() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("sparse-summary");
    let id = &run.agents[0].id.clone();
    run.agents[0].thread.post_user("question", None, AT);
    for _ in 0..300 {
        run.agents[0]
            .thread
            .post_agent_progress("working", None, AT);
    }
    run.agents[0].thread.post_agent("answer", None, AT);
    store.save_run(&run).unwrap();
    let rows: i64 = store
        .writer_for_test()
        .query_row(
            "SELECT COUNT(*) FROM device_summary_items WHERE conversation_id=?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        rows, 2,
        "transient items must never enter the device summary keyset"
    );
    let plan:String=store.writer_for_test().query_row("EXPLAIN QUERY PLAN SELECT sequence,summary FROM device_summary_items WHERE conversation_id=?1 AND generation=0 ORDER BY sequence DESC LIMIT 1",[id],|row|row.get(3)).unwrap();
    assert!(plan.contains("SEARCH") && !plan.contains("TEMP"), "{plan}");
}

#[test]
fn device_followup_long_durable_titles_do_not_fail_canonical_writes() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("long-title");
    run.agents[0].topic = Some("title".repeat(40_000));
    store
        .save_run(&run)
        .expect("device summary limits must not reject a valid canonical topic");
    let row = projection(&store, "agent", &run.agents[0].id);
    assert!(row["topic"].as_str().unwrap().chars().count() <= 256);
    let raw: String = store
        .writer_for_test()
        .query_row(
            "SELECT record FROM agents WHERE id=?1",
            [&run.agents[0].id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&raw).unwrap()["topic"],
        run.agents[0].topic.as_deref().unwrap()
    );
}

#[test]
fn device_followup_hot_projection_does_not_decode_historical_agent_metadata() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let run = run_record("history-free-facts");
    store.save_run(&run).unwrap();
    store.writer_for_test().execute("UPDATE agents SET record=json_set(record,'$.thread.sessions',json('[\"opaque historical session\"]')) WHERE id=?1",[&run.agents[0].id]).unwrap();
    let attention = Attention {
        muted: true,
        ..Default::default()
    };
    store
        .save_attention(
            &HashMap::from([(run.id.clone(), attention)]),
            &HashSet::from([run.id.clone()]),
        )
        .expect(
            "a device update must consume saved directory facts, not decode historical sessions",
        );
    assert_eq!(
        projection(&store, "inbox_conversation", &run.agents[0].id)["muted"],
        true
    );
}

#[test]
fn device_followup_empty_conversation_reset_publishes_the_durable_generation() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("empty-generation");
    let id = run.agents[0].id.clone();
    store.save_run(&run).unwrap();
    let before = projection(&store, "inbox_conversation", &id);
    run.agents[0].thread.generation_revision += 1;
    store
        .reset_conversation(
            &id,
            &run.agents,
            &HashMap::new(),
            &HashSet::from([run.id.clone()]),
        )
        .unwrap();
    let after = projection(&store, "inbox_conversation", &id);
    assert_eq!(after["thread_generation_revision"], "1");
    assert_ne!(
        before, after,
        "reset of an empty conversation still invalidates its generation"
    );
}

#[test]
fn device_followup_backfill_links_retained_owners_with_an_empty_roster() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("retained-upgrade");
    run.agents[0].thread.post_agent("retained answer", None, AT);
    store.save_run(&run).unwrap();
    run.agents.clear();
    store.save_run(&run).unwrap();
    {
        let conn = store.writer_for_test();
        conn.execute_batch("DELETE FROM device_owner_projects; DELETE FROM device_agent_facts; DELETE FROM device_retained_sessions; DELETE FROM meta WHERE key='device_backfill_position';
            DELETE FROM sync_projection WHERE kind='owner_session'; DELETE FROM sync_projection_keys WHERE kind='owner_session';").unwrap();
    }
    drop(store);
    let store = Store::new(directory.path()).unwrap();
    let writer = store.writer();
    let generation = writer
        .mark_sync_dirty("registry", "lifecycle", NOW)
        .unwrap();
    let markers = writer.device_registry_markers().unwrap();
    writer
        .reconcile_device_registry(
            generation,
            &Default::default(),
            &std::collections::BTreeMap::from([("/device-producers".into(), "registry-id".into())]),
            &markers,
        )
        .unwrap();
    assert_eq!(
        projection(&store, "owner_session", &run.id)["project_id"],
        "registry-id",
        "an empty roster must not lose its retained owner directory facts"
    );
}

#[test]
fn device_missing_facts_fences_scope_without_aborting_pruning_and_repairs_atomically() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("facts-repair");
    for index in 0..150 {
        run.agents[0]
            .thread
            .post_agent(format!("message {index}"), None, AT);
    }
    store.save_run(&run).unwrap();
    let id = run.agents[0].id.clone();
    store
        .writer_for_test()
        .execute("DELETE FROM device_agent_facts WHERE agent_id=?1", [&id])
        .unwrap();
    let pruned = store
        .prune_conversation_batch(
            &id,
            crate::store::RetentionPolicy::default(),
            "2026-11-24T12:00:00Z",
        )
        .expect("derived device facts cannot block canonical pruning");
    assert!(pruned.items_deleted > 0);
    assert!(
        matches!(store.writer().admit_device_lease("repair","epoch",NOW),Err(crate::store::sync::SyncError::Unavailable(ref reason)) if reason=="sync_reconciling")
    );
    store.writer_for_test().execute_batch("CREATE TRIGGER reject_device_repair BEFORE INSERT ON sync_journal WHEN NEW.entity_kind='agent' BEGIN SELECT RAISE(ABORT,'synthetic repair publication failure'); END;").unwrap();
    assert!(store.save_run(&run).is_err());
    assert!(matches!(
        store.writer().admit_device_lease("repair", "epoch", NOW),
        Err(crate::store::sync::SyncError::Unavailable(_))
    ));
    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER reject_device_repair;")
        .unwrap();
    store.save_run(&run).unwrap();
    store
        .writer()
        .admit_device_lease("repair", "epoch", NOW)
        .expect("owned source publication repairs the facts and fence together");
    assert_eq!(projection(&store, "agent", &id)["owner_id"], run.id);
    store
        .writer_for_test()
        .execute("DELETE FROM device_agent_facts WHERE agent_id=?1", [&id])
        .unwrap();
    let mut attention = Attention::default();
    attention.read_through(&id, 1);
    store
        .save_attention(
            &HashMap::from([(run.id.clone(), attention)]),
            &HashSet::from([run.id.clone()]),
        )
        .unwrap();
    assert!(matches!(
        store.writer().admit_device_lease("repair", "epoch", NOW),
        Err(crate::store::sync::SyncError::Unavailable(_))
    ));
    run.agents.clear();
    store.save_run(&run).unwrap();
    store
        .writer()
        .admit_device_lease("repair", "epoch", NOW)
        .expect("retiring the canonical agent also retires its missing-facts fence");
}

#[test]
fn device_missing_facts_startup_repairs_without_agent_save_and_rejects_old_generation() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("facts-startup-repair");
    for index in 0..150 {
        run.agents[0]
            .thread
            .post_agent(format!("message {index}"), None, AT);
    }
    store.save_run(&run).unwrap();
    let id = &run.agents[0].id;
    store
        .writer_for_test()
        .execute("DELETE FROM device_agent_facts WHERE agent_id=?1", [id])
        .unwrap();
    store
        .prune_conversation_batch(
            id,
            crate::store::RetentionPolicy::default(),
            "2026-11-24T12:00:00Z",
        )
        .unwrap();
    let old: i64 = store
        .writer_for_test()
        .query_row(
            "SELECT generation FROM sync_dirty WHERE kind='device_agent_facts' AND key=?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    let newer = store
        .writer()
        .mark_sync_dirty("device_agent_facts", id, NOW)
        .unwrap();
    assert!(newer > old);
    assert!(!store
        .writer()
        .sync_transaction(|tx, _| super::device_facts::repair_marker(tx, id, old))
        .unwrap());
    assert!(store
        .writer()
        .reconcile_sync_dirty("device_agent_facts", id, old, None, NOW)
        .is_err());
    assert!(matches!(
        store.writer().admit_device_lease("repair", "epoch", NOW),
        Err(crate::store::sync::SyncError::Unavailable(_))
    ));
    drop(store);
    let store = Store::new(directory.path()).unwrap();
    store
        .writer()
        .admit_device_lease("repair", "epoch", NOW)
        .expect("startup must repair pruning's fence without any agent write");
    assert_eq!(projection(&store, "agent", id)["owner_id"], run.id);
    assert_eq!(
        store
            .writer_for_test()
            .query_row(
                "SELECT COUNT(*) FROM sync_dirty WHERE kind='device_agent_facts'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    drop(store);
    let store = Store::new(directory.path()).unwrap();
    store
        .writer()
        .admit_device_lease("repair", "epoch", NOW)
        .expect("a completed repair stays unfenced after restart");
}

#[test]
fn device_missing_facts_startup_repair_chunks_resume_after_publication_failure() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let run = run_record("facts-repair-chunks");
    store.save_run(&run).unwrap();
    for index in 0..130 {
        let id = format!("repair-{index:03}");
        store.writer_for_test().execute("INSERT INTO agents(id,owner_id,ordinal,record) SELECT ?1,owner_id,ordinal,json_set(record,'$.id',?1) FROM agents WHERE id=?2", rusqlite::params![id,run.agents[0].id]).unwrap();
        store
            .writer()
            .mark_sync_dirty("device_agent_facts", &id, NOW)
            .unwrap();
    }
    store.writer_for_test().execute_batch("CREATE TRIGGER stop_device_facts_repair BEFORE INSERT ON sync_journal WHEN NEW.entity_kind='agent' AND NEW.entity_key='repair-128' BEGIN SELECT RAISE(ABORT,'synthetic startup repair publication failure'); END;").unwrap();
    drop(store);
    assert!(
        Store::new(directory.path()).is_err(),
        "partial startup repair must not admit reads"
    );
    let conn = rusqlite::Connection::open(directory.path().join("build.db")).unwrap();
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM device_agent_facts WHERE agent_id LIKE 'repair-%'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        128,
        "only the first bounded transaction committed"
    );
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM sync_dirty WHERE kind='device_agent_facts'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        2,
        "publication failure must retain the remaining markers"
    );
    conn.execute_batch("DROP TRIGGER stop_device_facts_repair")
        .unwrap();
    drop(conn);
    let store = Store::new(directory.path()).unwrap();
    store
        .writer()
        .admit_device_lease("repair", "epoch", NOW)
        .unwrap();
    assert_eq!(
        projection(&store, "agent", "repair-129")["id"],
        "repair-129"
    );
}

#[test]
fn device_334_pin_republishes_later_ordinal_roles_and_owner_pin_atomically() {
    use crate::project_roster::ProjectRole;
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("pin-334");
    let mut later =
        AgentRoster::with_first("later-334", ModelChoice::default(), AT).agents()[0].clone();
    later.ordinal = 2;
    later.project_role = Some(ProjectRole::Worker);
    run.agents[0].project_role = Some(ProjectRole::Coordinator);
    run.pinned_agent_id = Some(run.agents[0].id.clone());
    run.agents.push(later);
    store.save_run(&run).unwrap();
    let before = journal_head(&store);
    run.agents[0].project_role = Some(ProjectRole::Worker);
    run.agents[1].project_role = Some(ProjectRole::Coordinator);
    run.pinned_agent_id = Some(run.agents[1].id.clone());
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "identity", &run.agents[0].id)["project_role"],
        "worker"
    );
    assert_eq!(
        projection(&store, "identity", &run.agents[1].id)["project_role"],
        "coordinator"
    );
    assert_eq!(
        projection(&store, "owner_session", &run.id)["pinned_agent_id"],
        run.agents[1].id
    );
    let changed: Vec<(String, String)> = store
        .writer_for_test()
        .prepare("SELECT entity_kind,entity_key FROM sync_journal WHERE seq>?1")
        .unwrap()
        .query_map([before], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    for entity in [
        ("identity", run.agents[0].id.as_str()),
        ("identity", run.agents[1].id.as_str()),
        ("owner_session", run.id.as_str()),
    ] {
        assert!(
            changed.contains(&(entity.0.into(), entity.1.into())),
            "missing publication: {changed:?}"
        );
    }
    store.writer_for_test().execute_batch("CREATE TRIGGER reject_334_pin BEFORE INSERT ON sync_journal WHEN NEW.entity_kind='owner_session' BEGIN SELECT RAISE(ABORT,'synthetic pin refusal'); END;").unwrap();
    run.pinned_agent_id = Some(run.agents[0].id.clone());
    run.agents[0].project_role = Some(ProjectRole::Coordinator);
    run.agents[1].project_role = Some(ProjectRole::Worker);
    assert!(store.save_run(&run).is_err());
    assert_eq!(
        projection(&store, "identity", &run.agents[1].id)["project_role"],
        "coordinator"
    );
    assert_eq!(
        projection(&store, "owner_session", &run.id)["pinned_agent_id"],
        run.agents[1].id
    );
}

#[test]
fn device_334_pin_keeps_missing_recorded_pin_and_null_roles_without_inference() {
    use crate::project_roster::ProjectRole;
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("missing-pin-334");
    run.pinned_agent_id = Some("recorded-but-absent".into());
    run.agents[0].project_role = Some(ProjectRole::Worker);
    store.save_run(&run).unwrap();
    assert_eq!(
        projection(&store, "owner_session", &run.id)["pinned_agent_id"],
        "recorded-but-absent"
    );
    assert_eq!(
        projection(&store, "identity", &run.agents[0].id)["project_role"],
        "worker"
    );
    run.agents[0].project_role = None;
    run.pinned_agent_id = None;
    store.save_run(&run).unwrap();
    let identity = projection(&store, "identity", &run.agents[0].id);
    assert!(identity.as_object().unwrap().contains_key("project_role"));
    assert!(identity["project_role"].is_null());
}

#[test]
fn device_334_pin_upgrade_reprojects_saved_roles_and_pins_without_agent_save() {
    use crate::project_roster::ProjectRole;
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("upgrade-pin-334");
    run.agents[0].project_role = Some(ProjectRole::Coordinator);
    run.pinned_agent_id = Some(run.agents[0].id.clone());
    store.save_run(&run).unwrap();
    {
        let conn = store.writer_for_test();
        conn.execute(
            "DELETE FROM meta WHERE key='device_owner_facts_334_position'",
            [],
        )
        .unwrap();
        conn.execute_batch("DROP TABLE IF EXISTS device_owner_pins;")
            .unwrap();
    }
    drop(store);
    let store = Store::new(directory.path()).unwrap();
    assert_eq!(
        projection(&store, "identity", &run.agents[0].id)["project_role"],
        "coordinator"
    );
    assert_eq!(
        projection(&store, "owner_session", &run.id)["pinned_agent_id"],
        run.agents[0].id
    );
}

// Exercise the existing 3.33 writer contract on the same database: it knows
// canonical agents and per-conversation projections, but has no new pin/pool
// coverage hooks. No installed bridge or alternate daemon is started.
fn save_with_333_device_hooks(path: &std::path::Path, run: &PersistedRun) {
    use rusqlite::OptionalExtension;
    let mut conn = rusqlite::Connection::open(path.join("build.db")).unwrap();
    super::device_producers::install(&conn).unwrap();
    let tx = conn.transaction().unwrap();
    let definition: String = tx
        .query_row(
            "SELECT value FROM meta WHERE key='sync_schema'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    if definition != "sync-journal-2" {
        tx.execute(
            "UPDATE meta SET value=?1 WHERE key='sync_incarnation'",
            [uuid::Uuid::new_v4().to_string()],
        )
        .unwrap();
        tx.execute("UPDATE sync_state SET baseline=head,floor=head", [])
            .unwrap();
    }
    tx.execute(
        "UPDATE meta SET value='sync-journal-2' WHERE key='sync_schema'",
        [],
    )
    .unwrap();
    let mut owner = run.clone();
    owner.agents.clear();
    tx.execute(
        "UPDATE implementations SET record=?2 WHERE id=?1",
        rusqlite::params![run.id, serde_json::to_string(&owner).unwrap()],
    )
    .unwrap();
    for agent in &run.agents {
        let mut skeleton = agent.clone();
        let items = std::mem::take(&mut skeleton.thread.items);
        tx.execute(
            "UPDATE agents SET record=?2 WHERE id=?1",
            rusqlite::params![agent.id, serde_json::to_string(&skeleton).unwrap()],
        )
        .unwrap();
        super::device_facts::seed_agent(&tx, &run.id, agent).unwrap();
        crate::store::task_summaries::identity_refresh(&tx, &agent.id).unwrap();
        for item in items {
            let sequence = item.sequence() as i64;
            let exists: Option<i64> = tx
                .query_row(
                    "SELECT sequence FROM thread_items WHERE agent_id=?1 AND sequence=?2",
                    rusqlite::params![agent.id, sequence],
                    |row| row.get(0),
                )
                .optional()
                .unwrap();
            if exists.is_some() {
                continue;
            }
            let raw = serde_json::to_string(&item).unwrap();
            tx.execute("INSERT INTO thread_items(agent_id,sequence,updated_sequence,attention,message,tool_call,activity,handoff,item) VALUES(?1,?2,?3,1,1,0,0,0,?4)",rusqlite::params![agent.id,sequence,item.latest_sequence() as i64,raw]).unwrap();
            // This unchanged index hook explicitly skips the new pool observer.
            super::device_thread::backfill_item(&tx, &agent.id, sequence, &(1, true, false, raw))
                .unwrap();
        }
        super::device_producers::touch_agent(&tx, &agent.id).unwrap();
    }
    let mut batch = super::PublicationBatch::default();
    super::device_producers::collect(&tx, &mut batch).unwrap();
    batch.publish(&tx, super::now_ms()).unwrap();
    tx.commit().unwrap();
}

#[test]
fn device_334_rollback_old_writer_invalidates_completed_pin_and_pool_coverage() {
    use crate::project_roster::ProjectRole;
    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids VALUES('/device-producers','rollback-project-334')",
            [],
        )
        .unwrap();
    let mut run = run_record("rollback-owner-334");
    let mut later = AgentRoster::with_first("rollback-later-334", ModelChoice::default(), AT)
        .agents()[0]
        .clone();
    later.owner_id = run.id.clone();
    later.ordinal = 2;
    later.project_role = Some(ProjectRole::Worker);
    run.agents[0].project_role = Some(ProjectRole::Coordinator);
    run.agents[0].thread.post_agent("before rollback", None, AT);
    run.pinned_agent_id = Some(run.agents[0].id.clone());
    run.agents.push(later);
    store.save_run(&run).unwrap();
    let original_pin = run.agents[0].id.clone();
    let original_time = projection(&store, "owner_session", &run.id)["last_activity_ms"].clone();
    drop(store);
    run.pinned_agent_id = Some(run.agents[1].id.clone());
    run.agents[0].project_role = Some(ProjectRole::Worker);
    run.agents[1].project_role = Some(ProjectRole::Coordinator);
    let at = "2026-01-02T00:00:00Z";
    run.agents[1]
        .thread
        .post_agent("written by old bridge", None, at);
    save_with_333_device_hooks(directory.path(), &run);
    {
        let conn = rusqlite::Connection::open(directory.path().join("build.db")).unwrap();
        let held_pin: String = conn
            .query_row(
                "SELECT pinned_agent_id FROM device_owner_pins WHERE owner_id=?1",
                [&run.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            held_pin, original_pin,
            "old writer must leave the new pin table stale"
        );
        let held_time: i64 = conn
            .query_row(
                "SELECT last_activity_ms FROM device_pooled_sessions WHERE kind='owner' AND key=?1",
                [&run.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(serde_json::json!(held_time), original_time);
        let done: String = conn
            .query_row(
                "SELECT value FROM meta WHERE key='device_owner_facts_334_position'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&done).unwrap()["done"],
            true
        );
        let done: String = conn
            .query_row(
                "SELECT value FROM meta WHERE key='device_sessions_334_position'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&done).unwrap()["phase"],
            6
        );
    }
    let current = Store::new(directory.path()).unwrap();
    assert_eq!(
        projection(&current, "owner_session", &run.id)["pinned_agent_id"],
        run.agents[1].id
    );
    let expected = crate::session_summary::message_millis(at).unwrap();
    for (kind, key) in [
        ("owner_session", run.id.as_str()),
        ("project_session", "rollback-project-334"),
    ] {
        let row = projection(&current, kind, key);
        assert_eq!(row["session_started_ms"], expected, "{kind}");
        assert_eq!(row["last_activity_ms"], expected, "{kind}");
    }
    let definition: String = current
        .writer_for_test()
        .query_row(
            "SELECT value FROM meta WHERE key='sync_schema'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(definition, "sync-journal-3");
    // A normal same-definition reopen must not clear or attempt to rebuild
    // already covered facts. These triggers turn an accidental rebuild red.
    current.writer_for_test().execute_batch("CREATE TRIGGER reject_normal_pin_rebuild BEFORE INSERT ON device_owner_pins BEGIN SELECT RAISE(ABORT,'unexpected normal pin rebuild'); END;
        CREATE TRIGGER reject_normal_pool_rebuild BEFORE INSERT ON device_pooled_sessions BEGIN SELECT RAISE(ABORT,'unexpected normal pool rebuild'); END;
        CREATE TRIGGER reject_normal_pin_clear BEFORE DELETE ON device_owner_pins BEGIN SELECT RAISE(ABORT,'unexpected normal pin clear'); END;
        CREATE TRIGGER reject_normal_pool_clear BEFORE DELETE ON device_pooled_sessions BEGIN SELECT RAISE(ABORT,'unexpected normal pool clear'); END;").unwrap();
    drop(current);
    let reopened = Store::new(directory.path()).unwrap();
    assert_eq!(
        projection(&reopened, "owner_session", &run.id)["last_activity_ms"],
        expected
    );
}

#[tokio::test]
async fn inbox_pins_publish_muted_rows_and_tombstones_to_both_clients() {
    use super::{Scope, Sequence, Stream};
    use serde_json::json;

    let directory = tempfile::tempdir().unwrap();
    let store = Store::new(directory.path()).unwrap();
    let mut run = run_record("muted-pins");
    run.agents[0].watched = false;
    store.save_run(&run).unwrap();
    let mut task = store
        .create_tracker_task(
            Task::drafted("/device-producers", "muted", Actor::User, AT),
            &[],
        )
        .unwrap();
    let scope = Scope::new(Stream::device(), json!({"kind":"device"}));
    let head = || Sequence::new(journal_head(&store)).unwrap();
    let mut after = head();
    let mut first = store.read_pool().acquire_sync().await;
    let mut second = store.read_pool().acquire_sync().await;
    for pinned in [true, false] {
        run.agents[0].inbox_pinned_at = pinned.then(|| AT.to_owned());
        store.save_run(&run).unwrap();
        task = store
            .save_task_inbox_pin(task, pinned)
            .unwrap()
            .current
            .task;
        let until = head();
        for client in [&mut first, &mut second] {
            client
                .read(|tx| {
                    let events = tx.sync_events(&scope, after, until, 10).unwrap();
                    assert_eq!(events.len(), 3);
                    for kind in ["agent", "inbox_conversation", "inbox_task"] {
                        let event = events.iter().find(|e| e.entity.kind == kind).unwrap();
                        let record = tx.sync_device_record(kind, &event.entity.key).unwrap();
                        assert_eq!(record["member"], pinned || kind == "agent");
                        if pinned {
                            assert!(record["row"]["inbox_pinned_at"].is_string());
                            assert_eq!(record["row"]["watched"], false);
                        } else {
                            assert!(record["row"].get("inbox_pinned_at").is_none());
                        }
                    }
                })
                .unwrap();
        }
        after = until;
    }
}
