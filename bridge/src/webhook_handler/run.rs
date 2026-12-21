//! One bounded run of a pinned script.

use super::confinement::Confinement;
use super::{ExitFailure, HandlerFailure, ScriptRevision, WebhookRequest};
use std::ffi::OsStr;
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

/// `PATH` for scripts unless the store sets another.
pub const DEFAULT_SEARCH_PATH: &str = "/usr/local/bin:/usr/bin:/bin";
/// Longest deadline a run may have.
pub const MAX_DEADLINE: Duration = Duration::from_secs(300);
/// Most stdout a run may produce.
pub const MAX_OUTPUT_BYTES: usize = 1024 * 1024;

/// How long cleanup waits for a killed script to be reaped.
const REAP_GRACE: Duration = Duration::from_secs(5);
/// Attempts to start a script whose pinned file another fork briefly holds.
const BUSY_ATTEMPTS: u32 = 5;

/// Wall-clock and output bounds for one run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HandlerLimits {
    deadline: Duration,
    max_output_bytes: usize,
}

impl HandlerLimits {
    /// `None` unless both bounds are non-zero and within [`MAX_DEADLINE`]
    /// and [`MAX_OUTPUT_BYTES`].
    pub fn new(deadline: Duration, max_output_bytes: usize) -> Option<Self> {
        let deadline_ok = !deadline.is_zero() && deadline <= MAX_DEADLINE;
        let output_ok = max_output_bytes > 0 && max_output_bytes <= MAX_OUTPUT_BYTES;
        (deadline_ok && output_ok).then_some(Self {
            deadline,
            max_output_bytes,
        })
    }

    pub fn deadline(&self) -> Duration {
        self.deadline
    }

    pub fn max_output_bytes(&self) -> usize {
        self.max_output_bytes
    }

    /// Processor time the script may use: the deadline, rounded up.
    fn cpu_seconds(&self) -> u64 {
        self.deadline.as_secs() + 1
    }
}

impl Default for HandlerLimits {
    /// 30 seconds and 64 KiB.
    fn default() -> Self {
        Self {
            deadline: Duration::from_secs(30),
            max_output_bytes: 64 * 1024,
        }
    }
}

pub(super) struct Invocation<'a> {
    pub(super) script: &'a Path,
    pub(super) runs: &'a Path,
    pub(super) search_path: &'a OsStr,
    pub(super) revision: &'a ScriptRevision,
    pub(super) request: &'a WebhookRequest,
    pub(super) limits: &'a HandlerLimits,
    pub(super) confinement: &'static dyn Confinement,
}

/// Run the script and answer its stdout after a zero exit.
pub(super) fn execute(invocation: &Invocation<'_>) -> Result<Vec<u8>, HandlerFailure> {
    let deadline = Instant::now() + invocation.limits.deadline;
    let scratch = Scratch::create(invocation.runs)?;
    let mut command = invocation.command(&scratch.path);
    invocation
        .confinement
        .confine(&mut command, invocation.limits.cpu_seconds())?;
    let mut child = spawn(&mut command)?;
    let mut run = Supervised::start(&mut child, invocation)?;
    let output = run.supervise(deadline);
    let status = run.finish(&mut child);
    classify(output, status)
}

impl Invocation<'_> {
    fn command(&self, scratch: &Path) -> std::process::Command {
        let request = self.request;
        let mut command = crate::core_dump::forked_command(self.script);
        command
            .env_clear()
            .env("PATH", self.search_path)
            .env("HOME", scratch)
            .env("TMPDIR", scratch)
            .env("LANG", "C.UTF-8")
            .env("BUILD_WEBHOOK_DELIVERY_ID", request.delivery_id().as_str())
            .env(
                "BUILD_WEBHOOK_RECEIVED_AT",
                request.received_at().to_string(),
            )
            .env("BUILD_WEBHOOK_SCRIPT_REVISION", self.revision.to_string())
            .env("BUILD_WEBHOOK_BODY_BYTES", request.body().len().to_string())
            .envs(
                request
                    .signatures()
                    .iter()
                    .map(|signature| (signature.variable(), signature.value())),
            )
            .current_dir(scratch)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        command
    }
}

/// Start the script, retrying while a sibling fork still holds a writable
/// descriptor to a freshly pinned file (`ETXTBSY`).
fn spawn(command: &mut std::process::Command) -> Result<Child, HandlerFailure> {
    for _ in 1..BUSY_ATTEMPTS {
        match command.spawn() {
            Err(error) if error.raw_os_error() == Some(libc::ETXTBSY) => {
                thread::sleep(Duration::from_millis(20));
            }
            result => return result.map_err(|_| HandlerFailure::SetupFailed),
        }
    }
    command.spawn().map_err(|_| HandlerFailure::SetupFailed)
}

/// An owner-only working directory for one run, removed when dropped.
struct Scratch {
    path: PathBuf,
}

