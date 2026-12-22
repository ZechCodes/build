//! Exclusive ownership of a serving bridge's state directories.

use build_bridge::config::BridgeConfig;
use rustix::fs::{fcntl_lock, FlockOperation};
use rustix::io::Errno;
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const LOCK_FILE: &str = "bridge-instance.lock";

/// Lock the channel state, the configured task-state root that holds the
/// upload ledger, and the resolved task store's parent. Return the resolved
/// task directory so startup opens the same store it locked.
pub(super) fn acquire(config: &BridgeConfig) -> Result<(Vec<File>, PathBuf), String> {
    let tasks_dir = config
        .resolve_tasks_dir()
        .map_err(|error| lock_error(config.task_state_root(), error))?;
    let store_root = tasks_dir.parent().unwrap_or(&tasks_dir);
    let mut locked = HashSet::new();
    let mut locks = Vec::new();
    for root in [
        config.state_root.as_path(),
        config.task_state_root(),
        store_root,
    ] {
        let root = prepare_directory(root)?;
        let metadata = fs::metadata(&root).map_err(|error| lock_error(&root, error))?;
        if locked.insert((metadata.dev(), metadata.ino())) {
            locks.push(lock_directory(&root)?);
        }
    }
    Ok((locks, tasks_dir))
}

fn prepare_directory(directory: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(directory)
        .and_then(|()| fs::canonicalize(directory))
        .map_err(|error| lock_error(directory, error))
}

fn lock_directory(directory: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(directory.join(LOCK_FILE))
        .map_err(|error| lock_error(directory, error))?;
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
