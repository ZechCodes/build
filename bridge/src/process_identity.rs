//! What tells one process from a later one with the same number: which boot it
//! ran under and when it started. Both are opaque text, only ever compared
//! with what an earlier call here returned.
//!
//! A fact that cannot be read is `None` or an error, never a guess.

use std::io;

#[cfg(target_os = "linux")]
pub(crate) fn boot_id() -> io::Result<String> {
    std::fs::read_to_string("/proc/sys/kernel/random/boot_id").map(|boot| boot.trim().to_owned())
}

/// Answers for a child that has exited but has not been waited for, too.
#[cfg(target_os = "linux")]
pub(crate) fn start_time(pid: u32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(19)
        .map(str::to_owned)
}

#[cfg(target_os = "macos")]
pub(crate) fn boot_id() -> io::Result<String> {
    // A UUID in text and its NUL; room to spare.
    let mut buffer = [0_u8; 64];
    let mut length = buffer.len();
    // SAFETY: the name is NUL-terminated, and sysctl writes at most `length`
    // bytes into the buffer, which is that long and outlives the call.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let read = unsafe {
        libc::sysctlbyname(
            c"kern.bootsessionuuid".as_ptr(),
            buffer.as_mut_ptr().cast(),
            &mut length,
            std::ptr::null_mut(),
            0,
        )
    };
    if read != 0 {
        return Err(io::Error::last_os_error());
    }
    std::ffi::CStr::from_bytes_until_nul(&buffer)
        .ok()
        .and_then(|boot| boot.to_str().ok())
        .filter(|boot| !boot.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| io::ErrorKind::InvalidData.into())
}

/// Answers for a child that has exited but has not been waited for, too.
#[cfg(target_os = "macos")]
pub(crate) fn start_time(pid: u32) -> Option<String> {
    // The argument asks for exited children that are still unwaited as well.
    const INCLUDE_EXITED: u64 = 1;
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: proc_pidinfo writes at most `size` bytes into the struct, which
    // is that long and outlives the call.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let written = unsafe {
        libc::proc_pidinfo(
            libc::pid_t::try_from(pid).ok()?,
            libc::PROC_PIDTBSDINFO,
            INCLUDE_EXITED,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if written != size {
        return None;
    }
    // SAFETY: the call filled the whole struct, and every bit pattern of its
    // integer fields is valid.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let info = unsafe { info.assume_init() };
    Some(format!(
        "{}.{:06}",
        info.pbi_start_tvsec, info.pbi_start_tvusec
    ))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(crate) fn boot_id() -> io::Result<String> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(crate) fn start_time(_pid: u32) -> Option<String> {
    None
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;

    #[test]
    fn one_boot_has_one_id() {
        let boot = boot_id().unwrap();
        assert!(!boot.is_empty() && !boot.contains(char::is_whitespace));
        assert_eq!(boot, boot_id().unwrap());
    }

    #[test]
    fn a_start_time_holds_until_the_child_is_waited_for() {
        let mut child = std::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        let started = start_time(pid).unwrap();
        assert_ne!(Some(&started), start_time(std::process::id()).as_ref());
        drop(child.stdin.take());
        // WNOWAIT returns once the child has exited and leaves it unwaited.
        // SAFETY: waitid fills the zeroed siginfo, which outlives the call.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let exited = unsafe {
            let mut info: libc::siginfo_t = std::mem::zeroed();
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        assert_eq!(exited, 0);
        assert_eq!(start_time(pid), Some(started));
        child.wait().unwrap();
        assert_eq!(start_time(pid), None);
    }
}
