//! Rift 0.0.13 puts the same root ID in its database and in the source's
//! marker. Mirroring that one row leaves each project's checkout and trash
//! records in the original database, including for older Build bridges.

use crate::isolation::WorktreeError;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

const RIFT_TABLE: &str = "CREATE TABLE rift (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES rift(id) ON DELETE CASCADE,
    path TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
)";
const RIFT_INDEX: &str = "CREATE INDEX rift_parent_id_idx ON rift(parent_id)";
const TRASH_TABLE: &str = "CREATE TABLE trash (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    removed_at INTEGER NOT NULL
)";
const SELECT_SOURCE: &str =
    "SELECT created_at FROM rift WHERE id = ?1 AND path = ?2 AND parent_id IS NULL";
const BUSY_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) fn project_database(root: &Path) -> PathBuf {
    root.join(".rift").join("registry.sqlite")
}

#[derive(Clone, Debug)]
pub(super) struct BuildRegistries(PathBuf);

impl BuildRegistries {
    pub(super) fn for_project(project_root: &Path) -> Option<Self> {
        let root = project_root.parent()?;
        is_project_directory(project_root.file_name()?).then(|| Self(root.to_owned()))
    }

    /// Read-only check used before publishing a new project.
    pub(in crate::isolation) fn preflight(root: &Path, source: &Path) -> Result<(), WorktreeError> {
        let registries = Self(root.to_owned());
        registries.check_source(source, None)
    }

    pub(super) fn check_source(
        &self,
        source: &Path,
        database: Option<&Path>,
    ) -> Result<(), WorktreeError> {
        let source = crate::worktree::canonical_planned_path(source);
        let _lock = self.existing_lock(&source)?;
        self.source_to_share(&source, database).map(|_| ())
    }

