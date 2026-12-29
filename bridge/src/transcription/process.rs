//! One bounded run of a program that prints text.

use super::{Exit, TranscribeError};
use rustix::process::{kill_process_group, waitid, Pid, Signal, WaitId, WaitIdOptions};
use std::ffi::OsString;
use std::io;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{ExitStatus, Stdio};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};

/// Attempts to start a program whose file another fork briefly holds open.
const BUSY_ATTEMPTS: u32 = 5;
const DEFAULT_SEARCH_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
/// What a program gets of the bridge's own environment: enough to find
/// itself, its libraries and its models, and none of the bridge's secrets.
const INHERITED: &[&str] = &[
    "HOME",
    "USER",
    "LANG",
    "LC_ALL",
    "LD_LIBRARY_PATH",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
];

/// A program to run, never through a shell.
pub(super) struct Program<'a> {
    /// Full path.
    pub(super) path: &'a Path,
    pub(super) args: Vec<OsString>,
    /// The whole environment; see [`environment`].
    pub(super) env: Vec<(OsString, OsString)>,
    pub(super) directory: &'a Path,
    /// The most bytes it may print.
    pub(super) max_output: usize,
}

/// The ordinary environment for a program that works in `directory`.
pub(super) fn environment(directory: &Path) -> Vec<(OsString, OsString)> {
    let search = std::env::var_os("PATH").unwrap_or_else(|| DEFAULT_SEARCH_PATH.into());
    let inherited = INHERITED
        .iter()
        .filter_map(|name| Some(((*name).into(), std::env::var_os(name)?)));
    [("PATH".into(), search), ("TMPDIR".into(), directory.into())]
        .into_iter()
        .chain(inherited)
        .collect()
}

/// Run an owner-configured command. Its own session keeps unrelated
/// processes out of the group we signal. On supported Linux targets, also
/// keep descendants in it. Elsewhere a detached helper can outlive the run.
pub(super) async fn run(program: Program<'_>) -> Result<Vec<u8>, TranscribeError> {
    run_custom(program, GROUP_FILTER).await
}

// Command passes only errno from pre_exec to spawn. Report setup failure
// separately from the target's exec errors, including EACCES and ETXTBSY.
const SETUP_CANCELLED: i32 = libc::ECANCELED;

// The only production hook is the allocation-free seccomp installer.
type GroupFilter = fn() -> io::Result<()>;

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
const GROUP_FILTER: Option<GroupFilter> = Some(crate::process_group::prevent_detaching);

#[cfg(not(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
)))]
const GROUP_FILTER: Option<GroupFilter> = None;

async fn run_custom(
    program: Program<'_>,
    filter: Option<GroupFilter>,
) -> Result<Vec<u8>, TranscribeError> {
    let mut command = crate::core_dump::forked_command(program.path);
    // SAFETY: only setsid and the allocation-free filter setup run in the
    // forked child. Propagate errors to spawn before executing user code.
    unsafe {
        command.pre_exec(move || {
            let cancelled = || io::Error::from_raw_os_error(SETUP_CANCELLED);
            rustix::process::setsid().map_err(|_| cancelled())?;
            if let Some(install) = filter {
                install().map_err(|_| cancelled())?;
            }
            Ok(())
        });
    }
    run_in_group(program, command).await
}

/// Keep the pinned engine eligible for posix_spawn on every live preview.
pub(super) async fn run_engine(program: Program<'_>) -> Result<Vec<u8>, TranscribeError> {
    let mut command = crate::core_dump::command(program.path);
    command.process_group(0);
    run_in_group(program, command).await
}

