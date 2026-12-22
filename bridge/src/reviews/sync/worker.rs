use super::reconcile::{reconcile_background, SyncResult};
use super::scheduler::{retry_delay, Scheduler};
use super::{PanicRetry, PublicationOutcome};
use crate::store::Store;
use crate::watch::metadata::{metadata_roots, MetadataCallback, MetadataWatchers};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const PAGE: usize = 64;
const WORK_PER_TURN: usize = 8;
// Discovery is paged separately; state loads, opening Git metadata and
// watcher registration share this per-turn budget.
const METADATA_PER_TURN: usize = 8;
const POLL: Duration = Duration::from_secs(30);

type MetadataTasks = BTreeMap<PathBuf, BTreeSet<String>>;
pub(super) struct Worker {
    store: Store,
    admission: super::SyncAdmission,
    scheduler: Scheduler,
    watchers: MetadataWatchers,
    events: mpsc::Receiver<PathBuf>,
    enqueue: MetadataCallback,
    identities: MetadataTasks,
    scanning: Option<Scan>,
    poll_after: Instant,
    publish: super::SyncPublication,
    pending_publications: VecDeque<PendingPublication>,
    // Keep a receipt across any operation that could commit or publish it.
    in_flight_publication: Option<PendingPublication>,
}

struct PendingPublication {
    result: SyncResult,
    backoff: Option<PublicationBackoff>,
}

struct PublicationBackoff {
    after: Instant,
    failures: u32,
}

impl PendingPublication {
    fn fresh(result: SyncResult) -> Self {
        Self {
            result,
            backoff: None,
        }
    }

    fn back_off(&mut self, now: Instant) {
        let failures = self
            .backoff
            .as_ref()
            .map_or(1, |retry| retry.failures.saturating_add(1));
        self.backoff = Some(PublicationBackoff {
            after: now + retry_delay(failures),
            failures,
        });
    }

    fn same_owner(&self, result: &SyncResult) -> bool {
        self.result.task_id == result.task_id
            && self.result.project_path == result.project_path
            && self.result.workspace_id == result.workspace_id
    }
}
#[derive(Default)]
struct Scan {
    after: Option<String>,
    active: BTreeSet<String>,
    identities: MetadataTasks,
    repositories: BTreeMap<PathBuf, BTreeSet<PathBuf>>,
    refreshed: BTreeSet<PathBuf>,
    pending: VecDeque<MetadataWork>,
    complete: bool,
}
enum MetadataWork {
    Load(String),
    Resolve(PathBuf, String),
    Register(PathBuf),
}
impl Worker {
    #[cfg(test)]
    pub(super) fn new(store: Store, invalidate: Arc<dyn Fn(SyncResult) + Send + Sync>) -> Self {
        Self::new_admitted(
            store,
            Arc::new(move |result| {
                invalidate(result.clone());
                PublicationOutcome::Complete
            }),
            Arc::new(|_| Some(Box::new(()))),
        )
    }
    pub(super) fn new_admitted(
        store: Store,
        publish: super::SyncPublication,
        admission: super::SyncAdmission,
    ) -> Self {
        let (sender, events) = mpsc::sync_channel(128);
        Self {
            store,
            admission,
            scheduler: Scheduler::default(),
            watchers: MetadataWatchers::default(),
            events,
            enqueue: Arc::new(move |path| {
                let _ = sender.try_send(path);
            }),
            identities: BTreeMap::new(),
            scanning: Some(Scan::default()),
            poll_after: Instant::now(),
            publish,
            pending_publications: VecDeque::new(),
            in_flight_publication: None,
        }
    }
    pub(super) fn turn(
        &mut self,
        stopped: &AtomicBool,
        retry_requests: &mut tokio::sync::mpsc::UnboundedReceiver<SyncResult>,
    ) {
        let now = Instant::now();
        for _ in 0..WORK_PER_TURN {
            let Ok(result) = retry_requests.try_recv() else {
                break;
            };
            // Explicit review work gives its owner an immediate attempt.
            // Keep the failure count so another failure still backs off.
            match self
                .pending_publications
                .iter_mut()
                .find(|pending| pending.same_owner(&result))
            {
                Some(PendingPublication {
                    backoff: Some(retry),
                    ..
                }) => retry.after = now,
                Some(_) => (),
                None => self
                    .pending_publications
                    .push_back(PendingPublication::fresh(result)),
            }
        }
        self.turn_at(stopped, now);
    }
    fn turn_at(&mut self, stopped: &AtomicBool, now: Instant) {
        self.retry_publications(stopped, Instant::now);
        if self.scanning.is_none() && now >= self.poll_after {
            self.scanning = Some(Scan::default());
        }
        self.scan_page(now);
        self.drain_events(now);
        for (task, _lease) in self
            .scheduler
            .ready_admitted(now, WORK_PER_TURN, |task| (self.admission)(task))
        {
            if stopped.load(Ordering::Acquire) {
                break;
            }
            self.scheduler.begin(&task);
            let reconciled = reconcile_background(&self.store, &task, |receipt| {
                self.in_flight_publication = Some(PendingPublication::fresh(receipt.clone()));
            });
            self.in_flight_publication = None;
            let retry = match reconciled {
                Ok(result) => {
                    let retry = result.retry;
                    if result.persisted {
                        self.publish_reconciled(result, Instant::now);
                    }
                    retry
                }
                Err(error) => {
                    eprintln!("review sync: task {task}: {error}");
                    true
                }
            };
            self.scheduler.settle(&task, Instant::now(), retry);
        }
    }
    fn publish_reconciled(&mut self, result: SyncResult, now: impl FnOnce() -> Instant) {
        // A newer save gets a fresh attempt, including when its older result was delayed.
        self.pending_publications
            .retain(|pending| !pending.same_owner(&result));
        self.publish_or_retry(PendingPublication::fresh(result), now);
    }

