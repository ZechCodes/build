use crate::store::Store;
use std::fs;

#[test]
fn vault_floor_database_backup_preserves_metadata_without_copying_any_vault_file() {
    let fixture = tempfile::tempdir().unwrap();
    let state = fixture.path().join("synthetic-device-state");
    let store = Store::new(state.join("tasks")).unwrap();
    let secret_id = "sec_00000000-0000-4000-8000-000000000001";
    // A database-only reference can survive even when its device-local value
    // is unavailable after restore. Neither the key nor blob belongs in SQL.
    store
        .writer_for_test()
        .execute(
            "INSERT INTO meta(key,value) VALUES ('synthetic_secret_reference',?1)",
            [secret_id],
        )
        .unwrap();
    let vault = state.join("secrets");
    fs::create_dir(&vault).unwrap();
    let files = [
        ("vault.key", "synthetic vault key fixture only"),
        (
            "format-floor",
            "synthetic durable format floor fixture only",
        ),
        (secret_id, "synthetic original ciphertext only"),
        (
            "sec_00000000-0000-4000-8000-000000000002",
            "synthetic first physical version only",
        ),
        (
            "sec_00000000-0000-4000-8000-000000000003",
            "synthetic second physical version only",
        ),
    ];
    for (name, bytes) in files {
        fs::write(vault.join(name), bytes).unwrap();
    }

    let export = fixture.path().join("synthetic-export");
    let database = export.join("build.db");
    store.backup_to(&database).unwrap();

    let copied = rusqlite::Connection::open(&database).unwrap();
    let reference: String = copied
        .query_row(
            "SELECT value FROM meta WHERE key='synthetic_secret_reference'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(reference, secret_id);
    let exported_files: Vec<_> = fs::read_dir(&export)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(exported_files, ["build.db"]);
    let database_bytes = fs::read(database).unwrap();
    for (name, bytes) in files {
        assert!(!database_bytes
            .windows(bytes.len())
            .any(|window| window == bytes.as_bytes()));
        assert_eq!(fs::read(vault.join(name)).unwrap(), bytes.as_bytes());
    }
}
