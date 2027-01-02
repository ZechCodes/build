//! Asking an installed CLI what it is.
//!
//! Every probe runs the program by name, as a spawn would find it on `PATH`,
//! with no shell, a closed stdin where it takes none, and a deadline after
//! which its whole process group is killed. The CLIs sit behind wrapper scripts
//! (mise) that start children of their own, so a group kill is what leaves
//! nothing running.

use semver::Version;

use super::CliReading;

/// How long one probe may run. `claude --version` answers in about 0.13 s and
/// codex's model list in about 0.3 s (#203); a wrapper that hangs is cut off
/// here rather than holding an answer that nothing waits on anyway.
pub(crate) const PROBE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(3);

/// A way of asking one CLI what it is.
pub trait CliProbe: Send + Sync {
    /// Whatever `binary` says. Never an error: a CLI that cannot be asked, or
    /// answers in words Build cannot read, reads as knowing nothing.
    fn read(&self, binary: &str) -> CliReading;

    /// Evidence for the off-RPC spawn refusal. Model discovery and the
    /// version check may have different costs for the same harness.
    fn read_for_refusal(&self, binary: &str) -> CliReading {
        self.read(binary)
    }

    /// Whether this answer failed to learn what the probe asks for and
    /// should be asked again sooner than a successful answer.
    fn needs_retry(&self, reading: &CliReading) -> bool {
        reading == &CliReading::default()
    }
}

/// A CLI nobody asks: its harness offers its catalog whole.
pub struct NoProbe;

pub static NO_PROBE: NoProbe = NoProbe;

impl CliProbe for NoProbe {
    fn read(&self, _binary: &str) -> CliReading {
        CliReading::default()
    }

    fn needs_retry(&self, _reading: &CliReading) -> bool {
        false
    }
}

/// `<binary> --version`, and the first word of the answer that is a version.
pub struct VersionFlag;

pub static VERSION_FLAG: VersionFlag = VersionFlag;

impl CliProbe for VersionFlag {
    fn read(&self, binary: &str) -> CliReading {
        let version = run_version_flag(binary)
            .map_err(|why| eprintln!("cli probe: {binary} --version: {why}"))
            .ok()
            .and_then(|said| version_in(&said));
        CliReading {
            version,
            listed: None,
        }
    }
}

fn run_version_flag(binary: &str) -> std::io::Result<String> {
    run_version_flag_within(binary, PROBE_DEADLINE)
}

fn run_version_flag_within(binary: &str, deadline: std::time::Duration) -> std::io::Result<String> {
    let mut child = ProbeChild::start_within(binary, &["--version"], false, deadline)?;
    let answer = read_version_answer(&mut child);
    answer.map_err(|why| child.failure(why))
}

/// An already verified native OpenCode file, with a bounded, silent version
/// probe that inherits no provider or Build environment.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn opencode_version(
    binary: &str,
    home: &std::path::Path,
    deadline: std::time::Instant,
) -> Option<Version> {
    let mut command = child::command(binary, &["--version"], false);
    command
        .env_clear()
        .env("HOME", home)
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .env("OPENCODE_DISABLE_MODELS_FETCH", "1")
        .current_dir(home);
    let mut child = ProbeChild::spawn(
        command,
        deadline
            .checked_duration_since(std::time::Instant::now())?
            .min(PROBE_DEADLINE),
    )
    .ok()?;
    version_in(&read_version_answer(&mut child).ok()?)
}

/// Test Pi's native version under an empty home with no provider environment.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(in crate::harness) fn pi_rpc_version(
    binary: &crate::harness::installation::Program,
    home: &std::path::Path,
    deadline: std::time::Instant,
) -> Option<Version> {
    let mut command = child::command(binary.path().to_str()?, &[], false);
    command.args(binary.entry()).arg("--version");
    command
        .env_clear()
        .env("HOME", home)
        .env("PI_OFFLINE", "1")
        .current_dir(home);
    let mut child = ProbeChild::spawn(
        command,
        deadline
            .checked_duration_since(std::time::Instant::now())?
            .min(PROBE_DEADLINE),
    )
    .ok()?;
    Version::parse(read_version_answer(&mut child).ok()?.trim()).ok()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(in crate::harness) fn node_version(
    binary: &std::path::Path,
    deadline: std::time::Instant,
) -> Option<Version> {
    let home = tempfile::tempdir().ok()?;
    let mut command = child::command(binary.to_str()?, &["--version"], false);
    command
        .env_clear()
        .env("HOME", home.path())
        .current_dir(home.path());
    let mut child = ProbeChild::spawn(
        command,
        deadline
            .checked_duration_since(std::time::Instant::now())?
            .min(PROBE_DEADLINE),
    )
    .ok()?;
    Version::parse(
        read_version_answer(&mut child)
            .ok()?
            .trim()
            .strip_prefix('v')?,
    )
    .ok()
}

fn read_version_answer(child: &mut ProbeChild) -> std::io::Result<String> {
    let mut lines = Vec::new();
    while let Some(line) = child.next_line()? {
        lines.push(line);
    }
    if !child.succeeded()? {
        return Err(std::io::Error::other("exited unsuccessfully"));
    }
    let said = lines.join("\n");
    if version_in(&said).is_none() {
        return Err(std::io::Error::other("unreadable version answer"));
    }
    Ok(said)
}

/// The first whitespace-separated word of `said` that is a version, or the
/// version after a `name/` in one: `2.1.280 (Claude Code)`, `codex-cli
/// 0.155.1`, `build_bridge/0.155.1 (Linux …)`.
pub fn version_in(said: &str) -> Option<Version> {
    said.split_whitespace().find_map(|word| {
        let word = word.rsplit('/').next().unwrap_or(word);
        Version::parse(word.trim_start_matches('v')).ok()
    })
}

pub(crate) mod child;

/// The command a probe runs (#320's environment tests).
#[cfg(test)]
pub(crate) fn command_for_test(binary: &str, args: &[&str]) -> std::process::Command {
    child::command(binary, args, false)
}
mod claude_models;
mod codex_list;
mod codex_policy;
pub(crate) use codex_policy::{read as codex_shell_policy, PolicyFailure};

use child::ProbeChild;

pub use claude_models::CLAUDE_MODELS;
pub use codex_list::CODEX_MODEL_LIST;

#[cfg(test)]
mod tests;
