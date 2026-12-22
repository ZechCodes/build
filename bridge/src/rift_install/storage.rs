//! What is already known about the filesystem checkouts would be made on.
//! Only a filesystem that certainly cannot clone is a blocker. Any other is
//! decided by the first checkout, which is the only real test.

use std::path::Path;

/// Why checkouts under `root` cannot be copy-on-write, when that is certain.
/// `root` is where checkouts go, wherever the CLI itself is installed.
pub(crate) fn blocker(root: &Path) -> Option<String> {
    let existing = root.ancestors().find(|ancestor| ancestor.exists())?;
    let name = without_clones(existing)?;
    Some(format!(
        "Build keeps its checkouts on {name} storage, which cannot make copy-on-write copies. Rift needs {REQUIRED}"
    ))
}

#[cfg(target_os = "macos")]
const REQUIRED: &str = "APFS";
#[cfg(not(target_os = "macos"))]
const REQUIRED: &str = "a filesystem such as Btrfs or XFS with reflinks";

#[cfg(target_os = "linux")]
fn without_clones(path: &Path) -> Option<String> {
    linux_name(rustix::fs::statfs(path).ok()?.f_type as u32).map(str::to_string)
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
fn without_clones(path: &Path) -> Option<String> {
    let stat = rustix::fs::statfs(path).ok()?;
    let name: Vec<u8> = stat
        .f_fstypename
        .iter()
        .map(|byte| *byte as u8)
        .take_while(|byte| *byte != 0)
        .collect();
    macos_name(&name)
}

/// Rift supports only APFS on macOS, so any other named type is a mismatch.
/// A volume that does not name its type is unknown, not a mismatch.
#[cfg(any(target_os = "macos", test))]
fn macos_name(name: &[u8]) -> Option<String> {
    match name {
        b"" | b"apfs" => None,
        b"hfs" => Some("Mac OS Extended".to_string()),
        b"msdos" => Some("FAT".to_string()),
        b"exfat" => Some("exFAT".to_string()),
        other => Some(String::from_utf8_lossy(other).into_owned()),
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn without_clones(_path: &Path) -> Option<String> {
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
    fn on_macos_every_known_volume_but_apfs_is_a_blocker() {
        assert_eq!(macos_name(b"hfs").as_deref(), Some("Mac OS Extended"));
        assert_eq!(macos_name(b"smbfs").as_deref(), Some("smbfs"));
        assert_eq!(macos_name(b"apfs"), None);
        assert_eq!(macos_name(b""), None, "an unnamed volume is unknown");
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
