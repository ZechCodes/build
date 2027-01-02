//! Checkpoint the WAL from a dedicated connection without app or writer guards.

use super::{timing, StoreError};
use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags};
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::watch;

const PASSIVE_BYTES: u64 = 4 * 1024 * 1024;
const TRUNCATE_BYTES: u64 = 64 * 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(500);
const OVERSIZED_RETRY_INTERVAL: Duration = Duration::from_millis(50);
const WARNING_INTERVAL: Duration = Duration::from_secs(60);
const WARN_PINNED_AFTER: Duration = Duration::from_secs(30);
const WAL_FRAME_HEADER_BYTES: u64 = 24;

#[derive(Clone, Copy)]
enum Mode {
    Noop,
    Passive,
    Truncate,
}

impl Mode {
    fn query(self) -> (&'static str, &'static str) {
        match self {
            Self::Noop => ("PRAGMA main.wal_checkpoint(NOOP)", "wal_noop"),
            Self::Passive => ("PRAGMA main.wal_checkpoint(PASSIVE)", "wal_passive"),
            Self::Truncate => ("PRAGMA main.wal_checkpoint(TRUNCATE)", "wal_truncate"),
        }
    }
}

struct WalFrames {
    busy: bool,
    logged: i64,
    backfilled: i64,
}

impl WalFrames {
    #[track_caller]
    fn checkpoint(connection: &Connection, mode: Mode) -> rusqlite::Result<Self> {
        let (sql, phase) = mode.query();
        let started = Instant::now();
        let result = connection.query_row(sql, [], |row| {
            Ok(Self {
                busy: row.get::<_, i64>(0)? != 0,
                logged: row.get(1)?,
                backfilled: row.get(2)?,
            })
        });
        timing::Operation::named("wal_checkpoint").report(&[(phase, Some(started.elapsed()))]);
        result
    }

    fn pending(&self) -> u64 {
        self.logged.saturating_sub(self.backfilled).max(0) as u64
    }

    fn blocked(&self) -> bool {
        self.busy || self.pending() > 0
    }
}

fn wal_path(database: &Path) -> PathBuf {
    let mut path = database.as_os_str().to_owned();
    path.push("-wal");
    path.into()
}

/// Confirm commits that completed before this call without backfilling the WAL.
/// With the bundled default VFS, walFrames syncs a new WAL header (and Unix
/// directory entry) before appending at NORMAL, and powersafe overwrite
/// protects committed frames from later appends. If the WAL has been reused,
/// truncated or replaced, walRestartLog, walCheckpoint and sqlite3WalClose
/// require the previous generation to have been checkpointed and synced first.
#[track_caller]
pub(super) fn sync_committed(database: &Path) -> Result<(), &'static str> {
    let started = Instant::now();
    let result = File::options()
        .write(true)
        .open(wal_path(database))
        .map_err(|_| "wal_open")
        .and_then(|file| sync_data(&file).map_err(|_| "wal_sync"));
    timing::Operation::named("secrets.sweep.wal_sync")
        .report(&[("wal_sync", Some(started.elapsed()))]);
    result
}

fn sync_data(file: &File) -> io::Result<()> {
    #[cfg(test)]
    if let Some(sync) = NEXT_WAL_SYNC.with(std::cell::RefCell::take) {
        return sync(file);
    }
    file.sync_data()
}

#[cfg(test)]
type WalSyncProbe = Box<dyn FnOnce(&File) -> io::Result<()>>;

