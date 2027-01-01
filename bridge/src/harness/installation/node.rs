//! Resolve the npm distribution from its package files. Never interpret a
//! launcher or let a shebang choose an interpreter after discovery.

use super::bounded_text;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use semver::Version;

const PACKAGE: &str = "@earendil-works/pi-coding-agent";
const CLI: &str = "dist/bundle/cli.js";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::harness) struct NodePi {
    pub program: PathBuf,
    pub entry: PathBuf,
    pub version: Version,
    files: Box<[Identity; 4]>,
}

// Package managers replace files in place as well as retargeting symlinks.
// Refuse a changed installation until the next discovery and version check.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Identity {
    device: u64,
    inode: u64,
    size: u64,
    changed: (i64, i64),
}

impl Identity {
    fn read(path: &Path) -> Option<Self> {
        let meta = path.symlink_metadata().ok()?;
        meta.is_file().then(|| Self {
            device: meta.dev(),
            inode: meta.ino(),
            size: meta.len(),
            changed: (meta.ctime(), meta.ctime_nsec()),
        })
    }
}

fn identities(program: &Path, entry: &Path) -> Option<[Identity; 4]> {
    if program.canonicalize().ok()? != program || entry.canonicalize().ok()? != entry {
        return None;
    }
    Some([
        Identity::read(program)?,
        Identity::read(entry)?,
        Identity::read(&entry.with_file_name("cli-runtime.js"))?,
        Identity::read(&package_root(entry)?.join("package.json"))?,
    ])
}

impl NodePi {
    pub(in crate::harness) fn validate(&self) -> bool {
        identities(&self.program, &self.entry).as_ref() == Some(self.files.as_ref())
    }
}

pub(super) fn resolve_with(
    candidate: &Path,
    home: &Path,
    bins: &[PathBuf],
    probe: impl FnOnce(&Path) -> Option<Version>,
) -> Option<NodePi> {
    let entry = entry_for(candidate, home)?;
    let root = package_root(&entry)?;
    let program = node_for(root, home, bins)?;
    let files = identities(&program, &entry)?;
    let package = package_info(root, &entry)?;
    let version = Version::parse(&package.version).ok()?;
    if !crate::harness::pi_rpc::supports_version(&version) {
        return None;
    }
    let required = Version::parse(package.engines.node.strip_prefix(">=")?.trim()).ok()?;
    let node = probe(&program)?;
    if !node.pre.is_empty() || node < required.max(Version::new(22, 19, 0)) {
        return None;
    }
    let pi = NodePi {
        program,
        entry,
        version,
        files: Box::new(files),
    };
    pi.validate().then_some(pi)
}

pub(super) fn declared_version(candidate: &Path, home: &Path) -> Option<Version> {
    let entry = entry_for(candidate, home)?;
    Version::parse(&package_info(package_root(&entry)?, &entry)?.version).ok()
}

fn entry_for(candidate: &Path, home: &Path) -> Option<PathBuf> {
    if !candidate.is_absolute() {
        return None;
    }
    let path = candidate.canonicalize().ok()?;
    if package_root(&path).is_some() {
        return Some(path);
    }
    if !path.ends_with("bin/pi") {
        return None;
    }
    let prefix = path.parent()?.parent()?;
    let modules = if prefix.parent()?.ends_with("Cellar/pi-coding-agent") {
        prefix.join("libexec/lib/node_modules")
    } else if prefix == home.join(".pi/agent") {
        let install = prefix.join("install");
        let version = bounded_text(&install.join("current-version"), 128)?;
        let version = Version::parse(version.trim()).ok()?;
        install
            .join("releases")
            .join(version.to_string())
            .join("node_modules")
    } else {
        return None;
    };
    Some(modules.join(PACKAGE).join(CLI))
}

fn package_root(entry: &Path) -> Option<&Path> {
    let root = entry.parent()?.parent()?.parent()?;
    (entry.ends_with(super::PI_ENTRY) && root.parent()?.parent()?.ends_with("node_modules"))
        .then_some(root)
}

fn node_for(root: &Path, home: &Path, bins: &[PathBuf]) -> Option<PathBuf> {
    let prefix = root.parent()?.parent()?.parent()?;
    let preferred = if prefix.starts_with(home.join(".pi/agent/install/releases")) {
        Some(home.join(".local/share/pi-node/current/bin"))
    } else if prefix.ends_with("libexec/lib") && prefix.ancestors().nth(4)?.ends_with("Cellar") {
        Some(prefix.ancestors().nth(5)?.join("bin"))
    } else if prefix.ends_with("lib") {
        Some(prefix.parent()?.join("bin"))
    } else {
        None
    };
    let mut paths = preferred.iter().chain(bins);
    paths.find_map(|dir| {
        let node = super::resolve_native(&dir.join("node"), bins)?;
        node.ends_with("node").then_some(node)
    })
}

#[derive(serde::Deserialize)]
struct Package {
    name: String,
    version: String,
    bin: Bin,
    engines: Engines,
}

#[derive(serde::Deserialize)]
struct Bin {
    pi: String,
}

#[derive(serde::Deserialize)]
struct Engines {
    node: String,
}

