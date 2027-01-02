//! The session-control lane (#1549): `session.hello`, `changes.subscribe`
//! and `changes.unsubscribe`, answered without the app mutex and outside the
//! ordinary dispatch pool.
//!
//! These are what a reconnecting client sends first, and a client that
//! cannot get them through cannot paint a push. Each needs the session's
//! own sender and a few services that live beside `AppState`, not in it: the
//! greeting snapshot, the update admission gate, the change bus, the
//! worktree watchers, the committed facts and the per-session push
//! registry. So both intakes — HTTP's `submit` and a WebRTC wire's `accept`
//! — hand them here before anything that could wait for the app.
//!
//! Presence shares this intake but has its own bounded worker. Its SQLite
//! save can wait without tying up greeting or subscription processing.
//!
//! One thread runs the three control verbs in arrival order. Hello, subscribe
//! and unsubscribe apply in the order it sent them. Its queue is bounded:
//! past [`QUEUE_DEPTH`] a request is refused `busy`, which is safe because
//! each verb is idempotent and the client retries. A subscribe whose kinds
//! need a worktree watcher waits for one reconcile pass, as it did on the
//! drain, on a second thread that answers every waiter of a pass at once.
//! A waiter not answered within [`RECONCILE_WAIT`] is refused `busy` and its
//! registration withdrawn, so a client that gives up holds nothing it was
//! told it does not have — unless it already asked again for the same id.
//!
//! The one thing here that can need the app is a `project_source` scope the
//! committed facts do not list yet. That takes the app mutex only if it is
//! free at that instant and is refused `busy` otherwise: this thread never
//! waits for the app, so nothing queued behind it does either.

use crate::app::AppMutex;
use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::facts::FactsHandle;
use super::session_pushes::{PushSources, SessionPushes};
use super::watchers::WorktreeWatchers;
use super::AppState;
use crate::api::clients::DeclaredClient;
use crate::api::v1::changes::{
    refused, source_refused, Subscribed, UnsubscribeParams, Unsubscribed,
};
use crate::api::ApiError;
use crate::changes::{ChangeBus, Kind, KindNames, Scope, SubscriptionSpec};
use crate::execution::CallContext as SessionSender;
use crate::timing::{FrameClock, Priority, WaitTimer};
use crate::transport::Frame;
use crate::update::{AdmissionGate, AdmissionLease};

/// Requests waiting for the lane thread before a new one is refused `busy`.
pub(in crate::app) const QUEUE_DEPTH: usize = 256;
/// Subscribers waiting on the reconcile before a new one is refused `busy`.
pub(in crate::app) const MAX_RECONCILE_WAITERS: usize = 256;
/// How long a subscribe waits for its watcher before it is refused `busy`.
pub(in crate::app) const RECONCILE_WAIT: Duration = Duration::from_secs(5);

const BUSY: &str = "Build is busy reconnecting other clients. Try again in a moment.";
const ENDED: &str = "request authorization has ended";
const EVENTS_ENDED: &str = "application event binding has ended";

fn control_refused(method: &str, reason: &'static str, error: ApiError) -> ApiError {
    if method == "changes.subscribe" {
        return refused(reason, error);
    }
    error
}

/// The verbs this lane answers. A frame carrying write metadata stays on the
/// ordinary path, which owns write receipts.
pub(crate) fn answers(frame: &Frame) -> bool {
    frame.frame_type != crate::transport::CLOSE_FRAME_TYPE
        && frame.payload.get("write").is_none()
        && matches!(
            frame.payload["method"].as_str(),
            Some("session.hello" | "changes.subscribe" | "changes.unsubscribe" | "user.present")
        )
}

/// Everything the lane needs, captured when the handler is built.
pub(in crate::app) struct ControlServices {
    pub(in crate::app) admission: Option<Arc<AdmissionGate>>,
    pub(in crate::app) greeting: Value,
    peers: Arc<super::PeersSlot>,
    presence: super::session_summaries::Presence,
    context: super::read_context::ReadContextSlot,
    store: Option<crate::store::Store>,
    pub(in crate::app) pushes: Arc<SessionPushes>,
    pub(in crate::app) sources: PushSources,
    pub(in crate::app) bus: Arc<ChangeBus>,
    pub(in crate::app) watchers: Arc<WorktreeWatchers>,
    pub(in crate::app) facts: FactsHandle,
    pub(in crate::app) state: Weak<AppMutex>,
    pub(in crate::app) clock: Arc<FrameClock>,
}

