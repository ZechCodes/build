//! The running Linux machine, read from `/proc` and udev's links in `/dev`.

mod processor;

use super::mounts::{sources, DeviceNames, MountTable};
use super::proc::{parse_cpu, parse_memory, CpuTimes, MemoryUse};
use super::processor::{ClockSpeed, Temperature};
use super::{Machine, Space};
use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use std::sync::Mutex;
use std::time::Instant;

#[derive(Default)]
pub(super) struct Linux {
    cpu_sensors: Mutex<processor::SensorCache>,
}

impl Machine for Linux {
    fn cpu(&self) -> Option<CpuTimes> {
        parse_cpu(&fs::read_to_string("/proc/stat").ok()?)
    }

    fn memory(&self) -> Option<MemoryUse> {
        parse_memory(&fs::read_to_string("/proc/meminfo").ok()?)
    }

    fn temperature(&self, now: Instant) -> Option<Temperature> {
        self.cpu_sensors.lock().unwrap().temperature(now)
    }

    fn clock_speed(&self) -> Option<ClockSpeed> {
        processor::clock_speed()
    }

    fn mounts(&self) -> Option<MountTable> {
        // Mount points need not be UTF-8.
        let mountinfo = fs::read("/proc/self/mountinfo").ok()?;
        let mountinfo = String::from_utf8_lossy(&mountinfo);
        let names = device_names(Path::new("/dev"), &mountinfo);
        Some(MountTable::parse(&mountinfo, &names))
    }

    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf> {
        fs::canonicalize(path)
    }

    fn space(&self, mount_point: &Path) -> io::Result<Space> {
        let stat = rustix::fs::statvfs(mount_point)?;
        let bytes = |blocks: u64| blocks.saturating_mul(stat.f_frsize);
        Ok(Space {
            used: bytes(stat.f_blocks.saturating_sub(stat.f_bfree)),
            available: bytes(stat.f_bavail),
            total: bytes(stat.f_blocks),
        })
    }
}

/// Udev names the device itself, while a mount often names an alias of it such
/// as `/dev/mapper/root`, so both are resolved. All of it is in memory.
fn device_names(dev: &Path, mountinfo: &str) -> DeviceNames {
    let resolved: Vec<(String, PathBuf)> = sources(mountinfo)
        .filter_map(|source| {
            let device = fs::canonicalize(dev.join(source.strip_prefix("/dev/")?)).ok()?;
            Some((source, device))
        })
        .collect();
    let named = |directory: &str| {
        let values = links(&dev.join("disk").join(directory));
        let known = resolved
            .iter()
            .filter_map(|(source, device)| Some((source.clone(), values.get(device)?.clone())));
        known.collect::<Vec<_>>()
    };
    DeviceNames::new(named("by-uuid"), named("by-label"))
}

/// The name of each link in `directory`, by the device it leads to.
fn links(directory: &Path) -> HashMap<PathBuf, String> {
    let entries = fs::read_dir(directory).into_iter().flatten().flatten();
    entries
        .filter_map(|entry| {
            let device = fs::canonicalize(entry.path()).ok()?;
            Some((device, entry.file_name().into_string().ok()?))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn a_mapped_source_finds_the_names_of_the_device_behind_it() {
        let dev = tempfile::tempdir().unwrap();
        let path = |name: &str| dev.path().join(name);
        for directory in ["mapper", "disk/by-uuid", "disk/by-label"] {
            fs::create_dir_all(path(directory)).unwrap();
        }
        fs::write(path("dm-0"), "").unwrap();
        fs::write(path("sdb1"), "").unwrap();
        symlink("../dm-0", path("mapper/root")).unwrap();
        symlink("../../dm-0", path("disk/by-uuid/1234-abcd")).unwrap();
        symlink("../../dm-0", path("disk/by-label/Fast\\x20disk")).unwrap();

        let table = |source: &str| {
            let mountinfo = format!("1 0 0:31 /@ / rw - btrfs {source} rw\n");
            MountTable::parse(&mountinfo, &device_names(dev.path(), &mountinfo))
        };
        let of = |table: &MountTable| {
            let mount = table.holding(Path::new("/")).unwrap();
            (mount.drive.id(), mount.label.clone())
        };
        let mapped = of(&table("/dev/mapper/root"));
        assert_eq!(mapped, of(&table("/dev/dm-0")));
        assert_eq!(mapped.1.as_deref(), Some("Fast disk"));
        assert_ne!(mapped.0, of(&table("/dev/sdb1")).0);
    }
}
