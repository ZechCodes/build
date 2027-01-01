use super::*;
use std::os::unix::fs::{symlink, PermissionsExt};

fn executable(path: PathBuf, contents: &[u8]) -> PathBuf {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    if path.ends_with(NPM_EXECUTABLE) {
        let manifest = path
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("package.json");
        fs::write(
            manifest,
            r#"{"name":"@opencode/cli","version":"2.6.7","bin":{"opencode":"./bin/opencode.exe"}}"#,
        )
        .unwrap();
    }
    std::fs::write(&path, contents).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    path
}

fn search(home: &Path, path: &OsStr) -> Search {
    Search::new(home, path, None, None, home)
}

#[cfg(target_os = "linux")]
#[test]
fn service_paths_find_the_native_file_without_invoking_package_wrappers() {
    for (id, name, relative) in [
        (PiRpc, "pi", "usr/lib/pi-coding-agent/pi"),
        (OpenCode, "opencode", "usr/lib/opencode/opencode"),
    ] {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let files = search(home, OsStr::new(":relative"));
        assert_eq!(files.find(id), Ok(None));
        let wrapper = executable(home.join("usr/bin").join(name), b"#!/bin/sh\nexit 1\n");
        assert_eq!(files.find(id), Err(Invalid));
        let native = executable(home.join(relative), NATIVE_FIXTURE);
        assert_eq!(files.find(id), Ok(Some(Program::Native(native))));
        assert_eq!(
            files.select(id, Some(&wrapper.into_os_string())),
            Err(Invalid)
        );
        assert_eq!(files.select(id, Some(OsStr::new("off"))), Ok(None));
    }
}

#[test]
fn discovers_user_installs_and_rejects_unverified_scripts() {
    for (id, file) in [
        (PiRpc, ".local/bin/pi"),
        (PiRpc, ".local/share/mise/installs/pi/latest/pi/pi"),
        (PiRpc, ".local/share/mise/installs/pi/1.10.0/bin/pi"),
        (OpenCode, ".opencode/bin/opencode"),
        (
            OpenCode,
            ".local/share/mise/installs/opencode/latest/opencode",
        ),
        #[cfg(target_os = "linux")]
        (OpenCode, "home/linuxbrew/.linuxbrew/bin/opencode"),
        #[cfg(target_os = "macos")]
        (OpenCode, "opt/homebrew/bin/opencode"),
        #[cfg(target_os = "macos")]
        (OpenCode, "usr/local/bin/opencode"),
        #[cfg(target_os = "macos")]
        (PiRpc, "opt/homebrew/bin/pi"),
        #[cfg(target_os = "macos")]
        (PiRpc, "usr/local/bin/pi"),
        (
            OpenCode,
            ".npm-global/lib/node_modules/@opencode/cli/bin/opencode.exe",
        ),
    ] {
        let root = tempfile::tempdir().unwrap();
        let native = executable(root.path().join(file), NATIVE_FIXTURE);
        assert_eq!(
            search(root.path(), OsStr::new("")).find(id),
            Ok(Some(Program::Native(native))),
            "{file}"
        );
    }
    for file in [
        ".pi/agent/bin/pi",
        ".local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
        #[cfg(target_os = "linux")]
        "home/linuxbrew/.linuxbrew/bin/pi",
        #[cfg(target_os = "macos")]
        "opt/homebrew/bin/pi",
    ] {
        let root = tempfile::tempdir().unwrap();
        executable(root.path().join(file), b"#!/usr/bin/env node\n");
        assert_eq!(
            search(root.path(), OsStr::new("")).find(PiRpc),
            Err(Invalid),
            "{file}"
        );
    }
}
#[test]
fn path_lookup_skips_wrappers_and_native_manager_shims() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    executable(home.join("wrappers/opencode"), b"#!/bin/sh\nexit 1\n");
    let mise = executable(home.join("managers/mise"), NATIVE_FIXTURE);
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
    assert!(resolve_native(&home.join("managers/opencode"), &[]).is_none());

    let native = executable(home.join("native/opencode-2.6.7"), NATIVE_FIXTURE);
    std::fs::create_dir(home.join("selected")).unwrap();
    symlink(&native, home.join("selected/opencode")).unwrap();
    assert_eq!(find_native(home, &path, None, None), Some(native));
}

#[test]
fn a_manager_hard_link_is_skipped_before_a_later_native_install() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let manager = executable(home.join("managers/mise"), NATIVE_FIXTURE);
    let bin = home.join(".local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::hard_link(&manager, bin.join("mise")).unwrap();
    std::fs::hard_link(&manager, bin.join("opencode")).unwrap();
    assert!(resolve_native(&bin.join("opencode"), &[]).is_none());
    assert_eq!(find_native(home, OsStr::new(""), None, None), None);

    std::fs::remove_file(bin.join("mise")).unwrap();
    let native = executable(home.join("native/opencode"), NATIVE_FIXTURE);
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
        NATIVE_FIXTURE,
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
    let native = executable(home.join(".opencode/bin/opencode"), NATIVE_FIXTURE);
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
    let first = executable(installs.join("2.6.7/bin/opencode"), NATIVE_FIXTURE);
    let second = executable(
        installs.join("2.7.0/node_modules").join(NPM_EXECUTABLE),
        NATIVE_FIXTURE,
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

fn find_native(
    home: &Path,
    path: &OsStr,
    mise: Option<&Path>,
    data: Option<&Path>,
) -> Option<PathBuf> {
    match Search::new(home, path, mise, data, home).find(OpenCode) {
        Ok(Some(Program::Native(path))) => Some(path),
        _ => None,
    }
}

#[test]
fn opencode_npm_requires_its_own_manifest_and_declared_bin() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path();
    let entry = executable(
        home.join(".local/lib/node_modules").join(NPM_EXECUTABLE),
        NATIVE_FIXTURE,
    );
    let manifest = entry
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("package.json");
    let search = search(home, OsStr::new(""));
    for json in [
        r#"{"name":"other","version":"2.6.7","bin":{"opencode":"./bin/opencode.exe"}}"#,
        r#"{"name":"@opencode/cli","version":"2.6.7","bin":{"opencode":"other"}}"#,
        r#"{"name":"@opencode/cli","version":"1.0.0","bin":{"opencode":"./bin/opencode.exe"}}"#,
    ] {
        fs::write(&manifest, json).unwrap();
        assert_eq!(search.find(OpenCode), Err(Invalid));
    }
}

#[test]
fn an_unknown_pi_script_cannot_hide_a_known_native_install() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path();
    let wrapper = executable(home.join("first/pi"), b"#!/bin/sh\nexit 1");
    let bin = home.join(".local/bin/pi");
    let search = search(home, wrapper.parent().unwrap().as_os_str());
    assert_eq!(search.find(PiRpc), Err(Invalid));
    let pi = executable(bin, NATIVE_FIXTURE);
    assert_eq!(search.find(PiRpc), Ok(Some(Program::Native(pi))));
}

#[test]
fn installer_precedes_fallbacks_but_respects_the_service_path() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path();
    let user = executable(home.join(".opencode/bin/opencode"), NATIVE_FIXTURE);
    let other = executable(home.join(".local/bin/opencode"), NATIVE_FIXTURE);
    assert_eq!(find_native(home, OsStr::new(""), None, None), Some(user));
    let path = other.parent().unwrap().as_os_str();
    assert_eq!(find_native(home, path, None, None), Some(other));
}

#[cfg(target_os = "macos")]
#[test]
fn project_installer_precedes_both_homebrew_fallbacks() {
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