impl Scratch {
    fn create(runs: &Path) -> Result<Self, HandlerFailure> {
        let path = runs.join(uuid::Uuid::new_v4().simple().to_string());
        crate::private_dir::create_all(&path).map_err(|_| HandlerFailure::SetupFailed)?;
        Ok(Self { path })
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

enum Event {
    Output(Output),
    LeaderExited,
}

enum Output {
    Complete(Vec<u8>),
    Overflow,
    Unreadable,
}

/// A started script, its process group and the threads watching it.
struct Supervised {
    group: libc::pid_t,
    events: Receiver<Event>,
    leader_exited: bool,
}

impl Supervised {
    fn start(child: &mut Child, invocation: &Invocation<'_>) -> Result<Self, HandlerFailure> {
        let group = child.id() as libc::pid_t;
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            kill_group(group);
            let _ = child.wait();
            return Err(HandlerFailure::SetupFailed);
        };
        let (sender, events) = mpsc::channel();
        feed(stdin, invocation.request.body().to_vec());
        read_bounded(stdout, invocation.limits.max_output_bytes, sender.clone());
        watch_leader(group, sender);
        Ok(Self {
            group,
            events,
            leader_exited: false,
        })
    }

    /// Wait for complete stdout and the leader's exit, within the deadline.
    /// When the leader exits, everything it left in its group is killed so
    /// stdout can close.
    fn supervise(&mut self, deadline: Instant) -> Result<Vec<u8>, HandlerFailure> {
        let mut stdout = None;
        loop {
            if let (Some(bytes), true) = (&mut stdout, self.leader_exited) {
                return Ok(std::mem::take(bytes));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            match self.events.recv_timeout(remaining) {
                Ok(Event::LeaderExited) => self.leader_exited(),
                Ok(Event::Output(Output::Complete(bytes))) => stdout = Some(bytes),
                Ok(Event::Output(Output::Overflow)) => return Err(HandlerFailure::OutputTooLarge),
                Ok(Event::Output(Output::Unreadable)) => return Err(HandlerFailure::SetupFailed),
                Err(RecvTimeoutError::Timeout) => return Err(HandlerFailure::TimedOut),
                Err(RecvTimeoutError::Disconnected) => return Err(HandlerFailure::SetupFailed),
            }
        }
    }

    fn leader_exited(&mut self) {
        self.leader_exited = true;
        // The unreaped leader still holds the group id, so this cannot reach
        // a recycled group.
        kill_group(self.group);
    }

    /// Kill whatever is left, then reap the leader.
    fn finish(mut self, child: &mut Child) -> io::Result<ExitStatus> {
        kill_group(self.group);
        let until = Instant::now() + REAP_GRACE;
        while !self.leader_exited {
            let remaining = until.saturating_duration_since(Instant::now());
            match self.events.recv_timeout(remaining) {
                Ok(Event::LeaderExited) => self.leader_exited = true,
                Ok(Event::Output(_)) => {}
                Err(_) => break,
            }
        }
        child.wait()
    }
}

fn classify(
    output: Result<Vec<u8>, HandlerFailure>,
    status: io::Result<ExitStatus>,
) -> Result<Vec<u8>, HandlerFailure> {
    let stdout = output?;
    let status = status.map_err(|_| HandlerFailure::SetupFailed)?;
    match (status.code(), status.signal()) {
        (Some(0), _) => Ok(stdout),
        (Some(code), _) => Err(HandlerFailure::ExitFailed(ExitFailure::Code(code))),
        (None, Some(signal)) => Err(HandlerFailure::ExitFailed(ExitFailure::Signal(signal))),
        (None, None) => Err(HandlerFailure::SetupFailed),
    }
}

fn kill_group(group: libc::pid_t) {
    // SAFETY: signalling a process group we created; failure means it is gone.
    unsafe {
        libc::kill(-group, libc::SIGKILL);
    }
}

/// Write the body to stdin on a detached thread. A script that stops
/// reading ends the write with `EPIPE` once it exits or is killed.
fn feed(mut stdin: ChildStdin, body: Vec<u8>) {
    thread::spawn(move || {
        let _ = stdin.write_all(&body);
    });
}

fn read_bounded(stdout: ChildStdout, limit: usize, events: Sender<Event>) {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let output = match stdout.take(limit as u64 + 1).read_to_end(&mut bytes) {
            Ok(_) if bytes.len() > limit => Output::Overflow,
            Ok(_) => Output::Complete(bytes),
            Err(_) => Output::Unreadable,
        };
        let _ = events.send(Event::Output(output));
    });
}

/// Report when the leader exits, without reaping it, so its pid and group
/// id stay reserved until [`Supervised::finish`] reaps it.
fn watch_leader(leader: libc::pid_t, events: Sender<Event>) {
    thread::spawn(move || {
        wait_without_reaping(leader);
        let _ = events.send(Event::LeaderExited);
    });
}

#[cfg(target_os = "linux")]
fn wait_without_reaping(leader: libc::pid_t) {
    loop {
        // SAFETY: waitid writes only into the zeroed siginfo we own.
        let result = unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            libc::waitid(
                libc::P_PID,
                leader as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if result == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return;
        }
    }
}

/// Never reached: no other platform confines scripts, so none runs one.
#[cfg(not(target_os = "linux"))]
fn wait_without_reaping(_: libc::pid_t) {}
