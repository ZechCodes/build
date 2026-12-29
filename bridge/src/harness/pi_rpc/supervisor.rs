//! Pi starts detached MCP children. This subreaper owns the whole tree
//! independently of the bridge and observes the bridge's RPC stdin lease.

use std::io;
use std::os::fd::{AsFd, OwnedFd};
use std::path::Path;
use std::process::{Child, Stdio};
use std::time::{Duration, Instant};

use rustix::event::{poll, PollFd, PollFlags, Timespec};
use rustix::process::{getpid, set_child_subreaper};

pub const COMMAND: &str = "internal-pi-rpc-supervisor";
pub(super) const LAUNCH_DIR_ENV: &str = "BUILD_PI_RPC_LAUNCH_DIR";
pub(super) const SESSION_DIR_ENV: &str = "BUILD_PI_RPC_SESSION_DIR";

pub fn run() -> io::Result<()> {
    let _launch = LaunchFiles::owned();
    let _session_lease = std::env::var_os(SESSION_DIR_ENV)
        .map(|path| super::identity::lock(Path::new(&path)).map_err(io::Error::other))
        .transpose()?;
    let mut args = std::env::args_os().skip(2);
    let program = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    set_child_subreaper(Some(getpid()))?;
    let stdin = io::stdin();
    // Pi reads the pipe. The parent needs only HUP, even with unread data.
    let mut watch = [PollFd::new(&stdin, PollFlags::empty())];
    if lease_ended(&mut watch, Duration::ZERO)? {
        return Err(io::ErrorKind::BrokenPipe.into());
    }
    let input: OwnedFd = stdin.as_fd().try_clone_to_owned()?;
    let mut child = crate::core_dump::command(program)
        .args(args)
        .env_remove(LAUNCH_DIR_ENV)
        .env_remove(SESSION_DIR_ENV)
        .stdin(Stdio::from(input))
        .stdout(Stdio::inherit())
        .stderr(Stdio::null())
        .spawn()?;
    let result = wait_for_end(&mut watch, &mut child);
    super::super::child_process::reap_tree(&mut child)?;
    result
}

fn wait_for_end(watch: &mut [PollFd<'_>], child: &mut Child) -> io::Result<()> {
    loop {
        if let Some(status) = child.try_wait()? {
            return if status.success() {
                Ok(())
            } else {
                Err(io::ErrorKind::BrokenPipe.into())
            };
        }
        if lease_ended(watch, Duration::from_millis(30))? {
            // Allow Pi to dispose its runtime and close sessions on EOF.
            let deadline = Instant::now() + Duration::from_secs(1);
            while Instant::now() < deadline && child.try_wait()?.is_none() {
                std::thread::sleep(Duration::from_millis(10));
            }
            return Ok(());
        }
    }
}

fn lease_ended(watch: &mut [PollFd<'_>], timeout: Duration) -> io::Result<bool> {
    let timeout = Timespec::try_from(timeout).map_err(io::Error::other)?;
    match poll(watch, Some(&timeout)) {
        Ok(_) => Ok(!watch[0].revents().is_empty()),
        Err(rustix::io::Errno::INTR) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

// The bridge removes these files on normal shutdown. The supervisor also
// removes exactly its own launch files when the bridge dies.
struct LaunchFiles(std::path::PathBuf);

impl LaunchFiles {
    fn owned() -> Option<Self> {
        let path = std::path::PathBuf::from(std::env::var_os(LAUNCH_DIR_ENV)?);
        let name = path.file_name()?.to_str()?;
        let metadata = std::fs::symlink_metadata(&path).ok()?;
        (path.is_absolute() && name.starts_with("build-pi-rpc-") && metadata.is_dir())
            .then_some(Self(path))
    }
}

impl Drop for LaunchFiles {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0.join("mcp"));
        let _ = std::fs::remove_file(self.0.join("launch.ts"));
        let _ = std::fs::remove_dir(&self.0);
    }
}
