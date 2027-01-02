//! Independent SQLite snapshots. The worker pool bounds asynchronous reads.
//! Synchronous adapters can open a read-only connection if that pool is full.
mod classes;
use super::StoreError;
use crate::secrets::clock::SecretReadClock;
pub(crate) use classes::ReadClass;
use parking_lot::Mutex as WriterMutex;
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub(crate) const READ_CONNECTIONS: usize = 8;
const CACHED_OVERFLOW_READERS: usize = 2;

#[derive(Clone)]
pub struct ReadPool {
    inner: Arc<Pool>,
}

struct Pool {
    path: PathBuf,
    secret_retries: Arc<super::secrets::SecretReadRetries>,
    secret_clock: Arc<SecretReadClock>,
    available: Mutex<Vec<Connection>>,
    overflow: Mutex<Vec<Connection>>,
    permits: Arc<Semaphore>,
    classes: classes::ReadQuotas,
    // Fields drop in declaration order: close every idle reader before the
    // final writable connection, so SQLite can checkpoint and remove its WAL.
    // This is ownership only; read paths never acquire the writer mutex.
    _writer_lifetime: Arc<WriterMutex<Connection>>,
    #[cfg(test)]
    initialization: ReadPoolInitialization,
}

/// Natural startup work, nested inside Store::new rather than any request.
#[cfg(test)]
#[derive(Clone, Copy, Default)]
pub(crate) struct ReadPoolInitialization {
    pub total: std::time::Duration,
    pub schema_total: std::time::Duration,
    pub schema_count: usize,
}

/// One exclusively borrowed connection; dropping it returns its capacity.
pub struct ReadConnection {
    connection: Option<Connection>,
    pool: Arc<Pool>,
    permit: Option<OwnedSemaphorePermit>,
    class_permit: Option<OwnedSemaphorePermit>,
    #[cfg(test)]
    observer: Option<TransactionObserver>,
}

/// Typed query methods only. The underlying connection is never exposed to
/// callers outside the store, so mutations cannot accidentally use this lane.
pub struct ReadTransaction<'a> {
    connection: &'a Connection,
    pub(super) secret_retries: Option<&'a super::secrets::SecretReadRetries>,
    pub(super) secret_clock: Option<&'a SecretReadClock>,
}

fn open_read_connection(path: &Path) -> Result<Connection, StoreError> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.pragma_update(None, "query_only", true)?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    super::task_summaries::register_timestamp_parser(&connection)?;
    Ok(connection)
}

impl ReadPool {
    #[cfg(test)]
    pub(crate) fn profile_idle_connections(&self, callback: fn(rusqlite::trace::TraceEvent<'_>)) {
        let mask = rusqlite::trace::TraceEventCodes::SQLITE_TRACE_PROFILE;
        for connection in self.inner.available.lock().unwrap().iter() {
            connection.trace_v2(mask, Some(callback));
        }
        for connection in self.inner.overflow.lock().unwrap().iter() {
            connection.trace_v2(mask, Some(callback));
        }
        self.inner
            ._writer_lifetime
            .lock()
            .trace_v2(mask, Some(callback));
    }

    pub(super) fn open(
        path: &Path,
        writer: Arc<WriterMutex<Connection>>,
        retries: Arc<super::secrets::SecretReadRetries>,
        secret_clock: Arc<SecretReadClock>,
    ) -> Result<Self, StoreError> {
        #[cfg(test)]
        let started = std::time::Instant::now();
        #[cfg(test)]
        let mut initialization = ReadPoolInitialization::default();
        let mut available = Vec::with_capacity(READ_CONNECTIONS);
        for _ in 0..READ_CONNECTIONS {
            let connection = open_read_connection(path)?;
            #[cfg(test)]
            let schema_started = std::time::Instant::now();
            // Store startup precedes request acceptance. Load every reader's
            // schema here so the ready pool never defers this work to a read.
            // Preparing needs no application table, rows, or retained statement.
            drop(connection.prepare("SELECT 1 FROM main.sqlite_schema LIMIT 0")?);
            #[cfg(test)]
            {
                initialization.schema_total += schema_started.elapsed();
                initialization.schema_count += 1;
            }
            available.push(connection);
        }
        let mut pool = Self::from_connections(path, available, writer);
        let inner = Arc::get_mut(&mut pool.inner).unwrap();
        inner.secret_retries = retries;
        inner.secret_clock = secret_clock;
        #[cfg(test)]
        let pool = {
            let mut pool = pool;
            initialization.total = started.elapsed();
            Arc::get_mut(&mut pool.inner)
                .expect("startup pool has not been published")
                .initialization = initialization;
            pool
        };
        Ok(pool)
    }

    fn from_connections(
        path: &Path,
        available: Vec<Connection>,
        writer: Arc<WriterMutex<Connection>>,
    ) -> Self {
        Self {
            inner: Arc::new(Pool {
                path: path.to_owned(),
                secret_retries: Arc::new(super::secrets::SecretReadRetries::default()),
                secret_clock: Arc::new(SecretReadClock::default()),
                available: Mutex::new(available),
                overflow: Mutex::new(Vec::with_capacity(CACHED_OVERFLOW_READERS)),
                permits: Arc::new(Semaphore::new(READ_CONNECTIONS)),
                classes: classes::ReadQuotas::new(),
                _writer_lifetime: writer,
                #[cfg(test)]
                initialization: ReadPoolInitialization::default(),
            }),
        }
    }

    #[cfg(test)]
    pub(crate) fn initialization_timing(&self) -> ReadPoolInitialization {
        self.inner.initialization
    }

    /// Tokio's semaphore queues borrowers fairly and removes cancelled waits.
    /// This pool is never closed: each handle owns the connections it serves.
    pub async fn acquire(&self) -> ReadConnection {
        let permit = self
            .inner
            .permits
            .clone()
            .acquire_owned()
            .await
            .expect("read pool stays open");
        self.checkout(permit)
    }

    /// Bounded readers use this to defer work when no worker slot is free.
    pub(crate) fn try_acquire(&self) -> Option<ReadConnection> {
        let permit = self.inner.permits.clone().try_acquire_owned().ok()?;
        Some(self.checkout(permit))
    }

    /// Synchronous callers often hold application state, or make decisions
    /// where an admission error could be mistaken for a missing record.
    pub(super) fn acquire_for_sync_read(&self) -> Result<ReadConnection, StoreError> {
        if let Some(reader) = self.try_acquire() {
            return Ok(reader);
        }
        let cached = self
            .inner
            .overflow
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .pop();
        let connection = match cached {
            Some(connection) => connection,
            None => open_read_connection(&self.inner.path)?,
        };
        Ok(self.borrow(connection, None))
    }

    fn checkout(&self, permit: OwnedSemaphorePermit) -> ReadConnection {
        let connection = self
            .inner
            .available
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .pop()
            .expect("permit owns a read connection");
        self.borrow(connection, Some(permit))
    }

    fn borrow(
        &self,
        connection: Connection,
        permit: Option<OwnedSemaphorePermit>,
    ) -> ReadConnection {
        ReadConnection {
            connection: Some(connection),
            pool: self.inner.clone(),
            permit,
            class_permit: None,
            #[cfg(test)]
            observer: None,
        }
    }

    /// Recovery traffic has its own bounded query class and retains that
    /// permit for the whole borrowed SQL snapshot.
    pub(crate) async fn acquire_sync_connection(&self) -> ReadConnection {
        let class = self.acquire_class(ReadClass::SyncRecovery).await;
        let mut connection = self.acquire().await;
        connection.class_permit = Some(class);
        connection
    }
}

#[cfg(test)]
type TransactionObserver =
    Box<dyn Fn(std::time::Duration, std::time::Duration, std::time::Duration) + Send>;

impl ReadConnection {
    pub(crate) fn retain_class_permit(&mut self, permit: OwnedSemaphorePermit) {
        debug_assert!(self.class_permit.is_none());
        self.class_permit = Some(permit);
    }