/// End the group on leader exit, failure or cancellation. Discard stderr
/// because it can contain a transcript.
async fn run_in_group(
    program: Program<'_>,
    mut command: std::process::Command,
) -> Result<Vec<u8>, TranscribeError> {
    // Through the core-policy shim a missing program would look like a failed one.
    if !can_run(program.path) {
        return Err(TranscribeError::CommandNotFound);
    }
    command
        .args(&program.args)
        .env_clear()
        .envs(program.env)
        .current_dir(program.directory)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = spawn(&mut Command::from(command)).await?;
    // Declared after the child, so on a drop the group is killed while its
    // unreaped leader still reserves the id.
    let mut group = Group::led_by(&child)?;
    let stdout = child.stdout.take().ok_or(TranscribeError::Internal)?;
    let leader = group.leader;
    let (output, ()) = tokio::try_join!(read_bounded(stdout, program.max_output), async {
        leader_exit(leader).await?;
        // Nothing it started may hold stdout open.
        group.end();
        Ok(())
    })?;
    let status = child.wait().await.map_err(|_| TranscribeError::Internal)?;
    succeeded(status).map(|()| output)
}

fn can_run(path: &Path) -> bool {
    path.is_file() && rustix::fs::access(path, rustix::fs::Access::EXEC_OK).is_ok()
}

async fn spawn(command: &mut Command) -> Result<Child, TranscribeError> {
    for _ in 1..BUSY_ATTEMPTS {
        match command.spawn() {
            Err(error) if error.raw_os_error() == Some(libc::ETXTBSY) => {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            result => return result.map_err(|error| unstarted(&error)),
        }
    }
    command.spawn().map_err(|error| unstarted(&error))
}

fn unstarted(error: &io::Error) -> TranscribeError {
    match error.raw_os_error() {
        Some(SETUP_CANCELLED) => TranscribeError::CommandContainmentFailed,
        Some(libc::ENOENT | libc::EACCES | libc::ENOEXEC) => TranscribeError::CommandNotFound,
        _ => TranscribeError::Internal,
    }
}

async fn read_bounded(
    stdout: impl AsyncRead + Unpin,
    limit: usize,
) -> Result<Vec<u8>, TranscribeError> {
    let mut output = Vec::new();
    stdout
        .take(limit as u64 + 1)
        .read_to_end(&mut output)
        .await
        .map_err(|_| TranscribeError::Internal)?;
    if output.len() > limit {
        return Err(TranscribeError::AnswerTooLarge);
    }
    Ok(output)
}

/// Wait for the leader without reaping it, so its id stays reserved until the
/// group has been killed.
async fn leader_exit(leader: Pid) -> Result<(), TranscribeError> {
    let wait = move || loop {
        let options = WaitIdOptions::EXITED | WaitIdOptions::NOWAIT;
        match waitid(WaitId::Pid(leader), options) {
            Err(rustix::io::Errno::INTR) => {}
            result => return result.map(drop),
        }
    };
    tokio::task::spawn_blocking(wait)
        .await
        .map_err(|_| TranscribeError::Internal)?
        .map_err(|_| TranscribeError::Internal)
}

fn succeeded(status: ExitStatus) -> Result<(), TranscribeError> {
    match (status.code(), status.signal()) {
        (Some(0), _) => Ok(()),
        (Some(code), _) => Err(TranscribeError::CommandFailed(Exit::Code(code))),
        (None, Some(signal)) => Err(TranscribeError::CommandFailed(Exit::Signal(signal))),
        (None, None) => Err(TranscribeError::Internal),
    }
}

/// A program's process group, killed once: by [`Group::end`] or on drop.
struct Group {
    leader: Pid,
    ended: bool,
}

impl Group {
    fn led_by(child: &Child) -> Result<Self, TranscribeError> {
        let leader = child
            .id()
            .and_then(|id| Pid::from_raw(id.cast_signed()))
            .ok_or(TranscribeError::Internal)?;
        Ok(Self {
            leader,
            ended: false,
        })
    }

    fn end(&mut self) {
        if !std::mem::replace(&mut self.ended, true) {
            // Failure means nothing is left of it.
            let _ = kill_process_group(self.leader, Signal::KILL);
        }
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        self.end();
    }
}

#[cfg(test)]
#[path = "process_tests.rs"]
mod tests;
