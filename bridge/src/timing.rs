//! What one frame spent its time on.
//!
//! A frame records its dispatch queue, semaphore and blocking-pool waits, its
//! scope-lock wait, app-mutex wait and hold, and its total duration. The numbers
//! mean something together: a `board.list` that took a
//! second because it queued behind seven others is a different daemon from one
//! that took a second inside the lock.
//!
//! [`FrameClock`] is that place. Intake stamps a frame before admission, the
//! dispatcher counts its queue slot, and the worker starts its [`FrameTimer`]
//! when execution begins. The timer starts a hold each time it acquires the
//! app mutex.
//! When the timer drops, the frame's record is published: one histogram bucket
//! per method, and — for a frame over [`SLOW_FRAME`] — one line saying where the
//! time went.

use std::collections::{HashMap, HashSet};
use std::mem::MaybeUninit;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use time::OffsetDateTime;

use crate::api::clients::ClientRegistry;
use crate::logline::Throttle;

#[cfg(test)]
pub(crate) mod phase_samples;

mod elapsed;
pub(crate) use elapsed::{ClockSample, Elapsed};
mod sync_span;
use sync_span::SpanStart;
pub(crate) use sync_span::{driving_runtime, synchronous};
#[cfg(test)]
mod frame_cpu_tests;
#[cfg(test)]
mod frame_name_tests;

mod app_lock;
mod scoped_mutex;
mod usage;
use crate::app::scopes::Reservation;
pub(crate) use app_lock::LoggedAppLock;
use app_lock::{app_lock_now, report_app_lock_hold, LONG_APP_HOLD};
#[cfg(test)]
pub(crate) use app_lock::{capture_raw_holds_for_test, TestLockClock};
use scoped_mutex::ReservedGuard;
pub use scoped_mutex::{AppGuard, ScopedMutex};
use usage::Hold;

mod publication;
pub(crate) use publication::PublicationPhase;
use publication::PublicationTiming;

/// A frame that takes longer than this, end to end and queue wait included, is
/// worth one line of stderr on its own. Below it the histograms are the record;
/// above it a human is already waiting and wants to know which wait or hold
/// to blame.
pub const SLOW_FRAME: Duration = Duration::from_millis(200);

/// How often the daemon's clock writes a line for one method's slow frames.
pub const SLOW_FRAME_LINES: Duration = Duration::from_secs(10);

/// Unknown wire names share one record; they cannot consume a registered
/// method's slot or introduce paths/content as metric labels.
const OVERFLOW_METHOD: &str = "other";

/// Fixed internal work labels alongside the wire registry. The registry plus
/// this list bounds memory without an arbitrary cap that can hide valid verbs.
const INTERNAL_METHODS: &[&str] = &[
    "close",
    "mcp.control",
    "agent.deliver",
    "agent.activity",
    "agent.activity_surfaces",
    "agent.activity_closed",
    "agent.poll_status",
    "agent.settle_wake",
    "agent.usage_limit_wake",
    "bridge.resume",
    "device.registry_adoption",
    "workspace.reclaim_sweep",
    "tasks.delivery_service",
    "tasks.stall_sweep",
    "update.admission_reopened",
];

fn tracked_method(method: &str) -> &'static str {
    static NAMES: OnceLock<HashSet<&'static str>> = OnceLock::new();
    let names = NAMES.get_or_init(|| {
        crate::api::v1::methods()
            .iter()
            .map(|(name, _)| *name)
            .chain(crate::api::LEGACY_METHODS.iter().copied())
            .chain(crate::api::QA_METHODS.iter().copied())
            .chain(INTERNAL_METHODS.iter().copied())
            .chain(crate::mcp::control_timing::METHODS.iter().copied())
            .collect()
    });
    names.get(method).copied().unwrap_or(OVERFLOW_METHOD)
}

/// The upper edge of each histogram bucket, in microseconds. Fixed and shared
/// by every method, so a method's whole record is one array of counters
/// allocated once, the first time that method is seen.
const BUCKET_CEILINGS_MICROS: [u64; 18] = [
    100,
    250,
    500,
    1_000,
    2_500,
    5_000,
    10_000,
    25_000,
    50_000,
    100_000,
    200_000,
    500_000,
    1_000_000,
    2_000_000,
    5_000_000,
    10_000_000,
    30_000_000,
    u64::MAX,
];

/// Where named timing diagnostics go: stderr in the daemon or a test sink.
pub type SlowFrameSink = Arc<dyn Fn(&str) + Send + Sync>;

/// Which of the two dispatch queues a frame rides.
///
/// Foreground is what a human is looking at right now; background is the tier
/// that keeps the rest of the board warm. Absent from an envelope means
/// foreground: every client and every internal caller that predates the field
/// keeps the queue it always had.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Priority {
    #[default]
    Foreground,
    Background,
}

impl Priority {
    /// The name this queue answers to in `bridge.stats` and on the wire.
    pub fn label(self) -> &'static str {
        match self {
            Priority::Foreground => "foreground",
            Priority::Background => "background",
        }
    }

    /// Its slot in [`FrameClock::queues`].
    fn slot(self) -> usize {
        match self {
            Priority::Foreground => 0,
            Priority::Background => 1,
        }
    }
}

/// One dispatch queue's own numbers: how many frames wait in it now, and how
/// long the frames that came through it took. Kept apart per queue because that
/// is the whole question this tier asks — a slow foreground under a deep
/// background queue is a bridge problem, and the two numbers together are what
/// say so.
struct QueueRecord {
    depth: AtomicUsize,
    timing: Histogram,
}

impl QueueRecord {
    fn new() -> QueueRecord {
        QueueRecord {
            depth: AtomicUsize::new(0),
            timing: Histogram::new(),
        }
    }

    fn stats(&self) -> Value {
        json!({
            "depth": self.depth.load(Ordering::Relaxed),
            "p95_ms": as_millis(self.timing.quantile_micros(0.95)),
        })
    }
}

/// Every frame's timing, since boot.
///
/// Shared as an `Arc` by the relay's dispatcher (which counts the queue) and
/// the frames themselves (which record what they did). Answers `bridge.stats`
/// on its own, holding nothing but its own leaves — a wedged daemon must still
/// be able to say what is wedging it.
#[cfg(test)]
mod requests;
#[cfg(test)]
pub(crate) use requests::RequestObserver;

pub struct FrameClock {
    publication: PublicationTiming,
    activity_lagged_reports: AtomicU64,
    methods: RwLock<HashMap<String, Arc<MethodRecord>>>,
    holder: Mutex<Option<(Arc<MethodRecord>, Instant)>>,
    /// The two queues, indexed by [`Priority::slot`].
    queues: [QueueRecord; 2],
    served: AtomicU64,
    slow: AtomicU64,
    sink: SlowFrameSink,
    /// The daemon's clock writes a method's slow frames one per window,
    /// each saying how many it stands for; a clock a test reads writes all.
    slow_lines: Option<(Throttle, Duration)>,
    /// What each live session declared in its greeting — its own leaf, read
    /// by `bridge.stats` beside the counters.
    clients: ClientRegistry,
    #[cfg(test)]
    phase_samples: Mutex<Option<phase_samples::PhaseSamples>>,
    #[cfg(test)]
    request_observer: RwLock<Option<Arc<RequestObserver>>>,
    #[cfg(test)]
    request_observed: AtomicBool,
}

impl FrameClock {
    /// The daemon's clock: slow frames go to stderr, one line per method per
    /// [`SLOW_FRAME_LINES`] — under load they come by the thousand (#131).
    pub fn new() -> Arc<FrameClock> {
        FrameClock::build(
            Arc::new(|line: &str| crate::logline::say(line)),
            Some(SLOW_FRAME_LINES),
        )
    }

    /// A clock whose timing diagnostics go somewhere a test can read them.
    pub fn reporting_to(sink: SlowFrameSink) -> Arc<FrameClock> {
        FrameClock::build(sink, None)
    }

    /// The same, throttled the way the daemon's is, on a window of the test's.
    #[cfg(test)]
    pub fn throttled_reporting_to(sink: SlowFrameSink, window: Duration) -> Arc<FrameClock> {
        FrameClock::build(sink, Some(window))
    }

