use std::fs::{self, File, Permissions};
use std::io;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;

use rustix::fs::{open, Mode, OFlags};
use rustix::io::Errno;

/// Create missing directories with owner-only permissions on Unix.
pub(crate) fn create_all(path: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

pub(crate) enum RepairOutcome {
    Complete,
    Symlink,
}

/// Make an owned, real directory owner-only. If startup already locked it,
/// the configured name must still name that inode.
pub(crate) fn make_owner_only(path: &Path, locked: Option<&File>) -> io::Result<RepairOutcome> {
    if let Some(directory) = locked {
        return repair_directory(path, directory);
    }
    let directory = match open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(directory) => File::from(directory),
        Err(Errno::NOENT) => return Ok(RepairOutcome::Complete), // Identity will create it privately.
        Err(Errno::LOOP | Errno::NOTDIR)
            if fs::symlink_metadata(path).is_ok_and(|entry| entry.is_symlink()) =>
        {
            return Ok(RepairOutcome::Symlink);
        }
        Err(error) => return Err(error.into()),
    };
    repair_directory(path, &directory)
}

fn repair_directory(path: &Path, directory: &File) -> io::Result<RepairOutcome> {
    let entry = fs::symlink_metadata(path)?;
    if entry.is_symlink() {
        return Ok(RepairOutcome::Symlink);
    }
    let opened = directory.metadata()?;
    if !entry.is_dir() || (entry.dev(), entry.ino()) != (opened.dev(), opened.ino()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the configured directory changed",
        ));
    }
    if opened.uid() != rustix::process::geteuid().as_raw() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "directory has a different owner",
        ));
    }
    let mode = opened.mode() & 0o7777;
    if mode & 0o077 != 0 {
        directory.set_permissions(Permissions::from_mode(mode & !0o077))?;
    }
    Ok(RepairOutcome::Complete)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replaced_channel_root_is_not_repaired_under_the_old_lock() {
        let home = crate::test_support::private_tempdir();
        let original = home.path().join("state");
        let renamed = home.path().join("moved");
        fs::create_dir(&original).unwrap();
        fs::set_permissions(&original, Permissions::from_mode(0o775)).unwrap();
        let locked = File::open(&original).unwrap();
        fs::rename(&original, &renamed).unwrap();
        fs::create_dir(&original).unwrap();
        fs::set_permissions(&original, Permissions::from_mode(0o775)).unwrap();

        assert!(make_owner_only(&original, Some(&locked)).is_err());
        for path in [original, renamed] {
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o775
            );
        }
    }
}
