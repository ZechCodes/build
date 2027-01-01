//! One journal line for a SIGBUS, then the same death as before.
//!
//! Core dumps are off on purpose, so without this a bus error leaves only the
//! signal number. The line holds numbers alone: thread id, the kernel's
//! reason code, faulting address, where this program and libc are loaded, and
//! the faulting instruction. No thread name, path, register or memory content
//! goes in. `ARCHITECTURE.md` says how to name the instruction.
//!
//! There is no backtrace: the unwinder may take a lock, and a handler that
//! hangs would hold the bridge up and hide what killed it.
//!
//! The handler never resumes the program. A mapped file that shrank has no
//! right answer to carry on with. It replaces the one Rust installs to report
//! a stack overflow that arrives as SIGBUS. On Linux a guard page raises SIGSEGV,
//! and that handler stays.

use std::ffi::{c_int, c_void};
use std::os::fd::IntoRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering};

// All found at install: the handler may not ask.
static PID: AtomicI32 = AtomicI32::new(0);
static SINK: AtomicI32 = AtomicI32::new(-1);
static PROGRAM_BASE: AtomicUsize = AtomicUsize::new(0);
static LIBC_BASE: AtomicUsize = AtomicUsize::new(0);

pub(super) fn install() -> Result<(), String> {
    // SAFETY: getpid has no arguments.
    PID.store(unsafe { libc::getpid() }, Ordering::Relaxed);
    // Without a sink the death is the same, only unexplained, so the bridge
    // still starts. A container may forbid reopening another user's pipe.
    let sink = sink().unwrap_or_else(|error| {
        eprintln!("a SIGBUS will leave no trace: cannot reopen stderr: {error}");
        -1
    });
    SINK.store(sink, Ordering::Relaxed);
    // SAFETY: the callback only reads the entry it is given and stops at the
    // first one, which is the program itself.
    unsafe { libc::dl_iterate_phdr(Some(record_base), std::ptr::null_mut()) };
    LIBC_BASE.store(libc_base(), Ordering::Relaxed);
    // SAFETY: a zeroed sigaction is valid and every used field is set below.
    let installed = unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = report as extern "C" fn(_, _, _) as usize;
        // RESETHAND makes a second SIGBUS, here or on another thread, fatal
        // at once. ONSTACK uses the alternate stack std gives each thread.
        action.sa_flags =
            libc::SA_SIGINFO | libc::SA_ONSTACK | libc::SA_RESETHAND | libc::SA_NODEFER;
        libc::sigemptyset(&mut action.sa_mask);
        libc::sigaction(libc::SIGBUS, &action, std::ptr::null_mut())
    };
    if installed == 0 {
        Ok(())
    } else {
        Err(format!(
            "could not install the SIGBUS trace: {}",
            std::io::Error::last_os_error()
        ))
    }
}

