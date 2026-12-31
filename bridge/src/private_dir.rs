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

/// Remove write access for other accounts on an owned, real directory. If
/// startup already locked it, the configured name must still name that inode.
pub(crate) fn remove_other_writers(path: &Path, locked: Option<&File>) -> io::Result<()> {
    if let Some(directory) = locked {
        return repair_directory(path, directory);
    }
    let directory = match open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(directory) => File::from(directory),
        Err(Errno::NOENT) => return Ok(()), // The identity writer will create it privately.
        Err(error) => return Err(error.into()),
    };
    repair_directory(path, &directory)
}

fn repair_directory(path: &Path, directory: &File) -> io::Result<()> {
    let entry = fs::symlink_metadata(path)?;
    let opened = directory.metadata()?;
    if !entry.is_dir() || (entry.dev(), entry.ino()) != (opened.dev(), opened.ino()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the configured path is a symlink or the directory changed",
        ));
    }
    if opened.uid() != rustix::process::geteuid().as_raw() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "directory has a different owner",
        ));
    }
    let mode = opened.mode() & 0o7777;
    if mode & 0o022 != 0 {
        directory.set_permissions(Permissions::from_mode(mode & !0o022))?;
    }
    Ok(())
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

        assert!(remove_other_writers(&original, Some(&locked)).is_err());
        for path in [original, renamed] {
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o775
            );
        }
    }
}
