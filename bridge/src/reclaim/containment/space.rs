//! Account for file blocks that are not shared with another inode.
use super::{fd_stat, open_file, Budget};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, RawFd};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DiskSpace {
    pub bytes: u64,
    pub upper_limit: bool,
}

impl DiskSpace {
    pub(super) fn known(bytes: u64) -> Self {
        Self {
            bytes,
            upper_limit: false,
        }
    }

    pub(crate) fn add(&mut self, other: Self) {
        self.bytes = self.bytes.saturating_add(other.bytes);
        self.upper_limit |= other.upper_limit;
    }
}

#[derive(Default)]
pub(super) struct WalkCounter {
    counter: Counter,
    totals: [DiskSpace; 2],
    links: HashMap<(libc::dev_t, libc::ino_t), LinkedFile>,
}

struct LinkedFile {
    links: libc::nlink_t,
    seen: libc::nlink_t,
    kept: bool,
    consistent: bool,
    size: DiskSpace,
}

impl WalkCounter {
    pub(super) fn directory(&mut self, stat: &libc::stat, discarded: bool) {
        self.totals[usize::from(discarded)].add(DiskSpace::known(
            (stat.st_blocks as u64).saturating_mul(512),
        ));
    }

    pub(super) fn entry(
        &mut self,
        parent: RawFd,
        name: &OsStr,
        stat: &libc::stat,
        discarded: bool,
        budget: &Budget,
    ) {
        if stat.st_nlink <= 1 {
            self.totals[usize::from(discarded)]
                .add(self.counter.measure(parent, name, stat, budget));
            return;
        }
        let linked = self
            .links
            .entry((stat.st_dev, stat.st_ino))
            .or_insert(LinkedFile {
                links: stat.st_nlink,
                seen: 0,
                kept: false,
                consistent: true,
                size: DiskSpace::default(),
            });
        linked.seen = linked.seen.saturating_add(1);
        linked.kept |= !discarded;
        linked.consistent &= linked.links == stat.st_nlink;
        if linked.consistent && linked.seen == linked.links {
            linked.size = self.counter.measure(parent, name, stat, budget);
        }
    }

    pub(super) fn finish(mut self) -> [DiskSpace; 2] {
        // An inode with links outside the tree contributes nothing. If all
        // links are inside, one kept name is enough to keep its data.
        for linked in self.links.into_values() {
            if linked.consistent && linked.seen == linked.links {
                self.totals[usize::from(!linked.kept)].add(linked.size);
            }
        }
        self.totals
    }
}

#[derive(Default)]
pub(super) struct Counter {
    unsupported: HashSet<libc::dev_t>,
}

impl Counter {
    pub(super) fn entry(
        &mut self,
        parent: RawFd,
        name: &OsStr,
        stat: &libc::stat,
        budget: &Budget,
    ) -> DiskSpace {
        if stat.st_nlink > 1 {
            return DiskSpace::known(0);
        }
        self.measure(parent, name, stat, budget)
    }

    fn measure(
        &mut self,
        parent: RawFd,
        name: &OsStr,
        stat: &libc::stat,
        budget: &Budget,
    ) -> DiskSpace {
        let allocated = (stat.st_blocks as u64).saturating_mul(512);
        if allocated == 0 || stat.st_mode & libc::S_IFMT != libc::S_IFREG {
            return DiskSpace::known(allocated);
        }
        let fallback = DiskSpace {
            bytes: allocated,
            upper_limit: true,
        };
        let device = stat.st_dev;
        if self.unsupported.contains(&device) {
            return fallback;
        }
        match shared_bytes(parent, name, stat, budget) {
            Ok(Some(shared)) => DiskSpace::known(allocated.saturating_sub(shared)),
            Err(error)
                if error.kind() == io::ErrorKind::Unsupported
                    || error.raw_os_error() == Some(libc::ENOTTY) =>
            {
                self.unsupported.insert(device);
                fallback
            }
            _ => fallback,
        }
    }
}

fn shared_bytes(
    parent: RawFd,
    name: &OsStr,
    stat: &libc::stat,
    budget: &Budget,
) -> io::Result<Option<u64>> {
    let file = File::from(open_file(parent, name)?);
    let info = fd_stat(file.as_raw_fd())?;
    // A new file at this name cannot supply the original inode's extents.
    if info.st_mode & libc::S_IFMT != libc::S_IFREG
        || info.st_dev != stat.st_dev
        || info.st_ino != stat.st_ino
        || info.st_nlink != stat.st_nlink
        || info.st_blocks != stat.st_blocks
    {
        return Ok(None);
    }
    fiemap::shared(&file, budget)
}

