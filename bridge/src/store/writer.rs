//! The sole writable SQLite connection. Legacy Store calls and journal work
//! share this boundary; journal callers must enter it outside app/domain locks.
use super::secrets::{change::SecretChange, TaskSecretRecord};
use super::timing::{measure, Operation, TransactionTimings};
use super::StoreError;
use crate::secrets::clock::{ClockState, SecretReadClock};
use parking_lot::{Mutex as WriterMutex, MutexGuard as WriterGuard};
use rusqlite::{Connection, Transaction, TransactionBehavior};
use std::ops::{Deref, DerefMut};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type SecretChangeObserver = Arc<dyn Fn(&[SecretChange]) + Send + Sync>;
type TaskSecretObserver = Arc<dyn Fn(&str, &str, i64) + Send + Sync>;
type TaskSecretCleanup = Arc<dyn Fn(&TaskSecretRecord) + Send + Sync>;

#[derive(Default)]
pub(super) struct MutationRuntime {
    pub(super) wakeup: Arc<tokio::sync::Notify>,
    /// All handles on this connection measure uptime from the same observation.
    pub(super) retention_clock: std::sync::OnceLock<(std::time::Instant, u64)>,
}

#[derive(Clone)]
pub struct StoreWriter {
    pub(super) connection: Arc<WriterMutex<Connection>>,
    pub(super) checkpoint_database: Arc<PathBuf>,
    pub(super) read_pool: Option<super::ReadPool>,
    pub(super) mutations: Arc<MutationRuntime>,
    pub(super) custody_wakeup: Arc<tokio::sync::Notify>,
    /// Counts committed transactions that touched a task, so work screened
    /// on a reader can tell, without SQL, whether tasks changed since.
    pub(super) task_commits: Arc<std::sync::atomic::AtomicU64>,
    pub(super) alerts: Arc<super::alerts::CommitSignals>,
    pub(crate) secret_read_retries: Arc<super::secrets::SecretReadRetries>,
    pub(super) secret_clock: Arc<SecretReadClock>,
    secret_change_observer: Arc<Mutex<Option<SecretChangeObserver>>>,
    task_secret_observer: Arc<Mutex<Option<TaskSecretObserver>>>,
    task_secret_cleanup: Arc<Mutex<Option<TaskSecretCleanup>>>,
    #[cfg(test)]
    pub(super) fail_next_write: Arc<std::sync::atomic::AtomicBool>,
}

pub(super) struct WriterConnection<'a> {
    guard: Option<WriterGuard<'a, Connection>>,
    operation: Operation,
    waited: Duration,
    acquired: Instant,
    full: FullTransactionTimings,
}

#[derive(Default)]
struct FullTransactionTimings {
    begin: Option<Duration>,
    work: Option<Duration>,
    commit: Option<Duration>,
}

impl Deref for WriterConnection<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        self.guard.as_deref().expect("writer is held until drop")
    }
}

impl DerefMut for WriterConnection<'_> {
    fn deref_mut(&mut self) -> &mut Connection {
        self.guard
            .as_deref_mut()
            .expect("writer is held until drop")
    }
}

impl Drop for WriterConnection<'_> {
    fn drop(&mut self) {
        let held = self.acquired.elapsed();
        drop(self.guard.take());
        self.operation.report(&[
            ("writer_mutex", Some(self.waited)),
            ("writer_hold", Some(held)),
            ("sqlite_begin", self.full.begin),
            ("sqlite_statement_work", self.full.work),
            ("sqlite_commit", self.full.commit),
        ]);
    }
}

