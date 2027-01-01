//! A dedicated supervisor manages the OpenCode tree. Its stdin pipe is a lifetime
//! lease, so even abrupt bridge death runs cleanup outside the bridge.

use std::io::{self, Read};
use std::net::SocketAddrV4;
use std::os::fd::AsFd;
use std::os::unix::fs::OpenOptionsExt;
use std::process::{Child, ChildStdin, ChildStdout};
use std::time::{Duration, Instant};

use rustix::event::{poll, PollFd, PollFlags};
use tokio::sync::watch;

#[cfg(target_os = "linux")]
use super::super::child_process::reap_tree;
use super::{startup_address, Error};

pub const COMMAND: &str = "internal-opencode-supervisor";
pub const MCP_COMMAND: &str = "internal-opencode-mcp";
pub(super) const BINARY_ENV: &str = "BRIDGE_OPENCODE_EXECUTABLE";
pub(super) const GATE_ENV: &str = "BRIDGE_OPENCODE_GATE";
pub(super) const MCP_PARENT_ENV: &str = "BRIDGE_OPENCODE_MCP_PARENT";
const STARTUP_LIMIT: usize = 512;

pub(super) struct Lease {
    input: ChildStdin,
    reaped: watch::Receiver<Option<Result<(), Error>>>,
}

impl Lease {
    pub(super) fn read_startup(
        mut child: Child,
        deadline: Instant,
    ) -> Result<(Self, SocketAddrV4), Error> {
        let input = child.stdin.take().expect("supervisor stdin was piped");
        let mut output = child.stdout.take().expect("supervisor stdout was piped");
        match read_address(&mut output, deadline) {
            Ok(address) => {
                let reaped = reap_after_output(child, output);
                Ok((Self { input, reaped }, address))
            }
            Err(error) => {
                // In particular, a late placement leaves no readiness budget.
                // Close the lease before handing off the reap.
                drop(input);
                reap_after_output(child, output);
                Err(error)
            }
        }
    }

    #[cfg(test)]
    pub(super) fn for_test(mut child: Child) -> Self {
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        Self {
            input,
            reaped: reap_after_output(child, output),
        }
    }

    pub(super) async fn shutdown(mut self) -> Result<(), Error> {
        drop(self.input);
        let result = self
            .reaped
            .wait_for(Option::is_some)
            .await
            .map_err(|_| Error::Startup)?;
        (*result).ok_or(Error::Startup)?
    }

    pub(super) fn is_running(&self) -> bool {
        // Inspect the one terminal update without marking it seen. Shutdown
        // still needs the outcome after any number of health checks.
        matches!(self.reaped.has_changed(), Ok(false))
    }
}

fn reap_after_output(
    mut child: Child,
    mut output: ChildStdout,
) -> watch::Receiver<Option<Result<(), Error>>> {
    let (notify, reaped) = watch::channel(None);
    std::thread::spawn(move || {
        // Draining goes nowhere. Plugin stdout is discarded, and closing
        // our caller never causes OpenCode SIGPIPE.
        let _ = io::copy(&mut output, &mut io::sink());
        let result = match child.wait() {
            Ok(status) if status.success() => Ok(()),
            _ => Err(Error::Startup),
        };
        let _ = notify.send(Some(result));
    });
    reaped
}

fn read_address(output: &mut (impl Read + AsFd), deadline: Instant) -> Result<SocketAddrV4, Error> {
    let mut line = Vec::new();
    while line.len() < STARTUP_LIMIT {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero()
            || !readable(output.as_fd(), remaining).map_err(|_| Error::Startup)?
        {
            return Err(Error::TimedOut);
        }
        let mut byte = [0];
        output.read_exact(&mut byte).map_err(|_| Error::Startup)?;
        if byte[0] == b'\n' {
            return startup_address(&line);
        }
        line.push(byte[0]);
    }
    Err(Error::Startup)
}