/// A descriptor for stderr that a write cannot wait on.
///
/// A regular file never fills up like a pipe, and log rotation swaps a new
/// one onto descriptor 2, so that number is used as it is. So is a socket,
/// which `send` can be told not to wait on. A pipe or terminal is opened again:
/// setting O_NONBLOCK on descriptor 2 would change it for every other writer.
fn sink() -> std::io::Result<c_int> {
    // SAFETY: a zeroed stat is valid, and fstat writes only to it.
    let mode = unsafe {
        let mut stat: libc::stat = std::mem::zeroed();
        if libc::fstat(libc::STDERR_FILENO, &mut stat) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        stat.st_mode & libc::S_IFMT
    };
    if mode == libc::S_IFREG || mode == libc::S_IFSOCK {
        return Ok(libc::STDERR_FILENO);
    }
    std::fs::OpenOptions::new()
        .append(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open("/proc/self/fd/2")
        // Kept open for the life of the process.
        .map(IntoRawFd::into_raw_fd)
}

unsafe extern "C" fn record_base(
    info: *mut libc::dl_phdr_info,
    _size: libc::size_t,
    _argument: *mut c_void,
) -> c_int {
    // SAFETY: the loader passes a valid entry for the length of this call.
    PROGRAM_BASE.store(unsafe { (*info).dlpi_addr } as usize, Ordering::Relaxed);
    1
}

/// Zero if the loader can't say.
fn libc_base() -> usize {
    // SAFETY: a zeroed Dl_info is valid, and dladdr only looks the address up.
    unsafe {
        let mut info: libc::Dl_info = std::mem::zeroed();
        libc::dladdr(libc::gnu_get_libc_version as *const c_void, &mut info);
        info.dli_fbase as usize
    }
}

/// Runs in signal context: no allocation, lock, formatting or std I/O.
extern "C" fn report(_signal: c_int, info: *mut libc::siginfo_t, context: *mut c_void) {
    // SAFETY: getpid has no arguments.
    // A forked child inherits this handler, and its death is not the bridge's.
    if unsafe { libc::getpid() } == PID.load(Ordering::Relaxed) {
        // SAFETY: the kernel passes valid siginfo and ucontext pointers to an
        // SA_SIGINFO handler.
        unsafe { trace(&*info, context.cast()) };
    }
    // Raise it rather than return: the faulting read could succeed on a retry
    // if the file has grown back, and the bridge would carry on.
    // SAFETY: RESETHAND restored the default action and NODEFER left the
    // signal unblocked, so this ends the process.
    unsafe {
        libc::syscall(
            libc::SYS_tgkill,
            libc::getpid(),
            libc::gettid(),
            libc::SIGBUS,
        );
        libc::_exit(128 + libc::SIGBUS)
    }
}

/// # Safety
/// `context` must be the one the kernel gave the running signal handler.
unsafe fn trace(info: &libc::siginfo_t, context: *const libc::ucontext_t) {
    let mut line = Line::new();
    line.text(b"fatal SIGBUS tid=");
    // SAFETY: gettid has no arguments.
    line.signed(unsafe { libc::gettid() });
    line.text(b" code=");
    line.signed(info.si_code);
    // Zero and below came from a process, and hold its pid where a fault has
    // its address.
    if info.si_code > 0 {
        line.text(b" addr=");
        // SAFETY: the kernel raised this signal, so the field is set.
        line.hex(unsafe { info.si_addr() } as usize);
    }
    line.text(b" base=");
    line.hex(PROGRAM_BASE.load(Ordering::Relaxed));
    line.text(b" libc=");
    line.hex(LIBC_BASE.load(Ordering::Relaxed));
    line.text(b" pc=");
    // SAFETY: the caller vouches for the pointer.
    line.hex(unsafe { program_counter(context) });
    line.text(b"\n");
    line.write_once(SINK.load(Ordering::Relaxed));
}

/// # Safety
/// `context` must be the one the kernel gave the running signal handler.
unsafe fn program_counter(context: *const libc::ucontext_t) -> usize {
    // SAFETY: the caller vouches for the pointer.
    unsafe {
        #[cfg(target_arch = "x86_64")]
        return (*context).uc_mcontext.gregs[libc::REG_RIP as usize] as usize;
        #[cfg(target_arch = "aarch64")]
        return (*context).uc_mcontext.pc as usize;
    }
}

/// A fixed buffer, larger than the longest line `trace` can make.
struct Line {
    bytes: [u8; 192],
    len: usize,
}

impl Line {
    fn new() -> Self {
        Self {
            bytes: [0; 192],
            len: 0,
        }
    }

    fn text(&mut self, text: &[u8]) {
        for &byte in text {
            if let Some(slot) = self.bytes.get_mut(self.len) {
                *slot = byte;
                self.len += 1;
            }
        }
    }

    fn signed(&mut self, value: c_int) {
        if value < 0 {
            self.text(b"-");
        }
        self.digits(value.unsigned_abs() as usize, 10);
    }

    fn hex(&mut self, value: usize) {
        self.text(b"0x");
        self.digits(value, 16);
    }

    fn digits(&mut self, mut value: usize, radix: usize) {
        let mut digits = [0; 20];
        let mut start = digits.len();
        loop {
            start -= 1;
            digits[start] = b"0123456789abcdef"[value % radix];
            value /= radix;
            if value == 0 {
                break;
            }
        }
        self.text(&digits[start..]);
    }

    /// Give the line to the kernel whole, or drop it if there is no room.
    fn write_once(&self, sink: c_int) {
        let bytes = self.bytes.as_ptr().cast();
        // SAFETY: both calls read initialized bytes of this buffer. A failure
        // has nowhere to be reported.
        unsafe {
            let flags = libc::MSG_DONTWAIT | libc::MSG_NOSIGNAL;
            if libc::send(sink, bytes, self.len, flags) < 0
                && *libc::__errno_location() == libc::ENOTSOCK
            {
                libc::write(sink, bytes, self.len);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::c_int;
    use std::io::Write;
    use std::os::fd::{AsRawFd, OwnedFd};
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::ExitStatusExt;
    use std::path::Path;
    use std::process::{Command, ExitStatus};

    /// `sigbus_child` in its own process, which ends the way `case` says.
    fn child(case: &str, directory: &Path) -> Command {
        let mut command = build_bridge::core_dump::command(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "fatal_trace::linux::tests::sigbus_child",
                "--ignored",
                "--nocapture",
            ])
            .current_dir(directory)
            .env("SIGBUS_CHILD", case);
        command
    }

    fn assert_died_of_sigbus(status: ExitStatus, context: &str) {
        assert_eq!(status.signal(), Some(libc::SIGBUS), "{context}");
    }

    /// The child's one trace line without its newline, after checking it.
    fn traced(case: &str) -> String {
        let directory = tempfile::tempdir().unwrap();
        let output = child(case, directory.path()).output().unwrap();
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert_died_of_sigbus(output.status, &stderr);
        assert_eq!(stderr.matches("fatal SIGBUS").count(), 1, "{stderr}");
        assert!(stderr.ends_with('\n'), "{stderr}");
        let expected = std::fs::read_to_string(directory.path().join("expected")).unwrap();
        let line = stderr.lines().last().unwrap();
        let pc = line
            .strip_prefix(&expected)
            .unwrap_or_else(|| panic!("expected {expected}\ngot {stderr}"));
        assert!(usize::from_str_radix(pc, 16).unwrap() > 0, "{line}");
        line.to_owned()
    }

    #[test]
    fn a_fault_logs_one_line_of_numbers_and_still_terminates() {
        let line = traced("fault");
        assert!(!line.contains("secret-canary") && !line.contains("private-path"));
        let value = |name: &str| {
            let field = line.split(' ').find_map(|field| field.strip_prefix(name));
            usize::from_str_radix(field.unwrap(), 16).unwrap()
        };
        // The fault is in this program's own code, not libc's.
        let offset = value("pc=0x").checked_sub(value("base=0x")).unwrap();
        let size = std::fs::metadata(std::env::current_exe().unwrap()).unwrap();
        assert!((offset as u64) < size.len(), "{line}");
    }

    #[test]
    fn a_signal_sent_by_a_process_has_a_signed_code_and_no_address() {
        let line = traced("sent");
        assert!(line.contains(" code=-6 base="), "{line}");
    }

    #[test]
    fn a_forked_child_logs_nothing() {
        let directory = tempfile::tempdir().unwrap();
        let output = child("forked", directory.path()).output().unwrap();
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(output.status.success(), "{stderr}");
        assert!(!stderr.contains("SIGBUS"), "{stderr}");
    }

    /// The child's own five-second alarm ends one that waits on its stderr,
    /// with SIGALRM.
    #[test]
    fn a_full_stderr_does_not_delay_or_change_the_death() {
        let (_pipe_reader, pipe) = std::io::pipe().unwrap();
        let (_socket_reader, socket) = UnixStream::pair().unwrap();
        for (name, stderr) in [("pipe", OwnedFd::from(pipe)), ("socket", socket.into())] {
            let directory = tempfile::tempdir().unwrap();
            fill(&stderr);
            let status = child("fault", directory.path())
                .stderr(stderr)
                .status()
                .unwrap();
            assert_died_of_sigbus(status, name);
        }
    }

    /// Write until there is no room for one more byte, then make writes wait
    /// again.
    fn fill(stderr: &OwnedFd) {
        let mut writer = std::fs::File::from(stderr.try_clone().unwrap());
        let set_flags = |flags: c_int| {
            // SAFETY: only changes the status flags of this open descriptor.
            assert_eq!(
                unsafe { libc::fcntl(stderr.as_raw_fd(), libc::F_SETFL, flags) },
                0
            );
        };
        set_flags(libc::O_NONBLOCK);
        for size in [4096, 1] {
            let error = loop {
                if let Err(error) = writer.write(&vec![b'x'; size]) {
                    break error;
                }
            };
            assert_eq!(error.kind(), std::io::ErrorKind::WouldBlock);
        }
        set_flags(0);
    }

    #[test]
    #[ignore = "only run in a disposable subprocess"]
    fn sigbus_child() {
        let case = std::env::var("SIGBUS_CHILD").unwrap();
        build_bridge::core_dump::protect_credentials().unwrap();
        super::install().unwrap();
        // SAFETY: ends this disposable child if the handler hangs.
        unsafe { libc::alarm(5) };
        let end = match case.as_str() {
            "fault" => fault,
            "sent" => sent,
            "forked" => forked,
            _ => panic!("unknown case {case}"),
        };
        std::thread::Builder::new()
            .name("secret-canary".into())
            .spawn(end)
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(case, "forked", "SIGBUS did not terminate the child");
    }

    /// Leave the parent the whole line up to the faulting instruction.
    fn expect(reason: &str) {
        // SAFETY: gettid has no arguments.
        let tid = unsafe { libc::gettid() };
        let program = std::env::current_exe().unwrap();
        let program = program.file_name().unwrap().to_str().unwrap();
        let (base, libc) = (loaded_at(program), loaded_at("libc.so"));
        std::fs::write(
            "expected",
            format!("fatal SIGBUS tid={tid} {reason} base=0x{base} libc=0x{libc} pc=0x"),
        )
        .unwrap();
    }

    /// Where the kernel says a file's first page is, as hexadecimal digits.
    fn loaded_at(name: &str) -> String {
        let maps = std::fs::read_to_string("/proc/self/maps").unwrap();
        let first = maps
            .lines()
            .find(|line| line.rsplit('/').next().unwrap().starts_with(name))
            .unwrap();
        first.split('-').next().unwrap().to_owned()
    }

    fn sent() {
        expect("code=-6");
        // SAFETY: signals only this thread of this disposable child.
        unsafe { libc::raise(libc::SIGBUS) };
    }

    fn forked() {
        // SAFETY: the forked child makes one async-signal-safe call.
        let status = unsafe {
            let pid = libc::fork();
            if pid == 0 {
                libc::raise(libc::SIGBUS);
                libc::_exit(0);
            }
            let mut status = 0;
            assert_eq!(libc::waitpid(pid, &mut status, 0), pid);
            ExitStatus::from_raw(status)
        };
        assert_died_of_sigbus(status, "forked child");
    }

    #[inline(never)]
    fn fault() {
        let file = std::fs::File::create_new("private-path").unwrap();
        file.set_len(4096).unwrap();
        // SAFETY: make a fresh read-only mapping in this disposable child.
        let address = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                4096,
                libc::PROT_READ,
                libc::MAP_SHARED,
                file.as_raw_fd(),
                0,
            )
        };
        assert_ne!(address, libc::MAP_FAILED);
        file.set_len(0).unwrap();
        expect(&format!("code=2 addr={address:p}"));
        // SAFETY: deliberately fault on the now empty page without forming
        // a Rust reference or treating it as valid initialized memory.
        unsafe {
            #[cfg(target_arch = "x86_64")]
            std::arch::asm!("mov al, byte ptr [{ptr}]", ptr = in(reg) address, out("al") _);
            #[cfg(target_arch = "aarch64")]
            std::arch::asm!("ldrb {value:w}, [{ptr}]", ptr = in(reg) address, value = out(reg) _);
        }
    }
}