    /// Return a proven root to copy only when the receiving registry needs it.
    /// Rift handles an unmarked source, its own entries and its private formats.
    pub(super) fn source_to_share(
        &self,
        source: &Path,
        database: Option<&Path>,
    ) -> Result<Option<(SourceMarker, i64)>, WorktreeError> {
        if fs::symlink_metadata(source.join(".rift"))
            .is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
        {
            return Ok(None);
        }
        let local = database.and_then(|path| known_checkpointed_registry(path).ok());
        if database.is_some() && local.is_none() {
            return Ok(None);
        }
        let Some(marker) = read_marker_for_sharing(source, local.as_ref())? else {
            return Ok(None);
        };
        if local.as_ref().is_some_and(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM rift WHERE id = ?1 AND path = ?2)",
                marker.params(),
                |row| row.get::<_, bool>(0),
            )
            .unwrap_or(true)
        }) {
            return Ok(None);
        }
        self.prove(&marker)
            .map(|created_at| Some((marker, created_at)))
    }

    fn existing_lock(&self, subject: &Path) -> Result<Option<File>, WorktreeError> {
        if !real_directory(&self.catalog_dir())? {
            return Ok(None);
        }
        let path = self.lock_path(subject);
        if !regular_file(&path)? {
            return Ok(None);
        }
        let file = open_marker(&path)?;
        file.lock_shared()?;
        Ok(Some(file))
    }

    pub(super) fn lock(&self, subject: &Path) -> Result<File, WorktreeError> {
        self.exclusive_lock(&self.lock_path(subject))
    }

    pub(super) fn lock_checkout(&self, source: &Path) -> Result<File, WorktreeError> {
        let path = self.lock_path(source).with_extension("checkout-lock");
        self.exclusive_lock(&path)
    }

    fn exclusive_lock(&self, path: &Path) -> Result<File, WorktreeError> {
        fs::create_dir_all(&self.0)?;
        make_private_directory(&self.catalog_dir())?;
        regular_file(path)?;
        let file = open_lock_file(path)?;
        file.lock()?;
        Ok(file)
    }

    fn lock_path(&self, subject: &Path) -> PathBuf {
        // Rift can swap the source directory itself for a subvolume on init.
        // Its canonical path, rather than its current inode, names the lock.
        let name = format!(
            "{:x}.lock",
            Sha256::digest(subject.as_os_str().as_encoded_bytes())
        );
        self.catalog_dir().join(name)
    }

    pub(super) fn check_project_path(&self, database: &Path) -> Result<bool, WorktreeError> {
        let admin = database.parent().expect("Rift registry directory");
        let project = admin.parent().expect("Build project checkouts directory");
        if !real_directory(project)? || !real_directory(admin)? {
            return Ok(false);
        }
        for suffix in ["-journal", "-wal", "-shm"] {
            let mut sidecar = database.as_os_str().to_owned();
            sidecar.push(suffix);
            regular_file(Path::new(&sidecar))?;
        }
        regular_file(database).map_err(Into::into)
    }

    fn catalog_dir(&self) -> PathBuf {
        self.0.join(".rift-sources")
    }

    fn catalog_database(&self) -> PathBuf {
        self.catalog_dir().join("sources.sqlite")
    }

    fn recorded_source(&self, marker: &SourceMarker) -> Result<Option<i64>, WorktreeError> {
        if !real_directory(&self.catalog_dir())? || !regular_file(&self.catalog_database())? {
            return Ok(None);
        }
        let db = connect(&self.catalog_database(), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        // A bridge may stop after creating the file, before its first DDL.
        let initialized = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name = 'source' AND type = 'table')",
            [],
            |row| row.get::<_, bool>(0),
        ).map_err(database_error)?;
        if !initialized {
            return Ok(None);
        }
        db.query_row(
            "SELECT created_at FROM source WHERE id = ?1 AND path = ?2",
            marker.params(),
            |row| row.get(0),
        )
        .optional()
        .map_err(database_error)
    }

    pub(super) fn prove(&self, marker: &SourceMarker) -> Result<i64, WorktreeError> {
        match self.recorded_source(marker) {
            Ok(Some(created_at)) => return Ok(created_at),
            Ok(None) => {}
            Err(error) => eprintln!(
                "Reading the Rift source catalogue failed. Checking project registries: {error}"
            ),
        }
        let entries = match fs::read_dir(&self.0) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(marker.unowned()),
            Err(error) => return Err(error.into()),
        };
        for item in entries {
            let entry = item?;
            if !is_project_directory(&entry.file_name()) || !entry.file_type()?.is_dir() {
                continue;
            }
            let path = project_database(&entry.path());
            if self.check_project_path(&path).unwrap_or(false) {
                // Other projects may have databases from a different version.
                // Only a readable, supported registry can prove this marker.
                if let Ok(Some(created_at)) = read_checkpointed_source(&path, marker) {
                    return Ok(created_at);
                }
            }
        }
        Err(marker.unowned())
    }

    pub(super) fn remember(
        &self,
        database: &Path,
        marker: &SourceMarker,
    ) -> Result<(), WorktreeError> {
        let db = connect(database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        let created_at = read_source(&db, marker)?.ok_or_else(|| marker.unowned())?;
        let db = connect(
            &self.catalog_database(),
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS source (
                id TEXT NOT NULL,
                path TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (id, path)
            )",
        )
        .map_err(database_error)?;
        db.execute(
            "INSERT OR IGNORE INTO source (id, path, created_at) VALUES (?1, ?2, ?3)",
            params![marker.id, marker.path, created_at],
        )
        .map_err(database_error)?;
        Ok(())
    }
}

#[derive(Debug)]
pub(super) struct SourceMarker {
    id: String,
    path: String,
}

impl SourceMarker {
    pub(super) fn read(path: &Path) -> Result<Option<Self>, WorktreeError> {
        let marker = path.join(".rift");
        match fs::symlink_metadata(&marker) {
            Ok(meta) if meta.is_file() => (),
            Ok(_) => return Err(unowned(path)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let mut bytes = Vec::new();
        open_marker(&marker)?.take(28).read_to_end(&mut bytes)?;
        let id = bytes.strip_suffix(b"\n").unwrap_or(&bytes);
        if !valid_id(id) {
            return Err(unowned(path));
        }
        let canonical = fs::canonicalize(path)?;
        let path = canonical.to_str().ok_or_else(|| unowned(path))?.to_owned();
        Ok(Some(Self {
            id: String::from_utf8(id.to_vec()).expect("validated Rift ID"),
            path,
        }))
    }

    fn params(&self) -> [&str; 2] {
        [&self.id, &self.path]
    }

    fn unowned(&self) -> WorktreeError {
        unowned(Path::new(&self.path))
    }
}

fn valid_id(id: &[u8]) -> bool {
    id.len() == 26
        && matches!(id[0], b'0'..=b'7')
        && id
            .iter()
            .all(|c| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(c))
}

fn unowned(path: &Path) -> WorktreeError {
    WorktreeError::RiftSourceConflict(format!(
        "Build can’t verify the Rift marker in {}. Restore the registry that registered this folder to use Rift, or choose Git worktree for this project.",
        path.display()
    ))
}

fn is_project_directory(name: &std::ffi::OsStr) -> bool {
    name.to_str()
        .and_then(|name| name.strip_prefix("proj-"))
        .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
}

fn real_directory(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "Rift directory {} is not a regular directory",
                path.display()
            ),
        )),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn regular_file(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("Rift file {} is not a regular file", path.display()),
        )),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn make_private_directory(path: &Path) -> io::Result<()> {
    match fs::create_dir(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if real_directory(path)? {
                return Ok(());
            }
            Err(error)
        }
        Err(error) => Err(error),
    }
}

