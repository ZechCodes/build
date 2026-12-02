//! The schema-27 upgrade through the public Store open boundary.
use build_bridge::store::Store;
use build_bridge::tracker::{Actor, Task};
use rusqlite::Connection;

const NOW: &str = "2026-12-03T00:00:00Z";

#[test]
fn task_secret_receipts_schema_27_upgrade_is_atomic() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = store
        .create_tracker_task(
            Task::drafted("project:fixture", "A schema 27 task", Actor::User, NOW),
            &[],
        )
        .unwrap();
    store
        .writer_for_test()
        .execute_batch(
            "DROP TRIGGER task_secret_receipt_deleted_task;
         DROP TRIGGER task_secret_receipt_deleted_comment;
         DROP TABLE task_secret_receipts;
         UPDATE meta SET value='27' WHERE key='schema_version';
         CREATE TRIGGER refuse_schema_28 BEFORE UPDATE ON meta
         WHEN NEW.key='schema_version' AND NEW.value='28'
         BEGIN SELECT RAISE(ABORT, 'injected schema 28 failure'); END;",
        )
        .unwrap();
    drop(store);
    let error = Store::new(dir.path()).err().expect("migration must fail");
    assert!(error.to_string().contains("injected schema 28 failure"));
    let db = Connection::open(dir.path().join("build.db")).unwrap();
    let version: String = db
        .query_row(
            "SELECT value FROM meta WHERE key='schema_version'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, "27");
    assert!(db.prepare("SELECT * FROM task_secret_receipts").is_err());
    db.execute_batch("DROP TRIGGER refuse_schema_28").unwrap();
    drop(db);
    let store = Store::new(dir.path()).unwrap();
    let receipts: i64 = store
        .writer_for_test()
        .query_row("SELECT COUNT(*) FROM task_secret_receipts", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(receipts, 0);
    assert_eq!(store.load_tracker_task(&task.id).unwrap(), Some(task));
}