/// One request handed to the lane.
struct Job {
    sender: SessionSender,
    frame: Frame,
    arrived: WaitTimer,
    /// The runtime of the intake that took it: the greeting's pushes run there.
    runtime: Option<tokio::runtime::Handle>,
}

/// A subscribe waiting for its watcher, still admitted.
struct Waiter {
    /// Which registration this is, against [`Waiting::latest`].
    generation: u64,
    id: Value,
    sender: SessionSender,
    spec: SubscriptionSpec,
    deadline: Instant,
    _lease: Option<AdmissionLease>,
}

#[derive(Default)]
struct Waiting {
    /// Waiters the next pass will answer.
    next: Vec<Waiter>,
    /// Waiters the running pass will answer.
    running: Vec<Waiter>,
    /// Failed passes return their waiters to the lane. Only the lane may
    /// withdraw a registration, in order with replacements and expiry.
    failed: Vec<Waiter>,
    /// The newest lane request for each (session, subscription id) that has
    /// a waiter, so an expired waiter withdraws its registration only while
    /// no later request has replaced it.
    latest: HashMap<(String, String), u64>,
    generations: u64,
}

/// A subscription's key across requests.
fn key(sender: &SessionSender, subscription_id: &str) -> (String, String) {
    (sender.session_id().to_string(), subscription_id.to_string())
}

impl Waiting {
    /// Make a new waiter for `key` its newest request.
    fn wait_on(&mut self, key: (String, String)) -> u64 {
        self.generations += 1;
        self.latest.insert(key, self.generations);
        self.generations
    }

    /// A request that does not wait replaced whatever was waiting for `key`.
    fn supersede(&mut self, key: &(String, String)) {
        self.latest.remove(key);
    }

    /// Whether `waiter` is still its subscription's newest request; forgets
    /// the key once it is.
    fn settle(&mut self, waiter: &Waiter) -> bool {
        let key = key(&waiter.sender, &waiter.spec.id);
        let newest = self.latest.get(&key) == Some(&waiter.generation);
        if newest {
            self.latest.remove(&key);
        }
        newest
    }

    fn len(&self) -> usize {
        self.next.len() + self.running.len() + self.failed.len()
    }

    fn earliest_deadline(&self) -> Option<Instant> {
        self.next
            .iter()
            .chain(&self.running)
            .map(|waiter| waiter.deadline)
            .min()
    }

    fn take_refused(&mut self, now: Instant) -> Vec<Waiter> {
        let mut expired = std::mem::take(&mut self.failed);
        if self
            .earliest_deadline()
            .is_none_or(|deadline| deadline > now)
        {
            return expired;
        }
        for list in [&mut self.next, &mut self.running] {
            let (late, waiting): (Vec<_>, Vec<_>) =
                list.drain(..).partition(|waiter| waiter.deadline <= now);
            *list = waiting;
            expired.extend(late);
        }
        expired
    }
}

/// The reconcile thread's doorbell and the waiters it answers.
#[derive(Default)]
struct Reconciles {
    waiting: Mutex<Waiting>,
    rung: Condvar,
}

impl Reconciles {
    fn waiting(&self) -> std::sync::MutexGuard<'_, Waiting> {
        self.waiting
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// The lane: its bounded queue and the services behind it.
pub(crate) struct SessionControl {
    /// None wakes the lane to handle a failed reconcile pass.
    jobs: SyncSender<Option<Job>>,
    presence: SyncSender<Option<Job>>,
    #[cfg(test)]
    reconciles: Arc<Reconciles>,
}

impl SessionControl {
    /// Start the control, presence and reconciliation threads. They end when the handler holding the
    /// lane is gone.
    pub(in crate::app) fn start(services: ControlServices) -> Arc<Self> {
        Self::start_with(services, QUEUE_DEPTH, RECONCILE_WAIT)
    }

