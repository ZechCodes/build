//! Remembers which Rift executables passed the CLI help probes, so the
//! periodic projection does not fork four children per project on every pass.
//!
//! Only a pass is remembered, keyed by the resolved absolute path and the
//! file's identity. A missing executable, a failed probe and any search path
//! that a child could resolve differently per working directory (unset PATH,
//! an empty or relative entry, a relative program path) are probed every time,
//! exactly as before. No lock is held while probing.

use std::ffi::OsStr;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

const CAPACITY: usize = 16;

static VERIFIED: Mutex<Vec<ExecutableIdentity>> = Mutex::new(Vec::new());

#[derive(Debug, PartialEq, Eq)]
struct ExecutableIdentity {
    path: PathBuf,
    device: u64,
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl ExecutableIdentity {
    fn of(path: &Path) -> Option<Self> {
        let metadata = std::fs::metadata(path).ok()?;
        Some(Self {
            path: path.to_path_buf(),
            device: metadata.dev(),
            inode: metadata.ino(),
            size: metadata.size(),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }
}

/// Run `probe` unless this exact executable already passed it. A pass is
/// stored only when the executable's identity is unchanged across the probe.
pub(super) fn verified(
    executable: &OsStr,
    dir: &Path,
    probe: impl Fn(&OsStr, &Path) -> Result<(), String>,
) -> Result<(), String> {
    let search_path = std::env::var_os("PATH");
    let Some(identity) = resolve(executable, search_path.as_deref())
        .as_deref()
        .and_then(ExecutableIdentity::of)
    else {
        return probe(executable, dir);
    };
    if remembered(&identity) {
        return Ok(());
    }
    probe(identity.path.as_os_str(), dir)?;
    if ExecutableIdentity::of(&identity.path).as_ref() == Some(&identity) {
        remember(identity);
    }
    Ok(())
}

/// The absolute file the child's exec would run, when that cannot depend on
/// the child's working directory.
fn resolve(executable: &OsStr, search_path: Option<&OsStr>) -> Option<PathBuf> {
    let program = Path::new(executable);
    if executable.as_encoded_bytes().contains(&b'/') {
        return program.is_absolute().then(|| program.to_path_buf());
    }
    let entries: Vec<PathBuf> = std::env::split_paths(search_path?).collect();
    if !entries.iter().all(|entry| entry.is_absolute()) {
        return None;
    }
    entries
        .into_iter()
        .map(|entry| entry.join(program))
        .find(|candidate| is_executable_file(candidate))
}

fn is_executable_file(path: &Path) -> bool {
    path.is_file() && rustix::fs::access(path, rustix::fs::Access::EXEC_OK).is_ok()
}

fn remembered(identity: &ExecutableIdentity) -> bool {
    VERIFIED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .contains(identity)
}

fn remember(identity: ExecutableIdentity) {
    let mut verified = VERIFIED.lock().unwrap_or_else(PoisonError::into_inner);
    if verified.contains(&identity) {
        return;
    }
    if verified.len() == CAPACITY {
        verified.remove(0);
    }
    verified.push(identity);
}
