//! Bounded read admission shared by the SQL and observation lanes. Each lane
//! owns a fair per-opening queue; dedicated SQL workers prepare owned metadata and
//! independent I/O workers execute external observations.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use tokio::sync::{oneshot, Notify, OwnedSemaphorePermit, Semaphore};

use super::io::{DedicatedExecutors, Execution};
use super::{FrameHandler, FrameReply, SessionSender};
use crate::store::{ReadClass, ReadConnection, ReadPool};
use crate::timing::{Priority, QueuedFrame, WaitTimer};
use crate::transport::Frame;

mod observations;

pub(crate) const SQL_WORKERS: usize = 8;
pub(crate) const SQL_BACKLOG: usize = 16;
pub(crate) const IO_WORKERS: usize = 8;

#[derive(Clone, Copy)]
enum ReadLane {
    Sql,
    Observation,
}

/// Both ordinary SQL reads and observation metadata preparation share these
/// eight dedicated SQL workers. The daemon starts them before accepting reads;
/// callers outside daemon bootstrap initialize the same full set on first use.
/// External work never enters this executor.
pub(crate) struct ReadExecutors {
    executor: DedicatedExecutors,
    ready: OnceLock<()>,
    slots: Arc<Semaphore>,
}

impl ReadExecutors {
    fn new(#[cfg(test)] starts: Arc<std::sync::atomic::AtomicUsize>) -> Self {
        Self {
            executor: DedicatedExecutors::new(
                "bridge-sql",
                SQL_WORKERS,
                #[cfg(test)]
                starts,
            ),
            ready: OnceLock::new(),
            slots: Arc::new(Semaphore::new(SQL_WORKERS)),
        }
    }

    fn for_handler(handler: &FrameHandler) -> &Self {
        handler.read_executors.get_or_init(|| {
            Self::new(
                #[cfg(test)]
                handler.sql_thread_starts.clone(),
            )
        })
    }

    fn ready_for_handler(handler: &FrameHandler) -> &Self {
        let executors = Self::for_handler(handler);
        executors.ensure_workers().expect("start SQL read workers");
        executors
    }

    fn ensure_workers(&self) -> std::io::Result<()> {
        if self.ready.get().is_some() {
            return Ok(());
        }
        // The executor serializes concurrent initializers and retains partial
        // successful starts if a spawn fails. Publish readiness only at eight.
        self.executor.ensure_workers(SQL_WORKERS)?;
        let _ = self.ready.set(());
        Ok(())
    }

    async fn acquire(&self) -> OwnedSemaphorePermit {
        self.slots
            .clone()
            .acquire_owned()
            .await
            .expect("read executor stays open")
    }

    fn submit<T: Send + 'static>(
        &self,
        permit: OwnedSemaphorePermit,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> oneshot::Receiver<T> {
        let (done, complete) = oneshot::channel();
        self.executor
            .submit_detached(Box::new(move || {
                let answer = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
                drop(permit);
                if let Ok(answer) = answer {
                    let _ = done.send(answer);
                }
            }))
            .expect("SQL executors stay open");
        complete
    }
}

/// Each successful spawn has created its OS thread before this returns. No
/// request or SQL query is needed to initialize the dedicated executor.
pub(super) fn start_read_workers(handler: &FrameHandler) -> std::io::Result<()> {
    ReadExecutors::for_handler(handler).ensure_workers()
}

struct Job {
    sender: SessionSender,
    frame: Frame,
    queued: QueuedFrame,
    v2: Option<V2Job>,
}

pub(super) struct V2Job {
    pub matched: crate::api::v2::Matched,
    pub id: crate::api::v2::RequestId,
    pub complete: Box<dyn FnOnce(crate::api::v2::Response) + Send + Sync>,
}

#[derive(Default)]
struct Waiting {
    openings: HashMap<u64, VecDeque<Job>>,
    ready: VecDeque<u64>,
    closed: bool,
}

#[derive(Default)]
struct Queue {
    waiting: Mutex<Waiting>,
    ready: Notify,
    changed: Notify,
}

enum ReadQueue {
    Sql(Arc<Queue>),
    Observation(Arc<observations::ObservationQueue>),
}

pub(super) struct ReadDispatcher {
    queue: ReadQueue,
    handler: FrameHandler,
}

