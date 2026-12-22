//! Exclusive ownership of a serving bridge's state directories.

use build_bridge::config::BridgeConfig;
use rustix::fs::{fcntl_lock, FlockOperation};
use rustix::io::Errno;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

const LOCK_FILE: &str = "bridge-instance.lock";

/// Normally the task store and upload ledger share the channel's state root.
/// An overridden task directory can move them to another state root. Lock
/// that root as well, accounting for path aliases.
pub(super) fn acquire(config: &BridgeConfig) -> Result<Vec<File>, String> {
    let state_root = prepare_directory(&config.state_root)?;
    let mut locks = vec![lock_directory(&state_root)?];
    let task_state_root = config.task_state_root();
    if task_state_root != config.state_root {
        let task_state_root = prepare_directory(task_state_root)?;
        if task_state_root != state_root {
            locks.push(lock_directory(&task_state_root)?);
        }
    }
    Ok(locks)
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
    // child still has a copy of the descriptor. The lock filename stays put
    // so every contender opens the same inode.
    match fcntl_lock(&file, FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => Ok(file),
        Err(Errno::ACCESS | Errno::AGAIN) => Err(format!(
            "another bridge is serving state directory {}",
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
