//! Core policy for the credential-holding daemon and its ordinary children.

use std::ffi::OsStr;
use std::process::Command;

#[cfg(target_os = "linux")]
mod fork_timing;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod restore_shim;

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

/// Ordinary children retain the launcher's core policy. On Linux, once the
/// policy is installed, the command spawns this executable as a shim that
/// restores the policy and then execs `program` in the same process. The
/// shim keeps the command eligible for `posix_spawn` (see `restore_shim`).
/// Programs the shim cannot preflight use [`forked_command`] to preserve
/// direct spawn errors such as `NotFound`.
///
/// Callers that add their own `pre_exec` hook must use [`forked_command`]: the
/// shim would run after their hook and replace the policy it set.
pub fn command(program: impl AsRef<OsStr>) -> Command {
    #[cfg(target_os = "linux")]
    if let Some(arguments) = linux::restore_arguments(program.as_ref()) {
        let mut command = new_command(OsStr::new(restore_shim::SHIM));
        command.args(arguments);
        return command;
    }
    forked_command(program)
}

/// Direct spawning for callers that require exec errors or a custom hook.
/// On Linux a pre-exec hook forces Rust's fork path, so atfork restoration
/// runs even for commands that could otherwise use `posix_spawn`. Forking
/// copies the daemon's page tables while it holds the memory-map lock, so
/// prefer [`command`] when the shim can meet the caller's requirements.
pub fn forked_command(program: impl AsRef<OsStr>) -> Command {
    let command = new_command(program.as_ref());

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

/// The program `command` runs, for messages: through the shim, the caller's
/// program rather than the shim.
pub fn program(command: &Command) -> &OsStr {
    #[cfg(target_os = "linux")]
    return restore_shim::program(command.get_program(), command.get_args());
    #[cfg(not(target_os = "linux"))]
    command.get_program()
}

fn new_command(program: &OsStr) -> Command {
    Command::new(program)
}

#[cfg(target_os = "linux")]
pub(crate) use linux::{protect_connector, spawn_connector};

#[cfg(all(test, target_os = "linux"))]
mod tests;
