//! Darwin has no child subreaper. Keep the group leader waitable while
//! cleaning its group and the live descendants we can still identify.

use std::collections::HashMap;
use std::io;
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::process::Command;
use std::time::{Duration, Instant};

use super::mac_identity::{process_info, RawInfo};
use rustix::event::kqueue::{kevent, kqueue, Event, EventFilter, EventFlags, ProcessEvents};
use rustix::process::{
    getppid, kill_process, kill_process_group, waitid, Pid, Signal, WaitId, WaitIdOptions,
};

fn subscribe(filter: EventFilter) -> io::Result<OwnedFd> {
    let queue = kqueue()?;
    let event = Event::new(
        filter,
        EventFlags::ADD | EventFlags::CLEAR,
        std::ptr::null_mut(),
    );
    // SAFETY: the only descriptor we register is the lease borrowed by
    // supervise for the queue's lifetime. Process filters use no descriptors.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe { kevent(&queue, &[event], &mut [event; 0], None) }?;
    Ok(queue)
}

fn next_event(queue: &OwnedFd, timeout: Option<Duration>) -> io::Result<Option<EventFlags>> {
    let mut events = [std::mem::MaybeUninit::<Event>::uninit()];
    loop {
        // SAFETY: no descriptors are added. Rustix returns the initialized prefix.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        match unsafe { kevent(queue, &[], &mut events, timeout) } {
            Ok((ready, _)) => return Ok(ready.first().map(Event::flags)),
            Err(rustix::io::Errno::INTR) => continue,
            Err(error) => return Err(error.into()),
        }
    }
}

fn watch_parent(expected: i32) -> io::Result<OwnedFd> {
    if expected <= 1 || Pid::as_raw(getppid()) != expected {
        return Err(io::ErrorKind::BrokenPipe.into());
    }
    let queue = subscribe(EventFilter::Proc {
        pid: Pid::from_raw(expected).ok_or(io::ErrorKind::InvalidInput)?,
        flags: ProcessEvents::EXIT,
    })?;
    if Pid::as_raw(getppid()) != expected {
        return Err(io::ErrorKind::BrokenPipe.into());
    }
    Ok(queue)
}

pub(in crate::harness) fn bind_parent(parent_env: &str) -> io::Result<()> {
    let expected = std::env::var(parent_env)
        .ok()
        .and_then(|pid| pid.parse().ok())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let queue = watch_parent(expected)?;
    std::thread::Builder::new().spawn(move || {
        // Exit on either parent death or watch failure, even while another
        // thread blocks in a request or holds the stdio locks.
        let _ = next_event(&queue, None);
        // SAFETY: this dedicated MCP server must stop without running atexit.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        unsafe { libc::_exit(1) }
    })?;
    Ok(())
}

fn lease_ended(queue: &OwnedFd, timeout: Duration) -> io::Result<bool> {
    // EV_EOF is independent of unread RPC input. EV_CLEAR lets the agent
    // consume data itself without the supervisor spinning on readable bytes.
    Ok(next_event(queue, Some(timeout))?
        .is_some_and(|flags| flags.intersects(EventFlags::EOF | EventFlags::ERROR)))
}

fn exited(leader: Pid) -> io::Result<bool> {
    let flags = WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT;
    Ok(waitid(WaitId::Pid(leader), flags)?.is_some())
}