impl ReadDispatcher {
    pub(super) fn new(handler: FrameHandler) -> Self {
        let queue = Arc::new(Queue::default());
        ReadExecutors::ready_for_handler(&handler);
        for _ in 0..SQL_WORKERS {
            tokio::spawn(coordinate_sql(queue.clone(), handler.clone()));
        }
        Self {
            queue: ReadQueue::Sql(queue),
            handler,
        }
    }

    pub(super) fn new_observations(handler: FrameHandler) -> Self {
        let queue = observations::ObservationQueue::start(handler.clone());
        Self {
            queue: ReadQueue::Observation(queue),
            handler,
        }
    }

    pub(super) async fn dispatch(&self, sender: SessionSender, frame: Frame, arrived: WaitTimer) {
        if let ReadQueue::Observation(queue) = &self.queue {
            queue.dispatch(&self.handler, sender, frame, arrived).await;
            return;
        }
        self.dispatch_sql_job(sender, frame, arrived, None).await;
    }

    pub(super) async fn dispatch_v2(&self, sender: SessionSender, job: V2Job, arrived: WaitTimer) {
        let frame = Frame {
            session_id: sender.session_id().into(),
            message_id: sender.request_order().to_string(),
            frame_type: "data".into(),
            sender: "client".into(),
            created_at: String::new(),
            payload: json!({"id": job.id.as_str(), "method": job.matched.operation.id, "priority": job.matched.priority}),
        };
        self.dispatch_sql_job(sender, frame, arrived, Some(job))
            .await;
    }

    async fn dispatch_sql_job(
        &self,
        sender: SessionSender,
        frame: Frame,
        arrived: WaitTimer,
        v2: Option<V2Job>,
    ) {
        let ReadQueue::Sql(queue) = &self.queue else {
            unreachable!("SQL requests require the SQL queue");
        };
        let priority = match frame.payload["priority"].as_str() {
            Some("background") => Priority::Background,
            _ => Priority::Foreground,
        };
        #[cfg(test)]
        let observed = self.handler.clock.request_frame(&frame);
        let mut job = Some(Job {
            sender,
            frame,
            queued: self.handler.clock.queued_since(priority, arrived),
            v2,
        });
        loop {
            let changed = queue.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            #[cfg(test)]
            let mut admitted_at = None;
            if queue.admit(
                &mut job,
                #[cfg(test)]
                &mut admitted_at,
            ) {
                #[cfg(test)]
                if let Some(admitted_at) = admitted_at {
                    self.handler
                        .clock
                        .mark_observed(&observed, "admitted", admitted_at);
                }
                queue.notify_admitted();
                return;
            }
            changed.await;
        }
    }

    pub(super) fn prune(&self) {
        match &self.queue {
            ReadQueue::Sql(queue) => {
                queue.waiting.lock().unwrap().prune();
                queue.changed.notify_waiters();
            }
            ReadQueue::Observation(queue) => queue.prune(),
        }
    }

    #[cfg(test)]
    pub(super) fn depths(&self) -> (usize, usize) {
        match &self.queue {
            ReadQueue::Sql(queue) => {
                let waiting = queue.waiting.lock().unwrap();
                (
                    waiting.openings.values().map(VecDeque::len).sum(),
                    waiting.ready.len(),
                )
            }
            ReadQueue::Observation(queue) => queue.depths(),
        }
    }
}

impl Drop for ReadDispatcher {
    fn drop(&mut self) {
        match &self.queue {
            ReadQueue::Sql(queue) => {
                let mut waiting = queue.waiting.lock().unwrap();
                waiting.closed = true;
                waiting.openings.clear();
                waiting.ready.clear();
                queue.ready.notify_waiters();
                queue.changed.notify_waiters();
            }
            ReadQueue::Observation(queue) => queue.close(),
        }
    }
}

impl Queue {
    fn notify_admitted(&self) {
        self.ready.notify_one();
        self.changed.notify_waiters();
    }

    /// A full queue keeps exactly the carrier's current intake future parked.
    /// Nothing has been moved into a worker or another internal queue yet.
    fn admit(
        &self,
        incoming: &mut Option<Job>,
        #[cfg(test)] admitted_at: &mut Option<std::time::Instant>,
    ) -> bool {
        let mut waiting = self.waiting.lock().unwrap();
        let job = incoming.as_ref().unwrap();
        if waiting.closed || !job.sender.read_is_live() {
            return true;
        }
        let opening = job.sender.opening().diagnostic_id();
        let jobs = waiting.openings.entry(opening).or_default();
        if jobs.len() == SQL_BACKLOG {
            return false;
        }
        let was_empty = jobs.is_empty();
        jobs.push_back(incoming.take().unwrap());
        if was_empty {
            waiting.ready.push_back(opening);
        }
        // Save the diagnostic timestamp before another coordinator can pop.
        // Emit its observer callback after releasing this queue mutex.
        #[cfg(test)]
        {
            *admitted_at = Some(std::time::Instant::now());
        }
        true
    }

