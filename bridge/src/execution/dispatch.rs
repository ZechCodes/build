//! How an application request reaches its handler: the worker pool, the ordered
//! terminal lanes, and the fold that answers identical queued reads once.
//!
//! Scheduling only. What a session is, who may push to it and when it ends are
//! the session boundary's questions.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore};

use super::SessionSender;
use crate::api::{v1::secrets, ApiError};
use crate::timing::{FrameClock, FrameTimer, Priority, QueuedFrame, WaitTimer};
use crate::transport::{Frame, CLOSE_FRAME_TYPE, SENDER_DEVICE};

pub(crate) fn has_task_secret_write_fields(params: &Value) -> bool {
    [
        "secret_ids",
        "expected_secret_ids",
        "draft_id",
        "operation_id",
        "secrets",
        "sealed_payload",
        "value",
        "value_b64",
        "secret_value",
        "upload_digest",
    ]
    .iter()
    .any(|field| params.get(field).is_some())
}

fn guard_management_request(
    rollout: secrets::ManagementRollout,
    method: &str,
    params: &Value,
) -> Result<(), ApiError> {
    match method {
        "secrets.inventory" | "secrets.edit" => rollout.require(),
        "secrets.audit" | "secrets.revoke" if secrets::management_selector(&params["scope"]) => {
            rollout.require()
        }
        _ => Ok(()),
    }
}

/// A frame's dispatcher and the clock shared by its queue and app-lock phases.
#[derive(Clone)]
pub struct FrameHandler {
    pub(crate) clock: Arc<FrameClock>,
    dispatch: Arc<Dispatch>,
    secret_management: secrets::ManagementRollout,
    #[cfg(test)]
    session_end: Arc<dyn Fn(&str) + Send + Sync>,
    snapshot: Option<Arc<dyn Fn(Frame) -> Value + Send + Sync>>,
    greeting: Option<Arc<GreetingRead>>,
    session_control: Option<Arc<SessionControl>>,
    output_cleanup: Arc<dyn Fn() -> Option<Duration> + Send + Sync>,
    pub(crate) sql: Option<SqlHandler>,
    v2_reads: Option<crate::app::read_context::ReadService>,
    pub(crate) observations: Option<ObservationHandler>,
    pub(crate) assets: Option<Arc<AssetOpen>>,
    pub(crate) read_executors: Arc<OnceLock<super::sql::ReadExecutors>>,
    #[cfg(test)]
    legacy_task_secret_request: Option<fn(&str, &Value) -> bool>,
    #[cfg(test)]
    pub(crate) io_thread_starts: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    pub(crate) sql_thread_starts: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    pub(crate) sql_observer: Option<super::sql_measurements::SqlObserver>,
}

type AssetOpen = dyn Fn(
        crate::app::asset_reads::AssetLocator,
    ) -> Result<crate::app::asset_reads::AssetReader, ApiError>
    + Send
    + Sync;

type GreetingRead = dyn Fn(&str) -> Value + Send + Sync;

/// Takes a session-control frame (`session.hello`, `changes.subscribe`,
/// `changes.unsubscribe`) onto its own lane and answers it there, or hands
/// the frame's arrival back when it is not one.
type SessionControl =
    dyn Fn(&SessionSender, &Frame, WaitTimer) -> Result<(), WaitTimer> + Send + Sync;

type Dispatch = dyn Fn(SessionSender, Frame, FrameTimer, &mut AfterReply) -> Value + Send + Sync;

/// An owned follow-up that runs on its own thread. The dispatcher can start
/// it after enqueueing the reply. Payload-only paths start it at extraction.
/// In both cases the reply proceeds without waiting for the job.
#[derive(Default)]
pub(crate) struct AfterReply(Option<Box<dyn FnOnce() + Send>>);

impl AfterReply {
    /// Each frame may register at most one follow-up.
    pub(crate) fn defer(&mut self, job: impl FnOnce() + Send + 'static) {
        assert!(self.0.replace(Box::new(job)).is_none());
    }

    pub(crate) fn start(self) {
        let Some(job) = self.0 else {
            return;
        };
        if let Err(error) = std::thread::Builder::new()
            .name("bridge-after-reply".into())
            .spawn(job)
        {
            eprintln!("could not start reply follow-up: {error}");
        }
    }
}

pub(crate) struct FrameReply {
    pub(crate) payload: Value,
    pub(crate) after_reply: AfterReply,
}

impl FrameReply {
    pub(crate) fn capture(work: impl FnOnce(&mut AfterReply) -> Value) -> Self {
        let mut after_reply = AfterReply::default();
        let payload = work(&mut after_reply);
        Self {
            payload,
            after_reply,
        }
    }

    pub(crate) fn into_payload(self) -> Value {
        self.after_reply.start();
        self.payload
    }
}

impl From<Value> for FrameReply {
    fn from(payload: Value) -> Self {
        Self {
            payload,
            after_reply: AfterReply::default(),
        }
    }
}

pub(crate) type PreparedObservation = Box<dyn FnOnce() -> FrameReply + Send>;

type ObservationPrepare =
    dyn Fn(Frame, Option<crate::store::ReadConnection>) -> PreparedObservation + Send + Sync;

#[derive(Clone)]
pub(crate) struct ObservationHandler {
    pub(crate) pool: Option<crate::store::ReadPool>,
    prepare: Arc<ObservationPrepare>,
}

type SqlCall = dyn Fn(SessionSender, Frame, FrameTimer, Option<crate::store::ReadConnection>) -> Value
    + Send
    + Sync;

#[derive(Clone)]
pub(crate) struct SqlHandler {
    pub(crate) pool: Option<crate::store::ReadPool>,
    dispatch: Arc<SqlCall>,
}

impl FrameHandler {
    pub fn new(
        clock: Arc<FrameClock>,
        dispatch: impl Fn(SessionSender, Frame, FrameTimer) -> Value + Send + Sync + 'static,
    ) -> Self {
        Self::with_reply_work(clock, move |sender, frame, timer, _| {
            dispatch(sender, frame, timer)
        })
    }

    pub(crate) fn with_reply_work(
        clock: Arc<FrameClock>,
        dispatch: impl Fn(SessionSender, Frame, FrameTimer, &mut AfterReply) -> Value
            + Send
            + Sync
            + 'static,
    ) -> Self {
        Self {
            clock,
            dispatch: Arc::new(dispatch),
            secret_management: Default::default(),
            #[cfg(test)]
            session_end: Arc::new(|_| {}),
            sql: None,
            v2_reads: None,
            observations: None,
            assets: None,
            read_executors: Arc::new(OnceLock::new()),
            #[cfg(test)]
            legacy_task_secret_request: None,
            #[cfg(test)]
            io_thread_starts: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            sql_thread_starts: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            snapshot: None,
            greeting: None,
            session_control: None,
            output_cleanup: Arc::new(|| None),
            #[cfg(test)]
            sql_observer: None,
        }
    }

    pub(crate) fn with_asset_reads(
        mut self,
        open: impl Fn(
                crate::app::asset_reads::AssetLocator,
            ) -> Result<crate::app::asset_reads::AssetReader, ApiError>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        self.assets = Some(Arc::new(open));
        self
    }

    pub(crate) fn with_secret_management(mut self, rollout: secrets::ManagementRollout) -> Self {
        self.secret_management = rollout;
        self
    }

    #[cfg(test)]
    pub(crate) fn observation_worker_starts(&self) -> Arc<std::sync::atomic::AtomicUsize> {
        self.io_thread_starts.clone()
    }

    #[cfg(test)]
    pub(crate) fn sql_worker_starts(&self) -> Arc<std::sync::atomic::AtomicUsize> {
        self.sql_thread_starts.clone()
    }

    /// Start the shared SQL workers before making the bridge reachable.
    /// Handler clones and both read lanes reuse this executor.
    pub fn start_read_workers(&self) -> std::io::Result<()> {
        super::sql::start_read_workers(self)
    }

    /// Reproduce a previous daemon's admission in carrier compatibility tests.
    #[cfg(test)]
    pub(crate) fn with_legacy_task_secret_admission(
        mut self,
        is_protected: fn(&str, &Value) -> bool,
    ) -> Self {
        self.legacy_task_secret_request = Some(is_protected);
        self
    }

    #[cfg(test)]
    pub(crate) fn observe_sql(
        mut self,
        observer: impl Fn(&Frame, std::time::Duration, std::time::Duration) + Send + Sync + 'static,
    ) -> Self {
        self.sql_observer = Some(Arc::new(observer));
        self
    }

    pub(crate) fn with_output_cleanup(
        mut self,
        cleanup: impl Fn() -> Option<Duration> + Send + Sync + 'static,
    ) -> Self {
        self.output_cleanup = Arc::new(cleanup);
        self
    }
    /// Make one sweep attempt, returning how soon to retry if admission failed.
    pub(crate) fn cleanup_outputs(&self) -> Option<Duration> {
        (self.output_cleanup)()
    }

    pub(crate) fn with_greeting_reads(
        mut self,
        greeting: impl Fn(&str) -> Value + Send + Sync + 'static,
    ) -> Self {
        self.greeting = Some(Arc::new(greeting));
        self
    }
    pub(crate) fn greeting(&self, epoch: &str) -> Value {
        self.greeting
            .as_ref()
            .map_or(Value::Null, |greeting| greeting(epoch))
    }

    /// WebRTC has an explicit hello after the cryptographic opening. HTTP
    /// returns its greeting in the opening response before it accepts RPCs.
    pub(crate) fn require_management_greeting(
        &self,
        sender: &SessionSender,
        payload: &Value,
    ) -> Result<(), ApiError> {
        let mutation = match payload["method"].as_str() {
            Some("secrets.edit") => true,
            Some("secrets.revoke") => secrets::management_selector(&payload["params"]["scope"]),
            _ => false,
        };
        if mutation
            && self.secret_management.is_enabled()
            && self.greeting.is_some()
            && !sender.opening().has_greeted()
        {
            return Err(ApiError::UnsupportedFeature {
                message: "Open secret management through the current greeting",
            });
        }
        Ok(())
    }

    /// Route reconnect calls to their bounded queue before ordinary dispatch.
    pub(crate) fn with_session_control(
        mut self,
        offer: impl Fn(&SessionSender, &Frame, WaitTimer) -> Result<(), WaitTimer>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        self.session_control = Some(Arc::new(offer));
        self
    }

    /// Answer `frame` on the session-control lane if it is one of its verbs
    /// — before the ordinary queue and the app mutex, either of which a
    /// reconnecting client may find full (#1549).
    pub(crate) fn session_control(
        &self,
        sender: &SessionSender,
        frame: &Frame,
        arrived: WaitTimer,
    ) -> Result<(), WaitTimer> {
        match &self.session_control {
            Some(offer) => offer(sender, frame, arrived),
            None => Err(arrived),
        }
    }

    /// Immutable reads execute synchronously at intake, before any capacity gate.
    pub(crate) fn with_snapshot_reads(
        mut self,
        dispatch: impl Fn(Frame) -> Value + Send + Sync + 'static,
    ) -> Self {
        self.snapshot = Some(Arc::new(dispatch));
        self
    }

    pub(crate) fn snapshot_since(
        &self,
        frame: &Frame,
        arrived: WaitTimer,
    ) -> Result<Value, WaitTimer> {
        let Some(dispatch) = self
            .snapshot
            .as_ref()
            .filter(|_| crate::api::effects::is_snapshot_read(&frame.payload))
        else {
            return Err(arrived);
        };
        Ok(crate::timing::synchronous(|| {
            let method = frame.payload["method"].as_str().unwrap_or("other");
            let _timer = self
                .clock
                .queued_since(Priority::Foreground, arrived)
                .start(method);
            #[cfg(test)]
            {
                _timer.sample_read_work(|| dispatch(frame.clone()))
            }
            #[cfg(not(test))]
            {
                dispatch(frame.clone())
            }
        }))
    }

    pub(crate) fn with_sql_reads(
        mut self,
        pool: Option<crate::store::ReadPool>,
        dispatch: impl Fn(SessionSender, Frame, FrameTimer, Option<crate::store::ReadConnection>) -> Value
            + Send
            + Sync
            + 'static,
    ) -> Self {
        self.sql = Some(SqlHandler {
            pool,
            dispatch: Arc::new(dispatch),
        });
        self
    }

    #[cfg(test)]
    pub(crate) fn with_observation_reads(
        self,
        pool: Option<crate::store::ReadPool>,
        prepare: impl Fn(Frame, Option<crate::store::ReadConnection>) -> Box<dyn FnOnce() -> Value + Send>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        self.with_observation_reply_work(pool, move |frame, connection| {
            let work = prepare(frame, connection);
            Box::new(move || work().into())
        })
    }

    pub(crate) fn with_observation_reply_work(
        mut self,
        pool: Option<crate::store::ReadPool>,
        prepare: impl Fn(Frame, Option<crate::store::ReadConnection>) -> PreparedObservation
            + Send
            + Sync
            + 'static,
    ) -> Self {
        self.observations = Some(ObservationHandler {
            pool,
            prepare: Arc::new(prepare),
        });
        self
    }

