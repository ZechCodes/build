use crate::harness::PROCESS_PIPE_DRAIN_GRACE;
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::process::ExitStatusExt;
use std::process::{Child, ExitStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Clone, Copy)]
struct ObservedExit {
    code: i32,
    observed_at: Instant,
}

impl From<ExitStatus> for ObservedExit {
    fn from(status: ExitStatus) -> Self {
        Self {
            code: status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
            observed_at: Instant::now(),
        }
    }
}

/// One exit observation for both output pipes and the session's status reads.
pub(super) struct ChildExit {
    child: Arc<Mutex<Child>>,
    observed: Mutex<Option<ObservedExit>>,
    stop_requested: AtomicBool,
}

impl ChildExit {
    pub(super) fn new(child: Arc<Mutex<Child>>) -> Self {
        Self {
            child,
            observed: Mutex::new(None),
            stop_requested: AtomicBool::new(false),
        }
    }

    fn observe(&self) -> Option<ObservedExit> {
        let mut observed = self.observed.lock().unwrap();
        if observed.is_none() {
            *observed = self
                .child
                .lock()
                .unwrap()
                .try_wait()
                .ok()
                .flatten()
                .map(Into::into);
        }
        *observed
    }

    pub(super) fn code(&self) -> Option<i32> {
        self.observe().map(|exit| exit.code)
    }

    pub(super) fn confirmed_provider_exit(&self) -> bool {
        self.observe().is_some() && !self.stop_requested.load(Ordering::Acquire)
    }

    pub(super) fn request_stop(&self) {
        self.stop_requested.store(true, Ordering::Release);
    }

    pub(super) fn record(&self, status: ExitStatus) {
        self.observed
            .lock()
            .unwrap()
            .get_or_insert_with(|| status.into());
    }

    fn time_until_close(&self) -> Option<Duration> {
        self.observe()
            .map(|exit| PROCESS_PIPE_DRAIN_GRACE.saturating_sub(exit.observed_at.elapsed()))
    }
}

/// Reads like an ordinary pipe while the child runs. After exit, each pipe
/// can drain only until the shared deadline, even halfway through a line.
pub(super) struct ProcessOutput<P> {
    pipe: P,
    exit: Arc<ChildExit>,
}

impl<P> ProcessOutput<P> {
    pub(super) fn new(pipe: P, exit: Arc<ChildExit>) -> Self {
        Self { pipe, exit }
    }
}

impl<P: AsRawFd + Read> Read for ProcessOutput<P> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        let mut readiness = libc::pollfd {
            fd: self.pipe.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        loop {
            let timeout = self.exit.time_until_close().unwrap_or(EXIT_POLL_INTERVAL);
            if timeout.is_zero() {
                return Ok(0);
            }
            // SAFETY: the sole reader holds the live pipe and passes one pollfd.
            let ready = unsafe { libc::poll(&mut readiness, 1, timeout.as_millis().max(1) as i32) };
            match ready {
                0 => continue,
                -1 => {
                    let error = io::Error::last_os_error();
                    if error.kind() != io::ErrorKind::Interrupted {
                        return Err(error);
                    }
                }
                _ if self
                    .exit
                    .time_until_close()
                    .is_some_and(|left| left.is_zero()) =>
                {
                    return Ok(0);
                }
                _ => return self.pipe.read(buffer),
            }
        }
    }
}
