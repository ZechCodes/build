//! What every install into a folder Build owns shares: one attempt at a time,
//! and a private staging folder that never outlives its attempt.

use std::fs;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

const STAGING_PREFIX: &str = ".staging-";

#[derive(Debug)]
pub(crate) enum LockError {
    /// Another attempt holds the folder.
    Busy,
    Storage(std::io::Error),
}

/// Held for the whole placement, across bridges sharing the folder.
pub(crate) struct InstallLock(fs::File);

impl InstallLock {
    pub(crate) fn take(folder: &Path) -> Result<Self, LockError> {
        let file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(folder.join(".install.lock"))
            .map_err(LockError::Storage)?;
        rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive)
            .map_err(|_| LockError::Busy)?;
        Ok(Self(file))
    }
}

impl Drop for InstallLock {
    fn drop(&mut self) {
        // A forked child can retain the file description until it execs.
        // Explicitly release the flock when this attempt finishes placement.
        while rustix::fs::flock(&self.0, rustix::fs::FlockOperation::Unlock)
            == Err(rustix::io::Errno::INTR)
        {}
    }
}

/// A private folder beside the destination, removed however the attempt ends.
pub(crate) struct Staging(PathBuf);

impl Staging {
    pub(crate) fn create(folder: &Path) -> std::io::Result<Self> {
        let path = folder.join(format!("{STAGING_PREFIX}{}", uuid::Uuid::new_v4()));
        crate::private_dir::create_all(&path)?;
        Ok(Self(path))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// What a bridge that died mid-install left. Called under the install lock,
/// so no live attempt owns any of it.
pub(crate) fn remove_abandoned_staging(folder: &Path) -> std::io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let staged = entry
            .file_name()
            .to_string_lossy()
            .starts_with(STAGING_PREFIX);
        if staged && entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{InstallLock, LockError};

    #[test]
    fn releasing_the_install_lock_allows_retry_with_a_retained_descriptor() {
        let bin = tempfile::tempdir().unwrap();
        let held = InstallLock::take(bin.path()).unwrap();
        // Like a child suspended before exec, the duplicate retains the open
        // file description even after the owning attempt closes its handle.
        let retained = held.0.try_clone().unwrap();
        assert!(matches!(
            InstallLock::take(bin.path()),
            Err(LockError::Busy)
        ));
        drop(held);
        let next = InstallLock::take(bin.path());
        drop(retained);
        next.expect("the previous install has finished");
    }
}