    pub(crate) fn prepare_observation(
        &self,
        sender: SessionSender,
        frame: Frame,
        connection: Option<crate::store::ReadConnection>,
    ) -> PreparedObservation {
        match &self.observations {
            Some(observations) => (observations.prepare)(frame, connection),
            None => {
                let handler = self.clone();
                Box::new(move || {
                    handler.run_with_reply_work(
                        handler.clock.queued_at(Priority::Foreground),
                        sender,
                        frame,
                    )
                })
            }
        }
    }

    pub(crate) fn with_v2_reads(mut self, reads: crate::app::read_context::ReadService) -> Self {
        self.v2_reads = Some(reads);
        self
    }

    pub(crate) fn event_views(&self) -> Option<crate::application_events::views::ReadView> {
        Some(self.v2_reads.as_ref()?.event_views())
    }

    pub(crate) fn event_bus(&self) -> Option<Arc<crate::changes::ChangeBus>> {
        Some(self.v2_reads.as_ref()?.event_bus.clone())
    }

    pub(crate) fn event_agent_owner(&self, agent: &str) -> Option<String> {
        self.v2_reads.as_ref()?.event_agent_owner(agent)
    }

    pub(crate) fn event_thread_owner(&self, thread: &str) -> Option<String> {
        self.v2_reads.as_ref()?.event_thread_owner(thread)
    }

    pub(crate) fn offers_v2(&self) -> bool {
        self.v2_reads.is_some() && self.sql.as_ref().is_some_and(|sql| sql.pool.is_some())
    }

    pub(crate) fn run_v2(
        &self,
        queued: QueuedFrame,
        matched: crate::api::v2::Matched,
        id: &crate::api::v2::RequestId,
        connection: Option<crate::store::ReadConnection>,
    ) -> crate::api::v2::Response {
        use crate::api::v2::{Error, Response};
        let condition = matched.if_none_match;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            crate::timing::synchronous(|| {
                let _timer = queued.start(matched.operation.id);
                let reads = self.v2_reads.as_ref().ok_or(Error::Unavailable)?;
                (matched.operation.handle)(reads, matched.input, connection)
            })
        }))
        .unwrap_or(Err(Error::Internal));
        result
            .and_then(|body| Response::ok(id, body))
            .map(|response| response.conditional(condition.as_ref()))
            .unwrap_or_else(|error| error.respond(id))
    }

    pub(crate) fn run_sql(
        &self,
        queued: QueuedFrame,
        sender: SessionSender,
        frame: Frame,
        connection: Option<crate::store::ReadConnection>,
    ) -> Value {
        match &self.sql {
            Some(sql) => crate::timing::synchronous(move || {
                let method = frame.payload["method"].as_str().unwrap_or("other");
                let timer = queued.start(method);
                (sql.dispatch)(sender, frame, timer, connection)
            }),
            None => self.run(queued, sender, frame),
        }
    }

    /// Observe the end before fencing the lanes or checking for a reopened ID.
    #[cfg(test)]
    pub(crate) fn on_session_end(mut self, ended: impl Fn(&str) + Send + Sync + 'static) -> Self {
        self.session_end = Arc::new(ended);
        self
    }

    /// Run a frame that never waited in the dispatcher, including session close.
    pub fn call(&self, sender: SessionSender, frame: Frame) -> Value {
        self.call_since(sender, frame, WaitTimer::start())
    }

    /// Immediate handlers also wait for blocking-pool scheduling. Carry their
    /// intake stamp into the closure without counting a dispatcher slot.
    pub(crate) fn call_since(
        &self,
        sender: SessionSender,
        frame: Frame,
        arrived: WaitTimer,
    ) -> Value {
        let method = frame.payload["method"]
            .as_str()
            .unwrap_or(&frame.frame_type);
        if super::requires_read_interest(method) && !sender.read_is_live() {
            return crate::api::ApiError::unavailable("read interest ended before execution")
                .into_reply(frame.payload.get("id").cloned().unwrap_or(Value::Null));
        }
        if let Err(error) = crate::api::v1::validate_write_metadata(&frame.payload) {
            return error.into_reply(frame.payload.get("id").cloned().unwrap_or(Value::Null));
        }
        let arrived = match self.snapshot_since(&frame, arrived) {
            Ok(answer) => return answer,
            Err(arrived) => arrived,
        };
        if self.observations.is_some() && crate::api::effects::is_observation_read(&frame.payload) {
            return super::sql::call_observation(self.clone(), sender, frame, arrived);
        }
        self.run(
            self.clock.queued_since(Priority::Foreground, arrived),
            sender,
            frame,
        )
    }

    pub(crate) fn run(&self, queued: QueuedFrame, sender: SessionSender, frame: Frame) -> Value {
        self.run_with_reply_work(queued, sender, frame)
            .into_payload()
    }

    #[cfg(any(test, feature = "testing"))]
    pub(crate) fn dispatch_with_reply_work(
        &self,
        sender: SessionSender,
        frame: Frame,
        timer: FrameTimer,
        after_reply: &mut AfterReply,
    ) -> Value {
        (self.dispatch)(sender, frame, timer, after_reply)
    }

    fn run_with_reply_work(
        &self,
        queued: QueuedFrame,
        sender: SessionSender,
        frame: Frame,
    ) -> FrameReply {
        let method = frame.payload["method"]
            .as_str()
            .unwrap_or(&frame.frame_type);
        // Only internal teardown dispatches CLOSE after its opening was retired.
        if frame.frame_type != CLOSE_FRAME_TYPE && !sender.method_is_live(method) {
            return crate::api::ApiError::unavailable("request ended before execution")
                .into_reply(frame.payload.get("id").cloned().unwrap_or(Value::Null))
                .into();
        }
        #[cfg(test)]
        let worker_started = std::time::Instant::now();
        #[cfg(test)]
        let observed = self.clock.request_frame(&frame);
        // One synchronous span: the frame's thread CPU pairs only inside it.
        let answer = crate::timing::synchronous(move || {
            let method = frame.payload["method"]
                .as_str()
                .unwrap_or(&frame.frame_type);
            let timer = queued.start(method);
            #[cfg(test)]
            let timer = {
                let mut timer = timer;
                timer.bind_request(&frame);
                self.clock
                    .mark_request(&frame, "worker_start", worker_started);
                timer
            };
            FrameReply::capture(|after_reply| (self.dispatch)(sender, frame, timer, after_reply))
        });
        #[cfg(test)]
        self.clock
            .mark_observed(&observed, "handler_complete", std::time::Instant::now());
        answer
    }
}

/// How many handlers may run at once. Handlers are blocking (they take the app
/// mutex, and some of them walk a worktree with libgit2), so they run on the
/// blocking pool and this is the width of the useful work, not of the CPU: wide
/// enough that a couple of slow diffs still leave room for the cheap calls a
/// browser makes beside them, narrow enough that a flood of expensive frames
/// cannot put dozens of concurrent worktree scans on the disk at once.
const DISPATCH_WORKERS: usize = 8;

/// How many frames may wait for a worker. The socket is read as fast as frames
/// arrive and each waiting frame is a small JSON payload, so this is deep enough
/// to absorb a multi-second stall of every poller a few browser tabs can run
/// (the SPA polls a couple of times a second per tab) without the memory ever
/// mattering. Past it, `dispatch` waits: the flood backs up in a queue whose size
/// is known instead of growing until the process dies.
const DISPATCH_QUEUE_DEPTH: usize = 256;

/// How many of the workers may be running background frames at once. The
/// background tier pulls a whole feed — every worktree's status, every file
/// tree — and it does so on a timer nobody is watching, so it gets two workers
/// and no more: six are always there for the surface the human is looking at,
/// however deep the background queue is. Two rather than one because the tier's
/// own work is mostly waiting on git, and one slow worktree must not stop the
/// tier from ever reaching the next one.
const BACKGROUND_WORKERS: usize = 2;

/// The envelope field naming a queue, and the one value that is not the
/// default. Absent, unknown, or not a string all read as foreground: the field
/// is the client's claim about its own urgency, and the safe reading of a claim
/// this bridge does not recognise is "somebody is waiting for this".
const PRIORITY_FIELD: &str = "priority";
const BACKGROUND_PRIORITY: &str = "background";

/// How many frames may wait on one ordered lane. A lane carries one terminal's
/// input, acks and resizes — frames whose handlers are a write to a pty fd — so a
/// lane this deep holds far more than the largest paste burst a client can make
/// before the caller is asked to wait.
const LANE_QUEUE_DEPTH: usize = 64;

/// The method that ends a terminal — and with it the terminal's ordered lane.
const TERMINAL_CLOSE_METHOD: &str = "term.close";

/// The read verbs whose answer is a snapshot of state the bridge already holds:
/// asking twice in a row changes nothing and the two answers describe the same
/// moment. Only these are folded together while they wait for a worker.
///
/// The list is explicit, never a prefix rule. `git.stash` and `git.status` share
/// a namespace and nothing else, and a verb that changes something must run every
/// time it is sent — folding two `git.commit` frames would drop a commit the
/// human asked for. Adding a verb here is a claim that running it once for two
/// callers is the same as running it twice; make that claim deliberately.
const COALESCED_READ_METHODS: [&str; 4] = ["board.list", "project.list", "git.status", "git.log"];

/// How many callers one fold may answer. A folded read costs no queue slot, so
/// the fold needs its own bound or it becomes the unbounded growth the queue's
/// limit exists to prevent. Well past what a real stall produces — a few browser
/// tabs polling twice a second reach this only after minutes with no worker free —
/// and past it a read simply queues on its own, where the queue holds the caller.
const MAX_FOLDED_READS: usize = 256;

/// One decrypted frame waiting for a handler.
struct Job {
    sender: SessionSender,
    frame: Frame,
    queued: QueuedFrame,
}

/// What identifies a read that can stand in for another: one client asking one
/// question. `(session_id, method, params)`, with the params carried as their
/// JSON text rather than a hash — a hash collision here would answer one request
/// with another request's result, and the text is a few dozen bytes.
type ReadKey = (String, String, String);

/// The identical reads queued behind one worker, waiting to be answered together.
struct FoldedRead {
    /// The newest of them: the one whose handler actually runs. They ask the same
    /// question of the same session, so any of them would do, and the newest is
    /// the one whose arrival the answer is guaranteed to postdate.
    sender: SessionSender,
    frame: Frame,
    /// The queue whose marker is expected to take this fold. It only ever moves
    /// one way — background to foreground, when a foreground caller joins — so
    /// nobody folded into a background pull inherits its wait.
    priority: Priority,
    /// Every folded frame's request id and the wire it asked over, in arrival
    /// order. Each one is answered, on its own wire — see [`Dispatcher`] on
    /// why none of them may simply be dropped, and a wire that closed while
    /// its read waited must not take the other wires' answers with it.
    callers: Vec<(Value, SessionSender)>,
    /// One computation is timed from the earliest caller intake, regardless of
    /// admission order; joined callers do not create additional timing samples.
    queued: QueuedFrame,
}

impl FoldedRead {
    /// Add one more caller to this fold, and answer it from the newest frame of
    /// the set — so the one answer postdates the last question it answers.
    ///
    /// A foreground caller joining a background fold takes the fold with it:
    /// nobody the human is waiting on queues behind the background tier.
    fn join(
        &mut self,
        id: Value,
        sender: SessionSender,
        frame: Frame,
        priority: Priority,
        queued: QueuedFrame,
    ) -> Folded {
        self.queued.fold_in(queued);
        self.callers.push((id, sender.clone()));
        self.sender = sender;
        self.frame = frame;
        if priority == Priority::Foreground && self.priority == Priority::Background {
            self.priority = Priority::Foreground;
            self.queued.promote();
            return Folded::Promoted;
        }
        Folded::Joined
    }
}

/// What became of a read offered to the fold.
enum Folded {
    /// It joined a fold already waiting; that fold's one answer covers it.
    Joined,
    /// It joined a background fold as a foreground caller: the fold moves to the
    /// foreground queue, which costs one more marker there. Whichever marker a
    /// worker takes first runs the read; the other finds the fold gone and does
    /// nothing, exactly as a marker for an already-computed read always has.
    Promoted,
    /// It is the first of its kind: it now heads a fold, and the marker
    /// standing for that fold goes in the queue.
    Heads,
    /// The fold it would have joined is full; it runs on its own. Boxed to keep
    /// the enum small: the other two arms carry nothing and this one is the rare
    /// case — only a fold already holding hundreds of callers reaches it.
    Overflowed(Box<Job>),
}

/// What the shared queue carries.
enum QueuedWork {
    /// One frame, run on its own. Boxed so fold markers stay small in the queue.
    Frame(Box<Job>),
    /// A place in line for a set of identical reads. The frames themselves wait
    /// in [`Dispatcher::folded_reads`] until a worker takes this marker, so a
    /// poll that arrives while its twin is still queued costs no queue slot.
    FoldedRead(ReadKey),
}

