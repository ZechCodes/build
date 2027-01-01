//! `metrics.db`: each reading by its second for two days, and in 15-minute
//! buckets for a month. A clock set back leaves readings dated ahead of now.
//! One sharing a bucket with real readings cannot be taken out again, so the
//! bucket that holds now is worked out from its seconds.

use super::bucket::{start_of, widen, Bucket};
use super::clock::{rfc3339, ClockWatch};
use super::pending::{Batch, Pending};
use super::{
    clock_series, point, temperature_series, HistoryRange, MetricSeries, Moment, SeriesInfo,
    SeriesKind,
};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub(super) const FINE_SECONDS: i64 = 1;
const COARSE_SECONDS: i64 = 15 * 60;
const FINE_KEPT_SECONDS: i64 = 48 * 3600;
/// A little over the longest range, so its first bar is whole.
const COARSE_KEPT_SECONDS: i64 = 31 * 24 * 3600;
const WRITE_EVERY: Duration = Duration::from_secs(60);
const TIDY_EVERY: Duration = Duration::from_secs(3600);
const SCHEMA_VERSION: i64 = 1;
const SCHEMA: &str = "
    CREATE TABLE series (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE buckets (
        series TEXT NOT NULL,
        width INTEGER NOT NULL,
        start INTEGER NOT NULL,
        samples INTEGER NOT NULL,
        sum REAL NOT NULL,
        maximum REAL NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        total INTEGER,
        PRIMARY KEY (series, width, start)
    ) WITHOUT ROWID;
    PRAGMA user_version = 1;
";

/// The file, opened when first needed and again after a failure.
pub(super) struct Storage {
    path: PathBuf,
    connection: Option<Connection>,
    clock: ClockWatch,
    tried: Option<Instant>,
    tidied: Option<Instant>,
    failing: bool,
}

impl Storage {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            connection: None,
            clock: ClockWatch::default(),
            tried: None,
            tidied: None,
            failing: false,
        }
    }

    pub fn observe_clock(&mut self, now: Moment) {
        self.clock.observe(now);
    }

    pub fn write_due(&self, now: Moment) -> bool {
        due(self.tried, WRITE_EVERY, now.steady)
    }

    /// Whether everything pending is now in the file.
    pub fn write(&mut self, pending: &Mutex<Pending>, now: Moment) -> bool {
        self.tried = Some(now.steady);
        let batch = pending.lock().unwrap().take();
        let written = self.attempt(|connection| save(connection, &batch));
        if written.is_none() {
            pending.lock().unwrap().put_back(batch);
            return false;
        }
        self.tidy(now);
        true
    }

    fn tidy(&mut self, now: Moment) {
        if !self.clock.trusted(now) || !due(self.tidied, TIDY_EVERY, now.steady) {
            return;
        }
        if self
            .attempt(|connection| delete_expired(connection, now.wall))
            .is_some()
        {
            self.tidied = Some(now.steady);
        }
    }

    /// `None` when the file cannot be read.
    pub fn series(&mut self, range: HistoryRange, now: i64) -> Option<Vec<MetricSeries>> {
        self.attempt(|connection| {
            let transaction = connection.transaction()?;
            let known = known_series(&transaction)?;
            known
                .into_iter()
                .chain([temperature_series(), clock_series()])
                .filter_map(|info| one_series(&transaction, info, range, now).transpose())
                .collect()
        })
    }

    /// Run `work`, dropping the connection on failure so the next try starts
    /// clean. Logs once per outage.
    fn attempt<T>(
        &mut self,
        work: impl FnOnce(&mut Connection) -> rusqlite::Result<T>,
    ) -> Option<T> {
        let outcome = self.open().and_then(work);
        match outcome {
            Ok(value) => {
                self.failing = false;
                Some(value)
            }
            Err(error) => {
                if !std::mem::replace(&mut self.failing, true) {
                    eprintln!("device metric history is unavailable: {error}");
                }
                self.connection = None;
                None
            }
        }
    }

    fn open(&mut self) -> rusqlite::Result<&mut Connection> {
        let connection = match self.connection.take() {
            Some(connection) => connection,
            None => connect(&self.path)?,
        };
        Ok(self.connection.insert(connection))
    }
}