fn readable(fd: std::os::fd::BorrowedFd<'_>, timeout: Duration) -> io::Result<bool> {
    let timeout = rustix::event::Timespec::try_from(timeout).map_err(io::Error::other)?;
    let mut watchers = [PollFd::from_borrowed_fd(fd, PollFlags::IN)];
    match poll(&mut watchers, Some(&timeout)) {
        Ok(count) => Ok(count > 0),
        Err(rustix::io::Errno::INTR) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

pub fn run() -> io::Result<()> {
    use std::process::Stdio;

    let binary = std::env::var_os(BINARY_ENV).ok_or(io::ErrorKind::InvalidInput)?;
    wait_for_gate()?;
    let mut command = crate::core_dump::command(binary);
    command
        .args([
            "serve",
            "--stdio",
            "--hostname",
            "127.0.0.1",
            "--port",
            "0",
            "--log-level",
            "none",
        ])
        .env_remove(BINARY_ENV)
        .env_remove(GATE_ENV)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::null());
    #[cfg(target_os = "macos")]
    {
        super::super::child_process::macos::supervise(&mut command, &io::stdin(), false)
    }
    #[cfg(target_os = "linux")]
    supervise(&mut command)
}

#[cfg(target_os = "linux")]
fn supervise(command: &mut std::process::Command) -> io::Result<()> {
    use rustix::process::{getpid, set_child_subreaper};
    set_child_subreaper(Some(getpid()))?;
    let mut server = command.spawn()?;

    let ended = wait_for_lease(&mut server);
    // Give OpenCode's stdio shutdown time to close SQLite and MCP cleanly.
    if ended.is_ok() {
        let _ = wait_for_server(&mut server);
    }
    reap_tree(&mut server)?;
    ended
}

fn wait_for_gate() -> io::Result<()> {
    let path = std::env::var_os(GATE_ENV).ok_or(io::ErrorKind::InvalidInput)?;
    // Hold our own write end open as well. With a read-only nonblocking
    // open, EOF before the bridge writer connects is not a release.
    let mut gate = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)?;
    let stdin = io::stdin();
    let mut watchers = [
        PollFd::new(&stdin, PollFlags::IN),
        PollFd::new(&gate, PollFlags::IN),
    ];
    loop {
        match poll(&mut watchers, None) {
            Err(rustix::io::Errno::INTR) => continue,
            Err(error) => return Err(error.into()),
            Ok(_) if !watchers[0].revents().is_empty() => {
                return Err(io::ErrorKind::BrokenPipe.into())
            }
            Ok(_) if watchers[1].revents().contains(PollFlags::IN) => break,
            Ok(_) => return Err(io::ErrorKind::ConnectionAborted.into()),
        }
    }
    let mut go = [0; 3];
    gate.read_exact(&mut go)?;
    if go != *b"go\n" {
        return Err(io::ErrorKind::InvalidData.into());
    }
    if readable(stdin.as_fd(), Duration::ZERO)? {
        return Err(io::ErrorKind::BrokenPipe.into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn wait_for_lease(server: &mut Child) -> io::Result<()> {
    let stdin = io::stdin();
    loop {
        if readable(stdin.as_fd(), Duration::from_millis(50))? {
            return Ok(());
        }
        if server.try_wait()?.is_some() {
            return Err(io::ErrorKind::BrokenPipe.into());
        }
    }
}

/// Use a kernel parent lease for the Build stdio child. Check the parent
/// again after registering the watch to close the race with bridge exit.
pub fn bind_mcp_lifetime() -> io::Result<()> {
    super::super::child_process::bind_parent(MCP_PARENT_ENV)
}

#[cfg(target_os = "linux")]
fn wait_for_server(server: &mut Child) -> io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < deadline && server.try_wait()?.is_none() {
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::process::Stdio;

    use super::*;

    #[tokio::test]
    async fn shutdown_after_repeated_failed_health_checks_keeps_exit_status() {
        let child = crate::core_dump::command("/bin/sh")
            .args([
                "-c",
                "printf '%s\\n' '{\"url\":\"http://127.0.0.1:34567\"}'; exit 1",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let (lease, _) =
            Lease::read_startup(child, Instant::now() + Duration::from_secs(3)).unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while lease.is_running() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("supervisor exit is observed");
        assert!(!lease.is_running());
        assert_eq!(lease.shutdown().await, Err(Error::Startup));
    }
    #[tokio::test]
    async fn an_expired_readiness_budget_closes_the_lease() {
        let root = tempfile::tempdir().unwrap();
        let closed = root.path().join("lease-closed");
        let child = crate::core_dump::command("/bin/sh")
            .args(["-c", "cat >/dev/null; : > \"$1\"", "fixture"])
            .arg(&closed)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        // The placement has returned after the original launch deadline.
        // The fixture never writes a readiness line, even after EOF.
        let result = Lease::read_startup(child, Instant::now() - Duration::from_millis(1));
        assert!(matches!(result, Err(Error::TimedOut)));
        tokio::time::timeout(Duration::from_secs(2), async {
            while !closed.is_file() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the expired launch closes its stdin lease");
    }
}
