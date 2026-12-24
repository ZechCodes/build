use super::*;
use crate::store::Store;
use crate::thread::user_message_cases::shared_conversation;
use std::time::Instant;
use tempfile::TempDir;

fn open(dir: &TempDir) -> Store {
    Store::new_with_secret_config(dir.path(), &serde_json::json!({})).expect("the store opens")
}

/// Every shared case stored in conversation `a`, and the sequences listed.
fn fixture() -> (TempDir, Store, Vec<u64>) {
    let dir = TempDir::new().unwrap();
    let store = open(&dir);
    let (thread, listed) = shared_conversation();
    store
        .in_transaction(|tx| {
            for item in &thread.items {
                insert(
                    tx,
                    "a",
                    item.sequence(),
                    &serde_json::to_string(item).unwrap(),
                );
            }
            Ok(())
        })
        .unwrap();
    (dir, store, listed)
}

fn insert(conn: &Connection, agent: &str, sequence: u64, item: &str) {
    conn.prepare_cached(
        "INSERT INTO thread_items(agent_id,sequence,updated_sequence,message,item)
         VALUES (?1,?2,?2,1,?3)",
    )
    .unwrap()
    .execute(rusqlite::params![agent, sequence as i64, item])
    .expect("the row is written");
}

fn page(store: &Store, after: u64, limit: usize) -> UserMessagePage {
    ReadTransaction::new(&store.connection())
        .user_messages_after("a", after, limit)
        .expect("the read runs")
}

fn sequences(page: &UserMessagePage) -> Vec<u64> {
    page.messages.iter().map(|mark| mark.sequence).collect()
}

fn drop_index(store: &Store) {
    store
        .connection()
        .execute_batch(&format!("DROP INDEX {INDEX};"))
        .unwrap();
}

fn schema_version(store: &Store) -> i64 {
    store
        .connection()
        .pragma_query_value(None, "schema_version", |row| row.get(0))
        .unwrap()
}

#[test]
fn stored_rows_follow_the_shared_cases_and_open_only_task_messages() {
    let (_dir, store, listed) = fixture();
    let decoded = crate::store::items_decoded();
    let page = page(&store, 0, 500);
    assert_eq!(sequences(&page), listed);
    assert!(!page.has_more);
    assert_eq!(page.messages[0].id, "message-1");
    assert_eq!(page.messages[0].created_at, "2026-10-23T12:00:00Z");
    let handed_over = shared_conversation()
        .0
        .items
        .iter()
        .filter(|item| {
            matches!(item, ThreadItem::Message(message)
            if message.from_task.is_some() && !message.from_build && message.from_agent.is_none())
        })
        .count();
    assert_eq!(crate::store::items_decoded() - decoded, handed_over);
}

#[test]
fn stored_pages_match_the_resident_ones_at_every_cursor() {
    let (_dir, store, _) = fixture();
    let (thread, _) = shared_conversation();
    for after in 0..=thread.items.len() as u64 {
        for limit in [1, 2, 7] {
            assert_eq!(
                page(&store, after, limit),
                thread.user_messages_after(after, limit),
                "after {after}, limit {limit}"
            );
        }
    }
}