    fn build(sink: SlowFrameSink, throttle: Option<Duration>) -> Arc<FrameClock> {
        Arc::new(FrameClock {
            publication: PublicationTiming::new(),
            activity_lagged_reports: AtomicU64::new(0),
            methods: RwLock::new(HashMap::new()),
            holder: Mutex::new(None),
            queues: [QueueRecord::new(), QueueRecord::new()],
            served: AtomicU64::new(0),
            slow: AtomicU64::new(0),
            sink,
            slow_lines: throttle.map(|window| (Throttle::new(window), window)),
            clients: ClientRegistry::new(),
            #[cfg(test)]
            phase_samples: Mutex::new(None),
            #[cfg(test)]
            request_observer: RwLock::new(None),
            #[cfg(test)]
            request_observed: AtomicBool::new(false),
        })
    }

    /// A frame has joined the dispatch queue. It counts against the queue depth
    /// from here until a worker starts it — or until the ticket is dropped,
    /// which is what a read folded into an identical one does.
    pub fn queued(self: &Arc<Self>) -> QueuedFrame {
        self.queued_at(Priority::Foreground)
    }

    /// The same, for a frame whose envelope named a queue.
    pub fn queued_at(self: &Arc<Self>, priority: Priority) -> QueuedFrame {
        self.queued_since(priority, WaitTimer::start())
    }

    /// Count dispatch waiting from here, but time it from intake, including
    /// any earlier wait in the per-wire admitter. A canceled ticket still
    /// only releases depth; it never publishes a completed computation.
    pub(crate) fn queued_since(
        self: &Arc<Self>,
        priority: Priority,
        arrived: WaitTimer,
    ) -> QueuedFrame {
        self.queue(priority).depth.fetch_add(1, Ordering::Relaxed);
        QueuedFrame {
            clock: Arc::clone(self),
            since: arrived.0,
            counted: true,
            priority,
        }
    }

    fn queue(&self, priority: Priority) -> &QueueRecord {
        &self.queues[priority.slot()]
    }

    /// How many frames wait in both queues together.
    fn queue_depth(&self) -> usize {
        self.queues
            .iter()
            .map(|queue| queue.depth.load(Ordering::Relaxed))
            .sum()
    }

    /// A frame that never queued: the relay's session-close frame, and the
    /// direct calls tests make.
    pub fn frame(self: &Arc<Self>, name: &'static str) -> FrameTimer {
        self.queued().start_internal(name)
    }

    /// The live sessions' declared clients. Lives here because this is the
    /// one thing every frame can reach without the app mutex, and the stats
    /// that count them must stay reachable while that mutex is wedged.
    pub fn clients(&self) -> &ClientRegistry {
        &self.clients
    }

    /// Count reports the activity receiver lost to its bounded broadcast buffer.
    pub(crate) fn record_activity_lag(&self, lost: u64) {
        self.activity_lagged_reports
            .fetch_add(lost, Ordering::Relaxed);
    }

    /// The counters `bridge.stats` answers with.
    pub fn stats(&self) -> Value {
        let methods = self.methods.read().unwrap();
        // `serde_json::Map` is a `BTreeMap` here, so the reply reads in method
        // order however the histograms were first inserted.
        let per_method: serde_json::Map<String, Value> = methods
            .iter()
            .map(|(name, record)| (name.clone(), record.stats()))
            .collect();
        let (holder, holder_age) = match self.holder.lock().unwrap().as_ref() {
            Some((record, since)) => (
                json!(record.method),
                json!(as_millis(micros(since.elapsed()))),
            ),
            None => (Value::Null, Value::Null),
        };
        json!({
            "publication": self.publication.stats(),
            "activity_lagged_reports": self.activity_lagged_reports.load(Ordering::Relaxed),
            "frames_served": self.served.load(Ordering::Relaxed),
            "slow_frames": self.slow.load(Ordering::Relaxed),
            "queue_depth": self.queue_depth(),
            "queues": {
                Priority::Foreground.label(): self.queues[Priority::Foreground.slot()].stats(),
                Priority::Background.label(): self.queues[Priority::Background.slot()].stats(),
            },
            "lock_holder": holder,
            "lock_holder_age_ms": holder_age,
            "methods": per_method,
            "clients": self.clients.counts(),
        })
    }

    fn record_of(&self, name: &'static str) -> Arc<MethodRecord> {
        if let Some(record) = self.methods.read().unwrap().get(name) {
            return Arc::clone(record);
        }
        let mut methods = self.methods.write().unwrap();
        Arc::clone(
            methods
                .entry(name.to_string())
                .or_insert_with(|| Arc::new(MethodRecord::new(name))),
        )
    }

    fn hold_began(&self, method: &Arc<MethodRecord>, acquired_at: Instant) {
        *self.holder.lock().unwrap() = Some((Arc::clone(method), acquired_at));
    }

    fn hold_ended(&self) {
        *self.holder.lock().unwrap() = None;
    }

    fn publish(&self, frame: &FrameTimer) {
        let spent = frame.spent();
        frame.method.record(&spent);
        self.queue(frame.priority).timing.record(spent.total);
        self.served.fetch_add(1, Ordering::Relaxed);
        if spent.total >= SLOW_FRAME {
            self.slow.fetch_add(1, Ordering::Relaxed);
            self.say_slow(frame.method.method, &spent);
        }
    }

    /// One slow frame's line, unless its method has had one this window.
    fn say_slow(&self, method: &str, spent: &Spent) {
        let suffix = match &self.slow_lines {
            None => String::new(),
            Some((throttle, window)) => match throttle.admit(method) {
                Some(suppressed) => crate::logline::suppressed_suffix(suppressed, *window),
                None => return,
            },
        };
        (self.sink)(&format!(
            "{}{suffix}",
            slow_frame_line(method, spent, self.queue_depth())
        ));
    }
}

/// The waits, hold and total duration one frame spent.
struct Spent {
    queued: Duration,
    lock_wait: Duration,
    scope_wait: Option<Duration>,
    permit_wait: Option<Duration>,
    pool_wait: Option<Duration>,
    spawn_wait: Option<Duration>,
    held: Duration,
    /// Wall time since a worker took the frame, and that thread's CPU over
    /// it when both samples paired inside one synchronous span.
    handler: Duration,
    handler_cpu: Option<Duration>,
    total: Duration,
}

/// The one line a slow frame writes.
fn slow_frame_line(method: &str, spent: &Spent, queue_depth: usize) -> String {
    let spawn_wait = spent.spawn_wait.map_or_else(String::new, |waited| {
        format!(" spawn_wait_ms={:.1}", waited.as_secs_f64() * 1000.0)
    });
    format!(
        "slow frame {method} total={} queued={} lock_wait={} held={} handler={} handler_cpu_ms={}{}{}{}{spawn_wait} waiting={queue_depth}",
        millis(spent.total),
        millis(spent.queued),
        millis(spent.lock_wait),
        millis(spent.held),
        millis(spent.handler),
        spent.handler_cpu.map_or_else(
            || "unavailable".to_owned(),
            |cpu| format!("{:.3}", cpu.as_secs_f64() * 1000.0)
        ),
        optional_wait("permit_wait", spent.permit_wait),
        optional_wait("pool_wait", spent.pool_wait),
        optional_wait("scope_wait", spent.scope_wait),
    )
}

fn optional_wait(label: &str, duration: Option<Duration>) -> String {
    duration.map_or_else(String::new, |waited| format!(" {label}={}", millis(waited)))
}

fn millis(duration: Duration) -> String {
    format!("{:.1}ms", duration.as_secs_f64() * 1000.0)
}

/// A frame's place in the dispatch queue: what it costs the depth count, and
/// when it started waiting.
pub struct QueuedFrame {
    clock: Arc<FrameClock>,
    since: Instant,
    counted: bool,
    priority: Priority,
}

impl QueuedFrame {
    /// Fold another caller into this one computation. Its intake may precede
    /// ours even if its carrier reached dispatch later. Dropping its ticket
    /// releases its depth count; this ticket keeps its priority until promoted.
    pub(crate) fn fold_in(&mut self, other: QueuedFrame) {
        self.since = self.since.min(other.since);
    }

    /// A worker took the frame. The queue wait ends here and the frame's own
    /// record begins.
    /// A frame named by the bridge itself. Its name is a code constant, so
    /// it keeps that name in stats and slow lines; the set stays bounded.
    pub(crate) fn start_internal(self, name: &'static str) -> FrameTimer {
        self.begin(name)
    }

    /// A frame for a client's method. An unregistered name is the client's
    /// input, so it is counted under the one overflow record.
    pub fn start(self, method: &str) -> FrameTimer {
        self.begin(tracked_method(method))
    }