/// What an ordered lane can be asked to do.
enum LaneMessage {
    /// Run this frame's handler; the lane runs one at a time, in arrival order.
    /// Boxed: a job is a sender and a frame, and the fence beside it is a
    /// oneshot, so the enum would otherwise be the size of its largest arm.
    Run(Box<Job>),
    /// Tell me when everything queued before you has run. Used to make a session
    /// close the last thing that happens to that session.
    Fence(tokio::sync::oneshot::Sender<()>),
}

/// Runs frame handlers off the read loop.
///
/// The read loop reads, decrypts and enqueues; nothing else. Handlers run on a
/// bounded pool of workers, each of which calls the handler on a blocking thread
/// (handlers take the app mutex and can walk a worktree), so no handler — however
/// slow — can keep the socket from being drained. That was the wedge: one
/// `board.list` diff on a churning 56k-file worktree took seconds, and the frames
/// behind it piled up in the kernel until the relay called the device dead.
///
/// Frames that mean something as a stream keep their order: terminal methods naming a
/// `term_id` go to a serial lane keyed by that terminal and that session, so a
/// client's input and acks are handled in the order it sent them. Everything else
/// is an independent request and runs concurrently.
///
/// Identical queued reads are folded together. The same stall left hundreds of
/// `board.list` polls waiting, each answered with its own full recompute; now the
/// second and later arrivals of a read already waiting for a worker join the one
/// in front of them, and one compute answers them all.
///
/// **Answer every caller; never drop the older frame.** The browser correlates a
/// reply by the per-call id it minted (`spa/src/core/session.js`: a `pending` map
/// keyed by `r<n>`, each entry rejected by a 12 s timer). A dropped frame is not a
/// request the client forgets about — it is one that hangs until that timer fires
/// and surfaces as "board.list timed out". So the fold saves the *compute*, not
/// the reply: the one result is pushed back once per waiting id, on the wire
/// that id asked over.
///
/// The pool takes from two queues, not one. A frame whose envelope says
/// `"priority": "background"` — the tier that keeps the unfocused workspaces
/// warm — joins the background queue, and a free worker takes foreground first,
/// so the surface a human is looking at never queues behind a feed-wide pull.
/// At most [`BACKGROUND_WORKERS`] of the pool run background frames at once.
/// The fold crosses the two: a background read that matches a queued foreground
/// one is answered by it, and a foreground read that joins a background one
/// takes the fold to the foreground queue rather than inheriting its wait.
///
/// A read that arrives after its twin has started running is not folded into it —
/// it gets its own compute. The client asked at a moment the running answer
/// predates, and serving a snapshot older than the question is how a board goes
/// stale and stays stale.
pub(crate) struct Dispatcher {
    handler: FrameHandler,
    output_cleanup: watch::Sender<()>,
    sql: OnceLock<super::sql::ReadDispatcher>,
    observations: OnceLock<super::sql::ReadDispatcher>,
    /// The two shared pool queues, foreground and background. Both bounded: a
    /// full queue makes the read loop wait, and it waits per queue, so a flood
    /// of background pulls cannot fill the slot a foreground frame needs.
    jobs: [mpsc::Sender<QueuedWork>; 2],
    /// (session_id, term_id) → its serial lane. Behind its own lock, held
    /// only long enough to clone a lane's sender, so no lock crosses an await
    /// and every carrier can dispatch through one shared dispatcher.
    lanes: Mutex<HashMap<(String, String), mpsc::Sender<LaneMessage>>>,
    /// The reads queued but not yet started, by what they ask. Shared with the
    /// workers: a worker takes an entry out at the moment it starts computing,
    /// which is exactly the moment further arrivals must stop joining it.
    ///
    /// Every entry here has its marker in a queue already, or a worker holding
    /// that marker: an entry is made only with a queue slot in hand
    /// (`dispatch_to_pool`), so nothing can leave a fold in this map that no
    /// marker will ever drain — which is what an admitter aborted mid-wait
    /// used to leave, and every later twin of that read joined it and waited
    /// forever (task #128, round-2 review).
    folded_reads: Arc<Mutex<HashMap<ReadKey, FoldedRead>>>,
}

