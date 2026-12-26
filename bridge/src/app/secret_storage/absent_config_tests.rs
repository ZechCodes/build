//! A paired bridge that was never given a project has a store and no
//! `config.json`. An upgrade must start on it, and must still refuse when the
//! store holds secret state whose grants only the config can place (#653).
use super::*;
use crate::harness::HarnessContext;
use rusqlite::Connection;

const RELEASED_0_2_13: &str = include_str!("../../../tests/fixtures/store-0.2.13-no-projects.sql");
const SCHEMA_26_SECRETS: &str = include_str!("../../../tests/fixtures/secrets-schema-26.sql");

fn start(root: &Path) -> Result<AppState, String> {
    let context = HarnessContext::resolved(root.join("mcp.sock"), root.to_path_buf()).unwrap();
    AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context)
        .with_config(root.join("config.json"))
        .map_err(|error| error.to_string())?
        .with_task_store(root.join("tasks"))
}

fn seed(root: &Path, sql: &str) -> std::path::PathBuf {
    let tasks = root.join("tasks");
    std::fs::create_dir_all(&tasks).unwrap();
    let path = tasks.join("build.db");
    Connection::open(&path).unwrap().execute_batch(sql).unwrap();
    path
}

/// The released 0.2.13 store with the secret tables a dev build added at 24–26.
fn schema_26() -> String {
    format!(
        "{RELEASED_0_2_13}\n{SCHEMA_26_SECRETS}\nUPDATE meta SET value='26' WHERE key='schema_version';"
    )
}

fn meta(path: &Path, key: &str) -> String {
    Connection::open(path)
        .unwrap()
        .query_row("SELECT value FROM meta WHERE key=?1", [key], |r| r.get(0))
        .unwrap()
}

fn assert_refused_unchanged(root: &Path, path: &Path, case: &str) {
    let before = std::fs::read(path).unwrap();
    let error = start(root)
        .err()
        .unwrap_or_else(|| panic!("{case}: started"));
    assert!(error.contains("authoritative config"), "{case}: {error}");
    assert_eq!(std::fs::read(path).unwrap(), before, "{case}");
    assert!(!root.join("config.json").exists(), "{case}");
}

#[test]
fn store_without_secrets_upgrades_and_restarts_without_config() {
    for (case, sql) in [
        ("released 0.2.13", RELEASED_0_2_13.to_string()),
        ("schema 26 without secrets", schema_26()),
    ] {
        let root = tempfile::tempdir().unwrap();
        let path = seed(root.path(), &sql);
        let incarnation = meta(&path, "journal_incarnation");
        for pass in ["upgrade", "second start"] {
            let app = start(root.path()).unwrap_or_else(|e| panic!("{case}, {pass}: {e}"));
            let app = app
                .with_secret_vault(root.path(), "synthetic-device")
                .unwrap_or_else(|e| panic!("{case}, {pass}: {e}"));
            assert!(app.secret_service().is_some(), "{case}, {pass}");
            drop(app);
            assert_eq!(
                meta(&path, "schema_version"),
                crate::store::SCHEMA_VERSION.to_string(),
                "{case}, {pass}"
            );
            assert_eq!(meta(&path, "journal_incarnation"), incarnation, "{case}");
            assert!(!root.path().join("config.json").exists(), "{case}, {pass}");
        }
    }
}

/// Every secret table counts, so one added to an old store later cannot be
/// overlooked, and refusing never writes.
#[test]
fn any_secret_row_still_requires_the_missing_config() {
    let probe = Connection::open_in_memory().unwrap();
    probe.execute_batch(&schema_26()).unwrap();
    let tables: Vec<String> = probe
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'secret_*'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    for expected in ["secret_records", "secret_bindings", "secret_vault_state"] {
        assert!(tables.iter().any(|table| table == expected), "{expected}");
    }
    for table in tables {
        let columns: i64 = probe
            .query_row(
                "SELECT count(*) FROM pragma_table_info(?1)",
                [&table],
                |r| r.get(0),
            )
            .unwrap();
        let ones = vec!["1"; columns as usize].join(",");
        let root = tempfile::tempdir().unwrap();
        let path = seed(
            root.path(),
            &format!(
                "{}\nPRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON; INSERT INTO {table} VALUES({ones});",
                schema_26()
            ),
        );
        assert_refused_unchanged(root.path(), &path, &table);
    }
}

#[test]
fn unfinished_membership_write_still_requires_the_missing_config() {
    let root = tempfile::tempdir().unwrap();
    let path = seed(
        root.path(),
        &format!(
            "{RELEASED_0_2_13}\nCREATE TABLE sync_dirty(kind TEXT,key TEXT);INSERT INTO sync_dirty VALUES('secrets','membership');"
        ),
    );
    assert_refused_unchanged(root.path(), &path, "membership fence");
}

#[test]
fn unknown_store_version_still_requires_the_missing_config() {
    let root = tempfile::tempdir().unwrap();
    let path = seed(
        root.path(),
        &format!("{RELEASED_0_2_13}\nDELETE FROM meta WHERE key='schema_version';"),
    );
    assert_refused_unchanged(root.path(), &path, "no version");
}

/// A config that is there and cannot be used is not an absent one, whatever
/// the store holds.
#[test]
fn unusable_config_refuses_even_without_secrets() {
    for case in ["unreadable", "not JSON"] {
        let root = tempfile::tempdir().unwrap();
        let path = seed(root.path(), RELEASED_0_2_13);
        let config = root.path().join("config.json");
        if case == "unreadable" {
            // A directory gives a deterministic read failure, even under root.
            std::fs::create_dir(&config).unwrap();
        } else {
            std::fs::write(&config, "{\"projects\": [").unwrap();
        }
        let before = std::fs::read(&path).unwrap();
        assert!(start(root.path()).is_err(), "{case}");
        assert_eq!(std::fs::read(&path).unwrap(), before, "{case}");
    }
}

/// Only a caller that looked for the config may say it is absent.
#[test]
fn a_caller_that_never_looked_for_config_is_still_refused() {
    let root = tempfile::tempdir().unwrap();
    let path = seed(root.path(), RELEASED_0_2_13);
    let before = std::fs::read(&path).unwrap();
    let error = crate::store::Store::new(root.path().join("tasks"))
        .err()
        .expect("no config was offered");
    assert!(
        error.to_string().contains("authoritative config"),
        "{error}"
    );
    assert_eq!(std::fs::read(&path).unwrap(), before);
}