    fn begin(mut self, name: &'static str) -> FrameTimer {
        self.counted = false;
        self.clock
            .queue(self.priority)
            .depth
            .fetch_sub(1, Ordering::Relaxed);
        FrameTimer {
            method: self.clock.record_of(name),
            clock: Arc::clone(&self.clock),
            priority: self.priority,
            queued: self.since.elapsed(),
            started: Instant::now(),
            lock_wait_micros: AtomicU64::new(0),
            scope_wait_micros: AtomicU64::new(0),
            scope_wait_recorded: AtomicBool::new(false),
            permit_wait_micros: AtomicU64::new(0),
            permit_wait_recorded: AtomicBool::new(false),
            pool_wait_micros: AtomicU64::new(0),
            pool_wait_recorded: AtomicBool::new(false),
            spawn_wait_micros: AtomicU64::new(0),
            spawn_wait_recorded: AtomicBool::new(false),
            held_micros: AtomicU64::new(0),
            cpu_start: SpanStart::here(),
            #[cfg(test)]
            sample_tool: Mutex::new(None),
            #[cfg(test)]
            phase_capture: phase_samples::start_frame(&self.clock),
            #[cfg(test)]
            request: None,
        }
    }
}

impl QueuedFrame {
    /// Move this waiting frame to the foreground queue: what a background read
    /// does when a foreground caller folds into it, so the depth counts it where
    /// it will actually be taken from.
    pub fn promote(&mut self) {
        if self.priority == Priority::Foreground {
            return;
        }
        self.clock
            .queue(Priority::Background)
            .depth
            .fetch_sub(1, Ordering::Relaxed);
        self.clock
            .queue(Priority::Foreground)
            .depth
            .fetch_add(1, Ordering::Relaxed);
        self.priority = Priority::Foreground;
    }
}

impl Drop for QueuedFrame {
    fn drop(&mut self) {
        if self.counted {
            self.clock
                .queue(self.priority)
                .depth
                .fetch_sub(1, Ordering::Relaxed);
        }
    }
}

/// One frame's record, published when it drops.
///
/// Lock wait and hold totals accumulate across the frame's acquisitions.
pub struct FrameTimer {
    clock: Arc<FrameClock>,
    method: Arc<MethodRecord>,
    priority: Priority,
    queued: Duration,
    started: Instant,
    lock_wait_micros: AtomicU64,
    scope_wait_micros: AtomicU64,
    scope_wait_recorded: AtomicBool,
    permit_wait_micros: AtomicU64,
    permit_wait_recorded: AtomicBool,
    pool_wait_micros: AtomicU64,
    pool_wait_recorded: AtomicBool,
    spawn_wait_micros: AtomicU64,
    spawn_wait_recorded: AtomicBool,
    held_micros: AtomicU64,
    cpu_start: Option<SpanStart>,
    #[cfg(test)]
    sample_tool: Mutex<Option<String>>,
    #[cfg(test)]
    phase_capture: Option<phase_samples::PhaseSamples>,
    #[cfg(test)]
    request: Option<crate::transport::Frame>,
}

/// A wait whose endpoint may run on a different thread from its frame.
/// Stop it at admission, before doing the work, then record that duration on
/// the frame. Moving this marker into a blocking closure needs no allocation.
pub(crate) struct WaitTimer(Instant);

impl WaitTimer {
    pub(crate) fn start() -> Self {
        Self(Instant::now())
    }

    pub(crate) fn elapsed(self) -> Duration {
        self.0.elapsed()
    }
}

impl FrameTimer {
    /// Add time spent acquiring a scope lock.
    pub(crate) fn record_scope_wait(&self, waited: Duration) {
        self.scope_wait_micros
            .fetch_add(micros(waited), Ordering::Relaxed);
        self.scope_wait_recorded.store(true, Ordering::Relaxed);
    }

    /// Add a semaphore acquisition, including reacquisition after deferred work.
    pub(crate) fn record_permit_wait(&self, waited: Duration) {
        self.permit_wait_micros
            .fetch_add(micros(waited), Ordering::Relaxed);
        self.permit_wait_recorded.store(true, Ordering::Relaxed);
    }

    /// Add only the time before a blocking-pool closure began running.
    pub(crate) fn record_pool_wait(&self, waited: Duration) {
        self.pool_wait_micros
            .fetch_add(micros(waited), Ordering::Relaxed);
        self.pool_wait_recorded.store(true, Ordering::Relaxed);
    }

    /// Take the app mutex, timing the wait and the hold.
    ///
    /// The returned guard derefs to the state. While it lives, `bridge.stats`
    /// names this frame's method as the lock holder.
    pub fn lock<'a, T>(&'a self, state: &'a ScopedMutex<T>) -> LockedFor<'a, T> {
        #[cfg(test)]
        self.mark_request("app_wait_start");
        let grant = state.scopes().legacy(self.family());
        self.lock_reserved(state, grant)
    }

    pub(crate) fn family(&self) -> &'static str {
        self.method.method
    }

    pub(crate) fn lock_reserved<'a, T>(
        &'a self,
        state: &'a ScopedMutex<T>,
        mut grant: Reservation,
    ) -> LockedFor<'a, T> {
        if let Some(waited) = grant.take_frame_wait() {
            self.record_scope_wait(waited);
        }
        let asked_at = app_lock_now();
        let mut guard = state.lock_reserved(grant).unwrap();
        let acquired_at = guard.begin_hold();
        let waited = acquired_at.wall.duration_since(asked_at);
        self.lock_wait_micros
            .fetch_add(micros(waited), Ordering::Relaxed);
        self.method.lock_acquisition_wait.record(waited);
        self.clock.hold_began(&self.method, acquired_at.wall);
        #[cfg(test)]
        self.mark_request("app_wait_end");
        #[cfg(test)]
        self.mark_request("app_hold_start");
        LockedFor {
            state,
            guard: Some(guard),
            timer: self,
            acquired_at,
            #[cfg(test)]
            phase_sample: phase_samples::LockSample::begin(self),
        }
    }

    /// The clock this frame is timed by — where `bridge.stats` reads its
    /// counters from, so the verb that says what is wedging the daemon never
    /// touches the state the wedge is holding.
    pub fn clock(&self) -> &Arc<FrameClock> {
        &self.clock
    }

    /// The queue this frame came off, which is also the queue its duration is
    /// recorded against.
    pub fn priority(&self) -> Priority {
        self.priority
    }

    /// The status probe spans several holds. Detached SQL time is neither
    /// contention nor time spent inside the app mutex.
    #[cfg(test)]
    pub(crate) fn status_guard_totals(&self) -> (Duration, Duration) {
        let spent = self.spent();
        (
            spent.lock_wait + spent.scope_wait.unwrap_or_default(),
            spent.held,
        )
    }

    fn spent(&self) -> Spent {
        let handler = self.started.elapsed();
        Spent {
            queued: self.queued,
            lock_wait: Duration::from_micros(self.lock_wait_micros.load(Ordering::Relaxed)),
            scope_wait: self
                .scope_wait_recorded
                .load(Ordering::Relaxed)
                .then(|| Duration::from_micros(self.scope_wait_micros.load(Ordering::Relaxed))),
            permit_wait: self
                .permit_wait_recorded
                .load(Ordering::Relaxed)
                .then(|| Duration::from_micros(self.permit_wait_micros.load(Ordering::Relaxed))),
            pool_wait: self
                .pool_wait_recorded
                .load(Ordering::Relaxed)
                .then(|| Duration::from_micros(self.pool_wait_micros.load(Ordering::Relaxed))),
            spawn_wait: self
                .spawn_wait_recorded
                .load(Ordering::Relaxed)
                .then(|| Duration::from_micros(self.spawn_wait_micros.load(Ordering::Relaxed))),
            held: Duration::from_micros(self.held_micros.load(Ordering::Relaxed)),
            handler_cpu: SpanStart::cpu_since(self.cpu_start),
            handler,
            total: self.queued + handler,
        }
    }
}

impl Drop for FrameTimer {
    fn drop(&mut self) {
        #[cfg(test)]
        phase_samples::record_frame(self);
        self.clock.publish(self);
    }
}

