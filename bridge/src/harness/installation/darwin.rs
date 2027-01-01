use super::{DynamicHarness, Path, PathBuf};

// launchd can start with only the system PATH. Prefer the native prefix,
// but check both in case Homebrew was migrated or installed elsewhere.
pub(super) fn bins(root: &Path) -> [PathBuf; 3] {
    let mut dirs = ["opt/homebrew/bin", "usr/local/bin", "usr/bin"];
    if cfg!(target_arch = "x86_64") {
        dirs.swap(0, 1);
    }
    dirs.map(|dir| root.join(dir))
}

// Homebrew links into bin. The shared resolver also recognizes the Pi
// formula's Cellar wrapper and opens its libexec package without running it.
pub(super) fn package(_root: &Path, _id: DynamicHarness) -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn launchd_fallback_covers_both_homebrew_prefixes() {
        let root = Path::new("/test");
        let dirs = bins(root);
        for prefix in ["opt/homebrew", "usr/local"] {
            assert!(dirs.contains(&root.join(prefix).join("bin")));
        }
        assert_eq!(
            dirs[0],
            root.join(if cfg!(target_arch = "aarch64") {
                "opt/homebrew/bin"
            } else {
                "usr/local/bin"
            })
        );
    }
}

#[cfg(test)]
#[test]
fn project_installer_precedes_both_homebrew_fallbacks() {
    use super::{tests::executable, Program, Search, NATIVE_FIXTURE};
    use std::ffi::OsStr;
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("user");
    let selected = executable(home.join(".opencode/bin/opencode"), NATIVE_FIXTURE);
    for dir in ["opt/homebrew", "usr/local"] {
        executable(root.path().join(dir).join("bin/opencode"), NATIVE_FIXTURE);
    }
    let search = Search::new(&home, OsStr::new("/usr/bin:/bin"), None, None, root.path());
    assert_eq!(
        search.find(DynamicHarness::OpenCode),
        Ok(Some(Program::Native(selected)))
    );
}
