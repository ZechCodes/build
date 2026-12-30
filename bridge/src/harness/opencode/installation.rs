//! Locate existing native binaries using files alone. Package and version
//! managers may install or update as a side effect of invoking their shims.

use std::ffi::{OsStr, OsString};
use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

const NPM_EXECUTABLE: &str = "@opencode/cli/bin/opencode.exe";
pub(super) const MANAGER_PROGRAMS: [&str; 7] = ["mise", "rtx", "asdf", "node", "bun", "npm", "npx"];

pub(super) fn search_path() -> OsString {
    std::env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into())
}

pub(super) fn discover(home: &Path) -> Option<PathBuf> {
    find_native(
        home,
        &search_path(),
        std::env::var_os("MISE_DATA_DIR").as_deref().map(Path::new),
        std::env::var_os("XDG_DATA_HOME").as_deref().map(Path::new),
    )
}

pub(super) fn aliases_manager(candidate: &Path, resolved: &Path, path: &OsStr) -> io::Result<bool> {
    let native = fs::metadata(resolved)?;
    let mut directories = candidate
        .parent()
        .into_iter()
        .chain(resolved.parent())
        .map(Path::to_owned)
        .chain(std::env::split_paths(path).filter(|dir| dir.is_absolute()));
    Ok(directories.any(|dir| {
        MANAGER_PROGRAMS
            .iter()
            .filter_map(|name| fs::metadata(dir.join(name)).ok())
            .any(|manager| (manager.dev(), manager.ino()) == (native.dev(), native.ino()))
    }))
}

fn find_native(
    home: &Path,
    path: &OsStr,
    mise_data: Option<&Path>,
    xdg_data: Option<&Path>,
) -> Option<PathBuf> {
    std::env::split_paths(path)
        .filter(|directory| directory.is_absolute())
        .chain([home.join(".opencode/bin"), home.join(".local/bin")])
        .find_map(|directory| in_bin_directory(&directory, path))
        .or_else(|| in_mise(home, mise_data, xdg_data, path))
}

fn in_bin_directory(bin: &Path, path: &OsStr) -> Option<PathBuf> {
    candidate(&bin.join("opencode"), path).or_else(|| {
        let parent = bin.parent()?;
        let modules = match bin.file_name()?.to_str()? {
            ".bin" if parent.ends_with("node_modules") => parent.to_owned(),
            "bin" => parent.join("lib/node_modules"),
            _ => return None,
        };
        candidate(&modules.join(NPM_EXECUTABLE), path)
    })
}

fn in_mise(
    home: &Path,
    mise_data: Option<&Path>,
    xdg_data: Option<&Path>,
    path: &OsStr,
) -> Option<PathBuf> {
    let data = mise_data.filter(|path| path.is_absolute()).map_or_else(
        || {
            xdg_data
                .filter(|path| path.is_absolute())
                .map_or_else(|| home.join(".local/share/mise"), |path| path.join("mise"))
        },
        Path::to_owned,
    );
    let latest = data.join("installs/opencode/latest");
    [
        latest.join("bin/opencode"),
        latest.join("opencode"),
        latest.join("node_modules").join(NPM_EXECUTABLE),
    ]
    .iter()
    .find_map(|executable| candidate(executable, path))
}