/// The app mutex, held by a frame that is being timed.
///
/// The guard sits in an `Option` so [`Drop`] can release it in the right order:
/// clear the holder slot while the mutex is still held (or the next frame's
/// claim would be wiped by this one's release), capture the hold duration,
/// drop the guard, and only then write the cached hold time down.
pub struct LockedFor<'a, T> {
    state: &'a ScopedMutex<T>,
    guard: Option<ReservedGuard<'a, T>>,
    timer: &'a FrameTimer,
    acquired_at: ClockSample,
    #[cfg(test)]
    phase_sample: Option<phase_samples::LockSample>,
}

impl<'a, T> LockedFor<'a, T> {
    pub(crate) fn reservation(&self) -> &Reservation {
        self.guard.as_ref().expect("live app guard").reservation()
    }

    /// Release the mutex, wait for `condvar` until `ready` holds or `timeout`
    /// expires, and take it again.
    ///
    /// Close the hold before sleeping. A wake can be spurious or arrive
    /// after timeout. Recheck under a fresh reservation in either case.
    pub(crate) fn wait_until(
        mut self,
        condvar: &Condvar,
        timeout: Duration,
        log: &mut SpawnWaitLog<'_>,
        mut ready: impl FnMut(&mut T) -> bool,
    ) -> LockedFor<'a, T> {
        let started = Instant::now();
        let mut expired = false;
        while !ready(&mut self) && !expired {
            let (guard, timed_out) = self.wait_once(
                condvar,
                timeout.saturating_sub(started.elapsed()),
                log,
                OffsetDateTime::now_utc,
            );
            self = guard;
            expired = timed_out || started.elapsed() >= timeout;
        }
        self
    }

    fn wait_once(
        mut self,
        condvar: &Condvar,
        timeout: Duration,
        log: &mut SpawnWaitLog<'_>,
        stamp_release: impl FnOnce() -> OffsetDateTime,
    ) -> (Self, bool) {
        #[cfg(test)]
        self.phase_sample.take();
        let guard = self.guard.take().expect("held until drop");
        self.timer.clock.hold_ended();
        // The predicate remains protected until the condvar handoff. Close
        // and timestamp this hold before starting the separate spawn wait.
        let (held, guard) = guard.finish_hold(self.acquired_at, std::convert::identity);
        if held.elapsed.wall > LONG_APP_HOLD {
            log.record(stamp_release(), held);
        }
        self.record_hold(held.elapsed.wall);
        // Sample after closing the old hold, including any release timestamp.
        let wait_start = app_lock_now();
        let (wake, result) = condvar
            .wait_timeout(guard.release_for_wait(), timeout)
            .expect("the app mutex is never poisoned by a waiter");
        // Condvar implicitly reacquires the raw mutex. It is release-only:
        // a queued writer may already have Device and be waiting for it.
        drop(wake);
        let waited = app_lock_now().duration_since(wait_start);
        self.timer
            .spawn_wait_micros
            .fetch_add(micros(waited), Ordering::Relaxed);
        self.timer
            .spawn_wait_recorded
            .store(true, Ordering::Relaxed);
        let mut grant = self.state.scopes().legacy(self.timer.family());
        self.timer
            .record_scope_wait(grant.take_frame_wait().expect("fresh wake admission"));
        let mut guard = self.state.lock_reserved(grant).unwrap();
        self.acquired_at = guard.begin_hold();
        self.timer
            .clock
            .hold_began(&self.timer.method, self.acquired_at.wall);
        self.guard = Some(guard);
        #[cfg(test)]
        {
            self.phase_sample = phase_samples::LockSample::begin(self.timer);
        }
        (self, result.timed_out())
    }

    fn record_hold(&self, held: Duration) {
        self.timer
            .held_micros
            .fetch_add(micros(held), Ordering::Relaxed);
        self.timer.method.lock_hold.record(held);
    }
}

impl<T> std::ops::Deref for LockedFor<'_, T> {
    type Target = T;

    fn deref(&self) -> &T {
        self.guard.as_ref().expect("held until drop")
    }
}

impl<T> std::ops::DerefMut for LockedFor<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        self.guard.as_mut().expect("held until drop")
    }
}

impl<'a, T> LockedFor<'a, T> {
    fn end_hold<R>(&mut self, unlock: impl FnOnce(ReservedGuard<'a, T>) -> R) -> Option<R> {
        #[cfg(test)]
        self.phase_sample.take();
        let guard = self.guard.take()?;
        self.timer.clock.hold_ended();
        let (held, result) = guard.finish_hold(self.acquired_at, unlock);
        #[cfg(test)]
        self.timer.mark_request("app_hold_end");
        self.record_hold(held.elapsed.wall);
        report_app_lock_hold(
            &self.timer.method.method,
            held,
            None,
            self.timer.clock.sink.as_ref(),
        );
        Some(result)
    }
}

/// A narrowed writer can give back the app mutex, keep its keys through
/// the save, then move the same grant to the worker publishing the result.
impl<T> From<LockedFor<'_, T>> for Reservation {
    fn from(mut locked: LockedFor<'_, T>) -> Self {
        locked
            .end_hold(ReservedGuard::into_reservation)
            .expect("live app guard")
    }
}

impl<T> Drop for LockedFor<'_, T> {
    fn drop(&mut self) {
        self.end_hold(drop);
    }
}

/// Deferred release samples for one contended spawn claim. The caller owns
/// the buffer on its slow-path stack and drops it after unlocking AppState.
pub(crate) struct SpawnWaitLog<'a> {
    timer: &'a FrameTimer,
    releases: &'a mut [MaybeUninit<(OffsetDateTime, Hold)>],
    count: usize,
}

impl<'a> SpawnWaitLog<'a> {
    /// Each logged hold consumed over 100 ms of the claim deadline.
    pub(crate) const fn slots_for(timeout: Duration) -> usize {
        1 + (timeout.as_millis() / LONG_APP_HOLD.as_millis()) as usize
    }

    pub(crate) fn new<const N: usize>(
        timer: &'a FrameTimer,
        scratch: &'a mut MaybeUninit<[(OffsetDateTime, Hold); N]>,
    ) -> Self {
        // SAFETY: The array and the N MaybeUninit slots have the same layout.
        // The exclusive borrow keeps the scratch storage alive and unaliased.
        let releases = unsafe { std::slice::from_raw_parts_mut(scratch.as_mut_ptr().cast(), N) };
        Self {
            timer,
            releases,
            count: 0,
        }
    }

    fn record(&mut self, released_at: OffsetDateTime, held: Hold) {
        if let Some(slot) = self.releases.get_mut(self.count) {
            slot.write((released_at, held));
            self.count += 1;
        }
    }
}

impl Drop for SpawnWaitLog<'_> {
    fn drop(&mut self) {
        let sink = &self.timer.clock.sink;
        for slot in &self.releases[..self.count] {
            // SAFETY: record advances count only after writing the slot.
            let (released_at, held) = unsafe { *slot.assume_init_ref() };
            report_app_lock_hold(
                &self.timer.method.method,
                held,
                Some(released_at),
                sink.as_ref(),
            );
        }
    }
}

fn micros(duration: Duration) -> u64 {
    duration.as_micros().min(u128::from(u64::MAX)) as u64
}

/// Durations since boot: how many, the longest, and a fixed histogram of the
/// rest.
struct Histogram {
    served: AtomicU64,
    sum_micros: AtomicU64,
    max_micros: AtomicU64,
    buckets: [AtomicU64; BUCKET_CEILINGS_MICROS.len()],
}

impl Histogram {
    fn new() -> Histogram {
        Histogram {
            served: AtomicU64::new(0),
            sum_micros: AtomicU64::new(0),
            max_micros: AtomicU64::new(0),
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
        }
    }

    fn record(&self, spent: Duration) {
        let spent = micros(spent);
        self.served.fetch_add(1, Ordering::Relaxed);
        self.sum_micros.fetch_add(spent, Ordering::Relaxed);
        self.max_micros.fetch_max(spent, Ordering::Relaxed);
        let bucket = BUCKET_CEILINGS_MICROS
            .iter()
            .position(|ceiling| spent <= *ceiling)
            .unwrap_or(BUCKET_CEILINGS_MICROS.len() - 1);
        self.buckets[bucket].fetch_add(1, Ordering::Relaxed);
    }

    /// The bucket ceiling the given share of durations falls at or below,
    /// capped by the longest actually seen — the buckets are coarse, and a
    /// percentile above the maximum would be a number nothing ever took.
    fn quantile_micros(&self, share: f64) -> u64 {
        let served = self.served.load(Ordering::Relaxed);
        if served == 0 {
            return 0;
        }
        let max = self.max_micros();
        let target = ((served as f64) * share).ceil().max(1.0) as u64;
        let mut seen = 0;
        for (bucket, ceiling) in self.buckets.iter().zip(BUCKET_CEILINGS_MICROS) {
            seen += bucket.load(Ordering::Relaxed);
            if seen >= target {
                return ceiling.min(max);
            }
        }
        max
    }

