//! What retention counts: the user's words and the agent's thread posts, and
//! nothing Build or another agent put in the conversation.
use super::*;
use crate::thread::{AgentIdentity, MessageOutcome, Thread, ThreadItem};
use serde_json::json;

const RECENT: &str = "2026-10-23T12:00:00Z";
const OLD: &str = "2026-09-25T12:00:00Z";
const NOW: &str = "2026-10-24T12:00:00Z";

fn sender() -> AgentIdentity {
    AgentIdentity::new("other")
}

/// Store a thread built by the production writers, every delivery settled.
fn save(store: &Store, thread: &Thread) {
    store
        .in_transaction(|tx| {
            for item in &thread.items {
                let mut raw = serde_json::to_value(item).unwrap();
                if raw["data"]["role"] == "user" {
                    raw["data"]["seen_at"] = json!(RECENT);
                }
                insert(tx, item.sequence(), item.counts_toward_page(), &raw)?;
            }
            Ok(())
        })
        .unwrap();
}

fn insert(
    tx: &rusqlite::Transaction<'_>,
    sequence: u64,
    message: bool,
    raw: &serde_json::Value,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO thread_items(agent_id,sequence,updated_sequence,message,activity,item) VALUES ('a',?1,?1,?2,?3,?4)",
        rusqlite::params![sequence as i64, message, !message, raw.to_string()],
    )?;
    Ok(())
}

fn floor(store: &Store) -> u64 {
    store
        .retention_report_conversation("a", RetentionPolicy::default(), NOW)
        .unwrap()
        .history_start_sequence
}

fn prune_all(store: &Store) -> usize {
    let mut deleted = 0;
    loop {
        let batch = store
            .prune_conversation_batch("a", RetentionPolicy::default(), NOW)
            .unwrap();
        assert!(batch.items_deleted <= BATCH_ROWS);
        deleted += batch.items_deleted;
        if !batch.has_more {
            return deleted;
        }
    }
}

fn mcp_post(thread: &mut Thread, body: &str, at: &str) -> String {
    let id = thread.post_agent_offering(body, Vec::new(), at, false);
    thread.wear_thread_post(crate::thread::NewPost::Said);
    id
}

/// One turn as a coordinator's conversation really holds it: the user, a pile
/// of notices, hand-offs both ways, tool activity, a synthesized failure, and
/// the agent's answer. Returns the sequence of the user's words.
fn busy_turn(thread: &mut Thread, notices: usize, at: &str) -> u64 {
    thread.post_user("please look at this", None, at);
    let asked = thread.last_sequence();
    for n in 0..notices {
        thread.post_user_from_build(format!("Task #{n} moved"), at);
        thread.push_event(
            crate::thread::ThreadEventKind::Committed,
            Some("ran a command".into()),
            None,
            None,
            at,
        );
    }
    thread.post_user_from_agent("handing this over", sender(), at);
    thread.post_agent_sent("over to you", sender(), at);
    thread.post_outcome(MessageOutcome::Failed, "The provider failed", None, at);
    mcp_post(thread, "here is what I found", at);
    asked
}