    async fn work_available(&self) -> bool {
        loop {
            let changed = self.ready.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let waiting = self.waiting.lock().unwrap();
                if waiting.closed {
                    return false;
                }
                if !waiting.ready.is_empty() {
                    return true;
                }
            }
            changed.await;
        }
    }

    #[cfg(test)]
    fn take(&self) -> Option<Work> {
        self.take_eligible(true)
    }

    fn take_eligible(&self, allow_sync: bool) -> Option<Work> {
        let (work, more_ready) = {
            let mut waiting = self.waiting.lock().unwrap();
            let work = waiting.take_eligible(allow_sync);
            (work, !waiting.ready.is_empty())
        };
        // Pass a single wakeup along the backlog. Notify's stored permit may
        // coalesce admissions while all workers are busy; the baton ensures
        // the available workers still fan out without waking every idle one.
        if more_ready {
            self.ready.notify_one();
        }
        self.changed.notify_waiters();
        work
    }

    fn has_eligible(&self, allow_sync: bool) -> bool {
        let mut waiting = self.waiting.lock().unwrap();
        waiting.prune();
        waiting.has_eligible(allow_sync)
    }
}

impl Waiting {
    fn prune(&mut self) {
        self.openings.retain(|_, jobs| {
            jobs.retain(|job| job.sender.read_is_live());
            !jobs.is_empty()
        });
        self.ready
            .retain(|opening| self.openings.contains_key(opening));
    }

    fn has_eligible(&self, allow_sync: bool) -> bool {
        self.ready.iter().any(|opening| {
            self.openings
                .get(opening)
                .is_some_and(|jobs| jobs.iter().any(|job| allow_sync || !job_is_sync(job)))
        })
    }

    fn take_eligible(&mut self, allow_sync: bool) -> Option<Work> {
        self.prune();
        let (opening_index, job_index) =
            self.ready.iter().enumerate().find_map(|(index, opening)| {
                self.openings.get(opening).and_then(|jobs| {
                    jobs.iter()
                        .position(|job| allow_sync || !job_is_sync(job))
                        .map(|job| (index, job))
                })
            })?;
        let opening = self.ready.remove(opening_index)?;
        let jobs = self.openings.get_mut(&opening)?;
        let mut work = Work::new(jobs.remove(job_index)?);
        // Fold only queued callers. Each counted against B until this pop, and
        // each retains its carrier fence independently of the chosen handler.
        let mut remaining = VecDeque::new();
        for job in jobs.drain(..) {
            if work.matches(&job) {
                work.join(job);
            } else {
                remaining.push_back(job);
            }
        }
        *jobs = remaining;
        if jobs.is_empty() {
            self.openings.remove(&opening);
        } else {
            self.ready.push_back(opening);
        }
        Some(work)
    }
}

fn job_is_sync(job: &Job) -> bool {
    job.frame.payload["method"]
        .as_str()
        .is_some_and(|method| method.starts_with("sync."))
}

struct Work {
    job: Job,
    callers: Vec<(Value, SessionSender)>,
    #[cfg(test)]
    measurement: super::sql_measurements::SqlSchedule,
}

impl Work {
    fn new(job: Job) -> Self {
        let caller = (job.frame.payload["id"].clone(), job.sender.clone());
        Self {
            job,
            callers: vec![caller],
            #[cfg(test)]
            measurement: super::sql_measurements::SqlSchedule::default(),
        }
    }

    #[cfg(test)]
    fn with_measurement(mut self, checkout: std::time::Duration) -> Self {
        self.measurement = super::sql_measurements::SqlSchedule::new(checkout);
        self
    }

    fn matches(&self, job: &Job) -> bool {
        self.job.v2.is_none()
            && job.v2.is_none()
            && self.job.frame.payload["method"] != "writes.subscribe"
            && self.job.frame.payload["method"] == job.frame.payload["method"]
            && self.job.frame.payload.get("params") == job.frame.payload.get("params")
    }