    fn max_micros(&self) -> u64 {
        self.max_micros.load(Ordering::Relaxed)
    }

    /// One sample per completed computation, including zero for frames that
    /// never acquire the app lock. Percentiles are fixed-bucket estimates.
    fn stats(&self) -> Value {
        json!({
            "count": self.served.load(Ordering::Relaxed),
            "sum_ms": as_millis(self.sum_micros.load(Ordering::Relaxed)),
            "p50_ms": as_millis(self.quantile_micros(0.50)),
            "p95_ms": as_millis(self.quantile_micros(0.95)),
            "max_ms": as_millis(self.max_micros()),
        })
    }
}

/// One method's frames since boot: how long each took end to end, and how
/// long each held the app mutex — the number that says whom it kept waiting.
struct MethodRecord {
    method: &'static str,
    total: Histogram,
    queued: Histogram,
    lock_wait: Histogram,
    scope_wait: Histogram,
    held: Histogram,
    lock_acquisition_wait: Histogram,
    lock_hold: Histogram,
}

impl MethodRecord {
    fn new(method: &'static str) -> MethodRecord {
        MethodRecord {
            method,
            total: Histogram::new(),
            queued: Histogram::new(),
            lock_wait: Histogram::new(),
            scope_wait: Histogram::new(),
            held: Histogram::new(),
            lock_acquisition_wait: Histogram::new(),
            lock_hold: Histogram::new(),
        }
    }

    fn record(&self, spent: &Spent) {
        self.total.record(spent.total);
        self.queued.record(spent.queued);
        self.lock_wait.record(spent.lock_wait);
        self.scope_wait.record(spent.scope_wait.unwrap_or_default());
        self.held.record(spent.held);
    }

    fn stats(&self) -> Value {
        json!({
            "served": self.total.served.load(Ordering::Relaxed),
            "p50_ms": as_millis(self.total.quantile_micros(0.50)),
            "p95_ms": as_millis(self.total.quantile_micros(0.95)),
            "max_ms": as_millis(self.total.max_micros()),
            "held_p99_ms": as_millis(self.held.quantile_micros(0.99)),
            "held_max_ms": as_millis(self.held.max_micros()),
            "queued": self.queued.stats(),
            "lock_wait": self.lock_wait.stats(),
            "scope_wait": self.scope_wait.stats(),
            "held": self.held.stats(),
            "lock_acquisition_wait": self.lock_acquisition_wait.stats(),
            "lock_hold": self.lock_hold.stats(),
        })
    }
}

fn as_millis(micros: u64) -> f64 {
    (micros as f64) / 1000.0
}

/// A clock plus the slow-frame lines it has written, for the tests of every
/// module that watches what the clock reports.
#[cfg(test)]
pub(crate) fn recording_clock() -> (Arc<FrameClock>, Arc<Mutex<Vec<String>>>) {
    let lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&lines);
    let clock = FrameClock::reporting_to(Arc::new(move |line: &str| {
        sink.lock().unwrap().push(line.to_string());
    }));
    (clock, lines)
}

#[cfg(test)]
#[path = "timing/aggregate_tests.rs"]
mod aggregate_tests;

#[cfg(test)]
pub(crate) use tests::count_allocations;

#[cfg(test)]
mod tests {
    use super::app_lock::TestLockClock;
    use super::*;

    // Count allocations only for the acquisition on the regression test's
    // thread. The test binary otherwise uses the normal system allocator.
    thread_local! {
        static ALLOCATIONS: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    }

    struct CountingAllocator;

    #[global_allocator]
    static TEST_ALLOCATOR: CountingAllocator = CountingAllocator;

    unsafe impl std::alloc::GlobalAlloc for CountingAllocator {
        unsafe fn alloc(&self, layout: std::alloc::Layout) -> *mut u8 {
            let _ = ALLOCATIONS.try_with(|counter| {
                if let Some(count) = counter.get() {
                    counter.set(Some(count + 1));
                }
            });
            // SAFETY: The allocator forwards the caller's layout unchanged.
            unsafe { std::alloc::System.alloc(layout) }
        }

        unsafe fn dealloc(&self, pointer: *mut u8, layout: std::alloc::Layout) {
            // SAFETY: The pointer was allocated by System with this layout.
            unsafe { std::alloc::System.dealloc(pointer, layout) }
        }
    }

    pub(crate) fn count_allocations<T>(run: impl FnOnce() -> T) -> (T, usize) {
        let _time = TestLockClock::start();
        ALLOCATIONS.with(|counter| counter.set(Some(0)));
        let result = std::hint::black_box(run());
        let count = ALLOCATIONS.with(|counter| counter.replace(None).unwrap());
        (result, count)
    }