fn due(last: Option<Instant>, every: Duration, now: Instant) -> bool {
    last.is_none_or(|last| now.saturating_duration_since(last) >= every)
}

fn connect(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let mut connection = Connection::open(path)?;
    connection.busy_timeout(Duration::from_secs(1))?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    let transaction = connection.transaction()?;
    match transaction.pragma_query_value(None, "user_version", |row| row.get(0))? {
        0 => transaction.execute_batch(SCHEMA)?,
        // Unreleased builds kept minutes, which nothing reads or tidies now.
        SCHEMA_VERSION => {
            transaction.execute(
                "DELETE FROM buckets WHERE width NOT IN (?1, ?2)",
                params![FINE_SECONDS, COARSE_SECONDS],
            )?;
        }
        // Written by a newer bridge, which may still want it.
        _ => return Err(rusqlite::Error::InvalidQuery),
    }
    transaction.commit()?;
    Ok(connection)
}

fn save(connection: &mut Connection, batch: &Batch) -> rusqlite::Result<()> {
    if batch.buckets.is_empty() {
        return Ok(());
    }
    let transaction = connection.transaction()?;
    for info in batch.series.values() {
        // Built-in processor series have fixed labels. Keep them out of the
        // legacy series table so older bridges can still read the same file.
        let Some(kind) = stored_kind_name(info.kind) else {
            continue;
        };
        transaction
            .prepare_cached(
                "INSERT INTO series (id, kind, label) VALUES (?1, ?2, ?3)
                 ON CONFLICT (id) DO UPDATE SET label = excluded.label",
            )?
            .execute(params![info.id, kind, info.label])?;
    }
    for ((start, series), bucket) in &batch.buckets {
        for width in [FINE_SECONDS, COARSE_SECONDS] {
            add(&transaction, series, width, start_of(*start, width), bucket)?;
        }
    }
    transaction.commit()
}

fn add(
    transaction: &Transaction,
    series: &str,
    width: i64,
    start: i64,
    bucket: &Bucket,
) -> rusqlite::Result<()> {
    let key = params![series, width, start];
    let mut whole = bucket.clone();
    let stored = transaction
        .prepare_cached(
            "SELECT start, samples, sum, maximum, first_at, last_at, total FROM buckets
             WHERE series = ?1 AND width = ?2 AND start = ?3",
        )?
        .query_row(key, stored_bucket)
        .optional()?;
    if let Some((_, mut stored)) = stored {
        stored.merge(bucket);
        whole = stored;
    }
    transaction
        .prepare_cached(
            "INSERT OR REPLACE INTO buckets
             (series, width, start, samples, sum, maximum, first_at, last_at, total)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        )?
        .execute(params![
            series,
            width,
            start,
            whole.samples as i64,
            whole.sum,
            whole.maximum,
            whole.first_at,
            whole.last_at,
            whole.total.map(|total| total as i64),
        ])?;
    Ok(())
}

/// Buckets too old to keep, or dated after now by a clock since corrected.
fn delete_expired(connection: &mut Connection, now: i64) -> rusqlite::Result<()> {
    let transaction = connection.transaction()?;
    for (width, kept) in [
        (FINE_SECONDS, FINE_KEPT_SECONDS),
        (COARSE_SECONDS, COARSE_KEPT_SECONDS),
    ] {
        transaction.execute(
            "DELETE FROM buckets WHERE width = ?1 AND (start < ?2 OR start > ?3)",
            params![width, now - kept, now],
        )?;
    }
    transaction.execute(
        "DELETE FROM series WHERE id NOT IN (SELECT series FROM buckets)",
        [],
    )?;
    transaction.commit()
}