fn candidate(binary: &Path, path: &OsStr) -> Option<PathBuf> {
    let binary = super::resolve_native_on_path(binary, path).ok()?;
    let name = binary.file_name()?.to_str()?;
    let native_name = matches!(name, "opencode" | "opencode.exe")
        || name.strip_prefix("opencode-").is_some_and(|suffix| {
            semver::Version::parse(suffix.strip_prefix('v').unwrap_or(suffix)).is_ok()
                || matches!(
                    suffix,
                    "linux-x64"
                        | "linux-arm64"
                        | "linux-x64-baseline"
                        | "linux-x64-musl"
                        | "linux-x64-baseline-musl"
                        | "linux-arm64-musl"
                )
        });
    native_name.then_some(binary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn executable(path: PathBuf, contents: &[u8]) -> PathBuf {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, contents).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    #[test]
    fn path_lookup_skips_wrappers_and_native_manager_shims() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        executable(home.join("wrappers/opencode"), b"#!/bin/sh\nexit 1\n");
        let mise = executable(home.join("managers/mise"), b"\x7fELF");
        symlink(&mise, home.join("managers/opencode")).unwrap();
        std::fs::create_dir(home.join("shims")).unwrap();
        std::fs::hard_link(&mise, home.join("shims/opencode")).unwrap();
        std::fs::create_dir(home.join("aliases")).unwrap();
        symlink(home.join("shims/opencode"), home.join("aliases/opencode")).unwrap();
        let path = std::env::join_paths([
            home.join("wrappers"),
            home.join("managers"),
            home.join("shims"),
            home.join("aliases"),
            home.join("selected"),
        ])
        .unwrap();
        assert_eq!(find_native(home, &path, None, None), None);
        assert!(super::super::resolve_native(&home.join("managers/opencode")).is_err());

        let native = executable(home.join("native/opencode-2.6.7"), b"\x7fELF");
        std::fs::create_dir(home.join("selected")).unwrap();
        symlink(&native, home.join("selected/opencode")).unwrap();
        assert_eq!(find_native(home, &path, None, None), Some(native));
    }

    #[test]
    fn a_manager_hard_link_is_skipped_before_a_later_native_install() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let manager = executable(home.join("managers/mise"), b"\x7fELF");
        let bin = home.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::hard_link(&manager, bin.join("mise")).unwrap();
        std::fs::hard_link(&manager, bin.join("opencode")).unwrap();
        assert!(
            super::super::resolve_native_on_path(&bin.join("opencode"), OsStr::new("")).is_err()
        );
        assert_eq!(find_native(home, OsStr::new(""), None, None), None);

        std::fs::remove_file(bin.join("mise")).unwrap();
        let native = executable(home.join("native/opencode"), b"\x7fELF");
        let path = std::env::join_paths([bin, home.join("native"), home.join("managers")]).unwrap();
        assert_eq!(find_native(home, &path, None, None), Some(native));
    }

    #[test]
    fn lookup_finds_an_existing_npm_native_file_behind_a_global_entry() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        executable(home.join("npm/bin/opencode"), b"#!/bin/sh\nexit 1\n");
        let native = executable(
            home.join("npm/lib/node_modules").join(NPM_EXECUTABLE),
            b"\x7fELF",
        );
        assert_eq!(
            find_native(home, home.join("npm/bin").as_os_str(), None, None),
            Some(native)
        );
    }

    #[test]
    fn lookup_finds_the_native_user_install_without_path() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let native = executable(home.join(".opencode/bin/opencode"), b"\x7fELF");
        assert_eq!(
            find_native(home, OsStr::new(":relative"), None, None),
            Some(native)
        );
    }

    #[test]
    fn new_lookup_follows_mise_latest_after_an_upgrade() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let data = home.join("custom-data");
        let installs = data.join("mise/installs/opencode");
        let first = executable(installs.join("2.6.7/bin/opencode"), b"\x7fELF");
        let second = executable(
            installs.join("2.7.0/node_modules").join(NPM_EXECUTABLE),
            b"\x7fELF",
        );
        let latest = installs.join("latest");
        let lookup = || find_native(home, OsStr::new(""), None, Some(&data));
        symlink("2.6.7", &latest).unwrap();
        let resolved = lookup().unwrap();
        assert_eq!(resolved, first);
        std::fs::remove_file(&latest).unwrap();
        symlink("2.7.0", &latest).unwrap();
        assert_eq!(lookup(), Some(second));
        assert_eq!(resolved, first);
    }
}