    #[test]
    fn a_frame_is_counted_under_its_own_method() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(0u32));
        {
            let timer = clock.frame("board.list");
            *timer.lock(&state) += 1;
        }
        let stats = clock.stats();
        assert_eq!(stats["frames_served"], 1);
        assert_eq!(stats["methods"]["board.list"]["served"], 1);
        assert_eq!(stats["queue_depth"], 0);
    }

    #[test]
    fn a_slow_frame_logs_its_waits_hold_and_total() {
        let (clock, lines) = recording_clock();
        let state = Arc::new(ScopedMutex::new(0u32));

        let queued = clock.queued();
        std::thread::sleep(Duration::from_millis(10));
        let held_by_another = Arc::clone(&state);
        let holder = std::thread::spawn(move || {
            let guard = held_by_another.lock().unwrap();
            std::thread::sleep(Duration::from_millis(220));
            drop(guard);
        });
        std::thread::sleep(Duration::from_millis(20));
        {
            let timer = queued.start("workspace.create");
            *timer.lock(&state) += 1;
        }
        holder.join().unwrap();

        let lines = lines.lock().unwrap();
        assert_eq!(lines.len(), 1, "one line per slow frame: {lines:?}");
        let line = &lines[0];
        assert!(line.starts_with("slow frame workspace.create "), "{line}");
        for label in ["total=", "queued=", "lock_wait=", "held=", "waiting="] {
            assert!(line.contains(label), "{label} missing from {line}");
        }
        assert_eq!(clock.stats()["slow_frames"], 1);
    }

    #[test]
    fn unmeasured_queue_waits_are_absent_from_slow_frame_lines() {
        let (clock, _) = recording_clock();
        let timer = clock.frame("board.list");
        let line = slow_frame_line("board.list", &timer.spent(), 0);
        assert!(!line.contains("permit_wait="), "{line}");
        assert!(!line.contains("pool_wait="), "{line}");
        assert!(!line.contains("spawn_wait_ms="), "{line}");
    }

    #[test]
    fn measured_zero_queue_waits_remain_in_slow_frame_lines() {
        let (clock, _) = recording_clock();
        let timer = clock.frame("mcp.control");
        timer.record_permit_wait(Duration::ZERO);
        timer.record_pool_wait(Duration::ZERO);
        let line = slow_frame_line("mcp.control", &timer.spent(), 0);
        assert!(line.contains("permit_wait=0.0ms"), "{line}");
        assert!(line.contains("pool_wait=0.0ms"), "{line}");
    }

    #[test]
    fn queue_wait_fields_are_reported_independently_and_accumulated() {
        let (clock, _) = recording_clock();
        let timer = clock.frame("mcp.control");
        timer.record_permit_wait(Duration::from_millis(2));
        timer.record_permit_wait(Duration::from_millis(3));
        let line = slow_frame_line("mcp.control", &timer.spent(), 0);
        assert!(line.contains("permit_wait=5.0ms"), "{line}");
        assert!(!line.contains("pool_wait="), "{line}");
    }

    /// Under load the slow frames of one verb come by the thousand (#131).
    /// The daemon's clock writes the first of each method and then one per
    /// window, saying how many it stands for; another method still gets its
    /// own line, and every slow frame is still counted.
    #[test]
    fn slow_frame_lines_are_throttled_per_method() {
        let lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&lines);
        let clock = FrameClock::throttled_reporting_to(
            Arc::new(move |line: &str| sink.lock().unwrap().push(line.to_string())),
            Duration::from_secs(1),
        );
        let burst: Vec<FrameTimer> = (0..50).map(|_| clock.frame("tasks.list")).collect();
        let other = clock.frame("board.list");
        std::thread::sleep(SLOW_FRAME + Duration::from_millis(10));
        let first_said = Instant::now();
        drop(burst);
        drop(other);

        let said = lines.lock().unwrap().clone();
        assert_eq!(said.len(), 2, "one line per method: {said:?}");
        assert!(said[0].starts_with("slow frame tasks.list "), "{said:?}");
        assert!(said[1].starts_with("slow frame board.list "), "{said:?}");
        assert_eq!(clock.stats()["slow_frames"], 51, "every slow frame counted");

        let late = clock.frame("tasks.list");
        std::thread::sleep(
            (Duration::from_secs(1) + Duration::from_millis(20))
                .saturating_sub(first_said.elapsed())
                .max(SLOW_FRAME),
        );
        drop(late);
        let said = lines.lock().unwrap().clone();
        assert_eq!(said.len(), 3, "{said:?}");
        assert!(
            said[2].starts_with("slow frame tasks.list ")
                && said[2].ends_with(" (+49 alike in the last 1s)"),
            "the window's next line says what it stands for: {said:?}"
        );
    }

    #[test]
    fn a_quick_frame_logs_nothing() {
        let (clock, lines) = recording_clock();
        let state = Arc::new(ScopedMutex::new(0u32));
        {
            let timer = clock.frame("board.list");
            *timer.lock(&state) += 1;
        }
        assert!(lines.lock().unwrap().is_empty());
        assert_eq!(clock.stats()["slow_frames"], 0);
    }

    /// The yardstick for a verb that keeps everybody else waiting is how long
    /// it HELD the app mutex, not how long it took: a frame that queued or
    /// waited for the lock slowed nobody. So each verb's hold has a histogram
    /// of its own beside its total.
    #[test]
    fn stats_report_each_methods_hold_apart_from_its_total() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(0u32));
        for _ in 0..3 {
            let timer = clock.frame("tasks.list");
            {
                let _held = timer.lock(&state);
                std::thread::sleep(Duration::from_millis(3));
            }
            std::thread::sleep(Duration::from_millis(30));
        }

        let stats = clock.stats();
        let method = &stats["methods"]["tasks.list"];
        let held_p99 = method["held_p99_ms"].as_f64().expect("a held p99");
        let held_max = method["held_max_ms"].as_f64().expect("a held max");
        assert!((3.0..25.0).contains(&held_max), "{method}");
        assert!(held_p99 <= held_max && held_p99 >= 3.0, "{method}");
        assert!(
            method["p95_ms"].as_f64().unwrap() >= 30.0,
            "the total still counts the time spent outside the lock: {method}"
        );
    }

    #[test]
    fn stats_name_the_method_holding_the_state_lock() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(0u32));
        let timer = clock.frame("thread.post");
        let held = timer.lock(&state);
        assert_eq!(clock.stats()["lock_holder"], "thread.post");
        drop(held);
        assert_eq!(clock.stats()["lock_holder"], Value::Null);
    }

    #[test]
    fn a_queued_frame_counts_against_the_depth_until_it_starts() {
        let (clock, _) = recording_clock();
        let first = clock.queued();
        let second = clock.queued();
        assert_eq!(clock.stats()["queue_depth"], 2);
        let timer = first.start("board.list");
        assert_eq!(clock.stats()["queue_depth"], 1);
        drop(second);
        assert_eq!(clock.stats()["queue_depth"], 0);
        drop(timer);
    }

    fn observed_lock_timer(clock: &Arc<FrameClock>) -> FrameTimer {
        let mut timer = clock.frame("agent.deliver");
        timer.bind_request(&crate::transport::Frame {
            session_id: "timing-session".into(),
            message_id: "timing-request".into(),
            frame_type: "data".into(),
            sender: "client".into(),
            created_at: String::new(),
            payload: json!({"method": "agent.deliver"}),
        });
        timer
    }

    #[test]
    fn acquisition_boundary_precedes_the_acquired_observer() {
        let (clock, _) = recording_clock();
        let observed = Arc::new(Mutex::new(None));
        let callback = Arc::clone(&observed);
        clock.observe_requests(Arc::new(move |_, phase, at| {
            if phase == "app_wait_end" {
                *callback.lock().unwrap() = Some(at);
            }
        }));
        let state = Arc::new(ScopedMutex::new(()));
        let timer = observed_lock_timer(&clock);
        let held = timer.lock(&state);
        let observed = observed.lock().unwrap().expect("the acquired observer ran");
        assert!(
            held.acquired_at.wall <= observed,
            "the hold starts at native acquisition, before any acquired observer"
        );
    }

    #[test]
    fn released_observer_time_is_excluded_from_both_hold_counters() {
        let (clock, _) = recording_clock();
        let released_at = Arc::new(Mutex::new(None));
        let callback = Arc::clone(&released_at);
        clock.observe_requests(Arc::new(move |_, phase, at| {
            if phase == "app_hold_end" {
                *callback.lock().unwrap() = Some(at);
                // This is deliberately after unlock. Compare causal boundaries,
                // not a scheduling-sensitive absolute duration ceiling.
                std::thread::sleep(Duration::from_millis(1));
            }
        }));
        let state = Arc::new(ScopedMutex::new(()));
        let timer = observed_lock_timer(&clock);
        let held = timer.lock(&state);
        let acquired_at = held.acquired_at.wall;
        drop(held);
        let observer_at = released_at
            .lock()
            .unwrap()
            .expect("the released observer ran");
        assert!(
            timer.spent().held <= observer_at.duration_since(acquired_at),
            "a hold must stop before the post-unlock observer starts"
        );
        drop(timer);
        let stats = clock.stats();
        let method = &stats["methods"]["agent.deliver"];
        assert_eq!(method["held"]["sum_ms"], method["lock_hold"]["sum_ms"]);
    }

    #[test]
    fn app_lock_errors_stay_below_the_large_error_threshold() {
        // A poisoned mutex returns the entire guard. Job-only fields must
        // not enlarge ordinary lock and try_lock results.
        type Guard = AppGuard<'static, ()>;
        let lock = std::mem::size_of::<std::sync::PoisonError<Guard>>();
        let attempt = std::mem::size_of::<std::sync::TryLockError<Guard>>();
        assert!(
            lock < 128 && attempt < 128,
            "lock={lock}, try_lock={attempt}"
        );
    }

    #[test]
    fn app_lock_release_includes_a_delay_during_the_last_cpu_read() {
        let state = ScopedMutex::new(());
        let time = TestLockClock::start();
        let guard = LoggedAppLock::with_sink(&state, "probe", |_| {});
        time.advance_ms(100);
        elapsed::DELAY_CPU_READ.set(Some(Arc::clone(&time)));
        assert_eq!(guard.release().wall, Duration::from_millis(125));

        let (clock, lines) = recording_clock();
        let timer = clock.frame("agent.deliver");
        let guard = timer.lock(&state);
        time.advance_ms(100);
        elapsed::DELAY_CPU_READ.set(Some(Arc::clone(&time)));
        drop(guard);
        assert_eq!(timer.spent().held, Duration::from_millis(125));

        let guard = timer.lock(&state);
        time.advance_ms(100);
        elapsed::DELAY_CPU_READ.set(Some(Arc::clone(&time)));
        let reservation = Reservation::from(guard);
        assert_eq!(timer.spent().held, Duration::from_millis(250));
        drop(reservation);

        let mut releases = MaybeUninit::<[_; 1]>::uninit();
        let mut log = SpawnWaitLog::new(&timer, &mut releases);
        let guard = timer.lock(&state);
        time.advance_ms(100);
        elapsed::DELAY_CPU_READ.set(Some(Arc::clone(&time)));
        let (guard, _) = guard.wait_once(
            &Condvar::new(),
            Duration::ZERO,
            &mut log,
            OffsetDateTime::now_utc,
        );
        drop(guard);
        drop(log);
        assert_eq!(timer.spent().held, Duration::from_millis(375));
        assert_eq!(lines.lock().unwrap().len(), 3);
    }

    #[test]
    fn app_lock_hold_excludes_queued_device_reservation() {
        let state = ScopedMutex::new(());
        let blocker = state.scopes().legacy("blocker");
        std::thread::scope(|scope| {
            let (send, receive) = std::sync::mpsc::channel();
            let state = &state;
            let waiting = scope.spawn(move || {
                let time = TestLockClock::start();
                send.send(Arc::clone(&time)).unwrap();
                let guard = LoggedAppLock::with_sink(state, "probe", |_| {});
                time.advance_ms(125);
                guard.release().wall
            });
            let time = receive.recv().unwrap();
            state.scopes().wait_for_queue_len(1);
            time.advance_ms(500);
            drop(blocker);
            assert_eq!(waiting.join().unwrap(), Duration::from_millis(125));
        });
    }

    #[test]
    fn named_app_lock_logs_only_long_holds_after_unlocking() {
        let state = Arc::new(ScopedMutex::new(()));
        let sink_state = Arc::clone(&state);
        let lines = Arc::new(Mutex::new(Vec::new()));
        let sink_lines = Arc::clone(&lines);
        let clock = FrameClock::reporting_to(Arc::new(move |line| {
            assert!(sink_state.try_lock().is_ok(), "log sink must run off-lock");
            sink_lines.lock().unwrap().push(line.to_owned());
        }));
        let timer = clock.frame("agent.deliver");
        let time = TestLockClock::start();

        let guard = timer.lock(&state);
        time.advance_ms(100);
        drop(guard);
        assert!(lines.lock().unwrap().is_empty());

        let guard = timer.lock(&state);
        time.advance_ms(125);
        assert!(lines.lock().unwrap().is_empty());
        drop(guard);
        let lines = lines.lock().unwrap();
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with("app_lock_hold=agent.deliver/125.0 cpu_ms="));
    }

    #[test]
    fn raw_app_lock_logs_the_static_callsite_after_unlocking() {
        let state = ScopedMutex::new(());
        let lines = std::cell::RefCell::new(Vec::new());
        let sink = |line: &str| {
            assert!(state.try_lock().is_ok(), "log sink must run off-lock");
            lines.borrow_mut().push(line.to_owned());
        };
        let time = TestLockClock::start();

        let guard = LoggedAppLock::with_sink(&state, "snapshot.maintenance.capture", sink);
        time.advance_ms(99);
        drop(guard);
        assert!(lines.borrow().is_empty());

        let guard = LoggedAppLock::with_sink(&state, "snapshot.maintenance.capture", sink);
        time.advance_ms(151);
        drop(guard);
        let lines = lines.borrow();
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with("app_lock_hold=snapshot.maintenance.capture/151.0 cpu_ms="));
    }

    #[test]
    fn each_lock_acquisition_and_hold_is_counted_before_frame_completion() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(false));
        let timer = clock.frame("agent.deliver");
        drop(timer.lock(&state));
        let held = timer.lock(&state);
        let live = clock.stats();
        assert_eq!(
            live["methods"]["agent.deliver"]["lock_acquisition_wait"]["count"],
            2
        );
        assert_eq!(live["methods"]["agent.deliver"]["lock_hold"]["count"], 1);
        assert_eq!(live["methods"]["agent.deliver"]["served"], 0);
        assert_eq!(live["lock_holder"], "agent.deliver");
        assert!(live["lock_holder_age_ms"].as_f64().unwrap() >= 0.0);
        drop(held);
        drop(timer);
        let done = clock.stats();
        let method = &done["methods"]["agent.deliver"];
        assert_eq!(method["lock_hold"]["count"], 2);
        assert_eq!(method["lock_wait"]["count"], 1);
        assert_eq!(method["held"]["count"], 1);
        assert_eq!(
            method["lock_wait"]["sum_ms"],
            method["lock_acquisition_wait"]["sum_ms"]
        );
        assert_eq!(method["held"]["sum_ms"], method["lock_hold"]["sum_ms"]);
        assert_eq!(done["lock_holder_age_ms"], Value::Null);
    }

    #[test]
    fn condvar_release_splits_lock_holds_without_adding_an_acquisition_sample() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(false));
        let timer = clock.frame("agent.deliver");
        let mut releases = MaybeUninit::<[_; 1]>::uninit();
        let mut log = SpawnWaitLog::new(&timer, &mut releases);
        let held =
            timer
                .lock(&state)
                .wait_until(&Condvar::new(), Duration::ZERO, &mut log, |ready| *ready);
        let live = clock.stats();
        assert_eq!(
            live["methods"]["agent.deliver"]["lock_acquisition_wait"]["count"],
            1
        );
        assert_eq!(live["methods"]["agent.deliver"]["lock_hold"]["count"], 1);
        drop(held);
        assert_eq!(
            clock.stats()["methods"]["agent.deliver"]["lock_hold"]["count"],
            2
        );
    }

    #[test]
    fn ready_condvar_keeps_one_continuous_lock_hold() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(true));
        let timer = clock.frame("agent.deliver");
        let mut releases = MaybeUninit::<[_; 1]>::uninit();
        let mut log = SpawnWaitLog::new(&timer, &mut releases);
        let held =
            timer
                .lock(&state)
                .wait_until(&Condvar::new(), Duration::ZERO, &mut log, |ready| *ready);
        assert_eq!(
            clock.stats()["methods"]["agent.deliver"]["lock_acquisition_wait"]["count"],
            1
        );
        assert_eq!(
            clock.stats()["methods"]["agent.deliver"]["lock_hold"]["count"],
            0
        );
        drop(held);
        assert_eq!(
            clock.stats()["methods"]["agent.deliver"]["lock_hold"]["count"],
            1
        );
    }

    #[test]
    fn a_frames_lock_time_is_summed_across_its_acquisitions() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(0u32));
        let timer = clock.frame("branch.dispatch");
        for _ in 0..3 {
            let mut held = timer.lock(&state);
            *held += 1;
            std::thread::sleep(Duration::from_millis(5));
        }
        let spent = timer.spent();
        assert!(
            spent.held >= Duration::from_millis(15),
            "held {:?} should cover all three acquisitions",
            spent.held
        );
        assert!(spent.total >= spent.held);
    }

    #[test]
    fn waking_guard_is_released_before_rejoining_the_device_queue() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(false));
        let timer = clock.frame("agent.deliver");
        let signal = Condvar::new();
        let mut releases = MaybeUninit::<[_; 1]>::uninit();
        let mut log = SpawnWaitLog::new(&timer, &mut releases);
        let waiter = timer.lock(&state);
        std::thread::scope(|threads| {
            let publisher = threads.spawn(|| {
                let mut app = state.lock().unwrap();
                *app = true;
                signal.notify_all();
            });
            state.scopes().wait_for_queue_len(1);
            let third = threads.spawn(|| {
                let grant = state.scopes().legacy("third");
                // The awakened waiter has enqueued again. Its raw wake
                // guard must already have been discarded at that point.
                state.scopes().wait_for_queue_len(1);
                let guard = state.try_reserved(grant).expect("wake guard still held");
                assert!(*guard);
            });
            state.scopes().wait_for_queue_len(2);
            let (app, timed_out) = waiter.wait_once(
                &signal,
                Duration::from_secs(5),
                &mut log,
                OffsetDateTime::now_utc,
            );
            assert!(
                !timed_out,
                "the publisher must wake the waiter before timeout"
            );
            assert!(*app);
            drop(app);
            publisher.join().unwrap();
            third.join().unwrap();
        });
    }

    #[test]
    fn timed_out_wake_still_rechecks_the_predicate_after_reserving() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(false));
        let timer = clock.frame("agent.deliver");
        let mut releases = MaybeUninit::<[_; 1]>::uninit();
        let mut log = SpawnWaitLog::new(&timer, &mut releases);
        let mut checks = 0;
        drop(
            timer
                .lock(&state)
                .wait_until(&Condvar::new(), Duration::ZERO, &mut log, |_| {
                    checks += 1;
                    false
                }),
        );
        assert_eq!(checks, 2);
    }

    #[test]
    fn a_frame_waiting_on_a_condvar_holds_nothing_and_reports_spawn_wait() {
        let (clock, lines) = recording_clock();
        let state = Arc::new(ScopedMutex::new(false));
        let woken = Condvar::new();
        let time = TestLockClock::start();
        let timer = clock.frame("agent.deliver");
        let timeout = Duration::from_secs(5);
        let mut releases = MaybeUninit::<[_; 1]>::uninit();
        let mut log = SpawnWaitLog::new(&timer, &mut releases);
        let held = timer.lock(&state);
        let before_wait = timer.spent().lock_wait;
        time.advance_ms(125);

        std::thread::scope(|scope| {
            let publisher = scope.spawn(|| {
                let mut guard = state.lock().unwrap();
                assert!(clock.stats()["lock_holder"].is_null());
                time.advance_ms(300);
                *guard = true;
                woken.notify_all();
            });
            let held = held.wait_until(&woken, timeout, &mut log, |ready| *ready);
            assert!(*held, "the waiter woke on the condition");
            assert!(
                lines.lock().unwrap().is_empty(),
                "the waiter still has AppState"
            );
            drop(held);
            publisher.join().unwrap();
        });

        drop(log);
        let spent = timer.spent();
        assert_eq!(spent.lock_wait, before_wait);
        assert_eq!(spent.held, Duration::from_millis(125));
        assert_eq!(spent.spawn_wait, Some(Duration::from_millis(300)));
        let line = slow_frame_line("agent.deliver", &spent, 0);
        assert!(line.contains(" spawn_wait_ms=300.0"), "{line}");
        let lines = lines.lock().unwrap();
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with("app_lock_hold=agent.deliver/125.0 released_at="));
        assert!(lines[0].contains(" cpu_ms="));
        assert!(lines[0].contains(" nvcsw="), "{}", lines[0]);
    }

    #[test]
    fn spawn_wait_starts_after_stamping_the_hold() {
        let (clock, _) = recording_clock();
        let state = Arc::new(ScopedMutex::new(()));
        let time = TestLockClock::start();
        let timer = clock.frame("agent.deliver");
        let mut releases = MaybeUninit::<[_; 1]>::uninit();
        let mut log = SpawnWaitLog::new(&timer, &mut releases);
        let guard = timer.lock(&state);
        time.advance_ms(125);

        let (guard, timed_out) = guard.wait_once(&Condvar::new(), Duration::ZERO, &mut log, || {
            time.advance_ms(25);
            OffsetDateTime::now_utc()
        });
        assert!(timed_out);
        drop(guard);
        assert_eq!(timer.spent().spawn_wait, Some(Duration::ZERO));
    }

    #[test]
    fn a_flood_of_invented_methods_collapses_into_one_record() {
        let (clock, _) = recording_clock();
        for n in 0..1_000 {
            drop(clock.queued().start(&format!("made.up.{n}")));
        }
        let stats = clock.stats();
        let methods = stats["methods"].as_object().unwrap();
        assert_eq!(methods.len(), 1);
        assert_eq!(methods[OVERFLOW_METHOD]["served"], 1_000);
    }

    #[test]
    fn quantiles_span_the_recorded_frames() {
        let record = Histogram::new();
        for _ in 0..95 {
            record.record(Duration::from_micros(400));
        }
        for _ in 0..5 {
            record.record(Duration::from_millis(900));
        }
        assert_eq!(record.quantile_micros(0.50), 500);
        assert_eq!(record.quantile_micros(0.95), 500);
        assert_eq!(record.max_micros(), 900_000);
    }

    /// The two queues are reported apart, so "the focused surface is slow" and
    /// "the background tier is backed up" are different sentences in the stats.
    #[test]
    fn stats_report_each_queues_depth_and_p95_separately() {
        let (clock, _) = recording_clock();
        let foreground = clock.queued();
        let background = clock.queued_at(Priority::Background);

        let stats = clock.stats();
        assert_eq!(stats["queues"]["foreground"]["depth"], 1);
        assert_eq!(stats["queues"]["background"]["depth"], 1);
        assert_eq!(stats["queue_depth"], 2, "the total still counts both");

        let timer = background.start("git.status");
        assert_eq!(timer.priority(), Priority::Background);
        assert_eq!(clock.stats()["queues"]["background"]["depth"], 0);
        std::thread::sleep(Duration::from_millis(2));
        drop(timer);
        drop(foreground);

        let stats = clock.stats();
        assert!(
            stats["queues"]["background"]["p95_ms"].as_f64().unwrap() > 0.0,
            "the background frame is timed on the background queue: {stats}"
        );
        assert_eq!(
            stats["queues"]["foreground"]["p95_ms"], 0.0,
            "no foreground frame ran: {stats}"
        );
    }

    /// Absent priority is foreground: every caller that predates the field keeps
    /// the queue it always had.
    #[test]
    fn a_frame_that_names_no_priority_is_foreground() {
        let (clock, _) = recording_clock();
        let timer = clock.frame("board.list");
        assert_eq!(timer.priority(), Priority::Foreground);
        drop(timer);
        assert!(clock.stats()["queues"]["foreground"]["p95_ms"]
            .as_f64()
            .is_some());
    }

    #[test]
    fn a_method_nobody_has_called_reports_nothing() {
        let (clock, _) = recording_clock();
        let stats = clock.stats();
        assert_eq!(stats["frames_served"], 0);
        assert_eq!(stats["lock_holder"], Value::Null);
        assert!(stats["methods"].as_object().unwrap().is_empty());
    }
}