fn package_info(root: &Path, entry: &Path) -> Option<Package> {
    let text = bounded_text(&root.join("package.json"), 64 * 1024)?;
    let manifest: Package = serde_json::from_str(&text).ok()?;
    if manifest.name != PACKAGE || manifest.bin.pi != CLI {
        return None;
    }
    let cli = bounded_text(entry, 64 * 1024)?;
    (cli.lines().next() == Some("#!/usr/bin/env node")).then_some(manifest)
}

#[cfg(test)]
mod tests {
    use super::super::NATIVE_FIXTURE;
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn write(path: PathBuf, bytes: &[u8]) -> PathBuf {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn package(prefix: &Path) -> PathBuf {
        let root = prefix.join("node_modules/@earendil-works/pi-coding-agent");
        write(
            root.join("package.json"),
            br#"{
          "name":"@earendil-works/pi-coding-agent",
          "version":"1.10.0",
          "bin":{"pi":"dist/bundle/cli.js"},
          "engines":{"node":">=22.19.0"}
        }"#,
        );
        write(root.join("dist/bundle/cli-runtime.js"), b"// runtime");
        write(root.join("dist/bundle/cli.js"), b"#!/usr/bin/env node\n")
    }

    fn find(home: &Path, path: &Path) -> Option<NodePi> {
        resolve_with(path, home, &[home.join("bin")], |_| {
            Some(Version::new(22, 19, 0))
        })
    }

    #[test]
    fn resolves_npm_and_mise_links_and_rechecks_pinned_files() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let node = write(home.join("bin/node"), NATIVE_FIXTURE);
        let entry = package(&home.join("lib"));
        let link = home.join("bin/pi");
        symlink(&entry, &link).unwrap();
        let pi = find(home, &link).unwrap();
        assert_eq!(pi.entry, entry);
        assert_eq!(pi.program, node);
        assert_eq!(pi.version, Version::new(1, 10, 0));
        assert!(pi.validate());
        assert_eq!(find(home, &entry), Some(pi.clone()));
        let mise = home.join(".local/share/mise/installs/pi/latest");
        let mise_entry = package(&mise);
        fs::create_dir_all(mise.join("node_modules/.bin")).unwrap();
        let shim = mise.join("node_modules/.bin/pi");
        symlink(&mise_entry, &shim).unwrap();
        assert_eq!(find(home, &shim).unwrap().entry, mise_entry);
        write(
            entry.with_file_name("cli-runtime.js"),
            b"// changed runtime",
        );
        assert!(!pi.validate());
        let new = find(home, &link).unwrap();
        write(node, b"#!/bin/sh\n");
        assert!(!new.validate());
        assert!(find(home, &link).is_none());
    }

    #[test]
    fn bypasses_only_known_installer_layouts() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let node = write(
            home.join(".local/share/pi-node/current/bin/node"),
            NATIVE_FIXTURE,
        );
        let agent = home.join(".pi/agent");
        let launcher = write(agent.join("bin/pi"), b"#!/bin/sh\nexit 1\n");
        let current = write(agent.join("install/current-version"), b"1.10.0\n");
        let entry = package(&agent.join("install/releases/1.10.0"));
        let pi = find(home, &launcher).unwrap();
        assert_eq!(pi.entry, entry);
        assert_eq!(pi.program, node);
        write(current, b"../outside\n");
        assert!(find(home, &launcher).is_none());

        let brew = home.join("linuxbrew/Cellar/pi-coding-agent/1.10.0");
        let wrapper = write(brew.join("bin/pi"), b"#!/bin/sh\nexit 1\n");
        let brew_entry = package(&brew.join("libexec/lib"));
        write(home.join("bin/node"), NATIVE_FIXTURE);
        let brew_node = write(home.join("linuxbrew/bin/node"), NATIVE_FIXTURE);
        let pi = find(home, &wrapper).unwrap();
        assert_eq!(pi.entry, brew_entry);
        assert_eq!(pi.program, brew_node);
        let unknown = write(home.join("other/bin/pi"), b"#!/usr/bin/env node\n");
        package(&home.join("other/libexec/lib"));
        assert!(find(home, &unknown).is_none());
    }

    #[test]
    fn rejects_an_unqualified_package_or_node() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        write(home.join("bin/node"), NATIVE_FIXTURE);
        let entry = package(&home.join("lib"));
        assert!(
            resolve_with(&entry, home, &[home.join("bin")], |_| Some(Version::new(
                22, 18, 0
            )))
            .is_none()
        );
        let manifest = home.join("lib/node_modules/@earendil-works/pi-coding-agent/package.json");
        let original = fs::read_to_string(&manifest).unwrap();
        for (from, to) in [
            ("@earendil-works", "@other"),
            ("1.10.0", "1.3.0"),
            ("1.10.0", "1.10.0-beta.1"),
            ("dist/bundle/cli.js", "other.js"),
        ] {
            fs::write(&manifest, original.replace(from, to)).unwrap();
            assert!(resolve_with(&entry, home, &[], |_| panic!("unexpected probe")).is_none());
        }
        fs::write(&manifest, format!("{original}{}", " ".repeat(128 * 1024))).unwrap();
        assert!(find(home, &entry).is_none());
        fs::write(&manifest, original).unwrap();
        write(entry.clone(), b"#!/bin/sh\n");
        assert!(find(home, &entry).is_none());
    }
}