    /// Test-only transaction boundaries; absent from the daemon and its stats.
    #[cfg(test)]
    pub(crate) fn observe_transactions(
        &mut self,
        observer: impl Fn(std::time::Duration, std::time::Duration, std::time::Duration)
            + Send
            + 'static,
    ) {
        self.observer = Some(Box::new(observer));
    }

    #[cfg(test)]
    pub(crate) fn trace_for_test(
        &self,
        events: rusqlite::trace::TraceEventCodes,
        trace: Option<fn(rusqlite::trace::TraceEvent<'_>)>,
    ) {
        self.connection
            .as_ref()
            .expect("borrowed connection exists")
            .trace_v2(events, trace);
    }

    /// One snapshot covers all rows the request needs. Results cannot borrow
    /// from the transaction, which ends before the connection becomes reusable.
    pub fn read<T>(
        &mut self,
        work: impl FnOnce(&ReadTransaction<'_>) -> T,
    ) -> Result<T, StoreError> {
        self.read_with(|transaction, pool| {
            work(&ReadTransaction {
                connection: transaction,
                secret_retries: Some(&pool.secret_retries),
                secret_clock: Some(&pool.secret_clock),
            })
        })
    }

    pub(super) fn read_sqlite<T>(
        &mut self,
        work: impl FnOnce(&rusqlite::Transaction<'_>) -> T,
    ) -> Result<T, StoreError> {
        self.read_with(|transaction, _| work(transaction))
    }

    fn read_with<T>(
        &mut self,
        work: impl FnOnce(&rusqlite::Transaction<'_>, &Pool) -> T,
    ) -> Result<T, StoreError> {
        let connection = self
            .connection
            .as_mut()
            .expect("borrowed connection exists");
        #[cfg(test)]
        let started = std::time::Instant::now();
        let transaction = connection.transaction()?;
        #[cfg(test)]
        let began = std::time::Instant::now();
        let result = work(&transaction, &self.pool);
        #[cfg(test)]
        let queried = std::time::Instant::now();
        transaction.commit()?;
        #[cfg(test)]
        if let Some(observer) = &self.observer {
            observer(began - started, queried - began, queried.elapsed());
        }
        Ok(result)
    }
}

impl Drop for ReadConnection {
    fn drop(&mut self) {
        if let Some(connection) = self.connection.take() {
            if self.permit.is_some() {
                self.pool
                    .available
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .push(connection);
            } else {
                let mut overflow = self
                    .pool
                    .overflow
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner());
                if overflow.len() < CACHED_OVERFLOW_READERS {
                    overflow.push(connection);
                }
            }
        }
        // Return the connection before releasing its permit to the next waiter.
        self.permit.take();
    }
}

impl<'a> ReadTransaction<'a> {
    pub(super) fn new(connection: &'a Connection) -> Self {
        Self {
            connection,
            secret_retries: None,
            secret_clock: None,
        }
    }

    pub(super) fn connection(&self) -> &Connection {
        self.connection
    }
}

#[cfg(test)]
mod classes_tests;

#[cfg(test)]
mod metadata_timing;

#[cfg(test)]
mod schema_tests;

#[cfg(test)]
mod tests;