#[cfg(not(target_os = "linux"))]
mod fiemap {
    use super::*;

    pub(super) fn shared(_: &File, _: &Budget) -> io::Result<Option<u64>> {
        Err(io::ErrorKind::Unsupported.into())
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::sync::{atomic::AtomicBool, Arc};
    use std::time::Duration;

    #[test]
    fn suspension_space_marks_allocated_bytes_as_upper_limit_without_fiemap() {
        let Ok(temp) = tempfile::tempdir_in("/dev/shm") else {
            eprintln!("tmpfs fixture unavailable");
            return;
        };
        let directory = File::open(temp.path()).unwrap();
        if rustix::fs::fstatfs(&directory).unwrap().f_type != libc::TMPFS_MAGIC {
            eprintln!("/dev/shm is not tmpfs");
            return;
        }
        std::fs::write(temp.path().join("data"), vec![42; 8192]).unwrap();
        let name = OsStr::new("data");
        let stat = super::super::child_stat(directory.as_raw_fd(), name).unwrap();
        let budget = Budget::new(
            100,
            Duration::from_secs(1),
            Arc::new(AtomicBool::new(false)),
        );
        let space = Counter::default().entry(directory.as_raw_fd(), name, &stat, &budget);
        assert_eq!(space.bytes, (stat.st_blocks as u64) * 512);
        assert!(space.bytes >= 8192);
        assert!(space.upper_limit);
    }
}

#[cfg(target_os = "linux")]
mod fiemap {
    use super::*;

    const EXTENTS: usize = 32;
    const LAST: u32 = 0x0001;
    const UNWRITTEN: u32 = 0x0800;
    const SHARED: u32 = 0x2000;
    const MAPPED_FLAGS: u32 = LAST | UNWRITTEN | SHARED;

    #[repr(C)]
    #[derive(Default)]
    struct Header {
        start: u64,
        length: u64,
        flags: u32,
        mapped: u32,
        capacity: u32,
        reserved: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Extent {
        logical: u64,
        physical: u64,
        length: u64,
        reserved64: [u64; 2],
        flags: u32,
        reserved: [u32; 3],
    }

    #[repr(C)]
    #[derive(Default)]
    struct Map {
        header: Header,
        extents: [Extent; EXTENTS],
    }

    const FS_IOC_FIEMAP: rustix::ioctl::Opcode =
        rustix::ioctl::opcode::read_write::<Header>(b'f', 11);

    pub(super) fn shared(file: &File, budget: &Budget) -> io::Result<Option<u64>> {
        let mut start = 0;
        let mut shared = 0u64;
        loop {
            if budget.check().is_err() {
                return Ok(None);
            }
            let map = read(file, start)?;
            let Some(extents) = map.extents.get(..map.header.mapped as usize) else {
                return Ok(None);
            };
            let Some(last) = extents.last() else {
                return Ok(Some(shared));
            };
            for extent in extents {
                // Unknown, delayed, inline and encoded data cannot safely
                // be subtracted from the allocated block count.
                if extent.flags & !MAPPED_FLAGS != 0 {
                    return Ok(None);
                }
                if extent.flags & SHARED != 0 {
                    shared = shared.saturating_add(extent.length);
                }
            }
            if last.flags & LAST != 0 {
                return Ok(Some(shared));
            }
            let next = last.logical.saturating_add(last.length);
            if next <= start || next == u64::MAX {
                return Ok(None);
            }
            start = next;
        }
    }

    fn read(file: &File, start: u64) -> io::Result<Map> {
        let mut map = Map {
            header: Header {
                start,
                length: u64::MAX - start,
                capacity: EXTENTS as u32,
                ..Header::default()
            },
            ..Map::default()
        };
        // SAFETY: FIEMAP uses a C header and a trailing extent array. The
        // request encodes the header size and declares the full array capacity.
        unsafe {
            rustix::ioctl::ioctl(
                file,
                rustix::ioctl::Updater::<FS_IOC_FIEMAP, Map>::new(&mut map),
            )?;
        }
        Ok(map)
    }
}
