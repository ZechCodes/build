use std::cell::Cell;
use std::ffi::{OsStr, OsString};
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::OnceLock;

struct Inherited {
    limit: libc::rlimit,
    filter: [u8; 20],
    filter_len: usize,
}

static INSTALLED: OnceLock<Result<(), ()>> = OnceLock::new();
// Allocated and published once before registering the hook; never freed or mutated.
static INHERITED: AtomicPtr<Inherited> = AtomicPtr::new(std::ptr::null_mut());

thread_local! {
    // Const native TLS with no destructor: reading it in the hook allocates and locks nothing.
    static CONNECTOR_FORK: Cell<bool> = const { Cell::new(false) };
}

pub(crate) fn spawn_connector<T>(spawn: impl FnOnce() -> T) -> T {
    struct Reset(bool);
    impl Drop for Reset {
        fn drop(&mut self) {
            CONNECTOR_FORK.set(self.0);
        }
    }
    let _reset = Reset(CONNECTOR_FORK.replace(true));
    spawn()
}

#[cfg(test)]
pub(super) fn test_restore_needed() -> bool {
    !INHERITED.load(Ordering::Acquire).is_null()
}

/// The shim arguments that run `program` with the launcher's policy restored,
/// or `None` before the policy is installed or when `program` must fork.
pub(super) fn restore_arguments(program: &OsStr) -> Option<[OsString; 6]> {
    let inherited = INHERITED.load(Ordering::Acquire);
    // SAFETY: once published the pointer stays valid and immutable forever.
    let inherited = unsafe { inherited.as_ref() }?;
    super::restore_shim::arguments(
        program,
        &inherited.limit,
        &inherited.filter[..inherited.filter_len],
    )
}

pub(super) fn install() -> Result<(), ()> {
    *INSTALLED.get_or_init(install_once)
}

fn install_once() -> Result<(), ()> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: getrlimit writes only to the valid limit structure.
    if unsafe { libc::getrlimit(libc::RLIMIT_CORE, &mut limit) } != 0 {
        return Err(());
    }
    let filter = std::fs::read_to_string("/proc/self/coredump_filter").map_err(|_| ())?;
    let filter = u64::from_str_radix(filter.trim(), 16).map_err(|_| ())?;
    // Proc reads are hex without 0x; writes need the prefix to avoid octal parsing.
    let filter = format!("0x{filter:x}");
    let mut inherited = Box::new(Inherited {
        limit,
        filter: [0; 20],
        filter_len: filter.len(),
    });
    inherited.filter[..filter.len()].copy_from_slice(filter.as_bytes());
    INHERITED.store(Box::into_raw(inherited), Ordering::Release);
    // SAFETY: this permanent hook uses only immutable startup data and raw syscalls.
    // The prepare and parent slots only stamp the clock into atomics.
    let registered = unsafe {
        libc::pthread_atfork(
            Some(super::fork_timing::before_fork),
            Some(super::fork_timing::after_fork_in_parent),
            Some(restore_child),
        )
    };
    if registered != 0 {
        return Err(());
    }
    let restricted = libc::rlimit {
        // Linux aborts piped cores at exactly 1; zero alone only restricts file cores.
        rlim_cur: 1.min(limit.rlim_max),
        rlim_max: limit.rlim_max,
    };
    // SAFETY: setrlimit reads the valid structure; the hard limit is unchanged.
    if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &restricted) } != 0 || !set_filter(b"0") {
        return Err(());
    }
    if limit.rlim_max == 0 {
        crate::logline::say("credential core-dump protection: hard RLIMIT_CORE is 0; pipe collectors ignoring %c may retain ELF notes");
    }
    Ok(())
}

extern "C" fn restore_child() {
    // A connector keeps the daemon's restricted policy until its own pre-exec.
    // In particular, do not make its proc filter root-owned before that hook opens it.
    if CONNECTOR_FORK.get() {
        return;
    }
    let inherited = INHERITED.load(Ordering::Acquire);
    // SAFETY: the pointer was published before hook registration and remains valid forever.
    let inherited = unsafe { &*inherited };
    // Open before clearing dumpability makes the proc inode root-owned.
    let fd = open_filter();
    // SAFETY: raw syscalls only, with immutable data. No allocation, locks or logging.
    let restored = unsafe {
        fd >= 0
            && libc::prctl(libc::PR_SET_DUMPABLE, 0 as libc::c_ulong) == 0
            && restore_limit(&inherited.limit)
    } && write_filter(fd, &inherited.filter[..inherited.filter_len]);
    if !restored {
        // SAFETY: fail closed without Rust cleanup or returning to the fork caller.
        unsafe {
            libc::_exit(127);
        }
    }
}

pub(super) fn restore_limit(original: &libc::rlimit) -> bool {
    let mut current = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: getrlimit writes only to the valid local structure; no allocation or locks.
    if unsafe { libc::getrlimit(libc::RLIMIT_CORE, &mut current) } != 0 {
        return false;
    }
    let limit = libc::rlimit {
        rlim_cur: original.rlim_cur.min(current.rlim_max),
        rlim_max: original.rlim_max.min(current.rlim_max),
    };
    // SAFETY: setrlimit reads the valid local limit and never raises the current hard limit.
    unsafe { libc::setrlimit(libc::RLIMIT_CORE, &limit) == 0 }
}

/// Called only from the connector's pre-exec hook, with the daemon policy inherited.
pub(crate) fn protect_connector() -> bool {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: getrlimit writes only to the valid local structure; no allocation or locks.
    if unsafe { libc::getrlimit(libc::RLIMIT_CORE, &mut limit) } != 0 {
        return false;
    }
    limit.rlim_max = 1.min(limit.rlim_max);
    limit.rlim_cur = limit.rlim_max;
    // SAFETY: setrlimit reads only the valid local structure; no allocation or locks.
    unsafe { libc::setrlimit(libc::RLIMIT_CORE, &limit) == 0 && set_filter(b"0") }
}

fn set_filter(bytes: &[u8]) -> bool {
    let fd = open_filter();
    fd >= 0 && write_filter(fd, bytes)
}

pub(super) fn open_filter() -> libc::c_int {
    // SAFETY: the path is static and terminated; open writes no Rust memory.
    unsafe {
        libc::open(
            c"/proc/self/coredump_filter".as_ptr(),
            libc::O_WRONLY | libc::O_CLOEXEC,
        )
    }
}

pub(super) fn write_filter(fd: libc::c_int, bytes: &[u8]) -> bool {
    // SAFETY: fd was opened by this process; the byte slice stays valid through write.
    unsafe {
        let written = libc::write(fd, bytes.as_ptr().cast(), bytes.len());
        let closed = libc::close(fd);
        written == bytes.len() as libc::ssize_t && closed == 0
    }
}