impl Dispatcher {
    pub(crate) fn memory_counts(&self) -> [(&'static str, Option<usize>); 4] {
        let slots_used =
            |index: usize| self.jobs[index].max_capacity() - self.jobs[index].capacity();
        [
            ("dispatch_foreground_slots_used", Some(slots_used(0))),
            ("dispatch_background_slots_used", Some(slots_used(1))),
            (
                "dispatch_terminal_lanes",
                self.lanes.try_lock().ok().map(|lanes| lanes.len()),
            ),
            (
                "dispatch_folded_reads",
                self.folded_reads.try_lock().ok().map(|reads| reads.len()),
            ),
        ]
    }

    pub(crate) fn new(handler: FrameHandler) -> Self {
        Self::with_capacity(handler, DISPATCH_QUEUE_DEPTH, DISPATCH_WORKERS)
    }

    pub(crate) fn with_capacity(handler: FrameHandler, queue_depth: usize, workers: usize) -> Self {
        let depth = queue_depth.max(1);
        let (foreground, foreground_rx) = mpsc::channel::<QueuedWork>(depth);
        let (background, background_rx) = mpsc::channel::<QueuedWork>(depth);
        // Two queues, many workers: whoever is free takes the next foreground
        // frame, and only a worker holding one of the background permits may
        // take a background one.
        let queues = Arc::new(Queues {
            foreground: tokio::sync::Mutex::new(foreground_rx),
            background: tokio::sync::Mutex::new(background_rx),
            background_slots: Arc::new(Semaphore::new(BACKGROUND_WORKERS)),
        });
        let folded_reads: Arc<Mutex<HashMap<ReadKey, FoldedRead>>> =
            Arc::new(Mutex::new(HashMap::new()));
        for _ in 0..workers.max(1) {
            tokio::spawn(work_loop(
                handler.clone(),
                Arc::clone(&queues),
                Arc::clone(&folded_reads),
            ));
        }
        let (output_cleanup, requests) = watch::channel(());
        tokio::spawn(output_cleanup_worker(handler.clone(), requests));
        Dispatcher {
            handler,
            output_cleanup,
            sql: OnceLock::new(),
            observations: OnceLock::new(),
            jobs: [foreground, background],
            lanes: Mutex::new(HashMap::new()),
            folded_reads,
        }
    }

    /// The handler these queues feed, for the frames the intake answers
    /// without queueing at all (`FrameIntake::accept`).
    pub(crate) fn handler(&self) -> FrameHandler {
        self.handler.clone()
    }

    pub(crate) fn schedule_output_cleanup(&self) {
        let _ = self.output_cleanup.send(());
    }

    pub(super) async fn dispatch_v2(
        &self,
        sender: SessionSender,
        job: super::sql::V2Job,
        arrived: WaitTimer,
    ) {
        match job.matched.operation.execution {
            crate::api::v2::Execution::SqlRead => {
                self.sql
                    .get_or_init(|| super::sql::ReadDispatcher::new(self.handler.clone()))
                    .dispatch_v2(sender, job, arrived)
                    .await
            }
        }
    }

    async fn dispatch_sql(&self, sender: SessionSender, frame: Frame, arrived: WaitTimer) {
        self.sql
            .get_or_init(|| super::sql::ReadDispatcher::new(self.handler.clone()))
            .dispatch(sender, frame, arrived)
            .await;
    }

    async fn dispatch_observation(&self, sender: SessionSender, frame: Frame, arrived: WaitTimer) {
        #[cfg(test)]
        self.handler
            .clock
            .mark_request(&frame, "executor_init_start", std::time::Instant::now());
        let lane = self
            .observations
            .get_or_init(|| super::sql::ReadDispatcher::new_observations(self.handler.clone()));
        #[cfg(test)]
        self.handler
            .clock
            .mark_request(&frame, "executor_init_end", std::time::Instant::now());
        lane.dispatch(sender, frame, arrived).await;
    }

    #[cfg(test)]
    pub(crate) fn observation_depths(&self) -> (usize, usize) {
        self.observations
            .get()
            .map_or((0, 0), super::sql::ReadDispatcher::depths)
    }

    pub(crate) fn prune_sql(&self) {
        if let Some(observations) = self.observations.get() {
            observations.prune();
        }
        if let Some(sql) = self.sql.get() {
            sql.prune();
        }
    }

    #[cfg(test)]
    pub(crate) fn sql_depths(&self) -> (usize, usize) {
        self.sql
            .get()
            .map_or((0, 0), super::sql::ReadDispatcher::depths)
    }

    /// The queue a frame of this priority joins.
    fn queue(&self, priority: Priority) -> &mpsc::Sender<QueuedWork> {
        match priority {
            Priority::Foreground => &self.jobs[0],
            Priority::Background => &self.jobs[1],
        }
    }

    /// Hand one decrypted request frame to a worker. Waits only when every
    /// worker is busy and the queue is full.
    #[cfg(test)]
    pub(crate) async fn dispatch(&self, sender: SessionSender, frame: Frame) {
        self.dispatch_since(sender, frame, WaitTimer::start()).await;
    }

    pub(crate) async fn dispatch_since(
        &self,
        sender: SessionSender,
        frame: Frame,
        arrived: WaitTimer,
    ) {
        // Refused here as well as at the handler (`run_handler`): a frame for
        // an ended opening must not so much as open a lane, since the lane
        // would outlive the session whose close already took its lanes away.
        let method = frame.payload["method"]
            .as_str()
            .unwrap_or(&frame.frame_type);
        if !sender.method_is_live(method) {
            return;
        }
        if let Err(error) = guard_management_request(
            self.handler.secret_management,
            method,
            &frame.payload["params"],
        ) {
            sender.push_reply(error.into_reply(frame.payload["id"].clone()));
            return;
        }
        #[cfg(test)]
        if self
            .handler
            .legacy_task_secret_request
            .is_some_and(|is_protected| is_protected(method, &frame.payload["params"]))
        {
            sender.push_reply(
                crate::api::ApiError::task_secret_writes_unsupported()
                    .into_reply(frame.payload["id"].clone()),
            );
            return;
        }
        if crate::api::effects::is_observation_read(&frame.payload) {
            self.dispatch_observation(sender, frame, arrived).await;
            return;
        }
        if crate::api::effects::is_sql_read(&frame.payload) {
            self.dispatch_sql(sender, frame, arrived).await;
            return;
        }
        #[cfg(test)]
        self.handler
            .clock
            .mark_request(&frame, "admitted", std::time::Instant::now());
        match ordered_lane(&sender, &frame) {
            // A terminal's frames are scheduled by its lane and by nothing else:
            // its stream is the client's own typing, never a background pull, and
            // a `priority` on one of them means nothing here.
            Some(key) => {
                let queued = self
                    .handler
                    .clock
                    .queued_since(Priority::Foreground, arrived);
                self.dispatch_in_order(key, sender, frame, queued).await;
            }
            None => {
                let priority = frame_priority(&frame);
                let queued = self.handler.clock.queued_since(priority, arrived);
                self.dispatch_to_pool(priority, sender, frame, queued).await;
            }
        }
    }

    /// Queue a terminal's frame on its serial lane. A terminal id is minted
    /// once and never reused, so its close is the last frame its lane can
    /// carry: letting the lane's sender go ends the lane once that close has
    /// run.
    async fn dispatch_in_order(
        &self,
        key: (String, String),
        sender: SessionSender,
        frame: Frame,
        queued: QueuedFrame,
    ) {
        let closing =
            frame.payload.get("method").and_then(Value::as_str) == Some(TERMINAL_CLOSE_METHOD);
        let _ = self
            .lane(key.clone())
            .send(LaneMessage::Run(Box::new(Job {
                sender,
                frame,
                queued,
            })))
            .await;
        if closing {
            self.lanes.lock().unwrap().remove(&key);
        }
    }

    /// Queue an independent frame for whichever worker is free, joining an
    /// identical read already waiting if there is one.
    ///
    /// The one wait here is for a queue slot, and it is the wait an admitter
    /// (`carrier::admit_in_order`) is aborted across when its wire closes.
    /// So the map of folds is touched on either side of that wait and never
    /// held across it: a read that can join a fold already in the queue joins
    /// it before the wait and needs no slot; one that has to head a fold takes
    /// its slot FIRST, and only then enters the map and sends its marker,
    /// back to back with no await between. Cancelled while it waits, it leaves
    /// nothing behind — `reserve` takes no slot when its future is dropped —
    /// and a fold is never in the map without the marker that drains it.
    async fn dispatch_to_pool(
        &self,
        priority: Priority,
        sender: SessionSender,
        frame: Frame,
        queued: QueuedFrame,
    ) {
        let Some(key) = read_key(&sender, &frame) else {
            let _ = self
                .queue(priority)
                .send(QueuedWork::Frame(Box::new(Job {
                    sender,
                    frame,
                    queued,
                })))
                .await;
            return;
        };
        let Some((sender, frame, queued)) =
            self.join_waiting_read(&key, priority, sender, frame, queued)
        else {
            return;
        };
        let Ok(slot) = self.queue(priority).reserve().await else {
            return;
        };
        if let Some(work) = self.fold_or_queue(key, priority, sender, frame, queued) {
            slot.send(work);
        }
    }

    /// Join a read to an identical one already waiting for a worker, if there
    /// is one with room and joining it costs the queue nothing. `None` when it
    /// joined; otherwise the frame is handed back to take a slot of its own —
    /// there is no fold, the fold is full, or the fold is a background one and
    /// this caller is foreground, which moves the fold to the foreground queue
    /// and needs a marker there.
    fn join_waiting_read(
        &self,
        key: &ReadKey,
        priority: Priority,
        sender: SessionSender,
        frame: Frame,
        queued: QueuedFrame,
    ) -> Option<(SessionSender, Frame, QueuedFrame)> {
        let mut folded_reads = self.folded_reads.lock().unwrap();
        match folded_reads.get_mut(key) {
            Some(waiting)
                if waiting.callers.len() < MAX_FOLDED_READS
                    && !(priority == Priority::Foreground
                        && waiting.priority == Priority::Background) =>
            {
                let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
                let joined = waiting.join(id, sender, frame, priority, queued);
                debug_assert!(matches!(joined, Folded::Joined));
                None
            }
            _ => Some((sender, frame, queued)),
        }
    }

    /// With a queue slot in hand: join the identical read waiting by now if
    /// there is one, else head a fold or, if the fold is full, queue the frame
    /// on its own. What comes back is what the slot carries; `None` is a join
    /// that needed no slot after all, and the slot goes back unused.
    fn fold_or_queue(
        &self,
        key: ReadKey,
        priority: Priority,
        sender: SessionSender,
        frame: Frame,
        queued: QueuedFrame,
    ) -> Option<QueuedWork> {
        match self.fold_into_queued_read(key.clone(), priority, sender, frame, queued) {
            Folded::Joined => None,
            Folded::Heads | Folded::Promoted => Some(QueuedWork::FoldedRead(key)),
            Folded::Overflowed(job) => Some(QueuedWork::Frame(job)),
        }
    }

    /// Join a read to an identical one already waiting for a worker, if there is
    /// one and it has room; else head a new fold.
    fn fold_into_queued_read(
        &self,
        key: ReadKey,
        priority: Priority,
        sender: SessionSender,
        frame: Frame,
        queued: QueuedFrame,
    ) -> Folded {
        let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
        let mut folded_reads = self.folded_reads.lock().unwrap();
        match folded_reads.get_mut(&key) {
            Some(waiting) if waiting.callers.len() < MAX_FOLDED_READS => {
                waiting.join(id, sender, frame, priority, queued)
            }
            // A full fold: this read takes a queue slot of its own, which is what
            // puts the caller back under the queue's bound.
            Some(_) => Folded::Overflowed(Box::new(Job {
                sender,
                frame,
                queued,
            })),
            None => {
                folded_reads.insert(
                    key,
                    FoldedRead {
                        sender: sender.clone(),
                        frame,
                        priority,
                        callers: vec![(id, sender)],
                        queued,
                    },
                );
                Folded::Heads
            }
        }
    }

    /// Test-only: how many folds are waiting for a worker.
    #[cfg(test)]
    pub(crate) fn folded_reads_waiting(&self) -> usize {
        self.folded_reads.lock().unwrap().len()
    }

    /// The lane for a terminal, started on first use.
    fn lane(&self, key: (String, String)) -> mpsc::Sender<LaneMessage> {
        self.lanes
            .lock()
            .unwrap()
            .entry(key)
            .or_insert_with(|| spawn_lane(self.handler.clone()))
            .clone()
    }

    /// Neutral openings retire without spawning one blocking cleanup per close.
    /// Domain output cleanup prunes closed proofs in one coalesced daemon pass.
    pub(crate) fn retire_opening(&self, session_id: &str) {
        self.prune_sql();
        self.lanes
            .lock()
            .unwrap()
            .retain(|(session, _), _| session != session_id);
        self.handler.clock.clients().forget(session_id);
    }

    /// A session ended: tell the app so it releases the session's attachments.
    ///
    /// This is the session's last frame and it is treated as one — it runs only
    /// after every frame that arrived before it, or an attach still sitting on a
    /// lane would register a sender into a session already closed and push
    /// terminal output at a browser that is gone. The output sweep is requested
    /// independently of draining these lanes. The carrier teardown that reports
    /// the end — the one a relay reconnect is queued behind — continues immediately.
    ///
    /// The frame goes out only if `still_ended` says so once the lanes have
    /// drained: the same id may have been opened again in the meantime, and
    /// what that session holds is not this end's to release.
    pub(crate) fn close_session(
        &self,
        session_id: &str,
        still_ended: impl FnOnce() -> bool + Send + 'static,
    ) {
        self.schedule_output_cleanup();
        self.prune_sql();
        let session_lanes: Vec<mpsc::Sender<LaneMessage>> = {
            let mut lanes = self.lanes.lock().unwrap();
            let keys: Vec<(String, String)> = lanes
                .keys()
                .filter(|(session, _)| session == session_id)
                .cloned()
                .collect();
            keys.iter().filter_map(|key| lanes.remove(key)).collect()
        };

        let handler = self.handler.clone();
        let session_id = session_id.to_string();
        tokio::spawn(async move {
            #[cfg(test)]
            {
                let ending = handler.clone();
                let ended_id = session_id.clone();
                let _ = tokio::task::spawn_blocking(move || (ending.session_end)(&ended_id)).await;
            }
            for lane in session_lanes {
                let (reply, wait) = tokio::sync::oneshot::channel();
                if lane.send(LaneMessage::Fence(reply)).await.is_ok() {
                    let _ = wait.await;
                }
                // Dropping the lane sender ends the lane once it has drained.
            }
            if !still_ended() {
                return;
            }
            let closed = Frame {
                session_id: session_id.clone(),
                message_id: String::new(),
                frame_type: CLOSE_FRAME_TYPE.into(),
                sender: SENDER_DEVICE.into(),
                created_at: String::new(),
                payload: Value::Null,
            };
            let sender = SessionSender::detached(&session_id);
            // No response: nobody is left to read one.
            let _ = tokio::task::spawn_blocking(move || handler.call(sender, closed)).await;
        });
    }
}

async fn output_cleanup_worker(handler: FrameHandler, mut requests: watch::Receiver<()>) {
    while requests.changed().await.is_ok() {
        while requests.has_changed().is_ok() {
            // All requests already present share this sweep. A close during
            // the sweep still wakes a fresh pass after the current one.
            drop(requests.borrow_and_update());
            let handler = handler.clone();
            match tokio::task::spawn_blocking(move || handler.cleanup_outputs()).await {
                Ok(Some(delay)) => tokio::time::sleep(delay).await,
                Ok(None) => break,
                Err(error) => {
                    eprintln!("cleanup bridge outputs: {error}");
                    break;
                }
            }
        }
    }
}

/// The two pool queues and the permits that bound the background one.
struct Queues {
    foreground: tokio::sync::Mutex<mpsc::Receiver<QueuedWork>>,
    background: tokio::sync::Mutex<mpsc::Receiver<QueuedWork>>,
    /// One permit per background frame that may be running. A worker holds its
    /// permit for as long as it runs the frame it took, so the pool never has
    /// more than [`BACKGROUND_WORKERS`] of them in flight.
    background_slots: Arc<Semaphore>,
}

/// One worker: take work, run it, repeat, until both queues are closed.
async fn work_loop(
    handler: FrameHandler,
    queues: Arc<Queues>,
    folded_reads: Arc<Mutex<HashMap<ReadKey, FoldedRead>>>,
) {
    // The permit, when there is one, lives exactly as long as the background
    // frame it admitted.
    while let Some((work, _permit)) = next_work(&queues).await {
        run_work(&handler, &folded_reads, work).await;
    }
}

/// The next frame this worker should run, and the background permit it needed
/// to take it.
///
/// Foreground first, always: the branches are biased, so a worker offered both
/// takes the frame somebody is waiting on. The background branch takes a permit
/// before it looks at its queue, which is what keeps six workers free — a worker
/// that cannot get a permit simply waits on foreground alone. Both branches are
/// cancel-safe (`recv` and `acquire_owned` both are), so the branch that loses
/// leaves neither a frame nor a permit behind.
async fn next_work(queues: &Arc<Queues>) -> Option<(QueuedWork, Option<OwnedSemaphorePermit>)> {
    tokio::select! {
        biased;
        work = next_of(&queues.foreground) => work.map(|work| (work, None)),
        taken = next_background(queues) => taken,
    }
}

async fn next_of(queue: &tokio::sync::Mutex<mpsc::Receiver<QueuedWork>>) -> Option<QueuedWork> {
    queue.lock().await.recv().await
}

async fn next_background(
    queues: &Arc<Queues>,
) -> Option<(QueuedWork, Option<OwnedSemaphorePermit>)> {
    let permit = Arc::clone(&queues.background_slots)
        .acquire_owned()
        .await
        .ok()?;
    Some((next_of(&queues.background).await?, Some(permit)))
}

/// Run one thing off a queue: a frame, or the marker standing for a fold.
async fn run_work(
    handler: &FrameHandler,
    folded_reads: &Mutex<HashMap<ReadKey, FoldedRead>>,
    work: QueuedWork,
) {
    match work {
        QueuedWork::Frame(job) => run_job(handler, *job).await,
        QueuedWork::FoldedRead(key) => {
            // Taking the entry out is what closes the fold: from here on, the
            // same read queues afresh behind us. A marker whose fold is already
            // gone — the second marker of a promoted fold — has nothing to run.
            let folded = folded_reads.lock().unwrap().remove(&key);
            if let Some(folded) = folded {
                run_folded_read(handler, folded).await;
            }
        }
    }
}

/// One serial lane: runs what it is sent, one at a time, in arrival order,
/// until its last sender is dropped.
fn spawn_lane(handler: FrameHandler) -> mpsc::Sender<LaneMessage> {
    let (tx, mut rx) = mpsc::channel::<LaneMessage>(LANE_QUEUE_DEPTH);
    tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            match message {
                LaneMessage::Run(job) => run_job(&handler, *job).await,
                LaneMessage::Fence(reply) => {
                    let _ = reply.send(());
                }
            }
        }
    });
    tx
}

/// The serial lane a frame belongs to, if its order is part of its meaning.
/// Terminal traffic — input, acks, resizes, attach and close — is a stream per
/// terminal per client; everything else is an independent request.
fn ordered_lane(sender: &SessionSender, frame: &Frame) -> Option<(String, String)> {
    if !matches!(
        frame.payload["method"].as_str(),
        Some("term.input" | "term.resize" | "term.ack" | "term.attach" | "term.close")
    ) {
        return None;
    }
    let term_id = frame
        .payload
        .get("params")
        .and_then(|params| params.get("term_id"))
        .and_then(Value::as_str)?;
    Some((sender.session_id().to_string(), term_id.to_string()))
}

/// The queue this frame asked for. See [`PRIORITY_FIELD`]: only the exact word
/// [`BACKGROUND_PRIORITY`] moves a frame out of the foreground queue.
fn frame_priority(frame: &Frame) -> Priority {
    match frame.payload.get(PRIORITY_FIELD).and_then(Value::as_str) {
        Some(BACKGROUND_PRIORITY) => Priority::Background,
        _ => Priority::Foreground,
    }
}

/// What this frame asks, if it is a read whose answer can serve another caller
/// asking the same thing. `None` for every other frame; the explicit terminal
/// method allowlist alone decides which requests belong to a lane.
///
/// The params go into the key as their JSON text. `serde_json` orders object keys
/// (its map is a `BTreeMap`), so two frames carrying the same params produce the
/// same text; were that ever to stop holding, the only effect is a fold that does
/// not happen — equal text always means equal params, never the reverse.
fn read_key(sender: &SessionSender, frame: &Frame) -> Option<ReadKey> {
    let method = frame.payload.get("method").and_then(Value::as_str)?;
    if !COALESCED_READ_METHODS.contains(&method) {
        return None;
    }
    let params = frame
        .payload
        .get("params")
        .cloned()
        .unwrap_or_else(|| json!({}));
    Some((
        sender.session_id().to_string(),
        method.to_string(),
        params.to_string(),
    ))
}

