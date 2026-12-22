//! Past CPU, memory and drive readings for `device.metrics_history`.
//!
//! Readings are folded into one-minute buckets in memory and written about
//! once a minute to `metrics.db`, a file of its own so that losing it costs
//! nothing else. Recording never touches the disk, so a stuck or broken file
//! cannot hold up the live readings. A time with no reading has no bucket.

mod bucket;
mod clock;
mod pending;
mod store;
#[cfg(test)]
mod tests;

use super::{CpuReading, DiskReadings, DriveReading, DriveStatus, MemoryReading};
use bucket::Bucket;
pub(super) use clock::Moment;
use pending::Pending;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use store::Storage;

/// The file's name beside the bridge's other state.
pub const FILE_NAME: &str = "metrics.db";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum HistoryRange {
    #[serde(rename = "1h")]
    Hour,
    #[serde(rename = "24h")]
    Day,
    #[serde(rename = "7d")]
    Week,
    #[serde(rename = "30d")]
    Month,
}

impl HistoryRange {
    fn seconds(self) -> i64 {
        const HOUR: i64 = 3600;
        match self {
            Self::Hour => HOUR,
            Self::Day => 24 * HOUR,
            Self::Week => 7 * 24 * HOUR,
            Self::Month => 30 * 24 * HOUR,
        }
    }

    /// How much time one bar covers: few enough bars to read on a phone.
    /// Drives change slowly and are read less often.
    fn bar_seconds(self, kind: SeriesKind) -> i64 {
        const MINUTE: i64 = 60;
        match (self, kind) {
            (Self::Hour, SeriesKind::Drive) => 5 * MINUTE,
            (Self::Hour, _) => MINUTE,
            (Self::Day, _) => 15 * MINUTE,
            (Self::Week, _) => 120 * MINUTE,
            (Self::Month, _) => 480 * MINUTE,
        }
    }
}