    fn join(&mut self, job: Job) {
        self.callers
            .push((job.frame.payload["id"].clone(), job.sender.clone()));
        self.job.queued.fold_in(job.queued);
        self.job.sender = job.sender;
        self.job.frame = job.frame;
    }

    fn run(mut self, handler: &FrameHandler, connection: Option<ReadConnection>) {
        if let Some(job) = self.job.v2.take() {
            if self.job.sender.read_is_live() {
                let response = handler.run_v2(self.job.queued, job.matched, &job.id, connection);
                if self.job.sender.read_is_live() {
                    (job.complete)(response);
                }
            }
            return;
        }
        self.run_on(handler, connection, ReadLane::Sql);
    }

    fn run_on(
        mut self,
        handler: &FrameHandler,
        connection: Option<ReadConnection>,
        lane: ReadLane,
    ) {
        #[cfg(test)]
        let observed = self.job.frame.clone();
        self.callers.retain(|(_, caller)| caller.read_is_live());
        let Some((_, sender)) = self.callers.last() else {
            return;
        };
        self.job.sender = sender.clone().for_fold(
            self.callers
                .iter()
                .map(|(_, caller)| caller.clone())
                .collect(),
        );
        #[cfg(test)]
        if matches!(lane, ReadLane::Sql) {
            self.measurement.observe(handler, &self.job.frame);
        }
        let answer = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match lane {
            ReadLane::Sql => {
                handler.run_sql(self.job.queued, self.job.sender, self.job.frame, connection)
            }
            ReadLane::Observation => handler.run(self.job.queued, self.job.sender, self.job.frame),
        }))
        .unwrap_or_else(|_| json!({"ok":false,"error":"handler failed"}));
        for (id, sender) in self.callers {
            if sender.read_is_live() {
                let mut answer = answer.clone();
                answer["id"] = id;
                #[cfg(test)]
                let serialization_started = std::time::Instant::now();
                sender.push_read_reply(answer);
                #[cfg(test)]
                handler.clock.record_request_duration(
                    &observed,
                    "reply.serialization",
                    serialization_started.elapsed(),
                );
            }
        }
    }
}

/// Prepare on the caller's executor and return only owned I/O work. The timer
/// spans both stages, while connection capacity is released before the job runs.
impl Work {
    fn prepare_observation(
        mut self,
        handler: &FrameHandler,
        connection: Option<ReadConnection>,
    ) -> Execution {
        #[cfg(test)]
        let worker_started = std::time::Instant::now();
        if handler.observations.is_none() {
            let handler = handler.clone();
            return Box::new(move || self.run_on(&handler, connection, ReadLane::Observation));
        }
        self.callers.retain(|(_, caller)| caller.read_is_live());
        let Some((_, sender)) = self.callers.last() else {
            return Box::new(|| {});
        };
        self.job.sender = sender.clone();
        #[cfg(test)]
        let observed = handler.clock.request_frame(&self.job.frame);
        #[cfg(test)]
        let clock = handler.clock.clone();
        #[cfg(test)]
        clock.mark_observed(&observed, "worker_start", worker_started);
        let timer = self
            .job
            .queued
            .start(self.job.frame.payload["method"].as_str().unwrap_or("other"));
        #[cfg(test)]
        let needs_metadata = crate::api::effects::observation_needs_sql(&self.job.frame.payload);
        #[cfg(test)]
        if needs_metadata {
            handler
                .clock
                .mark_observed(&observed, "metadata_start", std::time::Instant::now());
        }
        let prepared = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            handler.prepare_observation(self.job.sender, self.job.frame, connection)
        }));
        #[cfg(test)]
        if needs_metadata {
            handler
                .clock
                .mark_observed(&observed, "metadata_end", std::time::Instant::now());
        }
        Box::new(move || {
            #[cfg(test)]
            clock.mark_observed(
                &observed,
                "external_worker_start",
                std::time::Instant::now(),
            );
            if !self.callers.iter().any(|(_, caller)| caller.read_is_live()) {
                return;
            }
            let answer = prepared
                .ok()
                .and_then(|job| std::panic::catch_unwind(std::panic::AssertUnwindSafe(job)).ok())
                .unwrap_or_else(|| json!({"ok":false,"error":"handler failed"}).into());
            // Match the ordinary handler boundary. Reply cloning, encryption
            // and carrier enqueue are measured separately by the diagnostic
            // hooks and remain included in client-observed acceptance timing.
            drop(timer);
            #[cfg(test)]
            clock.mark_observed(&observed, "handler_complete", std::time::Instant::now());
            for (id, sender) in self.callers {
                if sender.read_is_live() {
                    let mut answer = answer.payload.clone();
                    answer["id"] = id;
                    #[cfg(test)]
                    clock.mark_observed(&observed, "reply_start", std::time::Instant::now());
                    #[cfg(test)]
                    sender.push_observed(answer, &clock, &observed, true);
                    #[cfg(not(test))]
                    sender.push_read_reply(answer);
                    #[cfg(test)]
                    clock.mark_observed(&observed, "reply_enqueued", std::time::Instant::now());
                }
            }
            answer.after_reply.start();
        })
    }
}