#[cfg(test)]
mod publication_tests {
    use super::*;

    #[test]
    fn publication_phases_are_fixed_and_record_only_completed_spans() {
        let (clock, _) = recording_clock();
        let span = clock.publication_phase(PublicationPhase::Prepare);
        assert_eq!(clock.stats()["publication"]["prepare"]["count"], 0);
        drop(span);
        let stats = clock.stats();
        let phases = stats["publication"].as_object().unwrap();
        assert_eq!(phases.len(), 6);
        assert_eq!(phases["prepare"]["count"], 1);
        for name in [
            "owner_prepare",
            "persist",
            "install",
            "push",
            "push_pending",
        ] {
            assert_eq!(phases[name]["count"], 0);
        }
        for name in ["count", "sum_ms", "p50_ms", "p95_ms", "max_ms"] {
            assert!(phases["prepare"].get(name).is_some());
        }
    }

    #[test]
    fn activity_lag_counts_reports_without_creating_frame_records() {
        let (clock, _) = recording_clock();
        assert_eq!(clock.stats()["activity_lagged_reports"], 0);
        clock.record_activity_lag(3);
        clock.record_activity_lag(5);
        let stats = clock.stats();
        assert_eq!(stats["activity_lagged_reports"], 8);
        assert_eq!(stats["frames_served"], 0);
    }