    // A later reconciliation can be a no-op, and closing can remove a
    // task from discovery. Retry the publication directly in either case.
    fn retry_publications(&mut self, stopped: &AtomicBool, clock: impl Fn() -> Instant) {
        let now = clock();
        let mut remaining = WORK_PER_TURN;
        for _ in 0..self.pending_publications.len() {
            if remaining == 0 || stopped.load(Ordering::Acquire) {
                break;
            }
            let pending = self
                .pending_publications
                .pop_front()
                .expect("queued publication");
            if pending
                .backoff
                .as_ref()
                .is_some_and(|retry| now < retry.after)
            {
                // Sleeping entries do not consume an attempt from this turn.
                self.pending_publications.push_back(pending);
                continue;
            }
            remaining -= 1;
            self.publish_or_retry(pending, &clock);
        }
    }

    fn publish_or_retry(&mut self, pending: PendingPublication, now: impl FnOnce() -> Instant) {
        let pending = self.in_flight_publication.insert(pending);
        let outcome = (self.publish)(&pending.result);
        let mut pending = self
            .in_flight_publication
            .take()
            .expect("attempt in progress");
        match outcome {
            PublicationOutcome::Complete => return,
            // A hold or a busy reservation leaves the failure streak intact.
            PublicationOutcome::Retry => {}
            PublicationOutcome::SqlError => pending.back_off(now()),
        }
        self.pending_publications.push_back(pending);
    }

    pub(super) fn recover_after_panic(&mut self, now: Instant) -> PanicRetry {
        // Admitted leases have unwound. An interrupted scan has already
        // dropped its cursor, and its expired poll deadline starts a new scan.
        let delayed_task = self.scheduler.requeue_interrupted(now);
        let mut delayed_publication = false;
        if let Some(mut pending) = self.in_flight_publication.take() {
            delayed_publication = true;
            // A queued receipt for this owner also rereads the latest save.
            if !self
                .pending_publications
                .iter()
                .any(|other| other.same_owner(&pending.result))
            {
                pending.back_off(now);
                self.pending_publications.push_back(pending);
            }
        }
        if delayed_task || delayed_publication {
            PanicRetry::Item
        } else {
            PanicRetry::Turn
        }
    }