impl StoreWriter {
    pub(super) fn new(connection: Connection, checkpoint_database: PathBuf) -> Self {
        Self {
            connection: Arc::new(WriterMutex::new(connection)),
            checkpoint_database: Arc::new(checkpoint_database),
            read_pool: None,
            mutations: Arc::default(),
            custody_wakeup: Arc::new(tokio::sync::Notify::new()),
            task_commits: Arc::default(),
            alerts: Arc::default(),
            secret_read_retries: Arc::new(super::secrets::SecretReadRetries::default()),
            secret_clock: Arc::new(SecretReadClock::default()),
            secret_change_observer: Arc::new(Mutex::new(None)),
            task_secret_observer: Arc::new(Mutex::new(None)),
            task_secret_cleanup: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            fail_next_write: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    /// Some callers share a writer for lifecycle operations and preflights.
    /// Preflights use a fresh snapshot on the same reader pool as the Store.
    pub(super) fn with_read<T>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> T,
    ) -> Result<T, StoreError> {
        self.read_pool
            .as_ref()
            .expect("startup initializes the read pool before serving reads")
            .acquire_for_sync_read()?
            .read_sqlite(work)
    }

    #[track_caller]
    pub(super) fn connection(&self) -> WriterConnection<'_> {
        let operation = Operation::current();
        let started = Instant::now();
        let guard = self.lock_connection();
        let acquired = Instant::now();
        WriterConnection {
            guard: Some(guard),
            operation,
            waited: acquired.duration_since(started),
            acquired,
            full: FullTransactionTimings::default(),
        }
    }

