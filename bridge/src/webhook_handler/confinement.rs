//! How a handler process is confined. The store holds one strategy: the
//! native sandbox where this platform can enforce it, `Unsupported` anywhere
//! else, so no script ever runs without the limits.

use super::HandlerFailure;
use std::process::Command;

pub(super) trait Confinement: Sync {
    /// Whether scripts can run under this strategy at all.
    fn supported(&self) -> bool;

    /// Arrange for `command`'s process to start confined. `cpu_seconds` caps
    /// its processor time.
    fn confine(&self, command: &mut Command, cpu_seconds: u64) -> Result<(), HandlerFailure>;
}

/// No containment is available: refuse before anything starts.
#[cfg(any(
    test,
    not(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))
))]
pub(super) struct Unsupported;

#[cfg(any(
    test,
    not(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))
))]
impl Confinement for Unsupported {
    fn supported(&self) -> bool {
        false
    }

    fn confine(&self, _: &mut Command, _: u64) -> Result<(), HandlerFailure> {
        Err(HandlerFailure::RunnerUnsupported)
    }
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
pub(super) fn native() -> &'static dyn Confinement {
    &linux::Sandbox
}

#[cfg(not(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
)))]
pub(super) fn native() -> &'static dyn Confinement {
    &Unsupported
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod linux {
    use super::{Confinement, HandlerFailure};
    use std::io;
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    /// Largest file a script may write.
    const MAX_FILE_BYTES: libc::rlim_t = 16 * 1024 * 1024;
    /// Most descriptors a script may hold.
    const MAX_OPEN_FILES: libc::rlim_t = 256;
    const SYS_CLOSE_RANGE: libc::c_long = 436;
    const CLOSE_RANGE_CLOEXEC: libc::c_uint = 1 << 2;

    pub(super) struct Sandbox;

    impl Confinement for Sandbox {
        fn supported(&self) -> bool {
            true
        }

        fn confine(&self, command: &mut Command, cpu_seconds: u64) -> Result<(), HandlerFailure> {
            // SAFETY: getpid has no preconditions.
            let bridge = unsafe { libc::getpid() };
            let cpu = cpu_seconds as libc::rlim_t;
            // SAFETY: the hook only makes system calls on stack data and a
            // static filter; it allocates nothing and takes no locks.
            unsafe {
                command.pre_exec(move || enter(bridge, cpu));
            }
            Ok(())
        }
    }

    /// Runs in the child between fork and exec.
    fn enter(bridge: libc::pid_t, cpu: libc::rlim_t) -> io::Result<()> {
        // SAFETY: plain system calls on the calling (child) process.
        unsafe {
            check(libc::setpgid(0, 0))?;
            check(libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0))?;
            // The bridge may have died before the death signal was armed.
            if libc::getppid() != bridge {
                return Err(io::Error::from_raw_os_error(libc::ESRCH));
            }
            limit(libc::RLIMIT_CORE, 0, 0)?;
            limit(libc::RLIMIT_CPU, cpu, cpu + 1)?;
            limit(libc::RLIMIT_FSIZE, MAX_FILE_BYTES, MAX_FILE_BYTES)?;
            limit(libc::RLIMIT_NOFILE, MAX_OPEN_FILES, MAX_OPEN_FILES)?;
            // Anything above stdio that a sibling thread opened without
            // close-on-exec must not reach the script. Older kernels lack
            // close_range; the bridge opens its own descriptors close-on-exec.
            libc::syscall(SYS_CLOSE_RANGE, 3u32, u32::MAX, CLOSE_RANGE_CLOEXEC);
            check(libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0))?;
            let program = filter::program();
            check(libc::prctl(
                libc::PR_SET_SECCOMP,
                libc::SECCOMP_MODE_FILTER,
                &program as *const libc::sock_fprog,
            ))?;
        }
        Ok(())
    }

    fn check(result: libc::c_int) -> io::Result<()> {
        if result == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    unsafe fn limit(
        resource: libc::__rlimit_resource_t,
        soft: libc::rlim_t,
        hard: libc::rlim_t,
    ) -> io::Result<()> {
        let value = libc::rlimit {
            rlim_cur: soft,
            rlim_max: hard,
        };
        check(libc::setrlimit(resource, &value))
    }

    /// A seccomp filter that keeps every process in the script's group:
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
}