    fn scan_page(&mut self, now: Instant) {
        let Some(mut scan) = self.scanning.take() else {
            return;
        };
        if scan.pending.is_empty() && !scan.complete && !self.discover_page(&mut scan, now) {
            self.poll_after = now + POLL;
            return;
        }
        self.scan_metadata(&mut scan);
        if scan.complete && scan.pending.is_empty() {
            self.finish_scan(scan, now);
        } else {
            self.scanning = Some(scan);
        }
    }
    fn discover_page(&mut self, scan: &mut Scan, now: Instant) -> bool {
        let tasks = match self
            .store
            .list_active_review_sync_tasks(scan.after.as_deref(), PAGE)
        {
            Ok(tasks) => tasks,
            Err(error) => {
                eprintln!("review sync: discover tasks: {error}");
                return false;
            }
        };
        scan.complete = tasks.len() < PAGE;
        for task in tasks {
            scan.after = Some(task.clone());
            scan.active.insert(task.clone());
            self.scheduler.enqueue(task.clone(), now, true);
            scan.pending.push_back(MetadataWork::Load(task));
        }
        true
    }
    fn scan_metadata(&mut self, scan: &mut Scan) {
        for _ in 0..METADATA_PER_TURN {
            let Some(work) = scan.pending.pop_front() else {
                break;
            };
            match work {
                MetadataWork::Load(task) => self.load_metadata(&task, scan),
                MetadataWork::Resolve(repository, task) => {
                    self.resolve_metadata(repository, &task, scan);
                }
                MetadataWork::Register(root) => {
                    if let Err(error) = self.watchers.refresh(&root, self.enqueue.clone()) {
                        eprintln!("review sync: metadata watch: {error}");
                    }
                }
            }
        }
    }
    fn load_metadata(&self, task: &str, scan: &mut Scan) {
        #[cfg(test)]
        registration_tests::record_load();
        let Ok(Some(review)) = self.store.load_review_sync_state(task) else {
            return;
        };
        for binding in review.bindings {
            for repository in [
                binding.receiving_repository,
                binding.source_repository,
                binding.working_repository,
            ] {
                scan.pending
                    .push_front(MetadataWork::Resolve(repository, task.into()));
            }
        }
    }
    fn resolve_metadata(&mut self, repository: PathBuf, task: &str, scan: &mut Scan) {
        let roots = scan
            .repositories
            .entry(repository.clone())
            .or_insert_with(|| match metadata_roots(&repository) {
                Ok(roots) => roots,
                Err(error) => {
                    eprintln!("review sync: metadata watch: {error}");
                    BTreeSet::new()
                }
            });
        for root in roots.iter() {
            // Keep prior routes live while adding discoveries from this scan.
            self.identities
                .entry(root.clone())
                .or_default()
                .insert(task.into());
            scan.identities
                .entry(root.clone())
                .or_default()
                .insert(task.into());
            if scan.refreshed.insert(root.clone()) {
                scan.pending
                    .push_front(MetadataWork::Register(root.clone()));
            }
        }
    }
    fn finish_scan(&mut self, scan: Scan, now: Instant) {
        self.scheduler.retain(&scan.active);
        self.watchers.retain(&scan.refreshed);
        self.identities = scan.identities;
        self.poll_after = now + POLL;
    }
    fn drain_events(&mut self, now: Instant) {
        for path in self.events.try_iter().take(128) {
            if let Some(tasks) = self.identities.get(&path) {
                for task in tasks {
                    self.scheduler.enqueue(task.clone(), now, false);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reviews::sync::reconcile::tests::Fixture;

    #[test]
    fn receiver_watch_hint_publishes_the_head_without_waiting_for_poll() {
        let fixture = Fixture::new();
        let receiver = fixture.review().bindings[0]
            .receiving_repository
            .canonicalize()
            .unwrap();
        let (sender, invalidations) = mpsc::channel();
        let mut worker = Worker::new(
            fixture.store.clone(),
            Arc::new(move |result| sender.send(result).unwrap()),
        );
        let (observed, hints) = mpsc::channel();
        let enqueue = worker.enqueue.clone();
        worker.enqueue = Arc::new(move |path| {
            enqueue(path.clone());
            let _ = observed.send(path);
        });
        let stopped = AtomicBool::new(false);
        worker.turn_at(&stopped, Instant::now());
        assert!(invalidations.try_recv().unwrap().persisted);
        assert!(worker.scanning.is_none());

        let head = fixture.commit("watch-hint.txt");
        fixture.push();
        let deadline = Instant::now() + Duration::from_secs(45);
        loop {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .expect("the receiver watch reports the push");
            if hints
                .recv_timeout(remaining)
                .expect("the receiver watch reports the push")
                == receiver
            {
                break;
            }
        }

        let now = Instant::now();
        worker.poll_after = now + POLL;
        worker.turn_at(&stopped, now);
        worker.turn_at(&stopped, now + Duration::from_secs(2));
        assert!(invalidations.try_recv().unwrap().persisted);
        let saved = fixture.review();
        assert_eq!(saved.snapshots.len(), 2);
        assert_eq!(
            saved.snapshots[1].directories[0].head.as_deref(),
            Some(head.as_str())
        );
    }

    #[test]
    fn periodic_poll_recovers_latest_receiver_when_all_metadata_events_are_dropped() {
        let fixture = Fixture::new();
        let workspace = fixture.review().workspace_id;
        let (sender, invalidations) = mpsc::channel();
        let mut worker = Worker::new(
            fixture.store.clone(),
            Arc::new(move |result| {
                sender.send(result).unwrap();
            }),
        );
        // Disconnect the real hints before watcher registration. Its callbacks
        // can still fire, but every hint is discarded rather than scheduling work.
        let (discarded, empty_events) = mpsc::channel();
        drop(discarded);
        worker.events = empty_events;
        let started = Instant::now();
        let stopped = AtomicBool::new(false);
        worker.turn_at(&stopped, started);
        let startup = invalidations.try_recv().unwrap();
        assert!(startup.persisted);
        assert_eq!(startup.task_id, fixture.task_id());
        assert_eq!(startup.workspace_id, workspace);

        fixture.commit("dropped-first.txt");
        fixture.push();
        let latest = fixture.commit("dropped-latest.txt");
        fixture.push();
        worker.turn_at(&stopped, started + Duration::from_secs(29));
        assert_eq!(fixture.review().snapshots.len(), 1);
        assert!(invalidations.try_recv().is_err());

        worker.turn_at(&stopped, started + Duration::from_secs(31));
        let recovered = invalidations.try_recv().unwrap();
        assert!(recovered.persisted);
        assert_eq!(recovered.task_id, fixture.task_id());
        assert_eq!(recovered.workspace_id, workspace);
        let review = fixture.review();
        assert_eq!(review.snapshots.len(), 2);
        assert_eq!(
            review.snapshots[1].directories[0].head.as_deref(),
            Some(latest.as_str())
        );
        worker.turn_at(&stopped, started + Duration::from_secs(32));
        assert!(invalidations.try_recv().is_err());
    }
    #[test]
    fn poll_boundary_preserves_push_burst_debounce_and_publishes_latest_once() {
        let fixture = Fixture::new();
        let (sender, invalidations) = mpsc::channel();
        let mut worker = Worker::new(
            fixture.store.clone(),
            Arc::new(move |result| {
                sender.send(result).unwrap();
            }),
        );
        // Supply explicit task events so the regression is independent of OS
        // notification delivery and actual Git command timing.
        let (discarded, empty_events) = mpsc::channel();
        drop(discarded);
        worker.events = empty_events;
        let started = Instant::now();
        let stopped = AtomicBool::new(false);
        worker.turn_at(&stopped, started);
        invalidations.try_recv().unwrap();
        fixture.commit("boundary-first.txt");
        fixture.push();
        worker.scheduler.enqueue(
            fixture.task_id().into(),
            started + Duration::from_millis(29_900),
            false,
        );
        worker.turn_at(&stopped, started + Duration::from_secs(30));
        assert_eq!(
            fixture.review().snapshots.len(),
            1,
            "periodic discovery preserves the event quiet window"
        );
        assert!(invalidations.try_recv().is_err());
        let latest = fixture.commit("boundary-latest.txt");
        fixture.push();
        worker.scheduler.enqueue(
            fixture.task_id().into(),
            started + Duration::from_millis(30_100),
            false,
        );
        worker.turn_at(&stopped, started + Duration::from_millis(30_599));
        assert_eq!(fixture.review().snapshots.len(), 1);
        worker.turn_at(&stopped, started + Duration::from_millis(30_600));
        let result = invalidations.try_recv().unwrap();
        assert!(result.persisted);
        let review = fixture.review();
        assert_eq!(review.snapshots.len(), 2);
        assert_eq!(
            review.snapshots[1].directories[0].head.as_deref(),
            Some(latest.as_str())
        );
        assert!(invalidations.try_recv().is_err());
    }
}

#[cfg(test)]
#[path = "worker/registration_tests.rs"]
mod registration_tests;

#[cfg(test)]
#[path = "worker/publication_tests.rs"]
mod publication_tests;