fn open_marker(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    no_follow(&mut options);
    options.open(path)
}

fn open_lock_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(false);
    no_follow(&mut options);
    options.open(path)
}

fn no_follow(options: &mut OpenOptions) {
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(options, libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(not(unix))]
    let _ = options;
}

fn connect(path: &Path, flags: OpenFlags) -> Result<Connection, WorktreeError> {
    let db = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)
        .map_err(database_error)?;
    db.busy_timeout(BUSY_TIMEOUT).map_err(database_error)?;
    db.pragma_update(None, "trusted_schema", false)
        .map_err(database_error)?;
    Ok(db)
}

fn database_error(error: rusqlite::Error) -> WorktreeError {
    WorktreeError::Refused(format!(
        "Build could not read or update its Rift registry ({error})."
    ))
}

fn normalized_sql(sql: &str) -> String {
    sql.chars().filter(|c| !c.is_ascii_whitespace()).collect()
}

fn validate_schema(db: &Connection) -> Result<(), WorktreeError> {
    let mut statement = db
        .prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name")
        .map_err(database_error)?;
    let schema = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(database_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(database_error)?;
    if !schema
        .iter()
        .map(|sql| normalized_sql(sql))
        .eq([RIFT_TABLE, RIFT_INDEX, TRASH_TABLE].map(normalized_sql))
    {
        return Err(WorktreeError::RiftSourceConflict(
            "This Rift registry uses a format Build does not recognize. Choose Git worktree for this project or use Build’s supported Rift version.".into(),
        ));
    }
    Ok(())
}

// Rift leaves its private database in WAL mode. A normal read-only SQLite
// connection can create WAL and shared-memory files, changing another
// project's deletion inventory. Inspect the checkpoint without creating
// sidecars. A subsequent source-lock holder can retry if it was mid-write.
fn known_checkpointed_registry(path: &Path) -> Result<Connection, WorktreeError> {
    let path = fs::canonicalize(path)?;
    let mut uri = reqwest::Url::from_file_path(path).map_err(|_| {
        WorktreeError::Refused("Build could not open its Rift registry path.".into())
    })?;
    uri.set_query(Some("immutable=1"));
    let db = connect(
        Path::new(uri.as_str()),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )?;
    validate_schema(&db)?;
    Ok(db)
}

fn read_checkpointed_source(
    path: &Path,
    marker: &SourceMarker,
) -> Result<Option<i64>, WorktreeError> {
    let db = known_checkpointed_registry(path)?;
    find_root_source(&db, marker)
}

fn read_marker_for_sharing(
    source: &Path,
    local: Option<&Connection>,
) -> Result<Option<SourceMarker>, WorktreeError> {
    match SourceMarker::read(source) {
        // A provider may use its own marker encoding even when it shares
        // Rift's table layout. Let it validate a source already on file here.
        Err(_)
            if local.is_some_and(|db| {
                db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM rift WHERE path = ?1)",
                    [source.to_str()],
                    |row| row.get::<_, bool>(0),
                )
                .unwrap_or(true)
            }) =>
        {
            Ok(None)
        }
        result => result,
    }
}

fn read_source(db: &Connection, marker: &SourceMarker) -> Result<Option<i64>, WorktreeError> {
    validate_schema(db)?;
    find_root_source(db, marker)
}

fn find_root_source(db: &Connection, marker: &SourceMarker) -> Result<Option<i64>, WorktreeError> {
    db.query_row(SELECT_SOURCE, marker.params(), |row| row.get(0))
        .optional()
        .map_err(database_error)
}

