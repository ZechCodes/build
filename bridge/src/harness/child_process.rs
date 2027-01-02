//! Shared ownership and daemon environment rules for native harness children.

use std::ffi::OsString;
#[cfg(target_os = "macos")]
pub(super) mod mac_identity;
#[cfg(target_os = "macos")]
mod macho;
#[cfg(target_os = "macos")]
pub(super) mod macos;
#[cfg(target_os = "macos")]
pub(super) use macos::bind_parent;

#[cfg(target_os = "linux")]
use std::io;
#[cfg(target_os = "linux")]
use std::process::Child;
#[cfg(target_os = "linux")]
use std::time::Duration;

use super::{DAEMON_IDENTITY_VARS, INHERITED_AGENT_MARKERS};

pub(super) fn strip_bridge_authority(command: &mut std::process::Command) {
    for name in INHERITED_AGENT_MARKERS
        .into_iter()
        .chain(DAEMON_IDENTITY_VARS)
    {
        command.env_remove(name);
    }
    let names: Vec<OsString> = command
        .get_envs()
        .map(|(name, _)| name.to_owned())
        .chain(std::env::vars_os().map(|(name, _)| name))
        .filter(|name| name.as_encoded_bytes().starts_with(b"BRIDGE_"))
        .collect();
    for name in names {
        command.env_remove(name);
    }
}

#[cfg(target_os = "linux")]
pub(super) fn reap_tree(server: &mut Child) -> io::Result<()> {
    use rustix::process::{kill_process, wait, Pid, Signal, WaitOptions};

    let _ = server.kill();
    server.wait()?;

    // Linux reparents descendants to this single-threaded supervisor once
    // their parent dies, including children in a new session/process group.
    let this = std::process::id();
    let children = format!("/proc/{this}/task/{this}/children");
    loop {
        match wait(WaitOptions::NOHANG) {
            Ok(Some(_)) => continue,
            Err(rustix::io::Errno::CHILD) => return Ok(()),
            Err(rustix::io::Errno::INTR) => continue,
            Err(error) => return Err(error.into()),
            Ok(None) => {}
        }
        for pid in std::fs::read_to_string(&children)?
            .split_ascii_whitespace()
            .filter_map(|pid| pid.parse().ok().and_then(Pid::from_raw))
        {
            let _ = kill_process(pid, Signal::KILL);
        }
        // Only this supervisor reaps these PIDs, so a PID cannot be reused
        // between reading its number and sending the signal.
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Bind a stdio server to the process that provided its scoped authority.
#[cfg(target_os = "linux")]
pub(super) fn bind_parent(parent_env: &str) -> io::Result<()> {
    use rustix::process::{getppid, set_parent_process_death_signal, Pid, Signal};

    let expected = std::env::var(parent_env)
        .ok()
        .and_then(|pid| pid.parse().ok())
        .and_then(Pid::from_raw)
        .ok_or(io::ErrorKind::InvalidInput)?;
    set_parent_process_death_signal(Some(Signal::KILL))?;
    if getppid() == Some(expected) {
        Ok(())
    } else {
        Err(io::ErrorKind::BrokenPipe.into())
    }
}

pub(super) enum NativeBinaryError {
    Unavailable,
    NotNative,
}

pub(super) fn check_native_binary(binary: &std::path::Path) -> Result<(), NativeBinaryError> {
    #[cfg(target_os = "linux")]
    use std::io::Read;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    if !binary.is_absolute() {
        return Err(NativeBinaryError::Unavailable);
    }
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(binary)
        .map_err(|_| NativeBinaryError::Unavailable)?;
    let mode = file
        .metadata()
        .map_err(|_| NativeBinaryError::Unavailable)?;
    if !mode.is_file() || mode.permissions().mode() & 0o111 == 0 {
        return Err(NativeBinaryError::Unavailable);
    }
    #[cfg(target_os = "macos")]
    if !macho::check(&mut file) {
        return Err(NativeBinaryError::NotNative);
    }
    #[cfg(target_os = "linux")]
    {
        let mut magic = [0; 4];
        file.read_exact(&mut magic)
            .map_err(|_| NativeBinaryError::Unavailable)?;
        if magic != *b"\x7fELF" {
            return Err(NativeBinaryError::NotNative);
        }
    }
    Ok(())
}

/// Isolated test harnesses may only use a home below a temporary root.
/// Darwin canonicalizes /tmp and /var under /private.
pub(super) fn temporary_home(home: &std::path::Path) -> bool {
    ["/tmp", "/var/tmp"]
        .iter()
        .filter_map(|path| std::fs::canonicalize(path).ok())
        .any(|root| home != root && home.starts_with(root))
}