fn wait_for_end(queue: &OwnedFd, leader: Pid) -> io::Result<bool> {
    while !lease_ended(queue, Duration::from_millis(30))? {
        if exited(leader)? {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(in crate::harness) fn supervise(
    command: &mut Command,
    lease: &impl AsFd,
    allow_clean_exit: bool,
) -> io::Result<()> {
    let queue = subscribe(EventFilter::Read(lease.as_fd().as_raw_fd()))?;
    if lease_ended(&queue, Duration::ZERO)? {
        return Err(io::ErrorKind::BrokenPipe.into());
    }
    let mut child = command.process_group(0).spawn()?;
    let leader = Pid::from_child(&child);
    let ended = wait_for_end(&queue, leader);
    let mut tree = descendants(leader);
    if matches!(ended, Ok(true)) {
        // Give native sessions a chance to flush on EOF. Retain identities
        // observed before the grace period even if their parents exit.
        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline && matches!(exited(leader), Ok(false)) {
            std::thread::sleep(Duration::from_millis(10));
        }
        tree.extend(descendants(leader));
    }
    let mut cleanup = Ok(());
    for (pid, birth) in tree {
        if let Err(error) = stop_if_same(pid, birth) {
            cleanup = Err(error);
        }
    }
    // Never try_wait before signalling the group. Its PID stays reserved
    // even if the leader was killed while the lease was still open.
    let group = stop_group(leader);
    let _ = child.kill();
    let status = child.wait()?;
    group?;
    cleanup?;
    if ended? || (allow_clean_exit && status.success()) {
        Ok(())
    } else {
        Err(io::ErrorKind::BrokenPipe.into())
    }
}

fn stop_group(leader: Pid) -> io::Result<()> {
    match kill_process_group(leader, Signal::KILL) {
        Ok(()) | Err(rustix::io::Errno::SRCH) => Ok(()),
        Err(rustix::io::Errno::PERM) if exited(leader)? => {
            // Darwin returns EPERM for an empty group whose only member
            // is our waitable zombie. Check before reaping the leader.
            let mut members = [0i32; 2];
            // SAFETY: libproc writes at most the supplied array size.
            // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
            let count = unsafe {
                libc::proc_listpgrppids(
                    leader.as_raw_pid(),
                    members.as_mut_ptr().cast(),
                    std::mem::size_of_val(&members) as i32,
                )
            };
            if count == 0 || (count == 1 && members[0] == leader.as_raw_pid()) {
                Ok(())
            } else {
                Err(io::ErrorKind::PermissionDenied.into())
            }
        }
        Err(error) => Err(error.into()),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::harness) struct Birth {
    unique: u64,
    seconds: u64,
    micros: u64,
}

impl From<&RawInfo> for Birth {
    fn from(info: &RawInfo) -> Self {
        Self {
            unique: info.unique_id,
            seconds: info.bsd.pbi_start_tvsec,
            micros: info.bsd.pbi_start_tvusec,
        }
    }
}

type SignalByToken = unsafe extern "C" fn(*mut [u32; 8], i32) -> i32;

fn signal_by_token() -> Option<SignalByToken> {
    // SAFETY: the name is NUL terminated. libproc's signature is
    // int proc_signal_with_audittoken(audit_token_t *, int) on both ABIs.
    // Older systems may lack this symbol.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe {
        let symbol = libc::dlsym(libc::RTLD_DEFAULT, c"proc_signal_with_audittoken".as_ptr());
        (!symbol.is_null()).then(|| std::mem::transmute::<*mut libc::c_void, SignalByToken>(symbol))
    }
}

pub(in crate::harness) fn stop_if_same(pid: Pid, birth: Birth) -> io::Result<()> {
    let signal = signal_by_token();
    let Some(info) = process_info(pid.as_raw_pid()) else {
        return Ok(());
    };
    if Birth::from(&info) != birth {
        return Ok(());
    }
    let code = if let Some(signal) = signal {
        // XNU's proc_find_audit_token uses the PID and the current exec
        // version. Never retry a rejected token with a bare PID.
        let mut token = [0; 8];
        token[5] = pid.as_raw_pid() as u32;
        token[7] = info.version;
        // SAFETY: token is the full eight-word audit_token_t and outlives the call.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        unsafe { signal(&mut token, libc::SIGKILL) }
    } else {
        kill_process(pid, Signal::KILL)
            .err()
            .map_or(0, rustix::io::Errno::raw_os_error)
    };
    match code {
        0 | libc::ESRCH => Ok(()),
        _ => Err(io::Error::from_raw_os_error(code)),
    }
}

pub(in crate::harness) fn children(parent: Pid) -> Vec<i32> {
    let mut pids = vec![0; 32];
    loop {
        let bytes = std::mem::size_of_val(pids.as_slice()) as i32;
        // SAFETY: the kernel fills at most bytes, returning a PID count.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let count = unsafe {
            libc::proc_listchildpids(parent.as_raw_pid(), pids.as_mut_ptr().cast(), bytes)
        }
        .max(0) as usize;
        if count < pids.len() || pids.len() >= 65536 {
            pids.truncate(count);
            return pids;
        }
        pids.resize(pids.len() * 2, 0);
    }
}

fn descendants(leader: Pid) -> HashMap<Pid, Birth> {
    let mut seen = HashMap::new();
    let Some(root) = process_info(leader.as_raw_pid()) else {
        return seen;
    };
    let mut pending = vec![(leader, root.unique_id)];
    while let Some((parent, unique)) = pending.pop() {
        for raw in children(parent) {
            if raw <= 1 {
                continue;
            }
            let Some(pid) = Pid::from_raw(raw) else {
                continue;
            };
            let Some(info) = process_info(raw) else {
                continue;
            };
            // Match the birth identity of the parent as well as its PID.
            if info.bsd.pbi_ppid != parent.as_raw_pid() as u32
                || info.parent_id != unique
                || seen.contains_key(&pid)
            {
                continue;
            }
            seen.insert(pid, Birth::from(&info));
            pending.push((pid, info.unique_id));
        }
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const ROOT: &str = "BUILD_TEST_SUPERVISOR_DIR";
    const MODE: &str = "BUILD_TEST_SUPERVISOR_MODE";

    fn fixture_command(root: &std::path::Path, mode: &str) -> Command {
        let mut command = crate::core_dump::command(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                &format!("{}::fixture", module_path!().split_once("::").unwrap().1),
            ])
            .env(ROOT, root)
            .env(MODE, mode);
        command
    }

    fn announce(path: &std::path::Path, pid: u32) {
        std::fs::write(path.join("tmp"), pid.to_string()).unwrap();
        std::fs::rename(path.join("tmp"), path.join("ready")).unwrap();
    }

    #[test]
    fn fixture() {
        let Some(root) = std::env::var_os(ROOT) else {
            return;
        };
        let mode = std::env::var(MODE).unwrap();
        let path = std::path::Path::new(&root);
        const PARENT: &str = "BUILD_TEST_SUPERVISOR_PARENT";
        if mode == "bridge" {
            let _ = fixture_command(path, "mcp")
                .env(PARENT, std::process::id().to_string())
                .status()
                .unwrap();
            return;
        }
        if mode == "mcp" {
            bind_parent(PARENT).unwrap();
            announce(path, std::process::id());
            std::thread::sleep(Duration::from_secs(8));
            return;
        }
        let mut sleeper = crate::core_dump::command("/bin/sleep");
        sleeper.arg("8");
        if mode == "detached" {
            sleeper.process_group(0);
        }
        // The supervisor owns cleanup even if this process exits first.
        let child = sleeper.spawn().unwrap();
        announce(path, child.id());
        if mode == "killed" {
            rustix::process::kill_process(rustix::process::getpid(), rustix::process::Signal::KILL)
                .unwrap();
        }
        drop(child.wait_with_output());
    }

    fn until(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(4);
        while !condition() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn fixture_tree(mode: &str) {
        let root = tempfile::tempdir().unwrap();
        let (lease, mut bridge) = io::pipe().unwrap();
        bridge.write_all(b"unread input").unwrap();
        let mut agent = fixture_command(root.path(), mode);
        agent.stdin(lease.try_clone().unwrap());
        let supervisor = std::thread::spawn(move || supervise(&mut agent, &lease, true));
        let ready = root.path().join("ready");
        until(|| ready.is_file());
        let pid = std::fs::read_to_string(ready).unwrap().parse().unwrap();
        if mode == "detached" {
            assert!(crate::process_identity::start_time(pid).is_some());
            drop(bridge);
        }
        until(|| supervisor.is_finished());
        assert_eq!(supervisor.join().unwrap().is_ok(), mode == "detached");
        until(|| crate::process_identity::start_time(pid).is_none());
    }

    #[test]
    fn closed_lease_with_unread_input_stops_child_in_another_group() {
        fixture_tree("detached");
    }

    #[test]
    fn killed_agent_stops_its_group_with_bridge_still_alive() {
        fixture_tree("killed");
    }

    #[test]
    fn changed_start_time_leaves_process_alone() {
        let mut child = crate::core_dump::command("/bin/sleep")
            .arg("5")
            .spawn()
            .unwrap();
        let pid = Pid::from_child(&child);
        let mut stale = Birth::from(&process_info(pid.as_raw_pid()).unwrap());
        stale.micros += 1;
        stop_if_same(pid, stale).unwrap();
        assert!(child.try_wait().unwrap().is_none());
        child.kill().unwrap();
        child.wait().unwrap();
    }

    #[test]
    fn parent_watch_stops_blocked_mcp_after_bridge_kill() {
        let root = tempfile::tempdir().unwrap();
        let mut bridge = fixture_command(root.path(), "bridge").spawn().unwrap();
        let ready = root.path().join("ready");
        until(|| ready.is_file());
        let pid = std::fs::read_to_string(ready).unwrap().parse().unwrap();
        assert!(crate::process_identity::start_time(pid).is_some());
        bridge.kill().unwrap();
        bridge.wait().unwrap();
        until(|| crate::process_identity::start_time(pid).is_none());
    }

    #[test]
    fn successful_probe_can_exit_before_the_lease_closes() {
        let (reader, _writer) = io::pipe().unwrap();
        let mut command = crate::core_dump::command("/usr/bin/true");
        supervise(&mut command, &reader, true).unwrap();
    }

    #[test]
    fn lease_closed_before_launch_never_starts_an_agent() {
        let (reader, writer) = io::pipe().unwrap();
        drop(writer);
        let mut command = crate::core_dump::command("/usr/bin/true");
        let error = supervise(&mut command, &reader, true).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    }

    #[test]
    fn parent_watch_rejects_unrelated_pid() {
        assert!(watch_parent(std::process::id() as i32).is_err());
    }
}
