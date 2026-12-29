//! Linux child setup shared by webhook scripts and custom transcribers.

use std::io;

/// Call after creating the group in the pre-exec hook. The restrictions
/// survive fork and exec. Never run the program if either step fails.
pub(crate) fn prevent_detaching() -> io::Result<()> {
    let program = filter::program();
    // SAFETY: the child only makes system calls on stack data and a static
    // filter. The kernel copies the instructions before prctl returns.
    unsafe {
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::prctl(
            libc::PR_SET_SECCOMP,
            libc::SECCOMP_MODE_FILTER,
            &program as *const libc::sock_fprog,
            0,
            0,
        ) != 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// A seccomp filter that keeps every process in the caller's group:
/// `setsid` and `setpgid` fail with `EPERM`. Any other architecture or
/// the x32 syscall range kills the process.
mod filter {
    const LD_W_ABS: u16 = 0x20;
    const JEQ_K: u16 = 0x15;
    const JGE_K: u16 = 0x35;
    const RET_K: u16 = 0x06;
    const OFFSET_NR: u32 = 0;
    const OFFSET_ARCH: u32 = 4;
    const RET_KILL_PROCESS: u32 = 0x8000_0000;
    const RET_ALLOW: u32 = 0x7fff_0000;
    const RET_EPERM: u32 = 0x0005_0000 | libc::EPERM as u32;
    const X32_SYSCALL_BIT: u32 = 0x4000_0000;

    #[cfg(target_arch = "x86_64")]
    const ARCH: u32 = 0xC000_003E;
    #[cfg(target_arch = "aarch64")]
    const ARCH: u32 = 0xC000_00B7;
    const SETSID: u32 = libc::SYS_setsid as u32;
    const SETPGID: u32 = libc::SYS_setpgid as u32;

    const fn statement(code: u16, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }

    static FILTER: [libc::sock_filter; 10] = [
        statement(LD_W_ABS, 0, 0, OFFSET_ARCH),
        statement(JEQ_K, 1, 0, ARCH),
        statement(RET_K, 0, 0, RET_KILL_PROCESS),
        statement(LD_W_ABS, 0, 0, OFFSET_NR),
        statement(JGE_K, 4, 0, X32_SYSCALL_BIT),
        statement(JEQ_K, 2, 0, SETSID),
        statement(JEQ_K, 1, 0, SETPGID),
        statement(RET_K, 0, 0, RET_ALLOW),
        statement(RET_K, 0, 0, RET_EPERM),
        statement(RET_K, 0, 0, RET_KILL_PROCESS),
    ];

    pub(super) fn program() -> libc::sock_fprog {
        libc::sock_fprog {
            len: FILTER.len() as u16,
            filter: FILTER.as_ptr() as *mut libc::sock_filter,
        }
    }
}
