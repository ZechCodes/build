//! Synthetic homes for native Pi and OpenCode. Mac jobs set TMPDIR to
//! their own short scratch directory to fit the Unix socket path limit.
use std::path::{Path, PathBuf};

pub fn scratch() -> PathBuf {
    #[cfg(target_os = "linux")]
    return "/var/tmp".into();
    #[cfg(target_os = "macos")]
    std::env::temp_dir()
}

pub fn check_root(home: &Path) {
    assert!(["/tmp", "/var/tmp"].iter().any(|path| {
        let base = std::fs::canonicalize(path).unwrap();
        home != base && home.starts_with(base)
    }));
}

#[cfg(target_os = "macos")]
pub fn install(home: &Path, key: &str, relative: &str) {
    let executable = std::fs::canonicalize(std::env::var_os(key).unwrap()).unwrap();
    let link = home.join(relative);
    std::fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(executable, link).unwrap();
}