async fn coordinate_sql(queue: Arc<Queue>, handler: FrameHandler) {
    let pool = handler.sql.as_ref().and_then(|sql| sql.pool.clone());
    let executors = handler
        .read_executors
        .get()
        .expect("initialized SQL executors");
    while queue.work_available().await {
        #[cfg(test)]
        let checkout_started = std::time::Instant::now();
        let mut class_permit = pool
            .as_ref()
            .and_then(|pool| pool.try_acquire_class(ReadClass::SyncRecovery));
        let mut allow_sync = pool.is_none() || class_permit.is_some();
        if !queue.has_eligible(allow_sync) {
            let Some(pool) = &pool else { continue };
            let Some(permit) = sync_class_while_waiting(&queue, pool).await else {
                continue;
            };
            class_permit = Some(permit);
            allow_sync = true;
        }
        let Some(executor_permit) = while_live(&queue, None, executors.acquire()).await else {
            continue;
        };
        let mut connection = match &pool {
            Some(pool) => match connection_while_waiting(&queue, pool, allow_sync).await {
                Some(connection) => Some(connection),
                None => continue,
            },
            None => None,
        };
        let Some(work) = queue.take_eligible(allow_sync) else {
            continue;
        };
        let work_is_sync = work.job.frame.payload["method"]
            .as_str()
            .is_some_and(|method| method.starts_with("sync."));
        if work_is_sync {
            if let (Some(connection), Some(class_permit)) =
                (connection.as_mut(), class_permit.take())
            {
                connection.retain_class_permit(class_permit);
            }
        }
        drop(class_permit);
        #[cfg(test)]
        let checkout = checkout_started.elapsed();
        #[cfg(test)]
        let work = work.with_measurement(checkout);
        let handler = handler.clone();
        let _ = executors
            .submit(executor_permit, move || work.run(&handler, connection))
            .await;
    }
}

async fn connection_while_waiting(
    queue: &Queue,
    pool: &ReadPool,
    allow_sync: bool,
) -> Option<ReadConnection> {
    let acquiring = pool.acquire();
    tokio::pin!(acquiring);
    loop {
        let changed = queue.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        {
            let mut waiting = queue.waiting.lock().unwrap();
            waiting.prune();
            if waiting.closed || !waiting.has_eligible(allow_sync) {
                return None;
            }
        }
        tokio::select! {
            connection = &mut acquiring => return Some(connection),
            _ = changed => {},
        }
    }
}

/// Ordinary SQL resource waits end when the queue closes or empties.
async fn while_live<T>(
    queue: &Queue,
    work: Option<&Work>,
    future: impl std::future::Future<Output = T>,
) -> Option<T> {
    tokio::pin!(future);
    loop {
        let changed = queue.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        {
            let waiting = queue.waiting.lock().unwrap();
            let live = work.map_or_else(
                || !waiting.ready.is_empty(),
                |work| work.callers.iter().any(|(_, sender)| sender.read_is_live()),
            );
            if waiting.closed || !live {
                return None;
            }
        }
        tokio::select! { result = &mut future => return Some(result), _ = changed => {} }
    }
}

/// A saturated recovery class waits outside both SQL connections and executor
/// slots. New ordinary work or cancellation makes the coordinator reselect.
async fn sync_class_while_waiting(queue: &Queue, pool: &ReadPool) -> Option<OwnedSemaphorePermit> {
    let acquiring = pool.acquire_class(ReadClass::SyncRecovery);
    tokio::pin!(acquiring);
    loop {
        let changed = queue.changed.notified();
        tokio::pin!(changed);
        changed.as_mut().enable();
        {
            let mut waiting = queue.waiting.lock().unwrap();
            waiting.prune();
            if waiting.closed || !waiting.has_eligible(true) || waiting.has_eligible(false) {
                return None;
            }
        }
        tokio::select! {
            permit = &mut acquiring => return Some(permit),
            _ = changed => {},
        }
    }
}

