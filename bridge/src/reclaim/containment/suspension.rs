//! Descriptor-relative moves for the suspension journal.
use super::*;

impl ValidatedBoundary {
    pub(crate) fn suspension_current(&self) -> io::Result<()> {
        self.ensure_current()
    }

    pub(crate) fn suspension_sync(&self) -> io::Result<()> {
        sync_directory(&self.root)
    }

    pub(crate) fn suspension_available(&self) -> io::Result<u64> {
        let stat = rustix::fs::fstatvfs(&self.root)?;
        Ok(stat.f_bavail.saturating_mul(stat.f_frsize))
    }

    pub(crate) fn suspension_mkdir(&self, path: &Path) -> io::Result<()> {
        let (parent, name) = self.suspension_parent(path)?;
        rustix::fs::mkdirat(&parent, name, rustix::fs::Mode::RWXU)?;
        sync_directory(&parent)
    }

    pub(crate) fn suspension_parents(&self, path: &Path) -> io::Result<()> {
        self.ensure_current()?;
        if !normal_components(path) {
            return Err(refused());
        }
        let mut current = self.root.try_clone()?;
        let parent = path.parent().ok_or_else(refused)?;
        for name in parent.iter() {
            let next = match open_child(current.as_raw_fd(), name) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    rustix::fs::mkdirat(&current, name, rustix::fs::Mode::RWXU)?;
                    sync_directory(&current)?;
                    open_child(current.as_raw_fd(), name)?
                }
                result => result?,
            };
            same_volume(&self.root, &next)?;
            current = next;
        }
        Ok(())
    }

    pub(crate) fn suspension_move(&self, from: &Path, to: &Path) -> io::Result<()> {
        let (source, name) = self.suspension_parent(from)?;
        let (destination, target) = self.suspension_parent(to)?;
        rename_child_no_replace(source.as_raw_fd(), name, destination.as_raw_fd(), target)?;
        sync_directory(&source)?;
        sync_directory(&destination)
    }

    pub(crate) fn suspension_open_file(&self, path: &Path) -> io::Result<std::fs::File> {
        let (parent, name) = self.suspension_parent(path)?;
        let file = open_file(parent.as_raw_fd(), name)?;
        same_volume(&self.root, &file)?;
        Ok(file.into())
    }

    pub(crate) fn suspension_set_mode(&self, path: &Path, inode: u64, mode: u32) -> io::Result<()> {
        let (parent, name) = self.suspension_parent(path)?;
        let child = open_child(parent.as_raw_fd(), name)?;
        same_volume(&self.root, &child)?;
        if file_id(child.as_raw_fd())?.inode != inode {
            return Err(refused());
        }
        let mode = (mode & 0o7777) as rustix::fs::RawMode;
        rustix::fs::fchmod(&child, rustix::fs::Mode::from_bits_truncate(mode))?;
        sync_directory(&child)
    }

    pub(crate) fn suspension_remove(&self, path: &Path, budget: &Budget) -> io::Result<u64> {
        let (parent, name) = match self.suspension_parent(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
            result => result?,
        };
        match remove_entry(&parent, name, budget, 0, &mut None) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(0),
            result => {
                sync_directory(&parent)?;
                result.map(|size| size.bytes)
            }
        }
    }

    pub(crate) fn suspension_rmdir(&self, path: &Path) -> io::Result<()> {
        let (parent, name) = self.suspension_parent(path)?;
        unlink_child(parent.as_raw_fd(), name, true)?;
        sync_directory(&parent)
    }

    pub(crate) fn suspension_remove_pinned(
        &self,
        path: &Path,
        budget: &Budget,
        device: u64,
        inode: u64,
    ) -> io::Result<DiskSpace> {
        let (parent, name) = self.suspension_parent(path)?;
        let child = open_child(parent.as_raw_fd(), name)?;
        let id = file_id(child.as_raw_fd())?;
        if id.device != device || id.inode != inode {
            return Err(refused());
        }
        let mut counter = Some(space::Counter::default());
        let freed = remove_directory(&parent, &child, name, budget, 0, id, &mut counter)?;
        sync_directory(&parent)?;
        Ok(freed)
    }

    fn suspension_parent<'a>(&self, path: &'a Path) -> io::Result<(OwnedFd, &'a OsStr)> {
        self.ensure_current()?;
        if !normal_components(path) {
            return Err(refused());
        }
        let name = path.file_name().ok_or_else(refused)?;
        let parent = open_relative(self.root.as_raw_fd(), path.parent().ok_or_else(refused)?)?;
        same_volume(&self.root, &parent)?;
        Ok((parent, name))
    }
}

fn sync_directory(fd: &OwnedFd) -> io::Result<()> {
    std::fs::File::from(fd.try_clone()?).sync_all()
}

fn same_volume(parent: &OwnedFd, child: &OwnedFd) -> io::Result<()> {
    if file_id(parent.as_raw_fd())?.device != file_id(child.as_raw_fd())?.device {
        return Err(refused());
    }
    #[cfg(target_os = "linux")]
    if let (Some(parent), Some(child)) = (mount_id(parent), mount_id(child)) {
        if parent != child {
            return Err(refused());
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn mount_id(fd: &OwnedFd) -> Option<u64> {
    use rustix::fs::{statx, AtFlags, StatxFlags};
    let stat = statx(fd, "", AtFlags::EMPTY_PATH, StatxFlags::MNT_ID).ok()?;
    (stat.stx_mask & StatxFlags::MNT_ID.bits() != 0).then_some(stat.stx_mnt_id)
}

fn remove_entry(
    parent: &OwnedFd,
    name: &OsStr,
    budget: &Budget,
    depth: usize,
    counter: &mut Option<space::Counter>,
) -> io::Result<DiskSpace> {
    if depth >= 256 {
        return Err(refused());
    }
    budget.spend().map_err(|_| refused())?;
    let raw = parent.as_raw_fd();
    let stat = child_stat(raw, name)?;
    if stat.st_mode & libc::S_IFMT == libc::S_IFDIR {
        let child = open_child(raw, name)?;
        let id = file_id(child.as_raw_fd())?;
        return remove_directory(parent, &child, name, budget, depth, id, counter);
    }
    let bytes = counter.as_mut().map_or_else(
        || {
            DiskSpace::known(if stat.st_nlink == 1 {
                (stat.st_blocks as u64).saturating_mul(512)
            } else {
                0
            })
        },
        |counter| counter.entry(raw, name, &stat, budget),
    );
    unlink_child(raw, name, false)?;
    Ok(bytes)
}

fn remove_directory(
    parent: &OwnedFd,
    child: &OwnedFd,
    name: &OsStr,
    budget: &Budget,
    depth: usize,
    initial: FileId,
    counter: &mut Option<space::Counter>,
) -> io::Result<DiskSpace> {
    same_volume(parent, child)?;
    let mut bytes = DiskSpace::known(fd_blocks(child.as_raw_fd())?);
    for name in directory_names(child.as_raw_fd(), budget)? {
        bytes.add(remove_entry(child, &name, budget, depth + 1, counter)?);
    }
    let current = open_child(parent.as_raw_fd(), name)?;
    if file_id(current.as_raw_fd())? != initial {
        return Err(refused());
    }
    unlink_child(parent.as_raw_fd(), name, true)?;
    Ok(bytes)
}
