//! Resolve launch targets from installed files, never from shell output or a
//! package manager invocation. Keep the chosen target for this bridge lifetime.
use super::child_process::check_native_binary;
use super::dynamic_catalog::DynamicHarness::{self, OpenCode, PiRpc};
use super::installed::probe;
use semver::Version;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

mod node;
#[cfg(target_os = "macos")]
#[path = "installation/darwin.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "installation/linux.rs"]
mod platform;
#[cfg(test)]
mod tests;

#[cfg(all(test, target_os = "linux"))]
const NATIVE_FIXTURE: &[u8] = b"\x7fELF";
#[cfg(all(test, target_os = "macos"))]
const NATIVE_FIXTURE: &[u8] = include_bytes!("/usr/bin/true");

pub(super) const NPM_EXECUTABLE: &str = "@opencode/cli/bin/opencode.exe";
const PI_ENTRY: &str = "@earendil-works/pi-coding-agent/dist/bundle/cli.js";
const MANAGERS: [&str; 7] = ["mise", "rtx", "asdf", "node", "bun", "npm", "npx"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Program {
    Native(PathBuf),
    Node(node::NodePi),
}

impl Program {
    pub(super) fn path(&self) -> &Path {
        match self {
            Self::Native(path) => path,
            Self::Node(pi) => &pi.program,
        }
    }

    pub(super) fn entry(&self) -> Option<&Path> {
        match self {
            Self::Native(_) => None,
            Self::Node(pi) => Some(&pi.entry),
        }
    }

    pub(super) fn valid(&self) -> bool {
        check_native_binary(self.path()).is_ok()
            && match self {
                Self::Native(_) => true,
                Self::Node(pi) => pi.validate(),
            }
    }

    pub(super) fn matches_version(&self, version: &semver::Version) -> bool {
        match self {
            Self::Native(_) => true,
            Self::Node(pi) => &pi.version == version,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Failure {
    Invalid(Option<Version>),
    Unsupported(Version),
    TimedOut,
}

impl Failure {
    fn version(&self) -> Option<&Version> {
        match self {
            Self::Invalid(v) => v.as_ref(),
            Self::Unsupported(v) => Some(v),
            Self::TimedOut => None,
        }
    }

    pub(super) fn reason(
        &self,
        id: DynamicHarness,
    ) -> (super::dynamic_catalog::DiscoveryError, String) {
        use super::dynamic_catalog::DiscoveryError;
        use super::opencode::Error as Oc;
        use super::pi_rpc::Error as Pi;
        let (code, reason) = match (self, id) {
            (Self::Unsupported(_), PiRpc) => (
                DiscoveryError::UnsupportedVersion,
                Pi::Unsupported.to_string(),
            ),
            (Self::Unsupported(_), OpenCode) => (
                DiscoveryError::UnsupportedVersion,
                Oc::Unsupported.to_string(),
            ),
            (Self::TimedOut, _) => (
                DiscoveryError::TimedOut,
                "The installation check timed out.".to_owned(),
            ),
            (_, PiRpc) => (DiscoveryError::Unavailable, Pi::Unavailable.to_string()),
            (_, OpenCode) => (
                DiscoveryError::Unavailable,
                Oc::InvalidNativeSelection.to_string(),
            ),
        };
        // Do not echo arbitrary output from the program into an admission error.
        match self.version() {
            Some(v) => (
                code,
                format!(
                    "Found version {}.{}.{}. {reason}",
                    v.major, v.minor, v.patch
                ),
            ),
            None => (code, reason),
        }
    }
}

type Selection = Result<Option<Program>, Failure>;
const SEARCH_LIMIT: Duration = Duration::from_secs(10);

pub(super) fn select(home: &Path, id: DynamicHarness, setting: Option<&OsStr>) -> Selection {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mise = std::env::var_os("MISE_DATA_DIR").map(PathBuf::from);
    let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    Search::new(
        home,
        &path,
        mise.as_deref(),
        data.as_deref(),
        Path::new("/"),
    )
    .select(id, setting)
}

struct Search {
    home: PathBuf,
    root: PathBuf,
    bins: Vec<PathBuf>,
    path_len: usize,
    mise: PathBuf,
}

impl Search {
    fn new(
        home: &Path,
        path: &OsStr,
        mise: Option<&Path>,
        data: Option<&Path>,
        root: &Path,
    ) -> Self {
        let data = data
            .filter(|p| p.is_absolute())
            .map(Path::to_owned)
            .unwrap_or_else(|| home.join(".local/share"));
        let mise = mise
            .filter(|p| p.is_absolute())
            .map(Path::to_owned)
            .unwrap_or_else(|| data.join("mise"));
        let mut bins: Vec<_> = std::env::split_paths(path)
            .filter(|p| p.is_absolute())
            .take(64)
            .collect();
        let path_len = bins.len();
        bins.extend([
            home.join(".local/bin"),
            home.join(".npm-global/bin"),
            home.join(".npm/bin"),
            home.join(".linuxbrew/bin"),
            mise.join("installs/node/latest/bin"),
            data.join("pi-node/current/bin"),
        ]);
        bins.extend(platform::bins(root));
        Self {
            home: home.into(),
            root: root.into(),
            bins,
            path_len,
            mise,
        }
    }

    fn select(&self, id: DynamicHarness, setting: Option<&OsStr>) -> Selection {
        self.select_with(
            id,
            setting,
            Instant::now() + SEARCH_LIMIT,
            |program, deadline| {
                // OpenCode initializes logs even for --version. Each attempt gets
                // its own empty home and no provider or bridge environment.
                let home = tempfile::tempdir().ok()?;
                match id {
                    PiRpc => probe::pi_rpc_version(program, home.path(), deadline),
                    OpenCode => {
                        probe::opencode_version(program.path().to_str()?, home.path(), deadline)
                    }
                }
            },
        )
    }

    fn select_with(
        &self,
        id: DynamicHarness,
        setting: Option<&OsStr>,
        deadline: Instant,
        mut version: impl FnMut(&Program, Instant) -> Option<Version>,
    ) -> Selection {
        let (files, explicit) = match setting {
            Some(value) if value == "off" => return Ok(None),
            Some(value) if value != "auto" => (vec![PathBuf::from(value)], true),
            _ => (self.candidates(id), false),
        };
        let mut newest: Option<Failure> = None;
        let mut checked = HashSet::new();
        let mut nodes = HashMap::new();
        for file in files {
            if Instant::now() >= deadline {
                return Err(newest
                    .filter(|e| e.version().is_some())
                    .unwrap_or(Failure::TimedOut));
            }
            if !explicit && !file.is_file() {
                continue;
            }
            let attempt = self
                .resolve(id, &file, explicit, |node| {
                    nodes
                        .entry(node.to_owned())
                        .or_insert_with(|| probe::node_version(node, deadline))
                        .clone()
                })
                .and_then(|program| {
                    if !checked.insert((
                        program.path().to_owned(),
                        program.entry().map(Path::to_owned),
                    )) {
                        return Ok(None);
                    }
                    let reported = version(&program, deadline);
                    qualify(id, &program, reported)?;
                    Ok(Some(program))
                });
            match attempt {
                Ok(Some(program)) => return Ok(Some(program)),
                Ok(None) => continue,
                Err(why)
                    if newest
                        .as_ref()
                        .is_none_or(|prev| why.version() > prev.version()) =>
                {
                    newest = Some(why)
                }
                Err(_) => (),
            }
        }
        newest.map_or(Ok(None), Err)
    }

    fn resolve(
        &self,
        id: DynamicHarness,
        file: &Path,
        explicit: bool,
        node_version: impl FnOnce(&Path) -> Option<Version>,
    ) -> Result<Program, Failure> {
        if !file.is_absolute() {
            return Err(Failure::Invalid(None));
        }
        if let Some(binary) = resolve_native(file, &self.bins) {
            if binary.ends_with("node")
                || !explicit
                    && !binary
                        .file_name()
                        .and_then(OsStr::to_str)
                        .is_some_and(|name| native_name(id, name))
            {
                return Err(Failure::Invalid(None));
            }
            if id == OpenCode && binary.ends_with(NPM_EXECUTABLE) {
                let declared = opencode_package(&binary).ok_or(Failure::Invalid(None))?;
                if !super::opencode::supports_version(&declared) {
                    return Err(Failure::Unsupported(declared));
                }
            }
            return Ok(Program::Native(binary));
        }
        if id == PiRpc {
            return node::resolve_with(file, &self.home, &self.bins, node_version)
                .map(Program::Node)
                .ok_or_else(|| match node::declared_version(file, &self.home) {
                    Some(v) if !super::pi_rpc::supports_version(&v) => Failure::Unsupported(v),
                    version => Failure::Invalid(version),
                });
        }
        Err(Failure::Invalid(None))
    }

    fn candidates(&self, id: DynamicHarness) -> Vec<PathBuf> {
        let (name, installer, npm) = match id {
            PiRpc => ("pi", ".pi/agent/bin/pi", PI_ENTRY),
            OpenCode => ("opencode", ".opencode/bin/opencode", NPM_EXECUTABLE),
        };
        let mut files = Vec::new();
        for (index, bin) in self.bins.iter().enumerate() {
            // The user's installer takes precedence over generic fallback
            // locations, including older system packages outside PATH.
            if index == self.path_len {
                files.push(self.home.join(installer));
            }
            files.push(bin.join(name));
            if let Some(prefix) = bin.parent() {
                if bin.ends_with("bin") {
                    files.push(prefix.join("lib/node_modules").join(npm));
                } else if bin.ends_with("node_modules/.bin") {
                    files.push(prefix.join(npm));
                }
            }
        }
        for release in mise_releases(&self.mise.join("installs").join(name)) {
            files.extend([
                release.join("bin").join(name),
                release.join(name),
                release.join(name).join(name),
                release.join("node_modules/.bin").join(name),
                release.join("node_modules").join(npm),
                release.join("lib/node_modules").join(npm),
            ]);
        }
        files.extend(platform::package(&self.root, id));
        files
    }
}

fn qualify(
    id: DynamicHarness,
    program: &Program,
    reported: Option<Version>,
) -> Result<(), Failure> {
    let expected = match program {
        Program::Node(pi) => Some(pi.version.clone()),
        Program::Native(path) if id == OpenCode && path.ends_with(NPM_EXECUTABLE) => {
            Some(opencode_package(path).ok_or(Failure::Invalid(None))?)
        }
        _ => None,
    };
    let Some(version) = reported else {
        return Err(Failure::Invalid(expected));
    };
    let supported = match id {
        PiRpc => super::pi_rpc::supports_version(&version),
        OpenCode => super::opencode::supports_version(&version),
    };
    if !supported {
        return Err(Failure::Unsupported(version));
    }
    if !program.valid() || expected.is_some_and(|v| v != version) {
        return Err(Failure::Invalid(Some(version)));
    }
    Ok(())
}

// Prefer mise's own selection. Some backends leave only versioned directories.
fn mise_releases(dir: &Path) -> Vec<PathBuf> {
    let latest = dir.join("latest");

    let mut versions: Vec<_> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .take(64)
        .filter_map(Result::ok)
        .filter_map(|entry| {
            Some((
                semver::Version::parse(entry.file_name().to_str()?).ok()?,
                entry.path(),
            ))
        })
        .collect();
    versions.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    std::iter::once(latest)
        .chain(versions.into_iter().map(|(_, path)| path))
        .collect()
}

fn native_name(id: DynamicHarness, name: &str) -> bool {
    let base = match id {
        PiRpc => "pi",
        OpenCode => "opencode",
    };
    name == base
        || (id == OpenCode && name == "opencode.exe")
        || name
            .strip_prefix(base)
            .and_then(|s| s.strip_prefix('-'))
            .is_some_and(|suffix| {
                semver::Version::parse(suffix.strip_prefix('v').unwrap_or(suffix)).is_ok()
                    || matches!(
                        suffix,
                        "darwin-x64"
                            | "darwin-arm64"
                            | "darwin-x64-baseline"
                            | "linux-x64"
                            | "linux-arm64"
                            | "linux-x64-baseline"
                            | "linux-x64-musl"
                            | "linux-x64-baseline-musl"
                            | "linux-arm64-musl"
                    )
            })
}

pub(super) fn resolve_native(candidate: &Path, bins: &[PathBuf]) -> Option<PathBuf> {
    let binary = candidate.canonicalize().ok()?;
    let node = candidate.ends_with("node") && binary.ends_with("node");
    if !candidate.is_absolute()
        || [candidate, &binary]
            .iter()
            .any(|p| p.parent().is_some_and(|dir| dir.ends_with("shims")))
    {
        return None;
    }
    check_native_binary(&binary).ok()?;
    let native = fs::metadata(&binary).ok()?;
    let aliases_manager = candidate
        .parent()
        .into_iter()
        .chain(binary.parent())
        .chain(bins.iter().map(PathBuf::as_path))
        .any(|dir| {
            MANAGERS
                .iter()
                .filter(|name| !node || **name != "node")
                .filter_map(|name| fs::metadata(dir.join(name)).ok())
                .any(|manager| (manager.dev(), manager.ino()) == (native.dev(), native.ino()))
        });
    if aliases_manager || (!node && MANAGERS.contains(&binary.file_name()?.to_str()?)) {
        return None;
    }
    Some(binary)
}

fn bounded_text(path: &Path, limit: u64) -> Option<String> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let mut text = String::new();
    file.take(limit + 1).read_to_string(&mut text).ok()?;
    (text.len() as u64 <= limit).then_some(text)
}

// The npm link points at a platform executable after postinstall. A package
// installed without scripts can have a shell error stub at the same path.
pub(super) fn opencode_package(entry: &Path) -> Option<semver::Version> {
    let root = entry.parent()?.parent()?;
    let raw = bounded_text(&root.join("package.json"), 64 * 1024)?;
    let manifest: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let version = semver::Version::parse(manifest["version"].as_str()?).ok()?;
    let bin = manifest["bin"]["opencode"].as_str()?;
    (manifest["name"] == "@opencode/cli"
        && matches!(bin, "bin/opencode.exe" | "./bin/opencode.exe"))
    .then_some(version)
}