/// Synchronous callers use their own I/O thread. Any SQL preparation still
/// enters the same dedicated SQL executor; no runtime is nested on a Tokio worker.
pub(super) fn call_observation(
    handler: FrameHandler,
    sender: SessionSender,
    frame: Frame,
    arrived: WaitTimer,
) -> Value {
    std::thread::Builder::new()
        .name("bridge-io-direct".into())
        .spawn(move || {
            let _timer = handler
                .clock
                .queued_since(Priority::Foreground, arrived)
                .start(frame.payload["method"].as_str().unwrap_or("other"));
            let needs_sql = crate::api::effects::observation_needs_sql(&frame.payload);
            if !needs_sql {
                return handler.prepare_observation(sender, frame, None)().into_payload();
            }
            let runtime = tokio::runtime::Builder::new_current_thread()
                .build()
                .expect("direct read checkout runtime");
            let prepared = crate::timing::driving_runtime(|| {
                runtime.block_on(async {
                    let executors = ReadExecutors::ready_for_handler(&handler);
                    let permit = executors.acquire().await;
                    let connection = match handler
                        .observations
                        .as_ref()
                        .and_then(|observations| observations.pool.as_ref())
                    {
                        Some(pool) => Some(pool.acquire().await),
                        None => None,
                    };
                    let prepare = handler.clone();
                    executors
                        .submit(permit, move || {
                            prepare.prepare_observation(sender, frame, connection)
                        })
                        .await
                })
            });
            prepared
                .map(|job| job())
                .map(FrameReply::into_payload)
                .unwrap_or_else(|_| json!({"ok":false,"error":"handler failed"}))
        })
        .expect("start direct observation read")
        .join()
        .unwrap_or_else(|_| json!({"ok":false,"error":"handler failed"}))
}

#[cfg(test)]
mod queue_wakeup_tests {
    use super::*;
    use std::future::Future;
    use std::task::Poll;

    #[test]
    fn subscription_requests_retain_distinct_queued_work() {
        let queue = Queue::default();
        let sender = SessionSender::detached("subscriptions");
        for id in [1, 2] {
            let frame: Frame = serde_json::from_value(json!({"session_id":"subscriptions","message_id":"m","frame_type":"data","sender":"client","created_at":"","payload":{"id":id,"method":"writes.subscribe","params":{"operation_ids":["5d9b2df9-cd22-4cc0-9c50-eef3c7c3301a"]}}})).unwrap();
            let mut job = Some(Job {
                sender: sender.clone(),
                frame,
                queued: crate::timing::FrameClock::new().queued(),
                v2: None,
            });
            assert!(queue.admit(&mut job, &mut None));
        }
        assert_eq!(queue.take().unwrap().callers.len(), 1);
        assert_eq!(
            queue.take().unwrap().callers.len(),
            1,
            "each subscription must register its caller"
        );
    }

    #[tokio::test]
    async fn one_queued_read_wakes_one_idle_execution_coordinator() {
        let queue = Queue::default();
        let mut waiters = (0..IO_WORKERS)
            .map(|_| Box::pin(queue.work_available()))
            .collect::<Vec<_>>();
        for waiter in &mut waiters {
            let pending =
                std::future::poll_fn(|cx| Poll::Ready(waiter.as_mut().poll(cx).is_pending())).await;
            assert!(pending, "every coordinator is idle before admission");
        }
        let frame: Frame = serde_json::from_value(json!({"session_id":"s","message_id":"m","frame_type":"data","sender":"client","created_at":"","payload":{"id":1,"method":"fs.list"}})).unwrap();
        let mut job = Some(Job {
            sender: SessionSender::detached("s"),
            frame,
            queued: crate::timing::FrameClock::new().queued(),
            v2: None,
        });
        let mut admitted_at = None;
        assert!(queue.admit(&mut job, &mut admitted_at));
        queue.notify_admitted();
        let mut awakened = 0;
        for waiter in &mut waiters {
            awakened += usize::from(
                std::future::poll_fn(|cx| Poll::Ready(waiter.as_mut().poll(cx).is_ready())).await,
            );
        }
        assert_eq!(
            awakened, 1,
            "one queued read must not wake all idle execution coordinators"
        );
    }
}