    pub(super) fn lock_connection(&self) -> WriterGuard<'_, Connection> {
        self.connection.lock()
    }

    pub(crate) fn register_secret_clock(&self, clock: &Arc<Mutex<ClockState>>) {
        self.secret_clock.register(clock);
    }

    pub(crate) fn set_secret_change_observer(&self, observer: SecretChangeObserver) {
        *self
            .secret_change_observer
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(observer);
    }

    /// Enqueue captured facts only after releasing the successful transaction.
    pub(crate) fn publish_secret_changes(&self, changes: &[SecretChange]) {
        if changes.is_empty() {
            return;
        }
        let observer = self
            .secret_change_observer
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        if let Some(observer) = observer {
            observer(changes);
        }
    }

    pub(crate) fn set_task_secret_observer(&self, observer: TaskSecretObserver) {
        *self
            .task_secret_observer
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(observer);
    }

    pub(crate) fn set_task_secret_cleanup(&self, cleanup: TaskSecretCleanup) {
        *self
            .task_secret_cleanup
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(cleanup);
    }

    pub(crate) fn notify_task_secret_record(&self, task: &TaskSecretRecord) {
        let observer = self
            .task_secret_observer
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if let (Some(observer), crate::secrets::GrantScope::Project { project_id }) =
            (observer, &task.record.context.grant)
        {
            observer(project_id, &task.record.context.id, task.record.revision);
        }
    }

    // Only after the writer and all enclosing publication transactions commit.
    pub(super) fn finish_task_secret_retirements(&self, retired: &[TaskSecretRecord]) {
        let cleanup = self
            .task_secret_cleanup
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        for task in retired {
            self.notify_task_secret_record(task);
            if let Some(cleanup) = &cleanup {
                cleanup(task);
            }
        }
    }

    #[track_caller]
    pub(super) fn transaction<T>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        self.transaction_with_publications(|tx, _| work(tx))
    }

    /// A poll can defer work when the sole connection is occupied. Once
    /// admitted, it uses the same transaction and publication path as other writes.
    #[track_caller]
    pub(super) fn try_transaction<T>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, StoreError>,
    ) -> Result<Option<T>, StoreError> {
        let Some(connection) = self.connection_when_admitted(Duration::ZERO) else {
            return Ok(None);
        };
        self.transaction_on_admitted(connection, work, |_| Ok(()), |_| {})
            .map(Some)
    }

    #[track_caller]
    pub(super) fn connection_when_admitted(&self, wait: Duration) -> Option<WriterConnection<'_>> {
        let started = Instant::now();
        let guard = if wait.is_zero() {
            self.connection.try_lock()
        } else {
            self.connection.try_lock_for(wait)
        }?;
        let acquired = Instant::now();
        Some(WriterConnection {
            guard: Some(guard),
            operation: Operation::current(),
            waited: acquired.duration_since(started),
            acquired,
            full: FullTransactionTimings::default(),
        })
    }

    #[track_caller]
    pub(super) fn transaction_on_admitted<T>(
        &self,
        mut connection: WriterConnection<'_>,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, StoreError>,
        verify: impl FnOnce(&T) -> Result<(), StoreError>,
        committed: impl FnOnce(&T),
    ) -> Result<T, StoreError> {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("sql.write");
        let mut timings = TransactionTimings::new();
        #[cfg(test)]
        self.check_injected_write_failure()?;
        let result = self.transaction_with_connection(
            &mut connection,
            &mut timings,
            |tx, _| work(tx),
            |_, result| verify(result),
            |_| {},
        )?;
        committed(&result);
        Ok(result)
    }

    #[track_caller]
    pub(super) fn transaction_with_publications<T>(
        &self,
        work: impl FnOnce(&Transaction<'_>, &mut super::sync::PublicationBatch) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        self.transaction_with_durability(false, work, |_, _| Ok(()), |_| {}, |_| {})
    }

    #[track_caller]
    pub(super) fn transaction_then<T>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, StoreError>,
        committed: impl FnOnce(&T),
    ) -> Result<T, StoreError> {
        self.transaction_with_durability(false, |tx, _| work(tx), |_, _| Ok(()), |_| {}, committed)
    }

    #[track_caller]
    pub(super) fn durable_transaction<T>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        self.durable_transaction_with_barrier(work, |_, _| Ok(()))
    }

    #[track_caller]
    pub(crate) fn durable_transaction_with_barrier<T, E>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, E>,
        before_commit: impl FnOnce(&Transaction<'_>, &T) -> Result<(), E>,
    ) -> Result<T, E>
    where
        E: From<StoreError> + From<rusqlite::Error>,
    {
        self.durable_transaction_with_recovery(work, before_commit, |_| {})
    }

    #[track_caller]
    pub(crate) fn durable_transaction_with_recovery<T, E>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, E>,
        before_commit: impl FnOnce(&Transaction<'_>, &T) -> Result<(), E>,
        after_failure: impl FnOnce(&Connection),
    ) -> Result<T, E>
    where
        E: From<StoreError> + From<rusqlite::Error>,
    {
        self.transaction_with_durability(
            true,
            |tx, _| work(tx),
            before_commit,
            after_failure,
            |_| {},
        )
    }

    #[track_caller]
    fn transaction_with_durability<T, E>(
        &self,
        full: bool,
        work: impl FnOnce(&Transaction<'_>, &mut super::sync::PublicationBatch) -> Result<T, E>,
        before_commit: impl FnOnce(&Transaction<'_>, &T) -> Result<(), E>,
        after_failure: impl FnOnce(&Connection),
        committed: impl FnOnce(&T),
    ) -> Result<T, E>
    where
        E: From<StoreError> + From<rusqlite::Error>,
    {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("sql.write");
        #[cfg(test)]
        self.check_injected_write_failure()?;
        let mut timings = TransactionTimings::new();
        self.with_connection_durability(full, |connection| {
            let result = self.transaction_with_connection(
                connection,
                &mut timings,
                work,
                before_commit,
                after_failure,
            )?;
            committed(&result);
            Ok(result)
        })
    }

    fn transaction_with_connection<T, E>(
        &self,
        connection: &mut Connection,
        timings: &mut TransactionTimings,
        work: impl FnOnce(&Transaction<'_>, &mut super::sync::PublicationBatch) -> Result<T, E>,
        before_commit: impl FnOnce(&Transaction<'_>, &T) -> Result<(), E>,
        after_failure: impl FnOnce(&Connection),
    ) -> Result<T, E>
    where
        E: From<StoreError> + From<rusqlite::Error>,
    {
        let result = (|| {
            let starting = Instant::now();
            let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate);
            timings.begin = Some(starting.elapsed());
            let transaction = transaction?;
            let mut batch = super::sync::PublicationBatch::default();
            let (result, alert_revision) = measure(&mut timings.statement_work, || {
                let result = work(&transaction, &mut batch)?;
                super::task_custody::settle_wait_ends(&transaction)?;
                let alert_revision = super::alerts::settle(&transaction, self.alerts.rerouting())?;
                {
                    #[cfg(test)]
                    let _phase = crate::timing::phase_samples::phase("sql.write.publication");
                    super::sync::collect_tasks(&transaction, &mut batch)?;
                    super::sync::collect_device(&transaction, &mut batch)?;
                    batch.publish(&transaction, super::sync::now_ms())?;
                }
                before_commit(&transaction, &result)?;
                Ok::<_, E>((result, alert_revision))
            })?;
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("sql.write.commit");
            self.alerts.projects.commit(transaction, timings)?;
            self.alerts.committed(alert_revision);
            if batch.touches_task() {
                self.task_commits
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                self.custody_wakeup.notify_one();
            }
            Ok(result)
        })();
        if result.is_err() && connection.is_autocommit() {
            after_failure(connection);
        }
        result
    }

    #[cfg(test)]
    fn check_injected_write_failure(&self) -> Result<(), StoreError> {
        if self
            .fail_next_write
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err(StoreError::Io(std::io::Error::other(
                "injected store failure",
            )));
        }
        Ok(())
    }

    #[track_caller]
    pub(super) fn full_transaction<T, E>(
        &self,
        work: impl FnOnce(&Transaction<'_>) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<rusqlite::Error>,
    {
        self.with_connection_durability(true, |connection| {
            let mut timings = FullTransactionTimings::default();
            let result = (|| {
                let transaction = measure(&mut timings.begin, || {
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)
                })?;
                let value = measure(&mut timings.work, || work(&transaction))?;
                measure(&mut timings.commit, || transaction.commit())?;
                Ok(value)
            })();
            connection.full = timings;
            result
        })
    }

    #[track_caller]
    fn with_connection_durability<T, E>(
        &self,
        full: bool,
        work: impl FnOnce(&mut WriterConnection<'_>) -> Result<T, E>,
    ) -> Result<T, E>
    where
        E: From<rusqlite::Error>,
    {
        let mut connection = self.connection();
        let restore = if full {
            let previous: i64 =
                connection.pragma_query_value(None, "synchronous", |row| row.get(0))?;
            if previous == 2 {
                None
            } else {
                connection.pragma_update(None, "synchronous", "FULL")?;
                Some(previous)
            }
        } else {
            None
        };
        let result = work(&mut connection);
        let restored = restore.map_or(Ok(()), |previous| {
            connection.pragma_update(None, "synchronous", previous)
        });
        match result {
            Ok(value) => {
                if let Err(error) = restored {
                    eprintln!("store: committed durable write but could not restore synchronous pragma: {error}");
                }
                Ok(value)
            }
            Err(error) => {
                if let Err(restore_error) = restored {
                    eprintln!("store: failed write and could not restore synchronous pragma: {restore_error}");
                }
                Err(error)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::{c_char, c_int, c_void, CStr};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn writer_timing_distinguishes_lock_transaction_and_commit() {
        let directory = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(directory.path()).unwrap();
        let writer = store.writer();
        let phases = crate::store::timing::capture_phases(|| {
            writer
                .transaction(|tx| {
                    tx.execute("INSERT INTO meta VALUES ('timed-write','ok')", [])?;
                    Ok(())
                })
                .unwrap();
        });
        assert!(phases.contains(&"writer_mutex"), "{phases:?}");
        assert!(phases.contains(&"writer_hold"), "{phases:?}");
        assert!(phases.contains(&"sqlite_begin"), "{phases:?}");
        assert!(phases.contains(&"sqlite_statement_work"), "{phases:?}");
        assert!(phases.contains(&"sqlite_commit"), "{phases:?}");
    }

    #[test]
    fn full_secret_write_reports_its_commit_with_the_writer_hold() {
        let directory = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(directory.path()).unwrap();
        let phases = crate::store::timing::capture_phases(|| {
            store.writer().secrets_flush().unwrap();
        });
        assert_eq!(
            phases,
            [
                "writer_mutex",
                "writer_hold",
                "sqlite_begin",
                "sqlite_statement_work",
                "sqlite_commit"
            ]
        );
    }

    struct PragmaAuthorizer {
        calls: AtomicUsize,
        deny_at: usize,
    }

    unsafe extern "C" fn authorize_pragma(
        state: *mut c_void,
        action: c_int,
        name: *const c_char,
        _value: *const c_char,
        _database: *const c_char,
        _trigger: *const c_char,
    ) -> c_int {
        if action == rusqlite::ffi::SQLITE_PRAGMA && !name.is_null() {
            // SAFETY: SQLite supplies a valid NUL-terminated pragma name and
            // the test keeps the boxed state alive until it unregisters.
            let name = unsafe { CStr::from_ptr(name) }.to_bytes();
            if name.eq_ignore_ascii_case(b"synchronous") {
                let state = unsafe { &*state.cast::<PragmaAuthorizer>() };
                let call = state.calls.fetch_add(1, Ordering::SeqCst) + 1;
                if call >= state.deny_at {
                    return rusqlite::ffi::SQLITE_DENY;
                }
            }
        }
        rusqlite::ffi::SQLITE_OK
    }

    fn set_authorizer(writer: &StoreWriter, state: &mut PragmaAuthorizer) {
        let connection = writer.connection();
        // SAFETY: the connection is exclusively held and `state` remains at a
        // stable address until `clear_authorizer` runs under the same mutex.
        let code = unsafe {
            rusqlite::ffi::sqlite3_set_authorizer(
                connection.handle(),
                Some(authorize_pragma),
                (state as *mut PragmaAuthorizer).cast(),
            )
        };
        assert_eq!(code, rusqlite::ffi::SQLITE_OK);
    }

    fn clear_authorizer(writer: &StoreWriter) {
        let connection = writer.connection();
        // SAFETY: the mutex excludes users while the live callback is removed.
        let code = unsafe {
            rusqlite::ffi::sqlite3_set_authorizer(connection.handle(), None, std::ptr::null_mut())
        };
        assert_eq!(code, rusqlite::ffi::SQLITE_OK);
    }

    #[test]
    fn ordinary_writes_do_not_read_or_change_the_durability_pragma() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path()).unwrap();
        let writer = store.writer();
        let mut authorizer = PragmaAuthorizer {
            calls: AtomicUsize::new(0),
            deny_at: 1,
        };
        set_authorizer(&writer, &mut authorizer);
        let result = writer.transaction(|tx| {
            tx.execute(
                "INSERT INTO meta(key,value) VALUES ('writer-test','ordinary')",
                [],
            )?;
            Ok(())
        });
        clear_authorizer(&writer);
        assert!(result.is_ok(), "ordinary writes must not touch synchronous");
        assert_eq!(authorizer.calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn committed_durable_write_succeeds_when_pragma_restore_fails() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path()).unwrap();
        let writer = store.writer();
        let mut authorizer = PragmaAuthorizer {
            calls: AtomicUsize::new(0),
            deny_at: 3,
        };
        set_authorizer(&writer, &mut authorizer);
        let result = writer.durable_transaction(|tx| {
            tx.execute(
                "INSERT INTO meta(key,value) VALUES ('writer-test','committed')",
                [],
            )?;
            Ok(())
        });
        clear_authorizer(&writer);
        assert!(result.is_ok(), "a committed write must report success");
        let value: String = writer
            .connection()
            .query_row(
                "SELECT value FROM meta WHERE key='writer-test'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(value, "committed");
        assert_eq!(authorizer.calls.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn committed_secret_durable_write_succeeds_when_pragma_restore_fails() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path()).unwrap();
        let writer = store.writer();
        let before_revision: i64 = writer
            .connection()
            .query_row(
                "SELECT COALESCE((SELECT revision FROM secret_clock WHERE singleton=1), 0)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let mut authorizer = PragmaAuthorizer {
            calls: AtomicUsize::new(0),
            deny_at: 3,
        };
        set_authorizer(&writer, &mut authorizer);
        let missing = format!("sec_{}", uuid::Uuid::new_v4());
        let result = writer.secrets_mark_deleted(&missing);
        clear_authorizer(&writer);
        assert!(
            result.is_ok(),
            "a committed secret write must report success"
        );
        let after_revision: i64 = writer
            .connection()
            .query_row(
                "SELECT revision FROM secret_clock WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(after_revision, before_revision + 1);
        assert_eq!(authorizer.calls.load(Ordering::SeqCst), 3);
    }
}
