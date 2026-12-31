//! One journal line for a SIGBUS, then the same death as before.
//!
//! Core dumps are off on purpose, so without this a bus error leaves only the
//! signal number. The line holds numbers alone: thread id, faulting address,
//! the kernel's reason code (2 is a page past the end of its file), where this
//! program is loaded, and return addresses. No thread name, path,
//! register or memory content goes in. Subtract `base` from a frame and give
//! the result to `addr2line -e build-bridge` to name it.
//!
//! The handler never resumes the program. A mapped file that shrank has no
//! right answer to carry on with.

use std::ffi::{c_int, c_void};
use std::sync::atomic::{AtomicUsize, Ordering};

const MAX_FRAMES: usize = 32;
/// How long the unwinder may take before SIGALRM ends the process instead.
const UNWIND_SECONDS: u32 = 2;

/// Where the program is loaded, found at install: the handler may not ask.
static BASE: AtomicUsize = AtomicUsize::new(0);

#[repr(C)]
struct UnwindContext {
    _opaque: [u8; 0],
}

const URC_NO_REASON: c_int = 0;
const URC_NORMAL_STOP: c_int = 4;

extern "C" {
    fn _Unwind_Backtrace(
        callback: extern "C" fn(*mut UnwindContext, *mut c_void) -> c_int,
        argument: *mut c_void,
    ) -> c_int;
    fn _Unwind_GetIP(context: *mut UnwindContext) -> usize;
}