/// Run one read for every caller that asked it: compute once, then push that one
/// result back under each waiting request id, on the wire that id asked over.
async fn run_folded_read(handler: &FrameHandler, folded: FoldedRead) {
    let FoldedRead {
        sender: _,
        frame,
        mut callers,
        queued,
        priority: _,
    } = folded;
    callers.retain(|(_, caller)| caller.read_is_live());
    let Some(sender) = callers
        .iter()
        .max_by_key(|(_, caller)| caller.request_order())
        .map(|(_, caller)| {
            caller
                .clone()
                .for_fold(callers.iter().map(|(_, caller)| caller.clone()).collect())
        })
    else {
        return;
    };
    #[cfg(test)]
    let observed = handler.clock.request_frame(&frame);
    #[cfg(test)]
    handler
        .clock
        .mark_request(&frame, "lane_pop", std::time::Instant::now());
    let answer = match run_handler(handler, &sender, frame, queued).await {
        None => return,
        Some(Ok(payload)) => payload,
        Some(Err(_)) => json!({ "ok": false, "error": "handler failed" }).into(),
    };
    for (id, caller) in callers {
        let mut for_caller = answer.payload.clone();
        match for_caller.as_object_mut() {
            // The handler stamped the running frame's id; each caller needs its
            // own, or its `pending` entry never resolves.
            Some(payload) => {
                payload.insert("id".into(), id);
            }
            None => continue,
        }
        #[cfg(test)]
        handler
            .clock
            .mark_observed(&observed, "reply_start", std::time::Instant::now());
        #[cfg(test)]
        caller.push_observed(for_caller, &handler.clock, &observed, true);
        #[cfg(not(test))]
        caller.push_read_reply(for_caller);
        #[cfg(test)]
        handler
            .clock
            .mark_observed(&observed, "reply_enqueued", std::time::Instant::now());
    }
    answer.after_reply.start();
}

/// Run one frame's handler and push its answer. A handler that panicked (or a
/// runtime shutting down) is answered too: a client that never hears back
/// waits forever.
async fn run_job(handler: &FrameHandler, job: Job) {
    let Job {
        sender,
        frame,
        queued,
    } = job;
    let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
    let read_fenced = super::requires_read_interest(
        frame.payload["method"]
            .as_str()
            .unwrap_or(&frame.frame_type),
    );
    #[cfg(test)]
    let observed = handler.clock.request_frame(&frame);
    #[cfg(test)]
    handler
        .clock
        .mark_request(&frame, "lane_pop", std::time::Instant::now());
    match run_handler(handler, &sender, frame, queued).await {
        None => {}
        Some(Ok(FrameReply {
            payload,
            after_reply,
        })) => {
            #[cfg(test)]
            handler
                .clock
                .mark_observed(&observed, "reply_start", std::time::Instant::now());
            #[cfg(test)]
            sender.push_observed(payload, &handler.clock, &observed, read_fenced);
            #[cfg(not(test))]
            if read_fenced {
                sender.push_read_reply(payload);
            } else {
                sender.push_reply(payload);
            }
            #[cfg(test)]
            handler
                .clock
                .mark_observed(&observed, "reply_enqueued", std::time::Instant::now());
            after_reply.start();
        }
        Some(Err(_)) => {
            let error = json!({ "id": id, "ok": false, "error": "handler failed" });
            if read_fenced {
                sender.push_read_reply(error);
            } else {
                sender.push_reply(error);
            }
        }
    }
}

/// The one place a handler is invoked, and so the one place this rule is
/// written: **nothing runs for a session after its close**. A frame admitted
/// while its session was open and taken off a lane, the pool or a fold after
/// that session ended is dropped here, whatever it asked — the close was the
/// session's last frame, and a `session.hello` or a `term.attach` run behind
/// it would register the session into a bus or a terminal it has left.
///
/// `None` is that refusal. Otherwise the handler's answer, or the join error of
/// a handler that panicked.
///
/// Blocking, not async: a handler takes the app mutex and may sit in libgit2
/// for seconds. On a runtime worker that would block the read loop and the
/// writer with it — the very thing the queue exists to prevent.
async fn run_handler(
    handler: &FrameHandler,
    sender: &SessionSender,
    frame: Frame,
    queued: QueuedFrame,
) -> Option<Result<FrameReply, tokio::task::JoinError>> {
    let method = frame.payload["method"]
        .as_str()
        .unwrap_or(&frame.frame_type);
    if !sender.method_is_live(method) {
        return None;
    }
    let handler = handler.clone();
    let answering = sender.clone();
    Some(
        tokio::task::spawn_blocking(move || handler.run_with_reply_work(queued, answering, frame))
            .await,
    )
}

#[cfg(test)]
mod dispatcher_tests {
    use super::*;
    use crate::carrier::OutboundEnvelope;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc as blocking_channel;
    use std::sync::Mutex;
    use std::time::Duration;

    fn request(id: u64, method: &str, params: Value) -> Frame {
        Frame {
            session_id: "s".into(),
            message_id: format!("m-{id}"),
            frame_type: "data".into(),
            sender: "client".into(),
            created_at: String::new(),
            payload: json!({ "id": id, "method": method, "params": params }),
        }
    }

    #[test]
    fn direct_calls_use_the_snapshot_service() {
        let handler = FrameHandler::new(FrameClock::new(), |_, _, _| {
            panic!("snapshot must not enter the mutable application dispatcher")
        })
        .with_snapshot_reads(
            |frame| json!({"id":frame.payload["id"], "ok":true, "result":{"snapshot":true}}),
        );
        let answer = handler.call(
            SessionSender::detached("snapshot"),
            request(1, "board.list", json!({})),
        );
        assert_eq!(answer["result"]["snapshot"], true);
    }

    /// Wait for the next push on an observable session, decoded.
    async fn next_push(
        rx: &mut mpsc::UnboundedReceiver<OutboundEnvelope>,
        key: &str,
        within: Duration,
    ) -> Value {
        let outbound = tokio::time::timeout(within, rx.recv())
            .await
            .expect("a response arrives in time")
            .expect("the session channel is open");
        SessionSender::decrypt_push(key, &outbound)
    }

    /// How long a test waits for something it expects to happen. Generous on
    /// purpose: these tests assert an order of events, never a speed, so the
    /// deadline only has to outlast a loaded machine.
    const PATIENTLY: Duration = Duration::from_secs(10);

    /// The test half of a handler gate. A gated handler announces that it is
    /// running and then blocks until [`HandlerGate::release`] lets it go, so a
    /// test can say "the other frame overtook this one" as a fact about order
    /// rather than a bet on wall-clock time.
    struct HandlerGate {
        held: blocking_channel::Receiver<()>,
        release: blocking_channel::Sender<()>,
    }

    /// The handler half of a gate, captured by the handler closure.
    struct GatedHandler {
        held: blocking_channel::SyncSender<()>,
        release: Mutex<blocking_channel::Receiver<()>>,
    }

    impl HandlerGate {
        fn new() -> (Self, GatedHandler) {
            let (held_tx, held_rx) = blocking_channel::sync_channel(1);
            let (release_tx, release_rx) = blocking_channel::channel();
            (
                HandlerGate {
                    held: held_rx,
                    release: release_tx,
                },
                GatedHandler {
                    held: held_tx,
                    release: Mutex::new(release_rx),
                },
            )
        }

        /// Block until the gated handler is running. Fails the test rather than
        /// hanging it if the dispatcher never gets there.
        fn wait_until_held(&self) {
            self.held
                .recv_timeout(PATIENTLY)
                .expect("the gated handler is running");
        }

        fn release(&self) {
            self.release
                .send(())
                .expect("the gated handler is waiting to be released");
        }
    }

    impl GatedHandler {
        /// Occupy this worker until the test releases us.
        fn hold(&self) {
            self.held.send(()).expect("the test is still watching");
            // Only ever one frame is held at a time, so blocking while holding
            // the lock is the point: the worker running us stays occupied.
            let _ = self.release.lock().unwrap().recv();
        }
    }

    /// Teardown bookkeeping is fast by construction: a lane whose handler is
    /// wedged fills up, and a carrier ending must not park behind it — the relay
    /// reconnect that follows is what would never happen. The close itself still
    /// arrives, once the lane has drained.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_close_does_not_wait_behind_a_saturated_lane() {
        let (gate, gated) = HandlerGate::new();
        let closed = Arc::new(AtomicBool::new(false));
        let handler: FrameHandler = {
            let closed = closed.clone();
            FrameHandler::new(
                crate::timing::FrameClock::new(),
                move |_sender, frame, _timer| {
                    if frame.frame_type == CLOSE_FRAME_TYPE {
                        closed.store(true, Ordering::SeqCst);
                    } else if frame.payload["id"] == 0 {
                        gated.hold();
                    }
                    json!({ "ok": true })
                },
            )
        };
        let dispatcher = Arc::new(Dispatcher::with_capacity(handler, 16, 4));
        let (sender, _rx, _key) = SessionSender::observable("s-wedged");

        let dispatched = Arc::new(AtomicUsize::new(0));
        let feeding = tokio::spawn({
            let dispatcher = dispatcher.clone();
            let dispatched = dispatched.clone();
            async move {
                for id in 0..(LANE_QUEUE_DEPTH as u64 + 8) {
                    dispatcher
                        .dispatch(
                            sender.clone(),
                            request(id, "term.input", json!({ "term_id": "term-1" })),
                        )
                        .await;
                    dispatched.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        gate.wait_until_held();
        tokio::time::timeout(PATIENTLY, async {
            while dispatched.load(Ordering::SeqCst) <= LANE_QUEUE_DEPTH {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the wedged lane fills up");

        let closing = dispatcher.clone();
        tokio::time::timeout(
            PATIENTLY,
            tokio::task::spawn_blocking(move || closing.close_session("s-wedged", || true)),
        )
        .await
        .expect("the close does not wait on the lane it is tearing down")
        .expect("the closing thread finished");

        gate.release();
        tokio::time::timeout(PATIENTLY, async {
            while !closed.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the session's close reached the handler once the lane drained");
        feeding.abort();
    }

    /// The incident in one test: a handler that takes seconds must not keep the
    /// next frame from being handled. Frames are dispatched from one task (as the
    /// read loop does), so a stall here is a stall of the socket.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_slow_handler_does_not_hold_up_the_next_frame() {
        let (gate, gated) = HandlerGate::new();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                if frame.payload["method"] == "slow" {
                    gated.hold();
                }
                json!({ "id": frame.payload["id"], "ok": true })
            },
        );
        let dispatcher = Dispatcher::with_capacity(handler, 8, 4);

        let (slow_sender, mut slow_rx, slow_key) = SessionSender::observable("s-slow");
        let (fast_sender, mut fast_rx, fast_key) = SessionSender::observable("s-fast");

        dispatcher
            .dispatch(slow_sender, request(1, "slow", json!({})))
            .await;
        dispatcher
            .dispatch(fast_sender, request(2, "fast", json!({})))
            .await;
        gate.wait_until_held();

        let fast = next_push(&mut fast_rx, &fast_key, PATIENTLY).await;
        assert_eq!(
            fast["id"], 2,
            "the fast frame answered while the slow one ran"
        );
        assert!(
            slow_rx.try_recv().is_err(),
            "the slow handler is still running — this is what the fast frame overtook"
        );

        gate.release();
        let slow = next_push(&mut slow_rx, &slow_key, PATIENTLY).await;
        assert_eq!(slow["id"], 1, "the slow frame still gets its answer");
    }

    /// Terminal input and acks are a stream: their order is the client's meaning.
    /// Frames carrying the same `term_id` run one at a time, in arrival order,
    /// even while independent frames run beside them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn frames_for_one_terminal_keep_their_order() {
        let seen: Arc<Mutex<Vec<u64>>> = Arc::new(Mutex::new(Vec::new()));
        let recorder = seen.clone();
        let (gate, gated) = HandlerGate::new();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                let id = frame.payload["id"].as_u64().unwrap_or_default();
                // The first frame is the held one: without a serial lane the ones
                // behind it would finish first and record out of order.
                if id == 0 {
                    gated.hold();
                }
                recorder.lock().unwrap().push(id);
                json!({ "id": id, "ok": true })
            },
        );
        let dispatcher = Dispatcher::with_capacity(handler, 64, 8);

        let (sender, mut rx, key) = SessionSender::observable("s-1");
        for id in 0..12u64 {
            dispatcher
                .dispatch(
                    sender.clone(),
                    request(id, "term.input", json!({ "term_id": "term-1" })),
                )
                .await;
        }
        // A second terminal is a second lane: it answers without waiting for the
        // held frame ahead of it on the first.
        let (other, mut other_rx, other_key) = SessionSender::observable("s-1");
        dispatcher
            .dispatch(
                other,
                request(99, "term.input", json!({ "term_id": "term-2" })),
            )
            .await;
        gate.wait_until_held();

        let overtaking = next_push(&mut other_rx, &other_key, PATIENTLY).await;
        assert_eq!(
            overtaking["id"], 99,
            "a different terminal runs concurrently"
        );
        assert!(
            rx.try_recv().is_err(),
            "nothing on the first terminal answered past the frame that is still running"
        );

        gate.release();
        for id in 0..12u64 {
            let answered = next_push(&mut rx, &key, PATIENTLY).await;
            assert_eq!(answered["id"], id, "responses come back in order");
        }
        let on_the_lane: Vec<u64> = seen
            .lock()
            .unwrap()
            .iter()
            .copied()
            .filter(|id| *id != 99)
            .collect();
        assert_eq!(
            on_the_lane,
            (0..12).collect::<Vec<u64>>(),
            "handlers ran in arrival order"
        );
    }

    /// `term.input` and `term.ack` are the pairing the protocol names: an ack the
    /// bridge handles before the input it acknowledges is flow control run
    /// backwards. Interleaved on one terminal, the two methods share a lane and
    /// run in arrival order — even with a slow frame at the head and idle workers
    /// that would happily run the acks early.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn input_and_ack_on_one_terminal_stay_in_arrival_order() {
        let seen: Arc<Mutex<Vec<(u64, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let recorder = seen.clone();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                let id = frame.payload["id"].as_u64().unwrap_or_default();
                let method = frame.payload["method"].as_str().unwrap_or_default();
                // The input at the head is slow: were the acks behind it dispatched
                // to the shared pool, the idle workers would record them first.
                if id == 0 {
                    std::thread::sleep(Duration::from_millis(300));
                }
                recorder.lock().unwrap().push((id, method.to_string()));
                json!({ "id": id, "ok": true })
            },
        );
        let dispatcher = Dispatcher::with_capacity(handler, 64, 8);

        let (sender, mut rx, key) = SessionSender::observable("s-1");
        let sent: Vec<(u64, String)> = (0..12u64)
            .map(|id| {
                let method = if id % 2 == 0 {
                    "term.input"
                } else {
                    "term.ack"
                };
                (id, method.to_string())
            })
            .collect();
        for (id, method) in &sent {
            dispatcher
                .dispatch(
                    sender.clone(),
                    request(*id, method, json!({ "term_id": "term-1" })),
                )
                .await;
        }

        for (id, _) in &sent {
            let answered = next_push(&mut rx, &key, Duration::from_secs(5)).await;
            assert_eq!(answered["id"], *id, "responses come back in arrival order");
        }
        assert_eq!(
            *seen.lock().unwrap(),
            sent,
            "input and ack handlers ran in arrival order on the shared lane"
        );
    }

