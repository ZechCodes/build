//! Exclusive ownership of a serving bridge's state directories.

use build_bridge::config::BridgeConfig;
use rustix::fs::{fcntl_lock, open, openat, FlockOperation, Mode, OFlags};
use rustix::io::Errno;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

const LOCK_FILE: &str = "bridge-instance.lock";

/// Lock the channel state, the configured task-state root that holds the
/// upload ledger, and the resolved task store's parent. Return the resolved
/// task directory and the channel directory descriptor for later repairs.
pub(super) fn acquire(config: &BridgeConfig) -> Result<(Vec<File>, PathBuf, File), String> {
    let tasks_dir = config
        .resolve_tasks_dir()
        .map_err(|error| lock_error(config.task_state_root(), error))?;
    config
        .create_state_root()
        .map_err(|error| lock_error(&config.state_root, error))?;
    let store_root = tasks_dir.parent().unwrap_or(&tasks_dir);
    let channel = StateDirectory::open(&config.state_root)?;
    let mut locked = HashSet::from([channel.identity]);
    let mut locks = vec![channel.lock()?];
    for root in [config.task_state_root(), store_root] {
        let directory = StateDirectory::open(root)?;
        if locked.insert(directory.identity) {
            locks.push(directory.lock()?);
        }
    }
    config.repair_state_root(Some(&channel.directory));
    Ok((locks, tasks_dir, channel.directory))
}

struct StateDirectory {
    path: PathBuf,
    directory: File,
    identity: (u64, u64),
}

impl StateDirectory {
    fn open(path: &Path) -> Result<Self, String> {
        let resolved = fs::create_dir_all(path)
            .and_then(|()| fs::canonicalize(path))
            .map_err(|error| lock_error(path, error))?;
        let directory = File::from(
            open(
                &resolved,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .map_err(|error| lock_error(&resolved, error))?,
        );
        let metadata = directory
            .metadata()
            .map_err(|error| lock_error(&resolved, error))?;
        Ok(Self {
            path: resolved,
            directory,
            identity: (metadata.dev(), metadata.ino()),
        })
    }

    fn lock(&self) -> Result<File, String> {
        let file = File::from(
            openat(
                &self.directory,
                LOCK_FILE,
                OFlags::RDWR
                    | OFlags::CREATE
                    | OFlags::NOFOLLOW
                    | OFlags::NONBLOCK
                    | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR,
            )
            .map_err(|error| lock_error(&self.path, error))?,
        );
        lock_file(file, &self.path)
    }
}

fn lock_file(file: File, directory: &Path) -> Result<File, String> {
    let metadata = file
        .metadata()
        .map_err(|error| lock_error(directory, error))?;
    if !metadata.is_file() {
        return Err(lock_error(directory, "expected a regular lock file"));
    }
    // Process-owned record locks are released on exit even if a forked
    // child still has a copy of the descriptor. Closing any descriptor for
    // this file in the bridge releases the lock, so only this guard should
    // open it. Keep the filename in place so contenders open the same inode.
    match fcntl_lock(&file, FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => Ok(file),
        Err(Errno::ACCESS | Errno::AGAIN) => Err(format!(
            "another bridge is serving state directory {}. \
             To continue, stop the other bridge or its service first, or give this bridge its own state directory. \
             Keep {LOCK_FILE} in place. Starting after deleting it creates a new lock inode \
             and can let two bridges serve the same state.",
            directory.display()
        )),
        Err(error) => Err(lock_error(directory, io::Error::from(error))),
    }
}

fn lock_error(directory: &Path, error: impl std::fmt::Display) -> String {
    format!(
        "cannot lock state directory {}: {error}",
        directory.display()
    )
}