pub(super) fn install() -> Result<(), String> {
    // SAFETY: the callback only reads the entry it is given and stops at the
    // first one, which is the program itself.
    unsafe { libc::dl_iterate_phdr(Some(record_base), std::ptr::null_mut()) };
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

unsafe extern "C" fn record_base(
    info: *mut libc::dl_phdr_info,
    _size: libc::size_t,
    _argument: *mut c_void,
) -> c_int {
    // SAFETY: the loader passes a valid entry for the length of this call.
    BASE.store(unsafe { (*info).dlpi_addr } as usize, Ordering::Relaxed);
    1
}

/// Runs in signal context: no allocation, lock, formatting or std I/O.
extern "C" fn report(_signal: c_int, info: *mut libc::siginfo_t, context: *mut c_void) {
    // SAFETY: the kernel passes valid siginfo and ucontext pointers to an
    // SA_SIGINFO handler, and each libc call here is async-signal-safe.
    let (tid, address, code, pc) = unsafe {
        // Whatever goes wrong below, the process still ends.
        libc::signal(libc::SIGALRM, libc::SIG_DFL);
        let mut alarm: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut alarm);
        libc::sigaddset(&mut alarm, libc::SIGALRM);
        libc::pthread_sigmask(libc::SIG_UNBLOCK, &alarm, std::ptr::null_mut());
        libc::alarm(UNWIND_SECONDS);
        (
            libc::gettid() as usize,
            (*info).si_addr() as usize,
            (*info).si_code as usize,
            program_counter(context.cast()),
        )
    };
    // Everything known without unwinding goes out first, so it survives an
    // unwinder that faults or runs out of the small alternate stack.
    let mut line = Line::new();
    line.text(b"\nfatal SIGBUS tid=");
    line.decimal(tid);
    line.text(b" addr=");
    line.hex(address);
    line.text(b" code=");
    line.decimal(code);
    line.text(b" base=");
    line.hex(BASE.load(Ordering::Relaxed));
    line.text(b" backtrace=");
    line.hex(pc);
    line.flush();

    let mut walk = Walk { pc, frames: 0 };
    // SAFETY: `walk` outlives the call and only the callback uses it. The
    // unwinder does not allocate; if it blocks, the alarm ends the process.
    unsafe { _Unwind_Backtrace(frame, (&raw mut walk).cast()) };
    line.text(b"\n");
    line.flush();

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
unsafe fn program_counter(context: *const libc::ucontext_t) -> usize {
    // SAFETY: the caller vouches for the pointer.
    unsafe {
        #[cfg(target_arch = "x86_64")]
        return (*context).uc_mcontext.gregs[libc::REG_RIP as usize] as usize;
        #[cfg(target_arch = "aarch64")]
        return (*context).uc_mcontext.pc as usize;
    }
}

struct Walk {
    pc: usize,
    /// Zero until the walk leaves this handler and reaches the fault.
    frames: usize,
}

extern "C" fn frame(context: *mut UnwindContext, argument: *mut c_void) -> c_int {
    // SAFETY: `argument` is the `Walk` in `report`, and `context` is the
    // unwinder's own for the length of this call.
    let (walk, ip) = unsafe { (&mut *argument.cast::<Walk>(), _Unwind_GetIP(context)) };
    if walk.frames == 0 {
        // The first line already holds the faulting instruction itself.
        walk.frames = usize::from(ip == walk.pc);
        return URC_NO_REASON;
    }
    if ip == 0 || walk.frames == MAX_FRAMES {
        return URC_NORMAL_STOP;
    }
    walk.frames += 1;
    let mut line = Line::new();
    line.text(b" ");
    line.hex(ip);
    line.flush();
    URC_NO_REASON
}

/// A fixed buffer large enough for the longest single write above.
struct Line {
    bytes: [u8; 160],
    len: usize,
}

impl Line {
    fn new() -> Self {
        Self {
            bytes: [0; 160],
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

    fn decimal(&mut self, value: usize) {
        self.digits(value, 10);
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

    fn flush(&mut self) {
        // SAFETY: writes initialized bytes of this buffer. A failed write has
        // nowhere to be reported.
        unsafe { libc::write(libc::STDERR_FILENO, self.bytes.as_ptr().cast(), self.len) };
        self.len = 0;
    }
}

#[cfg(test)]
mod tests {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::ExitStatusExt;

    #[test]
    fn sigbus_reports_only_numeric_fault_data_and_still_terminates() {
        let directory = tempfile::tempdir().unwrap();
        let output = build_bridge::core_dump::command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "fatal_trace::tests::sigbus_child",
                "--ignored",
                "--nocapture",
            ])
            .current_dir(directory.path())
            .env("SIGBUS_CHILD", "1")
            .output()
            .unwrap();
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert_eq!(output.status.signal(), Some(libc::SIGBUS), "{stderr}");
        let expected = std::fs::read_to_string(directory.path().join("expected")).unwrap();
        let line = stderr.lines().last().unwrap_or_default();
        let trace = line
            .strip_prefix(&expected)
            .unwrap_or_else(|| panic!("{stderr}"));
        let (bias, trace) = trace.split_once(" backtrace=").unwrap();
        let bias = usize::from_str_radix(bias.strip_prefix("0x").unwrap(), 16).unwrap();
        let frames = trace
            .split_whitespace()
            .map(|s| usize::from_str_radix(s.strip_prefix("0x").unwrap(), 16).unwrap())
            .collect::<Vec<_>>();
        assert!((1..=32).contains(&frames.len()), "{stderr}");
        assert!(frames[0] >= bias);
        // The fault, its caller and the thread's start at least.
        assert!(frames.len() > 1, "{stderr}");
        assert!(frames.iter().all(|pc| *pc != 0));
        assert!(!line.contains("secret-canary") && !line.contains("private-path"));
    }

    #[test]
    #[ignore = "only run in a disposable subprocess"]
    fn sigbus_child() {
        assert_eq!(std::env::var("SIGBUS_CHILD").unwrap(), "1");
        build_bridge::core_dump::protect_credentials().unwrap();
        super::install().unwrap();
        std::thread::Builder::new()
            .name("secret-canary".into())
            .spawn(fault)
            .unwrap()
            .join()
            .unwrap();
    }

    #[inline(never)]
    fn fault() {
        let file = std::fs::File::create_new("private-path").unwrap();
        file.set_len(4096).unwrap();
        // SAFETY: make a fresh read-only mapping in this disposable child.
        let address = unsafe {
            libc::alarm(5);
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
        // SAFETY: gettid has no arguments.
        let tid = unsafe { libc::gettid() };
        std::fs::write(
            "expected",
            format!("fatal SIGBUS tid={tid} addr={address:p} code=2 base="),
        )
        .unwrap();
        // SAFETY: deliberately fault on the now empty page without forming
        // a Rust reference or treating it as valid initialized memory.
        unsafe {
            #[cfg(target_arch = "x86_64")]
            std::arch::asm!("mov al, byte ptr [{ptr}]", ptr = in(reg) address, out("al") _);
            #[cfg(target_arch = "aarch64")]
            std::arch::asm!("ldrb {value:w}, [{ptr}]", ptr = in(reg) address, value = out(reg) _);
        }
        panic!("SIGBUS did not terminate the child");
    }
}
