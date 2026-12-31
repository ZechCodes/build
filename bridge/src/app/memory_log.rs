//! Periodic aggregate memory diagnostics. A blocked state lock costs a sample
//! of its counters. The process and published counters still get logged.

use std::fmt::{Display, Write as _};
use std::io::Write as _;
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::time::Duration;

use super::{AppMutex, AppState};
use crate::carrier::FrameIntake;
use crate::config::Channel;

const SAMPLE_INTERVAL: Duration = Duration::from_secs(10 * 60);
const ALLOCATOR_SAMPLE_TICKS: u64 = 6;

impl AppState {
    /// The daemon owns the sender. Dropping it wakes the worker so shutdown
    /// need not wait for either the timer or an in-progress sample.
    pub fn spawn_memory_log(
        state: &Arc<AppMutex>,
        intake: &Arc<FrameIntake>,
        channel: Channel,
    ) -> Option<Sender<()>> {
        let (stop, clock) = mpsc::channel();
        let state = Arc::downgrade(state);
        let intake = Arc::downgrade(intake);
        let worker = std::thread::Builder::new()
            .name("bridge-memory".into())
            .spawn(move || {
                let mut tick = 1;
                while let Err(mpsc::RecvTimeoutError::Timeout) = clock.recv_timeout(SAMPLE_INTERVAL)
                {
                    let Some(state) = state.upgrade() else { break };
                    let line = sample_line(
                        &state,
                        intake.upgrade().as_deref(),
                        takes_allocator_sample(channel, tick),
                    );
                    drop(state);
                    let _ = writeln!(std::io::stderr().lock(), "{line}");
                    tick += 1;
                }
            });
        if worker.is_err() {
            let _ = writeln!(
                std::io::stderr().lock(),
                "{} bridge_memory worker_start_failed=1",
                crate::logline::stamp()
            );
            return None;
        }
        Some(stop)
    }

    fn memory_counts(&self) -> [(&'static str, usize); 18] {
        [
            ("projects", self.projects.len()),
            ("workspaces", self.workspaces.iter().len()),
            ("plans", self.plans.len()),
            ("runs", self.runs.len()),
            ("archived_worktrees", self.board.archived_count()),
            ("session_summaries", self.session_summaries.len()),
            ("session_seen_entries", self.session_seen.len()),
            ("captures", self.captures.len()),
            ("router_sessions", self.router_sessions.len()),
            ("streams", self.streams.len()),
            ("uploads", self.uploads.len()),
            (
                "task_completion_authorities",
                self.task_completion_authority.len(),
            ),
            (
                "task_completion_pending",
                self.pending_task_completion_authority.len(),
            ),
            (
                "task_completion_spent_owners",
                self.spent_task_completion_operations.len(),
            ),
            ("source_sync_git_inputs", self.source_sync_git_inputs.len()),
            (
                "workspace_lifecycle_entries",
                self.workspace_lifecycle.len(),
            ),
            ("reclaim_digest_entries", self.idle_digest_sent.len()),
            ("remembered_holdings", self.reminded_holdings.len()),
        ]
    }
}

fn takes_allocator_sample(channel: Channel, tick: u64) -> bool {
    channel == Channel::Dev && (tick == 1 || tick.is_multiple_of(ALLOCATOR_SAMPLE_TICKS))
}

fn sample_line(app: &AppMutex, intake: Option<&FrameIntake>, with_allocator: bool) -> String {
    let mut line = format!("{} bridge_memory", crate::logline::stamp());
    append_process_memory(&mut line);
    append_published_counts(app, &mut line);
    append_app_counts(app, &mut line);

    let settling = app
        .delivery_settlements
        .try_lock()
        .ok()
        .map(|queue| queue.len());
    if let Some(settling) = settling {
        field(&mut line, "delivery_settlements", settling);
    }
    if let Some(intake) = intake {
        counts(
            &mut line,
            intake
                .memory_counts()
                .filter_map(|(key, count)| Some((key, count?))),
        );
    }
    // SAFETY: no arguments or borrowed buffers. This reads SQLite's global
    // allocator counter without an app, connection or writer guard.
    let sqlite_memory = unsafe { rusqlite::ffi::sqlite3_memory_used() };
    field(&mut line, "sqlite_memory_bytes", sqlite_memory);
    if with_allocator {
        append_allocator(&mut line);
    }
    line
}

fn append_published_counts(app: &AppMutex, line: &mut String) {
    let view = app.read_view().load();
    counts(line, view.memory_counts());
    counts(line, view.facts.memory_counts());
    if let Some(projection) = &view.global {
        counts(line, projection.memory_counts());
    }
    counts(line, app.tabs().load().memory_counts());
    if let Some(context) = app.read_context() {
        counts(line, context.memory_counts());
        field(
            line,
            "task_admission_entries",
            context.tasks().admission_keys.len(),
        );
    }
}

fn append_app_counts(app: &AppMutex, line: &mut String) {
    // Take just a bounded set of scalar copies and release the guard before
    // formatting, reading procfs, or sampling the allocator.
    let sample = app.try_lock().ok().map(|state| {
        (
            state.memory_counts(),
            state.board.diff().memory_counts(),
            state.board.attention().memory_counts(),
            state.delivery_queue.memory_counts(),
        )
    });
    field(line, "app_counts_available", u8::from(sample.is_some()));
    if let Some((state, diff, attention, delivery)) = sample {
        counts(line, state);
        counts(line, diff);
        counts(line, attention);
        counts(line, delivery);
    }
}

fn counts(line: &mut String, values: impl IntoIterator<Item = (&'static str, usize)>) {
    for (key, value) in values {
        field(line, key, value);
    }
}

fn field(line: &mut String, key: &str, value: impl Display) {
    let _ = write!(line, " {key}={value}");
}

#[cfg(target_os = "linux")]
fn append_process_memory(line: &mut String) {
    if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
        append_linux_status(line, &status);
    }
}

#[cfg(not(target_os = "linux"))]
fn append_process_memory(_line: &mut String) {}

#[cfg(any(target_os = "linux", test))]
fn append_linux_status(line: &mut String, status: &str) {
    for (prefix, key, bytes) in [
        ("VmRSS:", "rss_bytes", true),
        ("RssAnon:", "anon_rss_bytes", true),
        ("VmSwap:", "swap_bytes", true),
        ("Threads:", "threads", false),
    ] {
        let value = status.lines().find_map(|entry| entry.strip_prefix(prefix));
        if let Some(value) = value.and_then(|value| status_number(value, bytes)) {
            field(line, key, value);
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn status_number(input: &str, bytes: bool) -> Option<u64> {
    let mut words = input.split_whitespace();
    let number: u64 = words.next()?.parse().ok()?;
    if bytes {
        return (words.next() == Some("kB")).then_some(number.checked_mul(1024)?);
    }
    Some(number)
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn append_allocator(line: &mut String) {
    let started = std::time::Instant::now();
    // SAFETY: mallinfo2 takes no arguments and returns a plain C struct
    // by value. At this point no application or service guard is held.
    let info = unsafe { libc::mallinfo2() };
    let elapsed = started.elapsed();
    field(line, "allocator_arena_in_use_bytes", info.uordblks);
    field(line, "allocator_arena_free_bytes", info.fordblks);
    field(line, "allocator_mmap_bytes", info.hblkhd);
    field(line, "allocator_sample_us", elapsed.as_micros());
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn append_allocator(_line: &mut String) {}

#[cfg(test)]
mod tests;