#[cfg(test)]
thread_local! {
    static NEXT_WAL_SYNC: std::cell::RefCell<Option<WalSyncProbe>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn on_next_wal_sync_for_test(sync: impl FnOnce(&File) -> io::Result<()> + 'static) {
    NEXT_WAL_SYNC.with(|next| assert!(next.replace(Some(Box::new(sync))).is_none()));
}

enum Checkpoint {
    Current,
    Pending {
        bytes: u64,
        reason: CheckpointPending,
    },
}

#[derive(Clone, Copy)]
enum CheckpointPending {
    BackfillStalled,
    BackfillAdvanced,
    ResetBlocked,
}

struct Checkpointer {
    database: PathBuf,
    wal: PathBuf,
    connection: Option<Connection>,
    frame_bytes: u64,
    passive_bytes: u64,
    truncate_bytes: u64,
    // Drop the checkpoint connection before releasing the writer. This
    // preserves SQLite's last-writer checkpoint when the daemon shuts down.
    _writer_lifetime: Arc<Mutex<Connection>>,
}

impl Checkpointer {
    fn new(database: PathBuf, writer_lifetime: Arc<Mutex<Connection>>) -> Self {
        Self {
            wal: wal_path(&database),
            database,
            connection: None,
            frame_bytes: 0,
            passive_bytes: PASSIVE_BYTES,
            truncate_bytes: TRUNCATE_BYTES,
            _writer_lifetime: writer_lifetime,
        }
    }

    fn open(&mut self) -> Result<(), StoreError> {
        // Never create a database during shutdown or after an external move.
        let connection =
            Connection::open_with_flags(&self.database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        connection.busy_timeout(Duration::ZERO)?;
        connection.pragma_update(None, "synchronous", "NORMAL")?;
        let page_bytes: u32 = connection.pragma_query_value(None, "page_size", |row| row.get(0))?;
        self.frame_bytes = u64::from(page_bytes) + WAL_FRAME_HEADER_BYTES;
        self.connection = Some(connection);
        Ok(())
    }

    fn checkpoint_due(&mut self, retrying: bool) -> Result<Checkpoint, StoreError> {
        let bytes = match std::fs::metadata(&self.wal) {
            Ok(metadata) => metadata.len(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Checkpoint::Current)
            }
            Err(error) => return Err(error.into()),
        };
        if bytes < self.passive_bytes && !retrying {
            return Ok(Checkpoint::Current);
        }
        if self.connection.is_none() {
            self.open()?;
        }
        let connection = self
            .connection
            .as_ref()
            .expect("opened checkpoint connection");
        let frames = WalFrames::checkpoint(connection, Mode::Noop)?;
        if frames.busy {
            return Ok(Checkpoint::Pending {
                bytes,
                reason: CheckpointPending::BackfillStalled,
            });
        }
        let oversized = bytes >= self.truncate_bytes;
        // PASSIVE retains the file allocation. Check logical frames to avoid
        // running another backfill just because its old bytes are still there.
        let pending_bytes = frames.pending() * self.frame_bytes;
        let should_backfill =
            pending_bytes >= self.passive_bytes || (retrying && pending_bytes > 0);
        if !oversized && !should_backfill {
            return Ok(Checkpoint::Current);
        }
        if pending_bytes > 0 {
            let backfill = WalFrames::checkpoint(connection, Mode::Passive)?;
            if backfill.blocked() {
                // Short snapshots can keep the newest frames pending while
                // the backfill frontier advances between polls.
                let reason = if backfill.backfilled > frames.backfilled {
                    CheckpointPending::BackfillAdvanced
                } else {
                    CheckpointPending::BackfillStalled
                };
                return Ok(Checkpoint::Pending { bytes, reason });
            }
        }
        // PASSIVE backfills without SQLite's write lock. TRUNCATE takes that
        // lock, so it runs after backfill and gives up on contention.
        if oversized && WalFrames::checkpoint(connection, Mode::Truncate)?.blocked() {
            return Ok(Checkpoint::Pending {
                bytes,
                reason: CheckpointPending::ResetBlocked,
            });
        }
        Ok(Checkpoint::Current)
    }
}

#[derive(Default)]
struct RetrySchedule {
    failures: u32,
    pinned_since: Option<Instant>,
    last_warning: Option<Instant>,
}

impl RetrySchedule {
    fn retrying(&self) -> bool {
        self.failures != 0 || self.pinned_since.is_some()
    }

    fn delay(&mut self, result: Result<Checkpoint, StoreError>, now: Instant) -> Duration {
        let warning_due = self
            .last_warning
            .is_none_or(|previous| now.duration_since(previous) >= WARNING_INTERVAL);
        match result {
            Ok(Checkpoint::Current) => {
                self.failures = 0;
                self.pinned_since = None;
                return POLL_INTERVAL;
            }
            Ok(Checkpoint::Pending { bytes, reason }) => {
                let since = *self.pinned_since.get_or_insert(now);
                let pinned = now.duration_since(since);
                if warning_due && (pinned >= WARN_PINNED_AFTER || bytes >= TRUNCATE_BYTES) {
                    let since = if pinned < Duration::from_secs(1) {
                        "just detected".to_owned()
                    } else {
                        format!("for {}s", pinned.as_secs())
                    };
                    crate::logline::say(format_args!(
                        "store WAL: checkpoint waiting ({since}), WAL is {bytes} bytes, will retry",
                    ));
                    self.last_warning = Some(now);
                }
                if matches!(
                    reason,
                    CheckpointPending::BackfillAdvanced | CheckpointPending::ResetBlocked
                ) {
                    self.failures = 0;
                    return if bytes >= TRUNCATE_BYTES {
                        OVERSIZED_RETRY_INTERVAL
                    } else {
                        POLL_INTERVAL
                    };
                }
            }
            Err(error) => {
                if warning_due {
                    crate::logline::say(format_args!(
                        "store WAL: checkpoint failed; will retry: {error}"
                    ));
                    self.last_warning = Some(now);
                }
            }
        }
        self.failures = self.failures.saturating_add(1);
        Duration::from_secs((1 << self.failures.saturating_sub(1).min(5)).min(30))
    }
}

pub(super) async fn run(
    database: PathBuf,
    writer_lifetime: Arc<Mutex<Connection>>,
    mut stopped: watch::Receiver<()>,
) {
    let open_worker = || Checkpointer::new(database.clone(), writer_lifetime.clone());
    let mut worker = open_worker();
    let mut retry = RetrySchedule::default();
    while matches!(stopped.has_changed(), Ok(false)) {
        let retrying = retry.retrying();
        let (returned, result) = match tokio::task::spawn_blocking(move || {
            let result = worker.checkpoint_due(retrying);
            if result.is_err() {
                worker.connection = None;
            }
            (worker, result)
        })
        .await
        {
            Ok(attempt) => attempt,
            Err(error) => (open_worker(), Err(io::Error::other(error).into())),
        };
        worker = returned;
        let delay = retry.delay(result, Instant::now());
        tokio::select! {
            _ = stopped.changed() => break,
            _ = tokio::time::sleep(delay) => {}
        }
    }
    let _ = tokio::task::spawn_blocking(move || drop((worker, writer_lifetime))).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Store, DB_FILE};

    fn fixture(path: &std::path::Path) -> (Store, Checkpointer) {
        let store = Store::new(path).unwrap();
        store
            .writer_for_test()
            .execute_batch(
                "CREATE TABLE payload (data BLOB);
                 PRAGMA main.wal_checkpoint(TRUNCATE);",
            )
            .unwrap();
        let mut checkpointer =
            Checkpointer::new(path.join(DB_FILE), store.writer.connection.clone());
        checkpointer.passive_bytes = 16 * 1024;
        checkpointer.truncate_bytes = 128 * 1024;
        (store, checkpointer)
    }

    #[test]
    fn checkpoint_timing_names_the_sqlite_mode() {
        let directory = tempfile::tempdir().unwrap();
        let (store, mut checkpointer) = fixture(directory.path());
        store
            .writer_for_test()
            .execute("INSERT INTO payload VALUES (zeroblob(262144))", [])
            .unwrap();
        let phases = crate::store::timing::capture_phases(|| {
            assert!(matches!(
                checkpointer.checkpoint_due(false).unwrap(),
                Checkpoint::Current
            ));
        });
        assert_eq!(phases, ["wal_noop", "wal_passive", "wal_truncate"]);
    }

    #[test]
    fn passive_backfills_but_truncate_yields_to_an_active_sqlite_writer() {
        let directory = tempfile::tempdir().unwrap();
        let (store, mut checkpointer) = fixture(directory.path());
        let mut writer = store.writer_for_test();
        writer
            .execute("INSERT INTO payload VALUES (zeroblob(262144))", [])
            .unwrap();
        let transaction = writer
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        transaction
            .execute("INSERT INTO payload VALUES (zeroblob(1024))", [])
            .unwrap();
        checkpointer.open().unwrap();
        let connection = checkpointer.connection.as_ref().unwrap();

        let passive = WalFrames::checkpoint(connection, Mode::Passive).unwrap();
        assert!(passive.backfilled > 0);
        assert!(!passive.blocked());
        assert!(
            WalFrames::checkpoint(connection, Mode::Truncate)
                .unwrap()
                .busy
        );

        transaction.commit().unwrap();
        assert!(!WalFrames::checkpoint(connection, Mode::Truncate)
            .unwrap()
            .blocked());
        assert_eq!(std::fs::metadata(&checkpointer.wal).unwrap().len(), 0);
    }

    #[test]
    fn routine_backfill_runs_while_the_store_writer_is_held() {
        let directory = tempfile::tempdir().unwrap();
        let (store, _) = fixture(directory.path());
        assert_worker_backfills(&store);
    }

    #[cfg(unix)]
    #[test]
    fn worker_backfills_the_wal_beside_a_symlink_target() {
        let real = tempfile::tempdir().unwrap();
        let alias = tempfile::tempdir().unwrap();
        let (store, _) = fixture(real.path());
        drop(store);
        std::os::unix::fs::symlink(real.path().join(DB_FILE), alias.path().join(DB_FILE)).unwrap();
        let store = Store::new(alias.path()).unwrap();
        assert_worker_backfills(&store);
    }

    fn assert_worker_backfills(store: &Store) {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let writer = store.writer_for_test();
        writer
            .execute(
                "INSERT INTO payload VALUES (zeroblob(?1))",
                [5 * 1024 * 1024],
            )
            .unwrap();
        assert!(
            WalFrames::checkpoint(&writer, Mode::Noop)
                .unwrap()
                .pending()
                > 0
        );

        let worker = {
            let _runtime = runtime.enter();
            store.spawn_storage_maintenance()
        };
        let deadline = Instant::now() + Duration::from_secs(8);
        let frames = loop {
            let frames = WalFrames::checkpoint(&writer, Mode::Noop).unwrap();
            if frames.pending() == 0 || Instant::now() >= deadline {
                break frames;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        drop(writer);
        runtime.block_on(worker.stop());
        assert!(frames.logged > 0, "routine work keeps the WAL allocation");
        assert_eq!(
            frames.pending(),
            0,
            "maintenance backfills while housekeeping waits on the writer"
        );
    }

    #[test]
    fn checkpoint_retries_at_the_next_poll_when_only_reset_is_blocked() {
        let directory = tempfile::tempdir().unwrap();
        let (store, mut checkpointer) = fixture(directory.path());
        let writer = store.writer_for_test();
        writer
            .execute("INSERT INTO payload VALUES (zeroblob(262144))", [])
            .unwrap();
        let open_reader = || {
            let reader = Connection::open_with_flags(
                directory.path().join(DB_FILE),
                OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .unwrap();
            reader.execute_batch("BEGIN").unwrap();
            assert_eq!(
                reader
                    .query_row("SELECT length(data) FROM payload", [], |row| row
                        .get::<_, i64>(0))
                    .unwrap(),
                262144
            );
            reader
        };
        let first_reader = open_reader();
        let second_reader = open_reader();
        let mut retry = RetrySchedule::default();
        let mut now = Instant::now();
        for reader in [first_reader, second_reader] {
            let attempt = checkpointer.checkpoint_due(retry.retrying());
            assert!(matches!(
                attempt,
                Ok(Checkpoint::Pending {
                    reason: CheckpointPending::ResetBlocked,
                    ..
                })
            ));
            assert_eq!(
                WalFrames::checkpoint(&writer, Mode::Noop)
                    .unwrap()
                    .pending(),
                0
            );
            assert!(
                std::fs::metadata(&checkpointer.wal).unwrap().len() >= checkpointer.truncate_bytes
            );
            let delay = retry.delay(attempt, now);
            assert_eq!(
                delay, POLL_INTERVAL,
                "a reset-only block should retry in the next reader gap"
            );
            now += delay;
            reader.execute_batch("ROLLBACK").unwrap();
        }
        assert!(matches!(
            checkpointer.checkpoint_due(true).unwrap(),
            Checkpoint::Current
        ));
        assert_eq!(std::fs::metadata(&checkpointer.wal).unwrap().len(), 0);
    }

    #[test]
    fn pinned_wal_accepts_writes_and_shrinks_after_the_reader_finishes() {
        let directory = tempfile::tempdir().unwrap();
        let (store, mut checkpointer) = fixture(directory.path());
        store
            .writer_for_test()
            .execute("INSERT INTO payload VALUES (zeroblob(1))", [])
            .unwrap();
        let reader =
            Connection::open_with_flags(&checkpointer.database, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        reader.execute_batch("BEGIN").unwrap();
        let length = |connection: &Connection| {
            connection
                .query_row("SELECT length(data) FROM payload", [], |row| {
                    row.get::<_, i64>(0)
                })
                .unwrap()
        };
        assert_eq!(length(&reader), 1);
        store
            .writer_for_test()
            .execute("UPDATE payload SET data=zeroblob(262144)", [])
            .unwrap();
        let Checkpoint::Pending {
            bytes,
            reason: CheckpointPending::BackfillAdvanced,
        } = checkpointer.checkpoint_due(false).unwrap()
        else {
            panic!("checkpoint can backfill up to the old snapshot");
        };
        assert!(bytes >= checkpointer.truncate_bytes);
        store
            .writer_for_test()
            .execute("UPDATE payload SET data=zeroblob(524288)", [])
            .unwrap();
        assert!(std::fs::metadata(&checkpointer.wal).unwrap().len() > bytes);
        assert_eq!(length(&reader), 1);
        assert_eq!(length(&store.writer_for_test()), 524288);
        assert!(matches!(
            checkpointer.checkpoint_due(true).unwrap(),
            Checkpoint::Pending {
                reason: CheckpointPending::BackfillStalled,
                ..
            }
        ));

        reader.execute_batch("ROLLBACK").unwrap();
        assert!(matches!(
            checkpointer.checkpoint_due(true).unwrap(),
            Checkpoint::Current
        ));
        assert_eq!(std::fs::metadata(&checkpointer.wal).unwrap().len(), 0);
        assert_eq!(length(&store.writer_for_test()), 524288);
    }

    #[test]
    fn reset_blocked_retries_faster_only_while_oversized() {
        assert_retry_delay_tracks_wal_size(CheckpointPending::ResetBlocked);
    }

    #[test]
    fn advancing_backfill_retries_faster_only_while_oversized() {
        assert_retry_delay_tracks_wal_size(CheckpointPending::BackfillAdvanced);
    }

    fn assert_retry_delay_tracks_wal_size(reason: CheckpointPending) {
        let mut retry = RetrySchedule::default();
        let mut now = Instant::now();
        for (bytes, expected) in [
            (TRUNCATE_BYTES - 1, Duration::from_millis(500)),
            (TRUNCATE_BYTES, Duration::from_millis(50)),
            (TRUNCATE_BYTES + 1, Duration::from_millis(50)),
            (TRUNCATE_BYTES - 1, Duration::from_millis(500)),
        ] {
            let delay = retry.delay(Ok(Checkpoint::Pending { bytes, reason }), now);
            assert_eq!(delay, expected, "WAL at {bytes} bytes");
            now += delay;
        }
        assert_eq!(
            retry.delay(Ok(Checkpoint::Current), now),
            Duration::from_millis(500)
        );
    }

    #[test]
    fn pinned_checkpoint_retries_and_warnings_are_bounded() {
        let mut retry = RetrySchedule::default();
        let start = Instant::now();
        let pinned = || {
            Ok(Checkpoint::Pending {
                bytes: TRUNCATE_BYTES,
                reason: CheckpointPending::BackfillStalled,
            })
        };
        for (index, seconds) in [1, 2, 4, 8, 16, 30, 30].into_iter().enumerate() {
            assert_eq!(
                retry.delay(pinned(), start + Duration::from_secs(index as u64)),
                Duration::from_secs(seconds),
            );
            assert_eq!(retry.pinned_since, Some(start));
            assert_eq!(retry.last_warning, Some(start));
        }
        let next_warning = start + WARNING_INTERVAL;
        retry.delay(pinned(), next_warning);
        assert_eq!(retry.last_warning, Some(next_warning));

        assert_eq!(
            retry.delay(Ok(Checkpoint::Current), next_warning),
            POLL_INTERVAL
        );
        assert!(retry.pinned_since.is_none());
        assert_eq!(retry.delay(pinned(), next_warning), Duration::from_secs(1));
    }
}