    /// A flood parks in a bounded queue: once it is full the dispatch call waits
    /// instead of growing memory without end.
    ///
    /// Each frame here asks a different question (`page` differs), so none of them
    /// folds into another — the bound is what is being tested, not the fold.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_full_queue_makes_the_caller_wait() {
        let blocked = Arc::new(AtomicBool::new(true));
        let gate = blocked.clone();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                while gate.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                json!({ "id": frame.payload["id"], "ok": true })
            },
        );
        // One worker, two waiting slots: the fourth frame has nowhere to go.
        let dispatcher = Dispatcher::with_capacity(handler, 2, 1);
        let (sender, mut rx, key) = SessionSender::observable("s-flood");

        for id in 0..3u64 {
            tokio::time::timeout(
                Duration::from_millis(500),
                dispatcher.dispatch(
                    sender.clone(),
                    request(id, "board.list", json!({ "page": id })),
                ),
            )
            .await
            .expect("the worker and the queue take the first three");
        }
        assert!(
            tokio::time::timeout(
                Duration::from_millis(200),
                dispatcher.dispatch(
                    sender.clone(),
                    request(3, "board.list", json!({ "page": 3 }))
                )
            )
            .await
            .is_err(),
            "a full queue holds the caller instead of accepting without limit"
        );

        blocked.store(false, Ordering::SeqCst);
        tokio::time::timeout(
            Duration::from_secs(5),
            dispatcher.dispatch(sender, request(4, "board.list", json!({ "page": 4 }))),
        )
        .await
        .expect("a drained queue takes frames again");
        let answered = next_push(&mut rx, &key, Duration::from_secs(5)).await;
        assert_eq!(answered["id"], 0, "the queued work still ran");
    }

    /// A fold costs no queue slot, so it must carry its own bound: without one, a
    /// client stuck in a reconnect loop could park unbounded frames in it and get
    /// back the memory growth the bounded queue exists to prevent. Past the cap a
    /// read queues normally, where the queue's own limit holds the caller.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_fold_stops_growing_and_hands_the_overflow_back_to_the_queue() {
        let gate = Arc::new(AtomicBool::new(true));
        let computed: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let (started, mut started_rx) = mpsc::unbounded_channel();
        let handler = counting_handler(gate.clone(), computed.clone(), started);
        let dispatcher = Dispatcher::with_capacity(handler, 256, 1);
        let (sender, mut rx, key) = SessionSender::observable("s-flood");

        dispatcher
            .dispatch(sender.clone(), request(0, "hold", json!({})))
            .await;
        tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .expect("the only worker is busy");

        let overflowing = MAX_FOLDED_READS as u64 + 2;
        for id in 1..=overflowing {
            dispatcher
                .dispatch(sender.clone(), request(id, "board.list", json!({})))
                .await;
        }
        // Read the fold while the worker is still held, but assert after letting
        // it go: a `hold` handler left spinning by a panicking assertion hangs the
        // whole test binary at runtime shutdown instead of failing.
        let folded_now: usize = dispatcher
            .folded_reads
            .lock()
            .unwrap()
            .values()
            .map(|folded| folded.callers.len())
            .sum();
        gate.store(false, Ordering::SeqCst);
        assert_eq!(folded_now, MAX_FOLDED_READS, "the fold stops at its cap");

        let mut ids = answered_ids(&mut rx, &key, overflowing as usize + 1).await;
        ids.sort_by_key(|id| id.as_u64().unwrap_or_default());
        assert_eq!(
            ids,
            (0..=overflowing).map(Value::from).collect::<Vec<Value>>(),
            "the two that overflowed the fold are answered too"
        );
        assert_eq!(
            computed.lock().unwrap().len(),
            3,
            "one compute for the fold, one for each read that overflowed it"
        );
    }

    /// A terminal's lane lives as long as the terminal: the close still runs, and
    /// nothing is left behind for an id that will never be minted again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_closed_terminal_leaves_no_lane_behind() {
        let (ran, mut ran_rx) = mpsc::unbounded_channel::<u64>();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                let _ = ran.send(frame.payload["id"].as_u64().unwrap_or_default());
                json!({ "ok": true })
            },
        );
        let dispatcher = Dispatcher::with_capacity(handler, 8, 2);
        let (sender, _rx, _key) = SessionSender::observable("s-term");

        dispatcher
            .dispatch(
                sender.clone(),
                request(1, "term.input", json!({ "term_id": "term-1" })),
            )
            .await;
        assert_eq!(
            dispatcher.lanes.lock().unwrap().len(),
            1,
            "the terminal has a lane"
        );

        dispatcher
            .dispatch(
                sender,
                request(2, "term.close", json!({ "term_id": "term-1" })),
            )
            .await;
        assert!(
            dispatcher.lanes.lock().unwrap().is_empty(),
            "the lane goes with the terminal"
        );

        let mut ran_ids = Vec::new();
        for _ in 0..2 {
            ran_ids.push(
                tokio::time::timeout(Duration::from_secs(5), ran_rx.recv())
                    .await
                    .expect("both frames ran")
                    .expect("the channel is open"),
            );
        }
        assert_eq!(ran_ids, vec![1, 2], "the close ran, after the input");
    }

    /// Handlers run on blocking threads now, and a handler that opens a terminal
    /// spawns its output pump onto the runtime (a pump that fails to start is
    /// silently a terminal with no output). The runtime must still be reachable
    /// from there.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_handler_can_still_spawn_onto_the_runtime() {
        let (spawned, mut spawned_rx) = mpsc::unbounded_channel::<&'static str>();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, _frame, _timer| {
                let reachable = tokio::runtime::Handle::try_current().is_ok();
                if reachable {
                    let spawned = spawned.clone();
                    tokio::spawn(async move {
                        let _ = spawned.send("pump");
                    });
                }
                json!({ "ok": reachable })
            },
        );
        let dispatcher = Dispatcher::with_capacity(handler, 4, 2);

        let (sender, mut rx, key) = SessionSender::observable("s-pump");
        dispatcher
            .dispatch(sender, request(1, "term.create", json!({})))
            .await;

        let answered = next_push(&mut rx, &key, Duration::from_secs(5)).await;
        assert_eq!(
            answered["ok"], true,
            "the runtime is reachable from a handler"
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), spawned_rx.recv())
                .await
                .expect("the spawned task ran"),
            Some("pump")
        );
    }

    /// A handler that blocks until `gate` is cleared, recording every method it
    /// was asked to compute and answering with the caller's id.
    fn counting_handler(
        gate: Arc<AtomicBool>,
        computed: Arc<Mutex<Vec<(String, Value)>>>,
        started: mpsc::UnboundedSender<()>,
    ) -> FrameHandler {
        FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                let method = frame.payload["method"].as_str().unwrap_or("").to_string();
                let params = frame.payload["params"].clone();
                if method == "hold" {
                    let _ = started.send(());
                    while gate.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                } else {
                    computed.lock().unwrap().push((method, params));
                }
                json!({ "id": frame.payload["id"], "ok": true, "result": { "served": true } })
            },
        )
    }

    /// Collect `count` answers off one session, as ids.
    async fn answered_ids(
        rx: &mut mpsc::UnboundedReceiver<OutboundEnvelope>,
        key: &str,
        count: usize,
    ) -> Vec<Value> {
        let mut ids = Vec::new();
        for _ in 0..count {
            ids.push(next_push(rx, key, Duration::from_secs(5)).await["id"].clone());
        }
        ids
    }

    /// The tail of the incident: after a stall, hundreds of identical `board.list`
    /// polls sit queued and the old bridge answered every one with a full
    /// recompute. Now the queue holds one of them: it is computed once and every
    /// caller that asked for it gets that answer.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn identical_queued_reads_are_computed_once_and_answered_to_every_caller() {
        let gate = Arc::new(AtomicBool::new(true));
        let computed: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let (started, mut started_rx) = mpsc::unbounded_channel();
        let handler = counting_handler(gate.clone(), computed.clone(), started);
        // One worker: the hold occupies it, so every read below waits in the queue.
        let dispatcher = Dispatcher::with_capacity(handler, 256, 1);
        let (sender, mut rx, key) = SessionSender::observable("s-poll");

        dispatcher
            .dispatch(sender.clone(), request(0, "hold", json!({})))
            .await;
        tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .expect("the only worker is busy before the reads queue behind it");

        for id in 1..=40u64 {
            dispatcher
                .dispatch(sender.clone(), request(id, "board.list", json!({})))
                .await;
        }
        gate.store(false, Ordering::SeqCst);

        let mut ids = answered_ids(&mut rx, &key, 41).await;
        ids.sort_by_key(|id| id.as_u64().unwrap_or_default());
        assert_eq!(
            ids,
            (0..=40u64).map(Value::from).collect::<Vec<Value>>(),
            "every poller gets an answer — a dropped frame is an RPC that times out in the browser"
        );
        assert_eq!(
            *computed.lock().unwrap(),
            vec![("board.list".to_string(), json!({}))],
            "forty identical polls cost one recompute"
        );
    }

    /// Coalescing folds together only requests whose answer is the same answer:
    /// same client, same method, same params. Anything else is its own compute.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn reads_are_folded_together_only_when_client_method_and_params_all_match() {
        let gate = Arc::new(AtomicBool::new(true));
        let computed: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let (started, mut started_rx) = mpsc::unbounded_channel();
        let handler = counting_handler(gate.clone(), computed.clone(), started);
        // Exercise the held ordinary pool; Git observations have an independent lane.
        let dispatcher = Dispatcher::with_capacity(handler, 256, 1);
        let (one, mut one_rx, one_key) = SessionSender::observable("s-one");
        let (two, mut two_rx, two_key) = SessionSender::observable("s-two");

        dispatcher
            .dispatch(one.clone(), request(0, "hold", json!({})))
            .await;
        tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .expect("the only worker is busy");

        for id in 1..=3u64 {
            // Same client, same params: one compute.
            dispatcher
                .dispatch(
                    one.clone(),
                    request(id, "project.list", json!({ "p": "a" })),
                )
                .await;
            // Same client, different params: a different answer, its own compute.
            dispatcher
                .dispatch(
                    one.clone(),
                    request(id + 10, "project.list", json!({ "p": "b" })),
                )
                .await;
            // A different client asking the same thing: its own compute, because a
            // client's answer is pushed into its own session.
            dispatcher
                .dispatch(
                    two.clone(),
                    request(id + 20, "project.list", json!({ "p": "a" })),
                )
                .await;
        }
        gate.store(false, Ordering::SeqCst);

        let mut on_one = answered_ids(&mut one_rx, &one_key, 7).await;
        on_one.sort_by_key(|id| id.as_u64().unwrap_or_default());
        assert_eq!(
            on_one,
            vec![0u64, 1, 2, 3, 11, 12, 13]
                .into_iter()
                .map(Value::from)
                .collect::<Vec<Value>>()
        );
        let mut on_two = answered_ids(&mut two_rx, &two_key, 3).await;
        on_two.sort_by_key(|id| id.as_u64().unwrap_or_default());
        assert_eq!(
            on_two,
            vec![21u64, 22, 23]
                .into_iter()
                .map(Value::from)
                .collect::<Vec<Value>>()
        );

        let mut ran: Vec<String> = computed
            .lock()
            .unwrap()
            .iter()
            .map(|(method, params)| format!("{method} {params}"))
            .collect();
        ran.sort();
        assert_eq!(
            ran,
            vec![
                "project.list {\"p\":\"a\"}".to_string(),
                "project.list {\"p\":\"a\"}".to_string(),
                "project.list {\"p\":\"b\"}".to_string(),
            ],
            "three distinct answers, three computes — one per (client, method, params)"
        );
    }

    /// A verb that changes something means what it says every time it is said.
    /// Two `git.commit` frames are two commits; folding them would silently drop
    /// work the human asked for.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_verb_that_changes_something_is_never_folded() {
        let gate = Arc::new(AtomicBool::new(true));
        let computed: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let (started, mut started_rx) = mpsc::unbounded_channel();
        let handler = counting_handler(gate.clone(), computed.clone(), started);
        let dispatcher = Dispatcher::with_capacity(handler, 256, 1);
        let (sender, mut rx, key) = SessionSender::observable("s-writer");

        dispatcher
            .dispatch(sender.clone(), request(0, "hold", json!({})))
            .await;
        tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .expect("the only worker is busy");

        for id in 1..=5u64 {
            dispatcher
                .dispatch(
                    sender.clone(),
                    request(id, "git.commit", json!({ "message": "same" })),
                )
                .await;
        }
        gate.store(false, Ordering::SeqCst);

        let _ = answered_ids(&mut rx, &key, 6).await;
        assert_eq!(
            computed.lock().unwrap().len(),
            5,
            "every commit runs — a write is never folded into the one before it"
        );
    }

    /// A session's close is its last word: it runs after the frames that arrived
    /// before it, so an attach can never register into an already-closed session.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_close_waits_for_the_frames_ahead_of_it() {
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let recorder = seen.clone();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                if frame.frame_type == CLOSE_FRAME_TYPE {
                    recorder.lock().unwrap().push(CLOSE_FRAME_TYPE.into());
                    return json!({ "ok": true });
                }
                std::thread::sleep(Duration::from_millis(200));
                recorder
                    .lock()
                    .unwrap()
                    .push(frame.payload["id"].to_string());
                json!({ "ok": true })
            },
        );
        let dispatcher = Dispatcher::with_capacity(handler, 16, 4);

        let (sender, _rx, _key) = SessionSender::observable("s-closing");
        dispatcher
            .dispatch(
                sender.clone(),
                request(1, "term.attach", json!({ "term_id": "term-1" })),
            )
            .await;
        dispatcher.close_session("s-closing", || true);

        for _ in 0..100 {
            if seen.lock().unwrap().len() == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(
            *seen.lock().unwrap(),
            vec!["1".to_string(), CLOSE_FRAME_TYPE.to_string()],
            "the close ran last"
        );
    }

    /// The race a second carrier makes real: a session's end has taken its
    /// lanes, and a frame for that session — admitted while it was still open
    /// — is dispatched behind it. It never runs: the close was the session's
    /// last frame, and an attach run after it would register a sender into a
    /// session that is gone.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_lane_frame_admitted_before_the_end_never_runs_after_it() {
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let recorder = seen.clone();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                let ran = if frame.frame_type == CLOSE_FRAME_TYPE {
                    CLOSE_FRAME_TYPE.to_string()
                } else {
                    frame.payload["id"].to_string()
                };
                recorder.lock().unwrap().push(ran);
                json!({ "ok": true })
            },
        );
        let dispatcher = Dispatcher::with_capacity(handler, 16, 4);
        let (sender, _rx, _key) = SessionSender::observable("s-ended");
        dispatcher
            .dispatch(
                sender.clone(),
                request(1, "term.attach", json!({ "term_id": "term-1" })),
            )
            .await;
        for _ in 0..100 {
            if !seen.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        sender.opening_ended();
        dispatcher.close_session("s-ended", || true);
        dispatcher
            .dispatch(
                sender.clone(),
                request(2, "term.attach", json!({ "term_id": "term-1" })),
            )
            .await;

        for _ in 0..100 {
            if seen.lock().unwrap().contains(&CLOSE_FRAME_TYPE.to_string()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            *seen.lock().unwrap(),
            vec!["1".to_string(), CLOSE_FRAME_TYPE.to_string()],
            "the attach dispatched behind the close was never run"
        );
    }

    /// The same race for a frame that names no terminal, so it waits in the
    /// pool rather than on a lane: taken by a worker after the session ended,
    /// it never runs. `session.hello` is the one that matters — run behind the
    /// close it would subscribe a session that is gone to every change event
    /// for the life of the carrier.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_pooled_frame_admitted_before_the_end_never_runs_after_it() {
        a_queued_frame_never_runs_after_its_session_ended("session.hello").await;
    }

    /// And for a read that waits in a fold rather than as a frame of its own.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_folded_read_admitted_before_the_end_never_runs_after_it() {
        a_queued_frame_never_runs_after_its_session_ended("board.list").await;
    }

    /// A terminal frame for an opening that has ended opens no lane: the
    /// session's close took its lanes away, and a lane opened after that is
    /// one nothing ever closes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_terminal_frame_for_an_ended_opening_opens_no_lane() {
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            |_sender, _frame, _timer| json!({ "ok": true }),
        );
        let dispatcher = Dispatcher::with_capacity(handler, 4, 1);
        let (sender, _rx, _key) = SessionSender::observable("s-ended");
        sender.opening_ended();
        dispatcher
            .dispatch(
                sender,
                request(1, "term.input", json!({ "term_id": "t-1", "data": "" })),
            )
            .await;
        assert!(
            dispatcher.lanes.lock().unwrap().is_empty(),
            "no lane for a session that is gone"
        );
    }

    /// Queue `method` behind a held worker — the only one — end the session,
    /// close it, let the worker go, and check the frame's handler never ran.
    async fn a_queued_frame_never_runs_after_its_session_ended(method: &str) {
        let (gate, gated) = HandlerGate::new();
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let recorder = seen.clone();
        let handler: FrameHandler = FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                if frame.payload["method"] == "hold" {
                    gated.hold();
                }
                let ran = if frame.frame_type == CLOSE_FRAME_TYPE {
                    CLOSE_FRAME_TYPE.to_string()
                } else {
                    frame.payload["method"].as_str().unwrap_or("").to_string()
                };
                recorder.lock().unwrap().push(ran);
                json!({ "ok": true })
            },
        );
        let dispatcher = Dispatcher::with_capacity(handler, 16, 1);
        let (sender, _rx, _key) = SessionSender::observable("s-ended");
        dispatcher
            .dispatch(sender.clone(), request(0, "hold", json!({})))
            .await;
        gate.wait_until_held();
        dispatcher
            .dispatch(sender.clone(), request(1, method, json!({})))
            .await;

        sender.opening_ended();
        dispatcher.close_session("s-ended", || true);
        gate.release();

        for _ in 0..100 {
            if seen.lock().unwrap().contains(&CLOSE_FRAME_TYPE.to_string()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        let mut ran = seen.lock().unwrap().clone();
        ran.sort();
        assert_eq!(
            ran,
            vec![CLOSE_FRAME_TYPE.to_string(), "hold".to_string()],
            "the {method} queued behind the close never ran"
        );
    }

    /// A background frame says so in its envelope; everything else is
    /// foreground by omission.
    fn background_request(id: u64, method: &str, params: Value) -> Frame {
        let mut frame = request(id, method, params);
        frame.payload["priority"] = json!("background");
        frame
    }

    /// A handler that parks every `hold` frame on an [`OffLockGate`], so a test
    /// can keep an exact number of workers occupied and count who got in.
    fn gated_by(gate: crate::test_support::off_lock::OffLockGate) -> FrameHandler {
        FrameHandler::new(
            crate::timing::FrameClock::new(),
            move |_sender, frame, _timer| {
                if frame.payload["method"] == "hold" {
                    gate.arrive();
                }
                json!({ "id": frame.payload["id"], "ok": true })
            },
        )
    }

    /// The wedge this step exists for: the background tier pulls a whole feed at
    /// once, and the surface the human is looking at must not queue behind it.
    /// Eight background frames arrive; two occupy workers, six wait, and the
    /// foreground `board.list` is answered while every one of them is still held.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_foreground_read_answers_while_eight_background_frames_wait() {
        let (gate, held) = crate::test_support::off_lock::OffLockGate::new();
        let handler = gated_by(gate);
        let clock = Arc::clone(&handler.clock);
        let dispatcher = Dispatcher::with_capacity(handler, 256, DISPATCH_WORKERS);
        let (sender, mut rx, key) = SessionSender::observable("s-priority");

        for id in 1..=8u64 {
            dispatcher
                .dispatch(sender.clone(), background_request(id, "hold", json!({})))
                .await;
        }
        for _ in 0..BACKGROUND_WORKERS {
            held.wait_for_arrival();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !held.has_pending_arrival(),
            "a background frame never occupies a third worker"
        );
        let stats = clock.stats();
        assert_eq!(
            stats["queues"]["background"]["depth"], 6,
            "six background frames wait for one of the two slots: {stats}"
        );

        dispatcher
            .dispatch(sender.clone(), request(9, "board.list", json!({})))
            .await;
        let answer = next_push(&mut rx, &key, SLOW_FRAME).await;
        assert_eq!(
            answer["id"], 9,
            "the foreground read overtook the whole background queue"
        );

        for _ in 0..8 {
            held.release();
        }
        for _ in 0..8 {
            next_push(&mut rx, &key, PATIENTLY).await;
        }
    }

    /// Terminal traffic is a stream per terminal, scheduled by its lane and by
    /// nothing else: a `priority` on a terminal frame changes nothing, even with
    /// every background slot taken.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_terminal_lane_is_unaffected_by_priority() {
        let (gate, held) = crate::test_support::off_lock::OffLockGate::new();
        let dispatcher = Dispatcher::with_capacity(gated_by(gate), 256, BACKGROUND_WORKERS);
        let (sender, mut rx, key) = SessionSender::observable("s-lane");

        for id in 1..=BACKGROUND_WORKERS as u64 {
            dispatcher
                .dispatch(sender.clone(), background_request(id, "hold", json!({})))
                .await;
        }
        for _ in 0..BACKGROUND_WORKERS {
            held.wait_for_arrival();
        }

        dispatcher
            .dispatch(
                sender.clone(),
                background_request(9, "term.input", json!({ "term_id": "t1" })),
            )
            .await;
        assert_eq!(
            next_push(&mut rx, &key, PATIENTLY).await["id"],
            9,
            "the terminal's lane ran it whatever its envelope claimed"
        );

        for _ in 0..BACKGROUND_WORKERS {
            held.release();
        }
    }

    /// The fold is about the question, not about who is in a hurry: a background
    /// pull that matches a read already queued is answered by it, for one compute.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_background_read_folds_into_a_queued_foreground_one() {
        let gate = Arc::new(AtomicBool::new(true));
        let computed: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let (started, mut started_rx) = mpsc::unbounded_channel();
        let handler = counting_handler(gate.clone(), computed.clone(), started);
        // Exercise the held ordinary pool; Git observations have an independent lane.
        let dispatcher = Dispatcher::with_capacity(handler, 256, 1);
        let (sender, mut rx, key) = SessionSender::observable("s-cross-fold");

        dispatcher
            .dispatch(sender.clone(), request(0, "hold", json!({})))
            .await;
        tokio::time::timeout(Duration::from_secs(5), started_rx.recv())
            .await
            .expect("the only worker is busy");

        dispatcher
            .dispatch(sender.clone(), request(1, "board.list", json!({})))
            .await;
        dispatcher
            .dispatch(
                sender.clone(),
                background_request(2, "board.list", json!({})),
            )
            .await;
        gate.store(false, Ordering::SeqCst);

        let mut ids = answered_ids(&mut rx, &key, 3).await;
        ids.sort_by_key(|id| id.as_u64().unwrap_or_default());
        assert_eq!(ids, vec![json!(0), json!(1), json!(2)]);
        assert_eq!(
            *computed.lock().unwrap(),
            vec![("board.list".to_string(), json!({}))],
            "the background pull cost no second compute"
        );
    }

    /// The other direction of the same fold: a foreground read that joins a
    /// background one must not inherit its wait. The fold moves to the
    /// foreground queue, where a free worker takes it at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_foreground_read_joining_a_background_fold_is_answered_at_once() {
        let (gate, held) = crate::test_support::off_lock::OffLockGate::new();
        let dispatcher = Dispatcher::with_capacity(gated_by(gate), 256, BACKGROUND_WORKERS + 1);
        let (sender, mut rx, key) = SessionSender::observable("s-promote");

        for id in 1..=BACKGROUND_WORKERS as u64 {
            dispatcher
                .dispatch(sender.clone(), background_request(id, "hold", json!({})))
                .await;
        }
        for _ in 0..BACKGROUND_WORKERS {
            held.wait_for_arrival();
        }

        // No background slot is free, so this one waits in the background queue.
        dispatcher
            .dispatch(
                sender.clone(),
                background_request(8, "board.list", json!({})),
            )
            .await;
        dispatcher
            .dispatch(sender.clone(), request(9, "board.list", json!({})))
            .await;

        let mut ids = answered_ids(&mut rx, &key, 2).await;
        ids.sort_by_key(|id| id.as_u64().unwrap_or_default());
        assert_eq!(
            ids,
            vec![json!(8), json!(9)],
            "the promoted fold answered both callers with the workers still held"
        );

        for _ in 0..BACKGROUND_WORKERS {
            held.release();
        }
    }

    use crate::timing::{recording_clock, SLOW_FRAME};
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stats_count_the_frames_waiting_for_a_worker() {
        let (gate, gated) = HandlerGate::new();
        let handler = FrameHandler::new(FrameClock::new(), move |_sender, frame, _timer| {
            if frame.payload["method"] == "held" {
                gated.hold();
            }
            json!({ "id": frame.payload["id"], "ok": true })
        });
        let clock = Arc::clone(&handler.clock);
        // One worker: everything behind the held frame waits.
        let dispatcher = Dispatcher::with_capacity(handler, 8, 1);
        let (sender, mut rx, key) = SessionSender::observable("s-depth");

        dispatcher
            .dispatch(sender.clone(), request(1, "held", json!({})))
            .await;
        gate.wait_until_held();
        assert_eq!(clock.stats()["queue_depth"], 0, "the held frame is running");

        for id in 2..5u64 {
            dispatcher
                .dispatch(sender.clone(), request(id, "waiting", json!({ "n": id })))
                .await;
        }
        assert_eq!(clock.stats()["queue_depth"], 3);

        gate.release();
        for _ in 0..4 {
            next_push(&mut rx, &key, PATIENTLY).await;
        }
        assert_eq!(clock.stats()["queue_depth"], 0, "the queue drained");
        assert_eq!(clock.stats()["frames_served"], 4);
    }

    /// The browser's clock starts when it sends, so a frame that sat in the queue
    /// is slow however fast its handler was. Its record — and its one line — must
    /// say so, or every stall reads as "the handler was fine".
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_frame_that_waited_for_a_worker_counts_the_wait_as_its_own() {
        let (clock, lines) = recording_clock();
        let (gate, gated) = HandlerGate::new();
        let handler = FrameHandler::new(clock.clone(), move |_sender, frame, _timer| {
            if frame.payload["method"] == "held" {
                gated.hold();
            }
            json!({ "id": frame.payload["id"], "ok": true })
        });
        let dispatcher = Dispatcher::with_capacity(handler, 8, 1);
        let (sender, mut rx, key) = SessionSender::observable("s-queued");

        dispatcher
            .dispatch(sender.clone(), request(1, "held", json!({})))
            .await;
        gate.wait_until_held();
        dispatcher
            .dispatch(sender.clone(), request(2, "tasks.columns", json!({})))
            .await;
        // Longer than SLOW_FRAME, and spent entirely in the queue: the read's
        // handler itself does nothing but answer.
        tokio::time::sleep(SLOW_FRAME + Duration::from_millis(20)).await;
        gate.release();
        for _ in 0..2 {
            next_push(&mut rx, &key, PATIENTLY).await;
        }

        let stats = clock.stats();
        assert!(
            stats["methods"]["tasks.columns"]["max_ms"]
                .as_f64()
                .unwrap()
                >= 200.0,
            "the queue wait belongs to the frame that waited: {stats}"
        );
        let lines = lines.lock().unwrap();
        assert!(
            lines
                .iter()
                .any(|line| line.starts_with("slow frame tasks.columns ")),
            "the frame that waited logged its own line: {lines:?}"
        );
    }

    /// A read that folds into one already waiting costs the queue nothing — the
    /// depth must report the one slot they share, not one per caller.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn folded_reads_cost_the_queue_one_slot() {
        let (gate, gated) = HandlerGate::new();
        let handler = FrameHandler::new(FrameClock::new(), move |_sender, frame, _timer| {
            if frame.payload["method"] == "held" {
                gated.hold();
            }
            json!({ "id": frame.payload["id"], "ok": true })
        });
        let clock = Arc::clone(&handler.clock);
        let dispatcher = Dispatcher::with_capacity(handler, 8, 1);
        let (sender, mut rx, key) = SessionSender::observable("s-fold");

        dispatcher
            .dispatch(sender.clone(), request(1, "held", json!({})))
            .await;
        gate.wait_until_held();
        for id in 2..6u64 {
            dispatcher
                .dispatch(sender.clone(), request(id, "board.list", json!({})))
                .await;
        }
        assert_eq!(
            clock.stats()["queue_depth"],
            1,
            "four identical reads wait on one queue slot"
        );

        gate.release();
        for _ in 0..5 {
            next_push(&mut rx, &key, PATIENTLY).await;
        }
        assert_eq!(clock.stats()["queue_depth"], 0);
        assert_eq!(
            clock.stats()["methods"]["board.list"]["served"],
            1,
            "one compute answered all four"
        );
    }

    /// Wait for `condition`, or fail the test rather than hang it.
    async fn until(mut condition: impl FnMut() -> bool) {
        tokio::time::timeout(PATIENTLY, async {
            while !condition() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the condition was reached in time");
    }

    /// The round-2 review's reproduction (task #128): a wire's admitter is
    /// aborted while it waits for a queue slot with a folded read in hand.
    /// What it was admitting must vanish with it — not stay in the fold map
    /// as an entry no marker will ever drain, which every later twin of the
    /// read from a surviving wire would join and wait on forever.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_read_whose_admission_is_cancelled_leaves_no_fold_behind() {
        let (gate, gated) = HandlerGate::new();
        let handler = FrameHandler::new(FrameClock::new(), move |_sender, frame, _timer| {
            if frame.payload["method"] == "held" {
                gated.hold();
            }
            json!({ "id": frame.payload["id"], "ok": true })
        });
        let clock = Arc::clone(&handler.clock);
        let dispatcher = Arc::new(Dispatcher::with_capacity(handler, 1, 1));
        let (lost, _lost_rx, _) = SessionSender::observable("s-fold");
        let (kept, mut kept_rx, kept_key) = SessionSender::observable("s-fold");

        // One frame held by the worker, one filling the queue.
        dispatcher
            .dispatch(lost.clone(), request(1, "held", json!({})))
            .await;
        gate.wait_until_held();
        dispatcher
            .dispatch(lost.clone(), request(2, "filler", json!({})))
            .await;
        // The wire's admitter, parked at the queue's door with a read.
        let admitting = {
            let (dispatcher, lost) = (Arc::clone(&dispatcher), lost.clone());
            tokio::spawn(async move {
                dispatcher
                    .dispatch(lost, request(3, "board.list", json!({})))
                    .await
            })
        };
        until(|| clock.stats()["queue_depth"] == 2).await;

        // The wire closes: its admitter is aborted mid-wait.
        admitting.abort();
        let _ = admitting.await;
        assert_eq!(
            dispatcher.folded_reads_waiting(),
            0,
            "a read whose admission was cancelled heads no fold"
        );

        gate.release();
        until(|| clock.stats()["queue_depth"] == 0).await;
        // The surviving wire asks the same question, and is answered.
        dispatcher
            .dispatch(kept.clone(), request(4, "board.list", json!({})))
            .await;
        let answer = next_push(&mut kept_rx, &kept_key, PATIENTLY).await;
        assert_eq!(answer["id"], 4, "{answer}");
        assert_eq!(dispatcher.folded_reads_waiting(), 0);
    }

    /// A fold's answer goes to every caller on the wire that caller asked
    /// over — not to whichever wire the newest of them used. Two wires, one
    /// session: the read that heads the fold and the read that joins it are
    /// each answered where they came from.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn each_folded_caller_is_answered_on_its_own_wire() {
        let (gate, gated) = HandlerGate::new();
        let handler = FrameHandler::new(FrameClock::new(), move |_sender, frame, _timer| {
            if frame.payload["method"] == "held" {
                gated.hold();
            }
            json!({ "id": frame.payload["id"], "ok": true })
        });
        let dispatcher = Dispatcher::with_capacity(handler, 8, 1);
        let (one, mut one_rx, one_key) = SessionSender::observable("s-fold");
        let (two, mut two_rx, two_key) = SessionSender::observable("s-fold");

        dispatcher
            .dispatch(one.clone(), request(1, "held", json!({})))
            .await;
        gate.wait_until_held();
        dispatcher
            .dispatch(one.clone(), request(2, "board.list", json!({})))
            .await;
        dispatcher
            .dispatch(two.clone(), request(3, "board.list", json!({})))
            .await;
        gate.release();

        let mut on_one = Vec::new();
        for _ in 0..2 {
            on_one.push(next_push(&mut one_rx, &one_key, PATIENTLY).await["id"].clone());
        }
        assert_eq!(
            on_one,
            vec![json!(1), json!(2)],
            "wire one hears its own two answers"
        );
        let on_two = next_push(&mut two_rx, &two_key, PATIENTLY).await;
        assert_eq!(
            on_two["id"], 3,
            "wire two hears the answer to the read it joined with"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_fold_keeps_older_intake_from_another_carrier() {
        reordered_carrier_intakes(Priority::Foreground).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_promoted_fold_keeps_older_intake_from_another_carrier() {
        reordered_carrier_intakes(Priority::Background).await;
    }

    async fn reordered_carrier_intakes(creator_priority: Priority) {
        let (gate, gated) = HandlerGate::new();
        let clock = FrameClock::new();
        let handler = FrameHandler::new(clock.clone(), move |_sender, frame, _timer| {
            if frame.payload["id"] == 0 {
                gated.hold();
            }
            json!({ "id": frame.payload["id"], "computed_for": frame.payload["id"] })
        });
        let dispatcher = Dispatcher::with_capacity(handler, 8, 1);
        let (older, mut older_rx, older_key) = SessionSender::observable("s-reordered");
        let (newer, mut newer_rx, newer_key) = SessionSender::observable("s-reordered");
        dispatcher
            .dispatch(newer.clone(), request(0, "capture.cancel", json!({})))
            .await;
        gate.wait_until_held();

        // The two carriers have independent admission queues. Stamp the older
        // intake first, but deliver it to dispatch only after the newer one
        // has created a fold. Exercise both the slot-free and promotion joins.
        let older_intake = WaitTimer::start();
        let minimum_age = WaitTimer::start();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut creator = request(2, "board.list", json!({}));
        creator.payload["priority"] = json!(creator_priority.label());
        dispatcher.dispatch(newer, creator).await;
        dispatcher
            .dispatch_since(older, request(1, "board.list", json!({})), older_intake)
            .await;
        let waiting = clock.stats();
        let minimum_ms = minimum_age.elapsed().as_secs_f64() * 1000.0;
        gate.release();

        assert_reordered_replies(&mut newer_rx, &newer_key, &mut older_rx, &older_key).await;
        assert_fold_accounting(&waiting, &clock.stats(), minimum_ms);
    }

    async fn assert_reordered_replies(
        newer_rx: &mut mpsc::UnboundedReceiver<OutboundEnvelope>,
        newer_key: &str,
        older_rx: &mut mpsc::UnboundedReceiver<OutboundEnvelope>,
        older_key: &str,
    ) {
        assert_eq!(next_push(newer_rx, newer_key, PATIENTLY).await["id"], 0);
        let new_answer = next_push(newer_rx, newer_key, PATIENTLY).await;
        let old_answer = next_push(older_rx, older_key, PATIENTLY).await;
        assert_eq!(new_answer["id"], 2);
        assert_eq!(old_answer["id"], 1);
        assert_eq!(new_answer["computed_for"], 1);
        assert_eq!(old_answer["computed_for"], 1);
    }

    fn assert_fold_accounting(waiting: &Value, completed: &Value, minimum_ms: f64) {
        assert_eq!(waiting["queue_depth"], 1);
        assert_eq!(waiting["queues"]["foreground"]["depth"], 1);
        assert_eq!(waiting["queues"]["background"]["depth"], 0);
        assert_eq!(completed["queue_depth"], 0);
        let method = &completed["methods"]["board.list"];
        assert_eq!(method["served"], 1);
        assert_eq!(method["queued"]["count"], 1);
        assert!(
            method["queued"]["sum_ms"].as_f64().unwrap() >= minimum_ms - 0.001,
            "{method}; oldest intake had already waited {minimum_ms} ms before release"
        );
    }
}
