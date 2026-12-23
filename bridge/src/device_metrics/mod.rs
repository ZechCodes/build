//! Whole-machine CPU, memory and drive readings for `device.metrics`.
//!
//! Lives outside the app mutex. CPU and memory come from kernel counters that
//! cannot block; drives can, so each is read on its own thread and a reply
//! waits only briefly for it. Nothing here walks a directory.

mod drives;
pub mod history;
#[cfg(target_os = "linux")]
mod linux;
mod load;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod mounts;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod proc;
#[cfg(test)]
mod tests;

use history::{HistoryRange, MetricHistory, MetricHistoryReply, Moment};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How often the bridge samples CPU and memory with no client asking.
pub const SAMPLE_INTERVAL: Duration = Duration::from_secs(15);
/// Requests closer together than this share one sample.
const REUSE_FOR: Duration = Duration::from_secs(2);

/// What `device.metrics` answers. Every value may be missing; missing is
/// never zero.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct DeviceMetrics {
    /// The device's clock when it answered, to age every `sampled_at` against.
    pub now: String,
    pub cpu: CpuReading,
    pub memory: MemoryReading,
    pub disks: DiskReadings,
}

/// The busy share of all cores between two samples.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct CpuReading {
    pub busy_percent: Option<f64>,
    pub sampled_at: Option<String>,
    pub unavailable: Option<Unavailable>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct MemoryReading {
    pub used_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub sampled_at: Option<String>,
    pub unavailable: Option<Unavailable>,
}

/// The drives holding Build data or project sources, each once.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct DiskReadings {
    pub drives: Vec<DriveReading>,
    /// Some storage could not be matched to a drive, so one may be missing.
    pub partial: bool,
    pub unavailable: Option<Unavailable>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct DriveReading {
    /// Opaque, and stable while the filesystem is the same.
    pub id: String,
    /// Display text; never a path, device name or filesystem UUID.
    pub label: String,
    pub status: DriveStatus,
    pub used_bytes: Option<u64>,
    pub available_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub sampled_at: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DriveStatus {
    Ok,
    /// Did not answer in time; the sizes are the last known ones.
    Slow,
    /// Not mounted, or its read failed; the sizes are the last known ones.
    Unavailable,
}

/// Why the latest attempt produced no value.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Unavailable {
    /// CPU needs two samples from the same boot.
    WarmingUp,
    Unsupported,
    ReadFailed,
}

/// A directory whose drive is worth reporting.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StorageRoot {
    pub path: PathBuf,
    pub holds: Holds,
    /// Build creates this directory when it first needs it, so its absence
    /// says nothing about a drive.
    pub may_be_absent: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Holds {
    BuildData,
    Projects,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Space {
    used: u64,
    available: u64,
    total: u64,
}

/// What the readings need from the operating system. `canonicalize` and
/// `space` may block on a drive for good; the rest may not.
pub(crate) trait Machine: Send + Sync + 'static {
    fn cpu(&self) -> Option<proc::CpuTimes>;
    fn memory(&self) -> Option<proc::MemoryUse>;
    fn mounts(&self) -> Option<mounts::MountTable>;
    fn canonicalize(&self, path: &Path) -> std::io::Result<PathBuf>;
    fn space(&self, mount_point: &Path) -> std::io::Result<Space>;
}

/// The device's one set of readings, shared by every request.
pub struct DeviceMetricsService {
    supported: Option<Supported>,
    /// Absent until the bridge says where to keep it.
    history: Option<MetricHistory>,
}

struct Supported {
    machine: Arc<dyn Machine>,
    load: Mutex<load::Load>,
    drives: drives::DriveMonitor,
}

impl DeviceMetricsService {
    #[cfg(target_os = "linux")]
    pub fn this_machine() -> Self {
        Self::on(Arc::new(linux::Linux))
    }

    #[cfg(not(target_os = "linux"))]
    pub fn this_machine() -> Self {
        Self::unsupported()
    }

    pub fn unsupported() -> Self {
        Self {
            supported: None,
            history: None,
        }
    }

    #[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
    fn on(machine: Arc<dyn Machine>) -> Self {
        Self {
            supported: Some(Supported {
                load: Mutex::default(),
                drives: drives::DriveMonitor::new(machine.clone()),
                machine,
            }),
            history: None,
        }
    }

    /// Keep past readings in `directory`. A machine with no readings keeps none.
    pub fn with_history_in(mut self, directory: &Path) -> Self {
        self.history = self
            .supported
            .is_some()
            .then(|| MetricHistory::at(directory.join(history::FILE_NAME)));
        self
    }

    /// Keep CPU and memory fresh with no client asking, and write history when
    /// due, which may block. Drives are left alone, so an idle bridge does not
    /// wake a sleeping disk.
    pub fn sample(&self) {
        let now = Moment::now();
        if let Some(supported) = &self.supported {
            let (cpu, memory) = supported.sample(now.steady);
            if let Some(history) = &self.history {
                history.record_load(&cpu, &memory);
                history.maintain(now);
            }
        }
    }

    /// Past readings. May block on the disk that holds them.
    pub fn history(&self, range: HistoryRange) -> MetricHistoryReply {
        let now = Moment::now();
        match &self.history {
            Some(history) => history.read(range, now),
            None => history::unsupported(range, now),
        }
    }

    /// Everything now, reusing a recent sample. Waits about half a second at
    /// most, for drives that do not answer.
    pub fn read(&self, roots: &[StorageRoot]) -> DeviceMetrics {
        self.read_at(roots, Instant::now())
    }

    fn read_at(&self, roots: &[StorageRoot], now: Instant) -> DeviceMetrics {
        let Some(supported) = &self.supported else {
            return unsupported();
        };
        let read = supported.read(roots, now);
        if let Some(history) = &self.history {
            history.record_load(&read.cpu, &read.memory);
            history.record_drives(&read.disks);
        }
        read
    }
}

impl Supported {
    fn sample(&self, now: Instant) -> (CpuReading, MemoryReading) {
        let mut load = self.load.lock().unwrap();
        load.refresh(self.machine.as_ref(), now);
        (load.cpu(), load.memory())
    }

    fn read(&self, roots: &[StorageRoot], now: Instant) -> DeviceMetrics {
        let (cpu, memory) = self.sample(now);
        let disks = self.drives.read(roots, now);
        DeviceMetrics {
            now: crate::store::now_rfc3339(),
            cpu,
            memory,
            disks,
        }
    }
}

fn unsupported() -> DeviceMetrics {
    let unavailable = Some(Unavailable::Unsupported);
    DeviceMetrics {
        now: crate::store::now_rfc3339(),
        cpu: CpuReading {
            busy_percent: None,
            sampled_at: None,
            unavailable,
        },
        memory: MemoryReading {
            used_bytes: None,
            total_bytes: None,
            sampled_at: None,
            unavailable,
        },
        disks: DiskReadings {
            drives: Vec::new(),
            partial: false,
            unavailable,
        },
    }
}