#[test]
fn hundreds_of_notices_never_push_out_the_users_and_agents_words() {
    let (dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    let asked: Vec<u64> = (0..10)
        .map(|_| busy_turn(&mut thread, 40, RECENT))
        .collect();
    save(&store, &thread);
    assert_eq!(asked.len(), 10);
    // Twenty turns are under the fifty-message minimum, so nothing goes.
    assert_eq!(prune_all(&store), 0);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(prune_all(&store), 0, "a restart changes nothing");
    assert_eq!(
        store.thread_item_count("a").unwrap() as usize,
        thread.items.len()
    );
}

#[test]
fn history_reaches_back_through_the_threshold_with_its_activity() {
    let (dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    let asked: Vec<u64> = (0..40).map(|_| busy_turn(&mut thread, 30, OLD)).collect();
    save(&store, &thread);
    // None are recent, so the newest fifty count: twenty-five turns of two.
    let expected = asked[15];
    assert_eq!(floor(&store), expected);
    let surviving = thread
        .items
        .iter()
        .filter(|item| item.sequence() >= expected)
        .count();
    assert_eq!(prune_all(&store), thread.items.len() - surviving);
    assert_eq!(store.thread_item_count("a").unwrap() as usize, surviving);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(prune_all(&store), 0, "pruning again is idempotent");
    assert_eq!(floor(&store), expected);
}

#[test]
fn only_chat_turns_count_toward_the_seven_day_window() {
    let (_dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    for _ in 0..40 {
        busy_turn(&mut thread, 1, OLD);
    }
    // Thirty recent turns are sixty messages, whatever the notices number.
    let asked: Vec<u64> = (0..30).map(|_| busy_turn(&mut thread, 5, RECENT)).collect();
    save(&store, &thread);
    assert_eq!(floor(&store), asked[0]);
    prune_all(&store);
    assert_eq!(floor(&store), asked[0]);
    let times: String = store
        .connection()
        .query_row(
            "SELECT pruned_message_times FROM conversation_retention WHERE agent_id = 'a'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(times, "[]", "a pruned old turn leaves no window evidence");
}

#[test]
fn pruned_notices_leave_no_window_evidence() {
    let (_dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    for _ in 0..20 {
        thread.post_user_from_build("Task moved", RECENT);
    }
    for _ in 0..60 {
        thread.post_user("words", None, OLD);
    }
    save(&store, &thread);
    // Twenty notices and the ten oldest messages.
    assert_eq!(prune_all(&store), 30);
    let times: String = store
        .connection()
        .query_row(
            "SELECT pruned_message_times FROM conversation_retention WHERE agent_id = 'a'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(times, "[]");
}

#[test]
fn a_conversation_without_chat_turns_is_left_alone() {
    let (_dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    for _ in 0..300 {
        thread.post_user_from_build("Task moved", OLD);
        thread.post_agent_sent("over to you", sender(), OLD);
    }
    save(&store, &thread);
    assert_eq!(floor(&store), 1);
    assert_eq!(prune_all(&store), 0);
}

fn counted(store: &Store) -> Vec<i64> {
    let conn = store.connection();
    let mut statement = conn
        .prepare(&format!(
            "SELECT sequence FROM thread_items WHERE agent_id = 'a' AND {CHAT_TURN_SQL} ORDER BY sequence"
        ))
        .unwrap();
    let rows = statement.query_map([], |row| row.get(0)).unwrap();
    rows.collect::<Result<_, _>>().unwrap()
}

#[test]
fn every_production_writer_is_classified_by_who_spoke() {
    let (_dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    let mut expected = Vec::new();
    thread.post_user("typed", None, RECENT);
    expected.push(thread.last_sequence() as i64);
    mcp_post(&mut thread, "progress", RECENT);
    expected.push(thread.last_sequence() as i64);
    // A Complete is posted first and marked with its outcome in place.
    let complete = mcp_post(&mut thread, "done", RECENT);
    expected.push(thread.last_sequence() as i64);
    assert!(thread.mark_agent_message_outcome(&complete, MessageOutcome::Completed, "done", None));

    thread.post_user_from_build("Task moved", RECENT);
    thread.post_user_from_agent("handed over", sender(), RECENT);
    thread.post_agent_sent("sent out", sender(), RECENT);
    thread.post_agent_task_action(
        "moved it",
        serde_json::from_value(json!({
            "action":"moved","task_id":"task-1","number":1,"title":"t"
        }))
        .unwrap(),
        RECENT,
    );
    thread.post_local_refusal("op-x", 1, "refused", false, RECENT);
    thread.post_outcome(MessageOutcome::Failed, "provider failed", None, RECENT);
    thread.post_agent_with_links(
        "Stage 1",
        None,
        vec![crate::thread::ThreadLink::TaskStage {
            task_id: "p".into(),
            stage_id: "s".into(),
            path: "p.md".into(),
        }],
        RECENT,
    );
    save(&store, &thread);
    assert!(thread
        .items
        .iter()
        .all(|item| matches!(item, ThreadItem::Message(_))));
    assert_eq!(counted(&store), expected);
    let resident: Vec<_> = thread
        .items
        .iter()
        .filter_map(|item| match item {
            ThreadItem::Message(message) if message.is_chat_turn() => Some(message.sequence as i64),
            _ => None,
        })
        .collect();
    assert_eq!(resident, expected, "resident and indexed chat turns agree");
}

#[test]
fn records_from_before_the_marker_count_only_when_their_origin_is_clear() {
    let (_dir, store) = fixture(0);
    let rows = [
        // Clear: the user's words, and an agent's plain or offering post.
        (json!({"role":"user"}), true),
        (json!({"role":"agent"}), true),
        (json!({"role":"agent","still_working":true}), true),
        (json!({"role":"agent","from_build":false,"links":[]}), true),
        // Ambiguous: a report Build may have written for the agent.
        (json!({"role":"agent","outcome":"failed"}), false),
        (json!({"role":"agent","done":true}), false),
        (json!({"role":"agent","source":"completion"}), false),
        (
            json!({"role":"agent","links":[{"kind":"task_stage"}]}),
            false,
        ),
        // Known to be somebody else's, or not known at all.
        (json!({"role":"user","from_build":true}), false),
        (json!({"role":"user","from_agent":{"agent_id":"x"}}), false),
        (json!({"role":"user","from_task":{"task_id":"x"}}), false),
        (
            json!({"role":"user","task_notice":{"action":"moved"}}),
            false,
        ),
        (json!({"role":"agent","sent_to":{"agent_id":"x"}}), false),
        (
            json!({"role":"agent","task_action":{"action":"moved"}}),
            false,
        ),
        (json!({"role":"agent","from_build":true}), false),
        (json!({"role":"assistant"}), false),
        (json!({}), false),
    ];
    store
        .in_transaction(|tx| {
            for (index, (data, _)) in rows.iter().enumerate() {
                insert(tx, index as u64 + 1, true, &json!({"type":"message","data":data}))?;
            }
            tx.execute("INSERT INTO thread_items(agent_id,sequence,updated_sequence,message,item) VALUES ('a',99,99,1,'not JSON')", [])?;
            Ok(())
        })
        .unwrap();
    let expected: Vec<i64> = rows
        .iter()
        .zip(1..)
        .filter_map(|((_, counts), sequence)| counts.then_some(sequence))
        .collect();
    assert_eq!(counted(&store), expected);
}

/// A store the broad rule already pruned: its floor and counters stand, its
/// timestamps can only keep more, and its old index is replaced once.
#[test]
fn an_upgrade_keeps_the_existing_floor_and_prunes_nothing_early() {
    let (dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    for _ in 0..20 {
        busy_turn(&mut thread, 10, RECENT);
    }
    thread.items.retain(|item| item.sequence() > 100);
    save(&store, &thread);
    store
        .in_transaction(|tx| {
            tx.execute_batch(
                "DROP INDEX thread_items_chat_turns; DROP INDEX thread_items_chat_turn_time;
                 DROP INDEX thread_items_unclear_post_time;
                 CREATE INDEX thread_items_message_time ON thread_items(agent_id, sequence) WHERE message = 1;
                 INSERT INTO conversation_retention(agent_id,thread_id,history_start_sequence,high_watermark)
                     VALUES ('a','t',101,9999);",
            )?;
            Ok(())
        })
        .unwrap();
    drop(store);

    let index_state = |store: &Store| -> (i64, Vec<String>) {
        let conn = store.connection();
        let version = conn
            .pragma_query_value(None, "schema_version", |row| row.get(0))
            .unwrap();
        let mut names = conn
            .prepare("SELECT name FROM sqlite_schema WHERE type='index' AND (name LIKE 'thread_items_chat%' OR name IN ('thread_items_message_time', 'thread_items_unclear_post_time')) ORDER BY name")
            .unwrap();
        let names = names
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        (version, names)
    };
    let store = Store::new(dir.path()).unwrap();
    let upgraded = index_state(&store);
    assert_eq!(
        upgraded.1,
        [
            "thread_items_chat_turn_time",
            "thread_items_chat_turns",
            "thread_items_unclear_post_time"
        ]
    );
    assert_eq!(prune_all(&store), 0);
    let boundary = store.thread_retention_boundary("a").unwrap().unwrap();
    assert_eq!(boundary.history_start_sequence, 101);
    assert_eq!(boundary.high_watermark, 9999);
    drop(store);
    assert_eq!(
        index_state(&Store::new(dir.path()).unwrap()),
        upgraded,
        "indexes must not rebuild every startup"
    );
}

#[test]
fn a_pending_delivery_older_than_the_threshold_still_holds_the_floor() {
    let (_dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    let asked: Vec<u64> = (0..60).map(|_| busy_turn(&mut thread, 3, OLD)).collect();
    save(&store, &thread);
    let notice = asked[5] + 1;
    store
        .in_transaction(|tx| {
            tx.execute(
                "UPDATE thread_items SET item = json_remove(item, '$.data.seen_at') WHERE sequence = ?1",
                [notice as i64],
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(floor(&store), notice);
}

#[test]
fn the_floor_seeks_its_index_and_never_scans_notices() {
    let (_dir, store) = fixture(1);
    let conn = store.connection();
    let mut statement = conn
        .prepare(&format!("EXPLAIN QUERY PLAN {}", newest_chat_turns_sql()))
        .unwrap();
    let details = statement
        .query_map(rusqlite::params!["a", 100], |row| row.get::<_, String>(3))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(
        details.iter().any(|detail| detail
            .contains("USING INDEX thread_items_chat_turns (agent_id=?")
            || detail.contains("USING COVERING INDEX thread_items_chat_turns (agent_id=?")),
        "{details:#?}"
    );
}

/// One settled message from the user with activity beside it.
fn turn_with_activity(thread: &mut Thread, at: &str) -> u64 {
    thread.post_user("words", None, at);
    let sequence = thread.last_sequence();
    thread.post_user_from_build("Task moved", at);
    activity(thread, at);
    sequence
}

fn activity(thread: &mut Thread, at: &str) {
    thread.push_event(
        crate::thread::ThreadEventKind::Committed,
        Some("ran a command".into()),
        None,
        None,
        at,
    );
}

/// Old turns, then a Complete from before the marker (with activity on both
/// sides), then `newer` turns. Returns the report and the newer turns.
fn unmarked_complete_then(newer: usize, reported_at: &str) -> (Store, TempDir, u64, Vec<u64>) {
    let (dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    for _ in 0..5 {
        turn_with_activity(&mut thread, OLD);
    }
    activity(&mut thread, reported_at);
    thread.post_outcome(MessageOutcome::Completed, "done", None, reported_at);
    let report = thread.last_sequence();
    activity(&mut thread, reported_at);
    let turns = (0..newer)
        .map(|_| turn_with_activity(&mut thread, RECENT))
        .collect();
    save(&store, &thread);
    (store, dir, report, turns)
}

/// It looks like a failure Build reported, so it is not counted, but the last
/// seven days must not lose it either.
#[test]
fn a_recent_report_of_unclear_origin_is_kept_without_being_counted() {
    let within = "2026-10-20T12:00:00Z";
    for newer in [51, 99] {
        let (store, _dir, report, turns) = unmarked_complete_then(newer, within);
        assert_eq!(floor(&store), report, "{newer} newer turns");
        let before = store.thread_item_count("a").unwrap();
        // Everything older goes; the report and the activity after it stay.
        assert_eq!(prune_all(&store) as u64, report - 1);
        assert_eq!(store.thread_item_count("a").unwrap(), before - (report - 1));
        assert_eq!(prune_all(&store), 0);
        assert_eq!(
            counted(&store).len(),
            turns.len(),
            "the report never counts"
        );
    }
}

#[test]
fn a_report_of_unclear_origin_yields_to_the_cap_and_the_window() {
    let within = "2026-10-20T12:00:00Z";
    // At the maximum the newest hundred turns decide, with their activity.
    for newer in [100, 130] {
        let (store, _dir, _, turns) = unmarked_complete_then(newer, within);
        assert_eq!(floor(&store), turns[newer - 100], "{newer} newer turns");
    }
    // Outside the window it holds nothing back.
    let (store, _dir, _, turns) = unmarked_complete_then(51, OLD);
    assert_eq!(floor(&store), turns[0]);
}

#[test]
fn a_marked_complete_is_counted_like_any_other_post() {
    let (_dir, store) = fixture(0);
    let mut thread = Thread::for_agent("a");
    for _ in 0..5 {
        turn_with_activity(&mut thread, OLD);
    }
    let complete = mcp_post(&mut thread, "done", OLD);
    // Marking it moves the updated sequence, not its place in the thread.
    let sequence = thread.last_sequence();
    assert!(thread.mark_agent_message_outcome(&complete, MessageOutcome::Completed, "done", None));
    for _ in 0..49 {
        turn_with_activity(&mut thread, OLD);
    }
    save(&store, &thread);
    assert_eq!(floor(&store), sequence);
}

/// `thread_post` is written only when true, so an agent row with no mark at all
/// reads as a post from before the field. That is safe while every other
/// producer leaves its own mark: an outcome, a link, a recipient, a task action
/// or `from_build`. A new caller must do the same before it is listed here.
#[test]
fn every_producer_of_an_agent_message_marks_who_wrote_it() {
    use crate::store::sync::producer_guard::callers_of;
    let callers = callers_of(&[
        "post_agent",
        "post_agent_progress",
        "post_agent_offering",
        "post_agent_with_links",
        "post_agent_with_links_working",
    ]);
    let expected = [
        // The MCP post itself, marked `thread_post`.
        "app/conversations/inputs.rs::apply_thread_action -> post_agent_offering",
        // Always linked to its stage.
        "app/runs/reporting.rs::append_plan_stage_announcements -> post_agent_with_links",
        // Wrappers without a mark of their own; their callers are listed here.
        "thread/conversation.rs::post_agent -> post_agent_with_links",
        "thread/conversation.rs::post_agent_offering -> post_agent_with_links_working",
        "thread/conversation.rs::post_agent_progress -> post_agent_with_links_working",
        "thread/conversation.rs::post_agent_with_links -> post_agent_with_links_working",
        // Each sets its mark before returning.
        "thread/conversation.rs::post_agent_sent -> post_agent_with_links_working",
        "thread/conversation.rs::post_agent_task_action -> post_agent_offering",
        "thread/conversation.rs::post_local_refusal -> post_agent_with_links_working",
        "thread/conversation.rs::post_outcome -> post_agent",
    ];
    assert_eq!(callers, expected.into_iter().map(String::from).collect());
}