#[test]
fn malformed_rows_break_neither_the_index_build_nor_later_writes() {
    let (dir, store, listed) = fixture();
    drop_index(&store);
    store
        .in_transaction(|tx| {
            insert(tx, "a", 900, "not JSON");
            insert(tx, "a", 901, "");
            insert(tx, "a", 902, "{\"type\":\"message\"}");
            insert(
                tx,
                "a",
                903,
                "{\"data\":{\"role\":\"user\",\"id\":7,\"created_at\":{}}}",
            );
            insert(
                tx,
                "a",
                904,
                "{\"data\":{\"role\":\"user\",\"from_task\":\"torn\"}}",
            );
            Ok(())
        })
        .unwrap();
    drop(store);

    let store = open(&dir);
    assert_eq!(sequences(&page(&store, 0, 500)), listed);
    store
        .in_transaction(|tx| {
            insert(tx, "a", 905, "still not JSON");
            // A good row torn later, and a torn row repaired.
            tx.execute("UPDATE thread_items SET item = 'torn' WHERE sequence = 1", [])?;
            tx.execute(
                "UPDATE thread_items SET item = ?1 WHERE sequence = 900",
                [r#"{"type":"message","data":{"id":"repaired","sequence":900,"role":"user","body":"","created_at":"2026-10-23T12:00:00Z"}}"#],
            )?;
            tx.execute("DELETE FROM thread_items WHERE sequence = 905", [])?;
            Ok(())
        })
        .expect("a malformed row does not stop later writes");
    let mut expected = listed[1..].to_vec();
    expected.push(900);
    assert_eq!(sequences(&page(&store, 0, 500)), expected);
}

/// Puts a store back to how an older schema left it.
type Downgrade = fn(&Store);

#[test]
fn every_old_schema_upgrades_to_the_index_once() {
    let stages: [(&str, Downgrade); 5] = [
        ("v1", Store::pretend_to_be_v1),
        ("v2", Store::pretend_to_be_v2),
        ("v3", Store::pretend_to_be_v3),
        ("v4", Store::pretend_to_be_v4),
        ("v6", Store::pretend_to_be_v6),
    ];
    for (version, stage) in stages {
        let (dir, store, listed) = fixture();
        drop_index(&store);
        stage(&store);
        drop(store);
        let store = open(&dir);
        assert_eq!(sequences(&page(&store, 0, 500)), listed, "{version}");
        let built = schema_version(&store);
        drop(store);
        assert_eq!(schema_version(&open(&dir)), built, "{version} rebuilt it");
    }
}

#[test]
fn an_index_with_another_definition_is_replaced() {
    let (dir, store, listed) = fixture();
    drop_index(&store);
    store
        .connection()
        .execute_batch(&format!(
            "CREATE INDEX {INDEX} ON thread_items(agent_id) WHERE message = 1;"
        ))
        .unwrap();
    drop(store);
    assert_eq!(sequences(&page(&open(&dir), 0, 500)), listed);
}

#[test]
fn the_read_seeks_its_index_by_conversation_and_sequence() {
    let (_dir, store, _) = fixture();
    let conn = store.connection();
    let plan = conn
        .prepare(&format!("EXPLAIN QUERY PLAN {}", page_sql()))
        .unwrap()
        .query_map(rusqlite::params!["a", 0, 10], |row| row.get::<_, String>(3))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(plan.len(), 1, "no sort or second scan: {plan:?}");
    assert!(
        plan[0].contains(&format!("{INDEX} (agent_id=? AND sequence>?)")),
        "{plan:?}"
    );
}

/// Run with `--ignored --nocapture`, in release. The database is generated.
#[test]
#[ignore = "timing"]
fn index_build_and_read_times_on_a_large_store() {
    const CONVERSATIONS: u64 = 60;
    const ROWS: u64 = 2_000;
    let dir = TempDir::new().unwrap();
    let store = open(&dir);
    store
        .in_transaction(|tx| {
            for conversation in 0..CONVERSATIONS {
                // One conversation is ten times the others.
                let (agent, rows) = match conversation {
                    0 => ("a".to_string(), ROWS * 10),
                    other => (format!("agent-{other}"), ROWS),
                };
                for sequence in 1..=rows {
                    insert(tx, &agent, sequence, &generated_item(sequence));
                }
            }
            Ok(())
        })
        .unwrap();
    drop_index(&store);
    let count = |sql: &str| -> i64 {
        store
            .connection()
            .query_row(sql, [], |row| row.get(0))
            .unwrap()
    };
    let rows = count("SELECT COUNT(*) FROM thread_items");
    let bytes = count("SELECT SUM(length(item)) FROM thread_items");
    drop(store);

    let started = Instant::now();
    let store = open(&dir);
    let first = started.elapsed();
    drop(store);
    let started = Instant::now();
    let store = open(&dir);
    let second = started.elapsed();
    drop_index(&store);
    let started = Instant::now();
    ensure_index(&store.connection()).unwrap();
    let build = started.elapsed();
    let started = Instant::now();
    let mut found = 0;
    let mut after = 0;
    let mut pages = 0;
    loop {
        let page = page(&store, after, crate::thread::USER_MESSAGE_PAGE);
        found += page.messages.len();
        pages += 1;
        after = page.through_sequence.unwrap_or(after);
        if !page.has_more {
            break;
        }
    }
    eprintln!(
        "{rows} rows, {} MiB of items: open building {first:?}, open built {second:?}, \
         build alone {build:?}; {found} marks in {pages} pages {:?}",
        bytes / 1_048_576,
        started.elapsed()
    );
    assert!(found > 0);
}

/// One row in ten is the user's; half the others are large agent messages.
fn generated_item(sequence: u64) -> String {
    let (role, size) = match sequence % 10 {
        0 => ("user", 400),
        n if n % 2 == 0 => ("agent", 24_000),
        _ => ("agent", 1_500),
    };
    serde_json::json!({"type":"message","data":{
        "id": format!("message-{sequence}"), "sequence": sequence, "role": role,
        "body": "word ".repeat(size / 5), "created_at": "2026-10-23T12:00:00Z",
    }})
    .to_string()
}