pub(super) fn accept_source(
    path: &Path,
    marker: &SourceMarker,
    created_at: i64,
) -> Result<(), WorktreeError> {
    let mut db = connect(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let transaction = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database_error)?;
    validate_schema(&transaction)?;
    let matches = transaction
        .query_row(SELECT_SOURCE, marker.params(), |_| Ok(()))
        .optional()
        .map_err(database_error)?
        .is_some();
    if !matches {
        transaction
            .execute(
                "INSERT INTO rift (id, parent_id, path, created_at) VALUES (?1, NULL, ?2, ?3)",
                params![marker.id, marker.path, created_at],
            )
            .map_err(|error| match error.sqlite_error_code() {
                Some(rusqlite::ErrorCode::ConstraintViolation) => WorktreeError::RiftSourceConflict(
                    format!("This project’s Rift registry already has a different entry for {} or its marker ID. Choose Git worktree for this project.", marker.path)
                ),
                _ => database_error(error),
            })?;
    }
    transaction.commit().map_err(database_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "01MASHH8EVVDPS7916JCPBZS4G";

    fn fixture() -> (tempfile::TempDir, SourceMarker, PathBuf, BuildRegistries) {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join(".rift"), format!("{ID}\n")).unwrap();
        let marker = SourceMarker::read(&source).unwrap().unwrap();
        let root = dir.path().join("checkouts");
        let db = project_database(&root.join("proj-1"));
        fs::create_dir_all(db.parent().unwrap()).unwrap();
        (dir, marker, db, BuildRegistries(root))
    }

    fn make_schema(path: &Path) -> Connection {
        let db = Connection::open(path).unwrap();
        db.execute_batch(&format!("{RIFT_TABLE}; {RIFT_INDEX}; {TRASH_TABLE};"))
            .unwrap();
        db
    }

    #[test]
    fn suspension_reattaches_a_rift_checkout_after_its_old_row_was_collected() {
        let (root, source, path, _) = fixture();
        let db = make_schema(&path);
        let project_root = path.parent().unwrap().parent().unwrap();
        let checkout = root.path().join("checkout");
        fs::create_dir(&checkout).unwrap();
        let checkout_id = "01MASHH8WAX6F34V909161ZVWB";
        fs::write(checkout.join(".rift"), format!("{checkout_id}\n")).unwrap();
        let child = SourceMarker::read(&checkout).unwrap().unwrap();
        db.execute(
            "INSERT INTO rift VALUES (?1, NULL, ?2, 1), (?3, ?1, ?4, 2)",
            params![source.id, source.path, child.id, child.path],
        )
        .unwrap();

        let saved =
            SuspendedCheckout::capture(project_root, Path::new(&source.path), &checkout).unwrap();
        db.execute("DELETE FROM rift WHERE id = ?1", [&child.id])
            .unwrap();
        saved.check(Path::new(&source.path), &checkout).unwrap();
        saved.restore(Path::new(&source.path), &checkout).unwrap();
        assert_eq!(checkout_time(&db, &child, &source.id).unwrap(), Some(2));
        saved.restore(Path::new(&source.path), &checkout).unwrap();
    }

    #[test]
    fn colliding_id_is_refused_without_overwriting_the_checkout() {
        let (_dir, marker, path, _registries) = fixture();
        let db = make_schema(&path);
        let original = "01MASHH8WAX6F34V909161ZVWB";
        db.execute(
            "INSERT INTO rift VALUES (?1, NULL, '/root', 1), (?2, ?1, '/checkout', 1)",
            params![original, ID],
        )
        .unwrap();
        assert!(matches!(
            accept_source(&path, &marker, 2),
            Err(WorktreeError::RiftSourceConflict(message)) if message.contains("different entry")
        ));
        let row: (String, String) = db
            .query_row(
                "SELECT parent_id, path FROM rift WHERE id = ?1",
                [ID],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(row, (original.into(), "/checkout".into()));
    }

    #[test]
    fn unfamiliar_registry_schema_is_refused_without_writing() {
        let (_dir, marker, path, _registries) = fixture();
        let db = make_schema(&path);
        db.execute_batch("ALTER TABLE rift ADD COLUMN future TEXT;")
            .unwrap();
        drop(db);
        let before = fs::read(&path).unwrap();
        assert!(matches!(
            accept_source(&path, &marker, 2),
            Err(WorktreeError::RiftSourceConflict(message)) if message.contains("format")
        ));
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn an_unreadable_catalog_falls_back_to_the_legacy_registry() {
        let (_dir, marker, path, registries) = fixture();
        drop(make_schema(&path));
        accept_source(&path, &marker, 2).unwrap();
        let _lock = registries.lock(Path::new(&marker.path)).unwrap();
        let invalid = b"interrupted catalogue";
        fs::write(registries.catalog_database(), invalid).unwrap();
        assert_eq!(registries.prove(&marker).unwrap(), 2);
        assert_eq!(fs::read(registries.catalog_database()).unwrap(), invalid);
    }

    #[test]
    fn unfamiliar_registry_can_initialize_a_new_source() {
        materialize_with_an_unfamiliar_registry(false);
    }

    #[test]
    fn unfamiliar_registry_can_use_its_own_marked_source() {
        materialize_with_an_unfamiliar_registry(true);
    }

    fn materialize_with_an_unfamiliar_registry(marked: bool) {
        use crate::isolation::RiftBackend;
        let (dir, marker, path, _) = fixture();
        let source = Path::new(&marker.path);
        if marked {
            fs::write(source.join(".rift"), b"rift-next marker").unwrap();
        } else {
            fs::remove_file(source.join(".rift")).unwrap();
        }
        fs::write(source.join("contents"), b"preserved").unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE workspace_vnext (source TEXT PRIMARY KEY)")
            .unwrap();
        if marked {
            db.execute("INSERT INTO workspace_vnext VALUES (?1)", [&marker.path])
                .unwrap();
        }
        drop(db);
        let before = fs::read(&path).unwrap();

        let executable = dir.path().join("rift-next");
        crate::isolation::test_fixture::write_executable(
            &executable,
            r#"#!/bin/sh
set -eu
[ "$1" = --database ]
[ -f "$2" ]
case "$3" in
    init) printf '%s' 'rift-next marker' > "$4/.rift" ;;
    create)
        destination="$6/$8"
        cp -a -- "$4" "$destination"
        printf '%s\n' "$destination" ;;
    *) exit 1 ;;
esac
"#,
        );
        let outputs = dir.path().join("outputs");
        fs::create_dir(&outputs).unwrap();
        let backend = RiftBackend::with_project_registry_root(
            &outputs,
            path.parent().unwrap().parent().unwrap(),
        )
        .running(executable.as_os_str());
        // This is also checked before Build uses Rift to cut a Git branch.
        drop(backend.lock_git_checkout(source).unwrap());
        let checkout = outputs.join("checkout");
        backend.materialize_directory(source, &checkout).unwrap();
        assert_eq!(fs::read(checkout.join("contents")).unwrap(), b"preserved");
        assert_eq!(fs::read(&path).unwrap(), before);
    }

    #[test]
    fn a_gone_legacy_registry_leaves_no_ownership_proof() {
        let (_dir, marker, path, registries) = fixture();
        drop(make_schema(&path));
        accept_source(&path, &marker, 2).unwrap();
        assert_eq!(registries.prove(&marker).unwrap(), 2);
        fs::remove_file(&path).unwrap();
        let source = Path::new(&marker.path);
        let before = fs::read(source.join(".rift")).unwrap();
        let error = BuildRegistries::preflight(&registries.0, source).unwrap_err();
        assert!(error.to_string().contains("Restore the registry"));
        assert_eq!(fs::read(source.join(".rift")).unwrap(), before);
        assert!(!registries.catalog_dir().exists());
    }

    #[test]
    fn an_interrupted_catalog_bootstrap_can_still_prove_a_legacy_marker() {
        let (_dir, marker, path, registries) = fixture();
        drop(make_schema(&path));
        accept_source(&path, &marker, 2).unwrap();
        let _lock = registries.lock(Path::new(&marker.path)).unwrap();
        drop(Connection::open(registries.catalog_database()).unwrap());
        assert_eq!(registries.prove(&marker).unwrap(), 2);
        registries.remember(&path, &marker).unwrap();
        assert_eq!(registries.recorded_source(&marker).unwrap(), Some(2));
    }

    #[test]
    fn proof_survives_deletion_of_the_registry_that_registered_the_source() {
        let (_dir, marker, path, registries) = fixture();
        drop(make_schema(&path));
        accept_source(&path, &marker, 2).unwrap();
        let _lock = registries.lock(Path::new(&marker.path)).unwrap();
        registries.remember(&path, &marker).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(registries.prove(&marker).unwrap(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_to_an_unmanaged_registry_does_not_prove_ownership() {
        let (dir, marker, path, registries) = fixture();
        let outside = dir.path().join("outside.sqlite");
        drop(make_schema(&outside));
        accept_source(&outside, &marker, 2).unwrap();
        std::os::unix::fs::symlink(&outside, path).unwrap();
        assert!(matches!(
            registries.prove(&marker),
            Err(WorktreeError::RiftSourceConflict(_))
        ));
    }
}

#[cfg(test)]
mod real_rift_tests {
    use super::*;
    use crate::isolation::{IsolationBackend, RiftBackend};

    fn executable() -> PathBuf {
        let path = PathBuf::from(std::env::var_os("BUILD_TEST_RIFT").unwrap());
        assert!(path.is_absolute());
        path
    }

    fn run(executable: &Path, database: &Path, args: &[&std::ffi::OsStr]) {
        let output = crate::core_dump::command(executable)
            .current_dir(database.parent().unwrap())
            .arg("--database")
            .arg(database)
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
    }

    fn write_source(source: &Path) {
        fs::create_dir(source).unwrap();
        fs::write(source.join("input"), b"keep me").unwrap();
    }

    #[test]
    #[ignore = "requires BUILD_TEST_RIFT pointing at the pinned Rift binary and a reflink TMPDIR"]
    fn real_rift_parallel_projects_register_a_source_once() {
        let dir = tempfile::tempdir().unwrap();
        let executable = executable();
        let source = dir.path().join("source");
        write_source(&source);
        let start = std::sync::Barrier::new(2);
        let (first, second) = std::thread::scope(|scope| {
            let create = |project: &str| {
                let checkout_root = dir.path().join(project).join("workspaces");
                fs::create_dir_all(&checkout_root).unwrap();
                let backend = RiftBackend::with_project_registry_root(
                    &checkout_root,
                    dir.path().join(project),
                )
                .running(executable.as_os_str());
                let checkout = checkout_root.join("copy");
                start.wait();
                backend.materialize_directory(&source, &checkout).unwrap();
                backend.prune(&source).unwrap();
                checkout
            };
            let first = scope.spawn(move || create("proj-1"));
            let second = scope.spawn(move || create("proj-2"));
            (first.join().unwrap(), second.join().unwrap())
        });
        for checkout in [first, second] {
            assert_eq!(fs::read(checkout.join("input")).unwrap(), b"keep me");
        }
    }

    #[test]
    #[ignore = "requires BUILD_TEST_RIFT pointing at the pinned Rift binary and a reflink TMPDIR"]
    fn real_rift_can_resume_after_the_root_row_committed_before_init() {
        use std::ffi::OsStr;

        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        write_source(&source);
        let executable = executable();
        let first = project_database(&dir.path().join("proj-1"));
        let second = dir.path().join("proj-2");
        let database = project_database(&second);
        for path in [&first, &database] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
        }
        run(
            &executable,
            &first,
            &[OsStr::new("init"), source.as_os_str(), OsStr::new("--here")],
        );
        run(&executable, &database, &[OsStr::new("gc")]);

        let registries = BuildRegistries::for_project(&second).unwrap();
        let canonical = fs::canonicalize(&source).unwrap();
        let saved_marker = fs::read(source.join(".rift")).unwrap();
        {
            let _lock = registries.lock(&canonical).unwrap();
            let marker = SourceMarker::read(&source).unwrap().unwrap();
            let created_at = registries.prove(&marker).unwrap();
            accept_source(&database, &marker, created_at).unwrap();
            // Leave only the committed copy of the row, as if the bridge
            // stopped here. No destination or previous Build proof exists.
        }

        let outputs = second.join("workspaces");
        fs::create_dir(&outputs).unwrap();
        let backend = RiftBackend::with_project_registry_root(&outputs, &second)
            .running(executable.as_os_str());
        let checkout = outputs.join("resumed");
        backend.materialize_directory(&source, &checkout).unwrap();
        assert_eq!(fs::read(checkout.join("input")).unwrap(), b"keep me");
        assert_eq!(fs::read(source.join(".rift")).unwrap(), saved_marker);
    }
}

/// The one proven Rift registration of a private checkout. A Rift GC may
/// remove it while this checkout is suspended. Reattach it only after Build
/// restores the matching marker at the original path.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct SuspendedCheckout {
    project_root: PathBuf,
    id: String,
    parent: String,
    created_at: i64,
}