fn known_series(transaction: &Transaction) -> rusqlite::Result<Vec<SeriesInfo>> {
    transaction
        .prepare(
            "SELECT id, kind, label FROM series
             ORDER BY kind = 'drive', kind, label, id",
        )?
        .query_map([], |row| {
            Ok(SeriesInfo {
                id: row.get(0)?,
                kind: kind_named(&row.get::<_, String>(1)?)?,
                label: row.get(2)?,
            })
        })?
        .collect()
}

/// `None` when every reading is dated after now.
fn one_series(
    transaction: &Transaction,
    info: SeriesInfo,
    range: HistoryRange,
    now: i64,
) -> rusqlite::Result<Option<MetricSeries>> {
    let last: Option<i64> = transaction.query_row(
        "SELECT max(last_at) FROM buckets WHERE series = ?1 AND last_at <= ?2",
        params![info.id, now],
        |row| row.get(0),
    )?;
    let Some(last) = last else {
        return Ok(None);
    };
    let bar = range.bar_seconds(info.kind);
    let from = start_of(now - range.seconds(), bar);
    let points = widen(buckets_until(transaction, &info.id, range, from, now)?, bar);
    Ok(Some(MetricSeries {
        unit: info.kind.unit(),
        id: info.id,
        kind: info.kind,
        label: info.label,
        bucket_seconds: bar,
        last_sampled_at: rfc3339(last),
        points: points
            .iter()
            .map(|(start, bucket)| point(*start, bucket))
            .collect(),
    }))
}

fn stored_width(range: HistoryRange) -> i64 {
    if range.seconds() <= FINE_KEPT_SECONDS {
        FINE_SECONDS
    } else {
        COARSE_SECONDS
    }
}

/// The buckets from `from` holding every reading up to now and none after.
fn buckets_until(
    transaction: &Transaction,
    series: &str,
    range: HistoryRange,
    from: i64,
    now: i64,
) -> rusqlite::Result<Vec<(i64, Bucket)>> {
    let width = stored_width(range);
    let mut buckets = stored_buckets(transaction, series, width, from, now)?;
    let current = start_of(now, width);
    if width != FINE_SECONDS && buckets.last().is_none_or(|(start, _)| *start != current) {
        buckets.extend(stored_buckets(
            transaction,
            series,
            FINE_SECONDS,
            current,
            now,
        )?);
    }
    Ok(buckets)
}

/// Buckets with every reading between `from` and `to`.
fn stored_buckets(
    transaction: &Transaction,
    series: &str,
    width: i64,
    from: i64,
    to: i64,
) -> rusqlite::Result<Vec<(i64, Bucket)>> {
    transaction
        .prepare_cached(
            "SELECT start, samples, sum, maximum, first_at, last_at, total FROM buckets
             WHERE series = ?1 AND width = ?2 AND start BETWEEN ?3 AND ?4 AND last_at <= ?4
             ORDER BY start",
        )?
        .query_map(params![series, width, from, to], stored_bucket)?
        .collect()
}

fn stored_bucket(row: &Row) -> rusqlite::Result<(i64, Bucket)> {
    let bucket = Bucket {
        samples: row.get::<_, i64>(1)? as u64,
        sum: row.get(2)?,
        maximum: row.get(3)?,
        first_at: row.get(4)?,
        last_at: row.get(5)?,
        total: row.get::<_, Option<i64>>(6)?.map(|total| total as u64),
    };
    Ok((row.get(0)?, bucket))
}

fn stored_kind_name(kind: SeriesKind) -> Option<&'static str> {
    match kind {
        SeriesKind::Cpu => Some("cpu"),
        SeriesKind::Memory => Some("memory"),
        SeriesKind::Drive => Some("drive"),
        SeriesKind::CpuTemperature | SeriesKind::CpuClock => None,
    }
}

fn kind_named(name: &str) -> rusqlite::Result<SeriesKind> {
    match name {
        "cpu" => Ok(SeriesKind::Cpu),
        "memory" => Ok(SeriesKind::Memory),
        "drive" => Ok(SeriesKind::Drive),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}
