//! The bridge's single background writer for already-filtered voice records.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use zeroize::Zeroizing;

mod files;
#[cfg(test)]
mod tests;

pub(in crate::voice) use files::DIRECTORY;

const QUEUE_LIMIT: usize = 32;
const MAX_RECORD_BYTES: usize = 32 * 1024;
const ERROR_INTERVAL: Duration = Duration::from_secs(60);

pub(in crate::voice) struct Writer {
    state_root: PathBuf,
    queue: OnceLock<Option<Arc<Queue>>>,
}

impl Writer {
    pub(in crate::voice) fn new(state_root: &Path) -> Self {
        Self {
            state_root: state_root.to_owned(),
            queue: OnceLock::new(),
        }
    }

    pub(super) fn session(&self) -> SessionWriter {
        self.session_while(|| true)
    }

    pub(super) fn session_while(
        &self,
        current: impl Fn() -> bool + Send + Sync + 'static,
    ) -> SessionWriter {
        SessionWriter::new(
            self.queue
                .get_or_init(|| Queue::start(self.state_root.clone()))
                .clone(),
            Box::new(current),
        )
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        if let Some(Some(queue)) = self.queue.get() {
            queue.close();
        }
    }
}

pub(super) struct SessionWriter {
    queue: Option<Arc<Queue>>,
    lifetime: Arc<Lifetime>,
}

impl SessionWriter {
    fn new(queue: Option<Arc<Queue>>, current: Box<dyn Fn() -> bool + Send + Sync>) -> Self {
        Self {
            queue,
            lifetime: Arc::new(Lifetime {
                active: AtomicBool::new(true),
                writing: tokio::sync::Mutex::new(()),
                current,
            }),
        }
    }

    /// A stalled disk or a full queue costs records, never media progress.
    pub(super) fn record(&self, sanitized_json: Vec<u8>) -> bool {
        self.offer(sanitized_json, false)
    }

    /// Terminal boundaries can wait for the queue's in-memory lock. No disk
    /// operation holds it and the session no longer has media to deliver.
    pub(super) fn record_boundary(&self, sanitized_json: Vec<u8>) -> bool {
        self.offer(sanitized_json, true)
    }

    fn offer(&self, sanitized_json: Vec<u8>, boundary: bool) -> bool {
        let sanitized = Zeroizing::new(sanitized_json);
        if sanitized.is_empty() || sanitized.len() >= MAX_RECORD_BYTES || sanitized.contains(&b'\n')
        {
            return false;
        }
        let mut bytes = Zeroizing::new(Vec::with_capacity(sanitized.len() + 1));
        bytes.extend_from_slice(&sanitized);
        bytes.push(b'\n');
        self.queue.as_ref().is_some_and(|queue| {
            queue.push(
                Record {
                    bytes,
                    lifetime: self.lifetime.clone(),
                },
                boundary,
            )
        })
    }

    /// Retire the session and discard its queued text without waiting on disk.
    pub(super) fn cancel(&self) {
        self.lifetime.active.store(false, Ordering::Release);
        if let Some(queue) = &self.queue {
            queue.cancel(&self.lifetime);
        }
    }

    /// Wait asynchronously for any append that was already in progress.
    #[cfg(test)]
    pub(super) async fn revoke(&self) {
        self.cancel();
        let _writing = self.lifetime.writing.lock().await;
    }
}

struct Lifetime {
    active: AtomicBool,
    writing: tokio::sync::Mutex<()>,
    current: Box<dyn Fn() -> bool + Send + Sync>,
}

impl Lifetime {
    fn active(&self) -> bool {
        self.active.load(Ordering::Acquire) && (self.current)()
    }
}

struct Record {
    bytes: Zeroizing<Vec<u8>>,
    lifetime: Arc<Lifetime>,
}

#[derive(Default)]
struct Queue {
    state: Mutex<QueueState>,
    ready: Condvar,
}

#[derive(Default)]
struct QueueState {
    records: VecDeque<Record>,
    closed: bool,
}

impl Queue {
    fn start(state_root: PathBuf) -> Option<Arc<Self>> {
        let queue = Arc::new(Self::default());
        let worker_queue = queue.clone();
        match std::thread::Builder::new()
            .name("voice-log".into())
            .spawn(move || write_records(&state_root, &worker_queue))
        {
            Ok(_) => Some(queue),
            Err(_) => {
                eprintln!("voice_log worker_unavailable");
                None
            }
        }
    }

    fn push(&self, record: Record, boundary: bool) -> bool {
        let state = if boundary {
            self.state.lock().ok()
        } else {
            self.state.try_lock().ok()
        };
        let Some(mut state) = state else {
            return false;
        };
        if state.closed || state.records.len() >= QUEUE_LIMIT || !record.lifetime.active() {
            return false;
        }
        state.records.push_back(record);
        self.ready.notify_one();
        true
    }

    fn take(&self) -> Option<Record> {
        let state = self.state.lock().expect("voice log queue");
        let mut state = self
            .ready
            .wait_while(state, |state| state.records.is_empty() && !state.closed)
            .expect("voice log queue");
        state.records.pop_front()
    }

    fn cancel(&self, lifetime: &Arc<Lifetime>) {
        let mut state = self.state.lock().expect("voice log queue");
        state
            .records
            .retain(|record| !Arc::ptr_eq(&record.lifetime, lifetime));
    }

    fn close(&self) {
        self.state.lock().expect("voice log queue").closed = true;
        self.ready.notify_one();
    }
}

fn write_records(state_root: &Path, queue: &Queue) {
    let mut last_error: Option<Instant> = None;
    while let Some(record) = queue.take() {
        let Err(error) = write_record(state_root, record) else {
            continue;
        };
        if last_error.is_none_or(|at| at.elapsed() >= ERROR_INTERVAL) {
            eprintln!("voice_log storage_unavailable: {error}");
            last_error = Some(Instant::now());
        }
    }
}

fn write_record(state_root: &Path, record: Record) -> Result<(), files::Refused> {
    let _writing = record.lifetime.writing.blocking_lock();
    files::append(state_root, &record.bytes, files::FILE_LIMIT, || {
        record.lifetime.active()
    })
}