impl SuspendedCheckout {
    pub(crate) fn capture(
        root: &Path,
        source: &Path,
        checkout: &Path,
    ) -> Result<Self, WorktreeError> {
        let project_root = fs::canonicalize(root)?;
        let database = project_database(&project_root);
        let catalog =
            BuildRegistries::for_project(&project_root).ok_or_else(|| unowned(checkout))?;
        if !catalog.check_project_path(&database)? {
            return Err(unowned(checkout));
        }
        let parent = SourceMarker::read(source)?.ok_or_else(|| unowned(source))?;
        let child = SourceMarker::read(checkout)?.ok_or_else(|| unowned(checkout))?;
        let db = known_checkpointed_registry(&database)?;
        if find_root_source(&db, &parent)?.is_none() {
            return Err(unowned(source));
        }
        let created_at =
            checkout_time(&db, &child, &parent.id)?.ok_or_else(|| unowned(checkout))?;
        let children: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM rift WHERE parent_id = ?1)",
                [&child.id],
                |row| row.get(0),
            )
            .map_err(database_error)?;
        if children {
            return Err(WorktreeError::Refused("This Rift checkout has dependent snapshots. Move or safely remove them before suspending.".into()));
        }
        Ok(Self {
            project_root,
            id: child.id,
            parent: parent.id,
            created_at,
        })
    }

    pub(crate) fn check(&self, source: &Path, checkout: &Path) -> Result<(), WorktreeError> {
        let (database, parent) = self.database(source)?;
        let db = known_checkpointed_registry(&database)?;
        self.can_restore(&db, &parent, &self.marker(checkout)?)
    }

    pub(crate) fn restore(&self, source: &Path, checkout: &Path) -> Result<(), WorktreeError> {
        let (database, parent) = self.database(source)?;
        let catalog =
            BuildRegistries::for_project(&self.project_root).ok_or_else(|| unowned(checkout))?;
        let _lock = catalog.lock_checkout(source)?;
        let marker = SourceMarker::read(checkout)?.ok_or_else(|| unowned(checkout))?;
        if marker.id != self.id {
            return Err(unowned(checkout));
        }
        let mut db = connect(&database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        let write = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(database_error)?;
        validate_schema(&write)?;
        self.can_restore(&write, &parent, &marker)?;
        if checkout_time(&write, &marker, &self.parent)?.is_none() {
            write
                .execute(
                    "INSERT INTO rift (id, parent_id, path, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![marker.id, self.parent, marker.path, self.created_at],
                )
                .map_err(database_error)?;
        }
        write.commit().map_err(database_error)
    }

    fn marker(&self, checkout: &Path) -> Result<SourceMarker, WorktreeError> {
        let path = checkout
            .to_str()
            .ok_or_else(|| unowned(checkout))?
            .to_owned();
        Ok(SourceMarker {
            id: self.id.clone(),
            path,
        })
    }

    fn database(&self, source: &Path) -> Result<(PathBuf, SourceMarker), WorktreeError> {
        if self.project_root.canonicalize()? != self.project_root {
            return Err(unowned(source));
        }
        let parent = SourceMarker::read(source)?.ok_or_else(|| unowned(source))?;
        let database = project_database(&self.project_root);
        let catalog =
            BuildRegistries::for_project(&self.project_root).ok_or_else(|| unowned(source))?;
        if parent.id != self.parent || !catalog.check_project_path(&database)? {
            return Err(unowned(source));
        }
        Ok((database, parent))
    }

    fn can_restore(
        &self,
        db: &Connection,
        parent: &SourceMarker,
        child: &SourceMarker,
    ) -> Result<(), WorktreeError> {
        if find_root_source(db, parent)?.is_none() {
            return Err(parent.unowned());
        }
        if checkout_time(db, child, &self.parent)? == Some(self.created_at) {
            return Ok(());
        }
        let conflict: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM rift WHERE id = ?1 OR path = ?2)",
                child.params(),
                |row| row.get(0),
            )
            .map_err(database_error)?;
        if conflict {
            return Err(child.unowned());
        }
        Ok(())
    }
}

fn checkout_time(
    db: &Connection,
    child: &SourceMarker,
    parent: &str,
) -> Result<Option<i64>, WorktreeError> {
    db.query_row(
        "SELECT created_at FROM rift WHERE id = ?1 AND path = ?2 AND parent_id = ?3",
        params![child.id, child.path, parent],
        |row| row.get(0),
    )
    .optional()
    .map_err(database_error)
}
