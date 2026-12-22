//! Which Rift program Build runs. Capability checks and every checkout
//! operation ask here each time, so a bridge that is already running finds a
//! new install, and a check never vouches for a different program than the one
//! that makes the checkout.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const PROGRAM: &str = "rift";

static MANAGED: OnceLock<PathBuf> = OnceLock::new();

/// Record where Build keeps the Rift it installs. Called once at startup,
/// whether or not the file exists yet.
pub fn set_managed_rift(path: PathBuf) {
    let _ = MANAGED.set(path);
}

/// The program to run: the user's own `rift` when there is one, then the one
/// Build installed, then the bare name so a missing CLI reads as missing.
pub(crate) fn rift_executable() -> OsString {
    resolve(
        std::env::var_os("PATH").as_deref(),
        MANAGED.get().map(PathBuf::as_path),
    )
}

/// The user's own `rift`, usable or not. Build never installs beside one.
pub(crate) fn existing_rift() -> Option<PathBuf> {
    on_search_path(std::env::var_os("PATH").as_deref())
}

fn resolve(search_path: Option<&OsStr>, managed: Option<&Path>) -> OsString {
    if on_search_path(search_path).is_some() {
        return PROGRAM.into();
    }
    managed
        .filter(|path| path.is_file())
        .map_or_else(|| PROGRAM.into(), |path| path.as_os_str().to_owned())
}

/// A file that cannot be executed and a dangling link both count: somebody
/// put them there, so they are explained rather than hidden by a fallback.
/// Relative entries mean a different file in every project and are skipped.
fn on_search_path(search_path: Option<&OsStr>) -> Option<PathBuf> {
    std::env::split_paths(search_path?)
        .filter(|entry| entry.is_absolute())
        .map(|entry| entry.join(PROGRAM))
        .find(|candidate| std::fs::symlink_metadata(candidate).is_ok() && !candidate.is_dir())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    struct Fixture {
        dir: tempfile::TempDir,
        managed: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            std::fs::create_dir(dir.path().join("bin")).unwrap();
            let managed = dir.path().join("managed-rift");
            Self { dir, managed }
        }

        fn bin(&self) -> PathBuf {
            self.dir.path().join("bin")
        }

        fn resolved(&self) -> OsString {
            resolve(Some(self.bin().as_os_str()), Some(&self.managed))
        }
    }

    #[test]
    fn a_new_managed_install_is_found_on_the_next_call() {
        let fixture = Fixture::new();
        assert_eq!(fixture.resolved(), "rift");
        std::fs::write(&fixture.managed, "managed").unwrap();
        assert_eq!(fixture.resolved(), fixture.managed.as_os_str());
    }

    #[test]
    fn the_users_own_rift_wins_even_when_it_cannot_run() {
        let fixture = Fixture::new();
        std::fs::write(&fixture.managed, "managed").unwrap();

        std::fs::write(fixture.bin().join("rift"), "not executable").unwrap();
        assert_eq!(fixture.resolved(), "rift");

        std::fs::remove_file(fixture.bin().join("rift")).unwrap();
        std::os::unix::fs::symlink("missing", fixture.bin().join("rift")).unwrap();
        assert_eq!(fixture.resolved(), "rift");
    }

    #[test]
    fn a_folder_named_rift_and_relative_entries_are_not_installs() {
        let fixture = Fixture::new();
        std::fs::write(&fixture.managed, "managed").unwrap();
        std::fs::create_dir(fixture.bin().join("rift")).unwrap();
        assert_eq!(fixture.resolved(), fixture.managed.as_os_str());
        assert_eq!(on_search_path(Some(OsStr::new(".:bin"))), None);
        assert_eq!(on_search_path(None), None);
    }
}
