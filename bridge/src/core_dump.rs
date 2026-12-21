//! Core policy for the credential-holding daemon and its ordinary children.

use std::ffi::OsStr;
use std::process::Command;

#[cfg(target_os = "linux")]
mod fork_timing;
#[cfg(target_os = "linux")]
mod linux;

/// Install before runtime threads or credentials exist. Other platforms do not
/// advertise hosted capability and cannot receive a legitimate assignment.
pub fn protect_credentials() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    linux::install().map_err(|()| "cannot install credential core-dump policy".to_owned())?;
    Ok(())
}

/// Log each slow fork through the core policy's hook, from a thread of its
/// own. The daemon calls this once, after [`protect_credentials`].
pub fn report_fork_timing() {
    #[cfg(target_os = "linux")]
    fork_timing::report();
}

/// Ordinary children retain the launcher's core policy. A pre-exec hook forces
/// Rust's fork path, so the atfork restoration also runs for simple commands
/// that would otherwise use posix_spawn (which bypasses atfork handlers).
pub fn command(program: impl AsRef<OsStr>) -> Command {
    let command = Command::new(program);

    #[cfg(all(test, target_os = "linux"))]
    if !linux::test_restore_needed() {
        // The ordinary lib harness has no core policy to restore. Tests that
        // install it still exercise the daemon's fork and atfork path.
        return command;
    }
    #[cfg(target_os = "linux")]
    let mut command = command;
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: the hook does nothing; the registered atfork handler restores policy.
        unsafe {
            command.pre_exec(|| Ok(()));
        }
    }
    command
}

#[cfg(target_os = "linux")]
pub(crate) use linux::{protect_connector, spawn_connector};

#[cfg(all(test, target_os = "linux"))]
mod tests;