/// What `device.metrics_history` answers.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct MetricHistoryReply {
    /// The device's clock when it answered; also the end of the range.
    pub now: String,
    pub range: HistoryRange,
    pub from: String,
    pub to: String,
    pub status: HistoryStatus,
    /// Every series still remembered, even with no points in this range.
    pub series: Vec<MetricSeries>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryStatus {
    Recording,
    Unsupported,
    /// The file cannot be read or written now; any points are the readable ones.
    StorageFailed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct MetricSeries {
    /// `cpu`, `memory`, or a drive's id from `device.metrics`.
    pub id: String,
    pub kind: SeriesKind,
    /// The last label seen, so a drive that is gone still has a name.
    pub label: String,
    pub unit: MetricUnit,
    pub bucket_seconds: i64,
    /// The newest reading kept, which may be older than the range.
    pub last_sampled_at: String,
    pub points: Vec<MetricPoint>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SeriesKind {
    Cpu,
    Memory,
    Drive,
}

impl SeriesKind {
    fn unit(self) -> MetricUnit {
        match self {
            Self::Cpu => MetricUnit::Percent,
            Self::Memory | Self::Drive => MetricUnit::Bytes,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MetricUnit {
    Percent,
    Bytes,
}

/// One bar. Only times with at least one reading have one.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct MetricPoint {
    pub start: String,
    pub first_sampled_at: String,
    pub last_sampled_at: String,
    pub average: f64,
    pub maximum: f64,
    pub samples: u64,
    /// Capacity at the newest reading; absent for CPU.
    pub total_bytes: Option<u64>,
}

/// Who a reading belongs to.
#[derive(Clone, Debug, Eq, PartialEq)]
struct SeriesInfo {
    id: String,
    kind: SeriesKind,
    label: String,
}

/// One reading that was really taken, at `at` on the device's clock.
struct Sample {
    series: SeriesInfo,
    at: i64,
    value: f64,
    total: Option<u64>,
}

pub(super) struct MetricHistory {
    /// Locked only for memory work, never across a disk write.
    pending: Mutex<Pending>,
    storage: Mutex<Storage>,
}

impl MetricHistory {
    pub fn at(path: PathBuf) -> Self {
        Self {
            pending: Mutex::default(),
            storage: Mutex::new(Storage::new(path)),
        }
    }

    pub fn record_load(&self, cpu: &CpuReading, memory: &MemoryReading) {
        self.record(cpu_sample(cpu).into_iter().chain(memory_sample(memory)));
    }

    pub fn record_drives(&self, disks: &DiskReadings) {
        self.record(disks.drives.iter().filter_map(drive_sample));
    }

    fn record(&self, samples: impl Iterator<Item = Sample>) {
        let mut pending = self.pending.lock().unwrap();
        samples.for_each(|sample| pending.add(sample));
    }

    /// Write and tidy up when due. May block on the disk.
    pub fn maintain(&self, now: Moment) {
        let mut storage = self.storage.lock().unwrap();
        storage.observe_clock(now);
        if storage.write_due(now) {
            storage.write(&self.pending, now);
        }
    }

    /// Everything recorded up to now. May block on the disk.
    pub fn read(&self, range: HistoryRange, now: Moment) -> MetricHistoryReply {
        let mut storage = self.storage.lock().unwrap();
        storage.observe_clock(now);
        let written = storage.write(&self.pending, now);
        let series = storage.series(range, now.wall);
        let status = match (written, &series) {
            (true, Some(_)) => HistoryStatus::Recording,
            _ => HistoryStatus::StorageFailed,
        };
        reply(range, now.wall, status, series.unwrap_or_default())
    }
}

pub(super) fn unsupported(range: HistoryRange, now: Moment) -> MetricHistoryReply {
    reply(range, now.wall, HistoryStatus::Unsupported, Vec::new())
}

fn reply(
    range: HistoryRange,
    now: i64,
    status: HistoryStatus,
    series: Vec<MetricSeries>,
) -> MetricHistoryReply {
    MetricHistoryReply {
        now: clock::rfc3339(now),
        range,
        from: clock::rfc3339(now - range.seconds()),
        to: clock::rfc3339(now),
        status,
        series,
    }
}

fn cpu_sample(cpu: &CpuReading) -> Option<Sample> {
    if cpu.unavailable.is_some() {
        return None;
    }
    Some(Sample {
        series: series("cpu", SeriesKind::Cpu, "CPU"),
        at: clock::unix(cpu.sampled_at.as_deref()?)?,
        value: cpu.busy_percent?,
        total: None,
    })
}

fn memory_sample(memory: &MemoryReading) -> Option<Sample> {
    if memory.unavailable.is_some() {
        return None;
    }
    Some(Sample {
        series: series("memory", SeriesKind::Memory, "Memory"),
        at: clock::unix(memory.sampled_at.as_deref()?)?,
        value: memory.used_bytes? as f64,
        total: memory.total_bytes,
    })
}

fn drive_sample(drive: &DriveReading) -> Option<Sample> {
    if drive.status != DriveStatus::Ok {
        return None;
    }
    Some(Sample {
        series: series(&drive.id, SeriesKind::Drive, &drive.label),
        at: clock::unix(drive.sampled_at.as_deref()?)?,
        value: drive.used_bytes? as f64,
        total: drive.total_bytes,
    })
}

fn series(id: &str, kind: SeriesKind, label: &str) -> SeriesInfo {
    SeriesInfo {
        id: id.into(),
        kind,
        label: label.into(),
    }
}

fn point(start: i64, bucket: &Bucket) -> MetricPoint {
    MetricPoint {
        start: clock::rfc3339(start),
        first_sampled_at: clock::rfc3339(bucket.first_at),
        last_sampled_at: clock::rfc3339(bucket.last_at),
        average: bucket.sum / bucket.samples as f64,
        maximum: bucket.maximum,
        samples: bucket.samples,
        total_bytes: bucket.total,
    }
}
