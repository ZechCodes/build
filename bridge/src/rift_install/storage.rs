//! What is already known about the filesystem checkouts would be made on.
//! Only a filesystem that certainly cannot clone is a blocker. Any other is
//! decided by the first checkout, which is the only real test.

use std::path::Path;

/// Why checkouts under `root` cannot be copy-on-write, when that is certain.
pub(crate) fn blocker(root: &Path) -> Option<String> {
    let existing = root.ancestors().find(|ancestor| ancestor.exists())?;
    let name = without_clones(existing)?;
    Some(format!(
        "Build keeps its checkouts on {name} storage, which cannot make copy-on-write copies. Rift needs a filesystem such as Btrfs, XFS with reflinks, or APFS"
    ))
}

#[cfg(target_os = "linux")]
fn without_clones(path: &Path) -> Option<&'static str> {
    linux_name(rustix::fs::statfs(path).ok()?.f_type as u32)
}

/// Filesystem magic numbers from `linux/magic.h`.
#[cfg(target_os = "linux")]
fn linux_name(magic: u32) -> Option<&'static str> {
    match magic {
        0xEF53 => Some("ext4"),
        0x0102_1994 => Some("tmpfs"),
        0x4D44 => Some("FAT"),
        0x2011_BAB0 => Some("exFAT"),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn without_clones(path: &Path) -> Option<&'static str> {
    let stat = rustix::fs::statfs(path).ok()?;
    let name: Vec<u8> = stat
        .f_fstypename
        .iter()
        .map(|byte| *byte as u8)
        .take_while(|byte| *byte != 0)
        .collect();
    match name.as_slice() {
        b"hfs" => Some("Mac OS Extended"),
        b"msdos" => Some("FAT"),
        b"exfat" => Some("exFAT"),
        _ => None,
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn without_clones(_path: &Path) -> Option<&'static str> {
    None
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn only_filesystems_that_cannot_clone_are_blockers() {
        assert_eq!(linux_name(0xEF53), Some("ext4"));
        assert_eq!(linux_name(0x0102_1994), Some("tmpfs"));
        for undecided in [0x9123_683E, 0x5846_5342, 0x2FC1_2FC1, 0x6969] {
            assert_eq!(linux_name(undecided), None, "{undecided:#x}");
        }
    }

    #[test]
    fn storage_that_does_not_exist_yet_is_judged_by_its_parent() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            blocker(&dir.path().join("not/yet")),
            blocker(dir.path()),
            "the nearest existing folder answers"
        );
    }
}