    pub(in crate::app) fn start_with(
        services: ControlServices,
        depth: usize,
        reconcile_wait: Duration,
    ) -> Arc<Self> {
        let (jobs, queued) = sync_channel(depth);
        let reconciles = Arc::new(Reconciles::default());
        let lane = Arc::new(Lane {
            services,
            reconciles: Arc::clone(&reconciles),
            reconcile_wait,
        });
        let (presence, arrivals) = sync_channel(depth);
        let worker = Arc::clone(&lane);
        std::thread::Builder::new()
            .name("user-presence".into())
            .spawn(move || {
                for job in arrivals.into_iter().flatten() {
                    worker.run_job(job);
                }
            })
            .expect("the presence thread starts");
        let reconciler = Arc::downgrade(&lane);
        let control = Arc::new(Self {
            jobs,
            presence,
            #[cfg(test)]
            reconciles,
        });
        // The reconciler must not keep the job channel open on shutdown.
        let wake = Arc::downgrade(&control);
        std::thread::Builder::new()
            .name("session-control".into())
            .spawn(move || lane.run(&queued))
            .expect("the session-control thread starts");
        std::thread::Builder::new()
            .name("session-control-reconcile".into())
            .spawn(move || reconcile_loop(&reconciler, &wake))
            .expect("the session-control reconcile thread starts");
        control
    }

