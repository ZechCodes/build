//! Restore the launcher's core policy in a spawned child without forking the
//! daemon. Forking copies the daemon's page tables under its memory-map lock,
//! which stalls every thread that faults meanwhile. Instead the child is
//! spawned (vfork and exec) as this same executable with a marker argument;
//! before `main`, the marker restores the policy and execs the real program in
//! the same process.

use std::ffi::{c_char, c_int, CStr, OsStr, OsString};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

/// The executable that restores the policy: this one, even if replaced on disk.
pub(super) const SHIM: &str = "/proc/self/exe";
const MARKER: &CStr = c"__core-restore";
const SEPARATOR: &CStr = c"--";
/// Arguments before the program: marker, soft, hard, filter, separator.
const PROGRAM_INDEX: usize = 5;

/// The shim itself failed: bad arguments or the policy could not be restored.
const SHIM_FAILED: c_int = 125;
/// Found but could not be executed, as a shell reports it.
const CANNOT_EXECUTE: c_int = 126;
/// Not found, as a shell reports it.
const NOT_FOUND: c_int = 127;

/// The arguments that run `program` through the shim with `limit` and `filter`
/// restored, or `None` when spawning could not report a missing program the
/// way a direct spawn does (the shim would start, then fail to exec it).
pub(super) fn arguments(
    program: &OsStr,
    limit: &libc::rlimit,
    filter: &[u8],
) -> Option<[OsString; PROGRAM_INDEX + 1]> {
    if !resolvable(program) {
        return None;
    }
    Some([
        MARKER.to_str().ok()?.into(),
        limit.rlim_cur.to_string().into(),
        limit.rlim_max.to_string().into(),
        OsStr::from_bytes(filter).into(),
        SEPARATOR.to_str().ok()?.into(),
        program.into(),
    ])
}

/// The program a shim command runs, for callers that name it in messages.
pub(super) fn program<'a>(
    executable: &'a OsStr,
    mut args: impl Iterator<Item = &'a OsStr>,
) -> &'a OsStr {
    if executable != SHIM || args.next() != Some(OsStr::from_bytes(MARKER.to_bytes())) {
        return executable;
    }
    args.nth(PROGRAM_INDEX - 1).unwrap_or(executable)
}

/// Whether a direct spawn would find `program`: an absolute path that can be
/// executed, or a bare name found on this process's `PATH`. Anything else keeps
/// the forked spawn, so its failures stay those of a direct spawn.
fn resolvable(program: &OsStr) -> bool {
    let bytes = program.as_bytes();
    if bytes.contains(&b'/') {
        return bytes.first() == Some(&b'/') && executable(Path::new(program));
    }
    let Some(path) = std::env::var_os("PATH") else {
        return false;
    };
    !bytes.is_empty()
        && std::env::split_paths(&path)
            .filter(|dir| dir.is_absolute())
            .any(|dir| executable(&dir.join(program)))
}

fn executable(path: &Path) -> bool {
    let Ok(path_c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: access reads the terminated path and writes no memory.
    path.is_file() && unsafe { libc::access(path_c.as_ptr(), libc::X_OK) } == 0
}

#[used]
#[unsafe(link_section = ".init_array")]
static RESTORE_BEFORE_MAIN: extern "C" fn(c_int, *const *const c_char, *const *const c_char) =
    restore_before_main;

/// Runs before `main` in every process of this executable; acts only when
/// started as the shim, and then never returns. No logging, configuration or
/// allocation: only the arguments, raw system calls and exec.
extern "C" fn restore_before_main(
    argc: c_int,
    argv: *const *const c_char,
    _envp: *const *const c_char,
) {
    let Ok(count) = usize::try_from(argc) else {
        return;
    };
    if argv.is_null() || count < 2 {
        return;
    }
    // SAFETY: glibc passes the process's argc and its null-terminated argv.
    let args = unsafe { std::slice::from_raw_parts(argv, count) };
    // SAFETY: each argv entry below argc is a valid terminated string.
    if unsafe { CStr::from_ptr(args[1]) } != MARKER {
        return;
    }
    // From the marker on, the indices match those of `arguments`.
    let code = restore_and_exec(&args[1..]);
    // SAFETY: leave without running `main`, Rust cleanup or atexit handlers.
    unsafe { libc::_exit(code) }
}

/// Restore the policy named in `args`, then exec the program; returns the exit
/// code only when either fails.
fn restore_and_exec(args: &[*const c_char]) -> c_int {
    let Some(request) = Request::parse(args) else {
        say(b"build-bridge: malformed core-restore arguments\n");
        return SHIM_FAILED;
    };
    if !request.restore() {
        say(b"build-bridge: cannot restore the core policy\n");
        return SHIM_FAILED;
    }
    let error = exec_program(&args[PROGRAM_INDEX..]);
    say(b"build-bridge: cannot run the requested program\n");
    if error == libc::ENOENT {
        NOT_FOUND
    } else {
        CANNOT_EXECUTE
    }
}

/// Exec `argv`, searching the PATH this child was given; returns the errno
/// only if it fails. A program another child still holds open for writing
/// (ETXTBSY) is retried briefly, as callers retried a direct spawn.
fn exec_program(argv: &[*const c_char]) -> c_int {
    const BUSY_RETRIES: u32 = 4;
    const BUSY_PAUSE: libc::timespec = libc::timespec {
        tv_sec: 0,
        tv_nsec: 20_000_000,
    };
    let mut retries = 0;
    loop {
        // SAFETY: the program and its argv (terminated by the process's own
        // argv null) stay valid for the life of the process.
        unsafe { libc::execvp(argv[0], argv.as_ptr()) };
        let error = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        if error != libc::ETXTBSY || retries == BUSY_RETRIES {
            return error;
        }
        retries += 1;
        // SAFETY: nanosleep reads the constant duration; the remainder is unused.
        unsafe { libc::nanosleep(&BUSY_PAUSE, std::ptr::null_mut()) };
    }
}

struct Request<'a> {
    limit: libc::rlimit,
    filter: &'a [u8],
}

impl<'a> Request<'a> {
    fn parse(args: &'a [*const c_char]) -> Option<Self> {
        if args.len() <= PROGRAM_INDEX {
            return None;
        }
        // SAFETY: each argv entry below argc is a valid terminated string that
        // lives as long as the process.
        let arg = |index: usize| unsafe { CStr::from_ptr(args[index]) };
        if arg(PROGRAM_INDEX - 1) != SEPARATOR || arg(PROGRAM_INDEX).is_empty() {
            return None;
        }
        let filter = arg(3).to_bytes();
        let digits = filter.strip_prefix(b"0x")?;
        let filter_ok =
            (1..=16).contains(&digits.len()) && digits.iter().all(u8::is_ascii_hexdigit);
        filter_ok.then_some(Self {
            limit: libc::rlimit {
                rlim_cur: decimal(arg(1))?,
                rlim_max: decimal(arg(2))?,
            },
            filter,
        })
    }

    fn restore(&self) -> bool {
        let fd = super::linux::open_filter();
        fd >= 0
            && super::linux::write_filter(fd, self.filter)
            && super::linux::restore_limit(&self.limit)
    }
}

fn decimal(text: &CStr) -> Option<libc::rlim_t> {
    let text = text.to_str().ok()?;
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn say(message: &[u8]) {
    // SAFETY: writes the static message to stderr; a failed write changes nothing.
    unsafe { libc::write(libc::STDERR_FILENO, message.as_ptr().cast(), message.len()) };
}