    #[test]
    fn nested_publication_phases_record_independently_without_frame_records() {
        let (clock, _) = recording_clock();
        let outer = clock.publication_phase(PublicationPhase::Push);
        let inner = clock.publication_phase(PublicationPhase::Install);
        drop(inner);
        drop(outer);
        let stats = clock.stats();
        assert_eq!(stats["publication"]["push"]["count"], 1);
        assert_eq!(stats["publication"]["install"]["count"], 1);
        assert_eq!(stats["frames_served"], 0);
        assert!(stats["methods"].as_object().unwrap().is_empty());
    }
}
#[cfg(test)]
thread_local! {
    static TEST_LOCK_WITNESS: std::cell::RefCell<Option<std::sync::mpsc::Sender<()>>> = const { std::cell::RefCell::new(None) };
    static TEST_TERMINAL_SPAWNS: std::cell::RefCell<Option<std::sync::Arc<std::sync::atomic::AtomicUsize>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn observe_test_terminal_spawns(count: std::sync::Arc<std::sync::atomic::AtomicUsize>) {
    TEST_TERMINAL_SPAWNS.with(|slot| *slot.borrow_mut() = Some(count));
}

#[cfg(test)]
pub(crate) fn note_test_terminal_spawn() {
    TEST_TERMINAL_SPAWNS.with(|slot| {
        if let Some(count) = slot.borrow().as_ref() {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    });
}

#[cfg(test)]
pub(crate) fn install_test_lock_witness(signal: std::sync::mpsc::Sender<()>) {
    TEST_LOCK_WITNESS.with(|slot| *slot.borrow_mut() = Some(signal));
}

/// Contention can now occur at admission even when the app mutex is free.
#[cfg(test)]
pub(crate) fn witness_scope_wait() {
    TEST_LOCK_WITNESS.with(|slot| {
        if let Some(signal) = slot.borrow_mut().take() {
            let _ = signal.send(());
        }
    });
}

#[cfg(test)]
pub(crate) fn witness_contended_lock<T>(lock: &std::sync::Mutex<T>) {
    if TEST_LOCK_WITNESS.with_borrow(Option::is_some) {
        match lock.try_lock() {
            Err(std::sync::TryLockError::WouldBlock) => witness_scope_wait(),
            Err(std::sync::TryLockError::Poisoned(_)) => panic!("witnessed mutex is poisoned"),
            Ok(_) => {}
        }
    }
}
