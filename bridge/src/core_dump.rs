//! Core policy for the credential-holding daemon and its ordinary children.

use std::ffi::OsStr;
use std::process::Command;

pub fn protect_credentials() -> Result<(), String> {
    Ok(())
}

pub fn command(program: impl AsRef<OsStr>) -> Command {
    Command::new(program)
}

#[cfg(all(test, target_os = "linux"))]
mod tests;