    /// Take `frame` if it is one of the lane's, answering through `sender`.
    /// Never waits: a full lane answers `busy` at once.
    pub(crate) fn offer(
        &self,
        sender: &SessionSender,
        frame: &Frame,
        arrived: WaitTimer,
    ) -> Result<(), WaitTimer> {
        if !answers(frame) {
            return Err(arrived);
        }
        let method = frame.payload["method"].as_str().unwrap_or_default();
        if !sender.method_is_live(method) {
            return Ok(());
        }
        let job = Job {
            sender: sender.clone(),
            frame: frame.clone(),
            arrived,
            runtime: tokio::runtime::Handle::try_current().ok(),
        };
        let queue = if method == "user.present" {
            &self.presence
        } else {
            &self.jobs
        };
        if queue.try_send(Some(job)).is_err() {
            let id = frame.payload["id"].clone();
            let error = control_refused(method, "control_queue_full", ApiError::busy(BUSY));
            sender.push_reply(error.into_reply(id));
        }
        Ok(())
    }
}

struct Lane {
    services: ControlServices,
    reconciles: Arc<Reconciles>,
    reconcile_wait: Duration,
}

/// What a request's handling came to.
enum Outcome {
    Answered(Result<Value, ApiError>),
    /// Waiting on the reconciler, which answers it.
    Waiting,
}

impl Lane {
    fn run(self: Arc<Self>, queued: &Receiver<Option<Job>>) {
        loop {
            let wait = self.until_next_deadline();
            match queued.recv_timeout(wait) {
                Ok(Some(job)) => self.run_job(job),
                Ok(None) | Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            self.refuse_waiters();
        }
        // The handler is gone; nobody will ring for the waiters again.
        self.reconciles.rung.notify_all();
    }

    fn until_next_deadline(&self) -> Duration {
        let waiting = self.reconciles.waiting();
        waiting
            .earliest_deadline()
            .map_or(Duration::from_secs(3600), |at| {
                at.saturating_duration_since(Instant::now())
            })
    }

    /// Refuse expired waiters and failed passes together. A replacement
    /// wins even if it arrived while the failed pass was running.
    fn refuse_waiters(&self) {
        let mut waiting = self.reconciles.waiting();
        let refused_waiters = waiting.take_refused(Instant::now());
        let withdraw: Vec<_> = refused_waiters.iter().map(|w| waiting.settle(w)).collect();
        drop(waiting);
        let mut changed = false;
        for (waiter, newest) in refused_waiters.into_iter().zip(withdraw) {
            guard_request(&waiter.sender, &waiter.id, || {
                if newest {
                    self.services
                        .bus
                        .unsubscribe_one_scoped(&waiter.sender, &waiter.spec.id);
                    changed = true;
                }
                let error = refused("watcher_reconcile", ApiError::busy(BUSY));
                waiter
                    .sender
                    .push_reply(error.into_reply(waiter.id.clone()));
            });
        }
        if changed {
            self.services.watchers.wake();
        }
    }

    fn run_job(&self, job: Job) {
        let sender = job.sender.clone();
        let id = job.frame.payload["id"].clone();
        guard_request(&sender, &id, || self.answer(job));
    }

    fn answer(&self, job: Job) {
        let Job {
            sender,
            frame,
            arrived,
            runtime,
        } = job;
        let method = frame.payload["method"].as_str().unwrap_or_default();
        // Nothing runs for a session after its close (`run_handler`).
        if !sender.method_is_live(method) {
            return;
        }
        let _timer = self
            .services
            .clock
            .queued_since(Priority::Foreground, arrived)
            .start(method);
        let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
        let params = frame
            .payload
            .get("params")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let outcome = match self.admit(&sender) {
            Err(error) => Outcome::Answered(Err(control_refused(method, "admission", error))),
            Ok(lease) => match method {
                "session.hello" => Outcome::Answered(self.hello(&sender, &params, runtime)),
                "user.present" => Outcome::Answered(self.present(&params)),
                "changes.subscribe" => self.subscribe(&id, &sender, &params, lease),
                _ => Outcome::Answered(self.unsubscribe(&sender, &params)),
            },
        };
        if let Outcome::Answered(result) = outcome {
            sender.push_reply(crate::api::reply(id, result));
        }
    }

    /// The update handoff closes admission for these verbs as for any other.
    fn admit(&self, sender: &SessionSender) -> Result<Option<AdmissionLease>, ApiError> {
        let lease = match &self.services.admission {
            Some(gate) => Some(
                gate.try_enter()
                    .ok_or_else(|| ApiError::busy("bridge update handoff in progress"))?,
            ),
            None => None,
        };
        if !sender.execution_is_live() {
            return Err(ApiError::unavailable(ENDED));
        }
        Ok(lease)
    }

    /// See [`super::runtime::terminals::session_hello`], whose answer this
    /// is: the greeting snapshot, and the session's pushes.
    fn hello(
        &self,
        sender: &SessionSender,
        params: &Value,
        runtime: Option<tokio::runtime::Handle>,
    ) -> Result<Value, ApiError> {
        let mut greeting = self.services.greeting.clone();
        greeting["bridge_epoch"] = json!(sender.bridge_epoch());
        let v2 = crate::api::v2::REQUEST_FRAMING_CAPABILITY;
        if params["resource_protocol"] == v2
            && sender.is_clear_app()
            && sender.verified_device().is_some()
            && self.services.store.is_some()
        {
            if let Some(capabilities) = greeting["capabilities"].as_array_mut() {
                capabilities.push(json!(v2));
                capabilities
                    .extend(crate::api::v2::operations().map(|operation| json!(operation.id)));
            }
            self.application_hello(sender, params, &mut greeting);
        }
        self.services
            .peers
            .get()
            .advertise_peer_features(sender, &mut greeting);
        if sender.has_events() {
            self.services
                .pushes
                .subscribe(&self.services.sources, sender, runtime.as_ref());
        }
        self.services.clock.clients().record(
            sender.session_id(),
            DeclaredClient::from_hello_params(params),
        );
        sender.opening().mark_greeted();
        Ok(greeting)
    }

    fn application_hello(&self, sender: &SessionSender, params: &Value, greeting: &mut Value) {
        if params["application_events"] != crate::application_events::rtc::CAPABILITY {
            return;
        }
        let Some(database) = greeting["journal_incarnation"].as_str() else {
            return;
        };
        if let Some(hello) =
            self.services
                .bus
                .rtc_events
                .greet(sender, database, params["changed_data"] == true)
        {
            greeting["application_events"] = hello;
        }
    }

    fn present(&self, params: &Value) -> Result<Value, ApiError> {
        use super::session_summaries::{now_ms, persist_activity};
        let services = &self.services;
        let updated = {
            let context = services
                .context
                .load_full()
                .ok_or_else(|| ApiError::unavailable("presence context unavailable"))?;
            let projects = context.presence_projects()?;
            crate::api::v1::parse_params::<crate::api::v1::NoParams>(params)?;
            services.presence.observe(now_ms(), || {
                for project in projects {
                    services.bus.note_tasks(project, &[]);
                }
            })
        };
        persist_activity(services.store.as_ref(), updated);
        to_value(crate::api::v1::board::UserPresent {
            user_session: services.presence.view(),
        })
    }

    fn subscribe(
        &self,
        id: &Value,
        sender: &SessionSender,
        params: &Value,
        lease: Option<AdmissionLease>,
    ) -> Outcome {
        let spec = match self.subscription(sender, params) {
            Ok(spec) => spec,
            Err(error) => return Outcome::Answered(Err(error)),
        };
        // Refuse before registering, so a refusal never leaves one behind.
        let waits = spec.kinds.needs_worktree();
        if waits && self.reconciles.waiting().len() >= MAX_RECONCILE_WAITERS {
            return Outcome::Answered(Err(refused("watcher_queue_full", ApiError::busy(BUSY))));
        }
        let outcome = match self.services.bus.try_subscribe(sender, spec.clone()) {
            Ok(outcome) => outcome,
            Err(error) => return Outcome::Answered(Err(refused("registration", error))),
        };
        // A close that ran meanwhile already dropped this session's
        // subscriptions; this one must not outlive it.
        if !sender.events_are_live() {
            self.services.bus.unsubscribe_one_scoped(sender, &spec.id);
            return Outcome::Answered(Err(refused(
                "event_binding_ended",
                ApiError::unavailable(EVENTS_ENDED),
            )));
        }
        let mut waiting = self.reconciles.waiting();
        if !waits {
            waiting.supersede(&key(sender, &spec.id));
            drop(waiting);
            self.services.watchers.wake();
            return Outcome::Answered(subscribed(spec.id, outcome.watch));
        }
        let generation = waiting.wait_on(key(sender, &spec.id));
        waiting.next.push(Waiter {
            generation,
            id: id.clone(),
            sender: sender.clone(),
            spec,
            deadline: Instant::now() + self.reconcile_wait,
            _lease: lease,
        });
        self.reconciles.rung.notify_one();
        Outcome::Waiting
    }

    /// The params as `changes.subscribe` reads them on the ordinary path.
    fn subscription(
        &self,
        sender: &SessionSender,
        params: &Value,
    ) -> Result<SubscriptionSpec, ApiError> {
        if !sender.events_are_live() {
            return Err(refused(
                "event_binding_ended",
                ApiError::unavailable(EVENTS_ENDED),
            ));
        }
        let named = crate::api::v1::parse_params::<SubscriptionSpec<KindNames>>(params)
            .map_err(|error| refused("invalid_spec", error))?;
        let spec = crate::api::v1::changes::prepare_subscription(named)?;
        self.check_source(&spec)?;
        Ok(spec)
    }

    /// A `project_source` scope must name a registered source where the
    /// client opened it. The committed facts answer that for every source
    /// that existed when they were published; one they do not list is asked
    /// of the app only if the app is free right now.
    fn check_source(&self, spec: &SubscriptionSpec) -> Result<(), ApiError> {
        let Scope::ProjectSource(source) = &spec.scope else {
            return Ok(());
        };
        let git = spec.kinds.contains(Kind::Git);
        let listed = self
            .services
            .facts
            .get()
            .is_some_and(|facts| facts.lists_project_source(source, git));
        if listed {
            return Ok(());
        }
        let state = self
            .services
            .state
            .upgrade()
            .ok_or_else(|| refused("app_ended", ApiError::unavailable(ENDED)))?;
        let app = state
            .try_project_read(&source.project_id)
            .map_err(|_| refused("app_busy", ApiError::busy(BUSY)))?;
        let result = app.check_source_subscription(&spec.scope, &spec.kinds);
        drop(app);
        result.map_err(source_refused)
    }

    fn unsubscribe(&self, sender: &SessionSender, params: &Value) -> Result<Value, ApiError> {
        if !sender.events_are_live() {
            return Err(ApiError::unavailable(EVENTS_ENDED));
        }
        let params = crate::api::v1::parse_params::<UnsubscribeParams>(params)?;
        self.reconciles
            .waiting()
            .supersede(&key(sender, &params.subscription_id));
        self.services
            .bus
            .unsubscribe_one_scoped(sender, &params.subscription_id);
        // Dropping a watcher nobody covers is not something to wait for.
        self.services.watchers.wake();
        to_value(Unsubscribed { ok: true })
    }
}

/// Isolate each request, including the reply sink. A broken sink may also
/// panic when sent the error, but it cannot take the worker down with it.
fn guard_request(sender: &SessionSender, id: &Value, run: impl FnOnce()) {
    if catch_unwind(AssertUnwindSafe(run)).is_err() {
        let _ = catch_unwind(AssertUnwindSafe(|| {
            sender.push_reply(json!({"id": id, "ok": false, "error": "handler failed"}));
        }));
    }
}

fn subscribed(
    subscription_id: String,
    watch: crate::changes::WatchState,
) -> Result<Value, ApiError> {
    to_value(Subscribed {
        subscription_id,
        watch,
    })
}

fn to_value(result: impl serde::Serialize) -> Result<Value, ApiError> {
    serde_json::to_value(result).map_err(|error| ApiError::internal(error.to_string()))
}

/// Answer subscribers a pass at a time: everyone waiting when a pass starts
/// is answered from that pass, and everyone who came during it from the
/// next. Ends with the lane.
fn reconcile_loop(lane: &Weak<Lane>, wake: &Weak<SessionControl>) {
    loop {
        let Some(lane) = lane.upgrade() else {
            return;
        };
        let reconciles = Arc::clone(&lane.reconciles);
        let (watchers, bus) = (
            Arc::clone(&lane.services.watchers),
            Arc::clone(&lane.services.bus),
        );
        drop(lane);
        {
            let mut waiting = reconciles.waiting();
            if waiting.next.is_empty() {
                // Wake now and then to notice the lane has gone.
                let (guard, _) = reconciles
                    .rung
                    .wait_timeout(waiting, Duration::from_secs(1))
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                waiting = guard;
                if waiting.next.is_empty() {
                    continue;
                }
            }
            let next = std::mem::take(&mut waiting.next);
            waiting.running.extend(next);
        }
        let failed = catch_unwind(AssertUnwindSafe(|| watchers.reconcile(&bus))).is_err();
        let mut waiting = reconciles.waiting();
        let answered = std::mem::take(&mut waiting.running);
        if failed {
            waiting.failed.extend(answered);
            drop(waiting);
            if let Some(control) = wake.upgrade() {
                // A full queue already guarantees a pass through refuse_waiters.
                let _ = control.jobs.try_send(None);
            }
            continue;
        }
        for waiter in &answered {
            waiting.settle(waiter);
        }
        drop(waiting);
        for waiter in answered {
            guard_request(&waiter.sender, &waiter.id, || {
                let watch = bus.watch_state(&waiter.spec);
                let reply = crate::api::reply(waiter.id.clone(), subscribed(waiter.spec.id, watch));
                waiter.sender.push_reply(reply);
            });
        }
    }
}

impl AppState {
    /// What the lane captures from the app, once, as the handler is built.
    pub(in crate::app) fn session_control_services(
        &self,
        state: &Arc<AppMutex>,
    ) -> ControlServices {
        ControlServices {
            admission: self.update_admission(),
            greeting: self.session_greeting(crate::bridge_epoch::current()),
            peers: self.peers_slot(),
            presence: self.user_session.clone(),
            context: Arc::clone(&self.read_context),
            store: self.store.clone(),
            pushes: Arc::clone(&self.session_pushes),
            sources: self.push_sources(),
            bus: self.changes(),
            watchers: self.watchers(),
            facts: Arc::clone(&self.facts_handle),
            state: Arc::downgrade(state),
            clock: Arc::clone(&self.frame_clock),
        }
    }
}

#[cfg(test)]
mod tests;
