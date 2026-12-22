//! Which worktrees have a filesystem watcher on them, and why (wire spec Part
//! 1, step 1.2).
//!
//! One watcher per checkout, for either of two reasons. A subscription covers
//! it with `git` or `files`: that set is reconciled, never pushed one at a
//! time, against what the bus says is covered
//! ([`ChangeBus::covered_worktrees`]) and what the board currently lists as a
//! worktree entity (the roots snapshot the app refreshes on every board
//! change), so a subscription going away and an entity leaving the board are
//! the same code path. Or the board's counts are taken from it and it is active
//! ([`CheckoutCounts::active_roots`]), which needs no client at all.
//! Subscriptions are honoured whatever the checkout's activity: an open
//! workspace is an active one.
//!
//! A watcher that misses events, or whose checkout or ignore rules changed
//! under it, is started again, at most once per [`RESTART_AFTER`]. One that
//! cannot start leaves its subscribers `polled` and its counts taken in full
//! on every refresh.
//!
//! Reconciling starts watchers, and starting one walks the tree to register
//! inotify watches, so it never runs under the app mutex. Session control
//! runs passes on its own reconcile thread. Ordinary dispatch uses the
//! off-lock drain. Both wait for the pass before reporting `live` or `polled`.
//! Other triggers wake [`WorktreeWatchers::spawn_reconciler`], the only one
//! that starts watchers for the counts, so no client ever waits for those.

mod checkout;

use super::checkout_counts::CheckoutCounts;
use crate::changes::ChangeBus;
use crate::watch::WatchError;
use checkout::{WatchedCheckout, RESTART_AFTER};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// Entity id → worktree root, for every entity that has a checkout: a run's
/// worktree, a project's primary checkout, an external worktree, a project's
/// original source.
pub(in crate::app) type WorktreeRoots = BTreeMap<String, PathBuf>;

/// How often the reconciler sweeps unprompted. A session whose push failed
/// loses its subscriptions inside the bus with nobody to wake us, so the
/// sweep is what eventually drops the watchers it covered.
pub(in crate::app) const SWEEP_INTERVAL: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(in crate::app) struct WorktreeWatchers {
    /// The board's worktree entities, as of the last board change.
    roots: Mutex<WorktreeRoots>,
    /// The watchers alive right now, by canonical checkout root. A
    /// [`reconcile`](Self::reconcile) holds it for the whole pass. Lock order:
    /// `running`, then any other here, the counts' or the bus's.
    running: Mutex<BTreeMap<PathBuf, WatchedCheckout>>,
    /// The counts these watchers vouch for.
    counts: Arc<CheckoutCounts>,
    /// The checkouts last found worth a watcher for their counts alone.
    counted: Mutex<BTreeSet<PathBuf>>,
    /// Those whose start failed, and when. Logged once, tried again every
    /// [`SWEEP_INTERVAL`].
    refused: Mutex<BTreeMap<PathBuf, Instant>>,
    /// Worktrees whose start failed and was logged. Once per worktree, for
    /// as long as it is on the board.
    warned: Mutex<BTreeSet<String>>,
    /// The reconciler task's doorbell.
    wake: Arc<tokio::sync::Notify>,
    /// Runs inside [`reconcile`](Self::reconcile) between reading its inputs
    /// and applying them, so a test can hold one pass there.
    #[cfg(test)]
    after_snapshot: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl WorktreeWatchers {
    pub(in crate::app) fn new() -> Arc<Self> {
        let wake = Arc::new(tokio::sync::Notify::new());
        Arc::new(Self {
            counts: Arc::new(CheckoutCounts::waking(Arc::clone(&wake))),
            wake,
            ..Self::default()
        })
    }

    pub(in crate::app) fn counts(&self) -> &Arc<CheckoutCounts> {
        &self.counts
    }

    /// Every entity the board lists with a checkout — what `{"kind":"all"}`
    /// resolves to. The bus's [`crate::changes::BoardEntities`] source.
    /// Project sources are watched too, but only for the subscriptions that
    /// name them, so they are not the board's.
    #[cfg(test)]
    pub(in crate::app) fn entity_ids(&self) -> Vec<String> {
        self.roots
            .lock()
            .unwrap()
            .keys()
            .filter(|id| !crate::changes::is_project_source_entity(id))
            .cloned()
            .collect()
    }

    /// Replace the roots snapshot. Under the app mutex this is a map swap and
    /// nothing else — the reconcile it implies runs off the lock.
    pub(in crate::app) fn set_roots(&self, roots: WorktreeRoots) {
        *self.roots.lock().unwrap() = roots;
    }

    /// The board moved: remember what it lists now and reconcile soon.
    pub(in crate::app) fn board_moved(&self, roots: WorktreeRoots) {
        #[cfg(test)]
        crate::workspace::warm_work_counts::notification();
        self.set_roots(roots);
        self.wake.notify_one();
    }

    #[cfg(test)]
    pub(in crate::app) fn roots_for_warm_work_test(&self) -> WorktreeRoots {
        self.roots.lock().unwrap().clone()
    }

    /// Something else changed the coverage (a session closed): reconcile soon.
    pub(in crate::app) fn wake(&self) {
        self.wake.notify_one();
    }

    #[cfg(test)]
    pub(in crate::app) fn take_wake(&self) -> bool {
        let wake = self.wake.notified();
        tokio::pin!(wake);
        wake.as_mut().enable()
    }

    /// Run `hold` inside every reconcile pass, between reading its inputs
    /// and applying them.
    #[cfg(test)]
    pub(in crate::app) fn hold_passes(&self, hold: Arc<dyn Fn() + Send + Sync>) {
        *self.after_snapshot.lock().unwrap() = Some(hold);
    }

    /// Whether a watcher is on this entity's worktree right now.
    #[cfg(test)]
    pub(in crate::app) fn is_watching(&self, entity_id: &str) -> bool {
        self.running()
            .values()
            .any(|checkout| checkout.serves(entity_id))
    }

    /// The worktrees whose watcher could not start, each logged once.
    #[cfg(test)]
    pub(in crate::app) fn warned(&self) -> Vec<String> {
        self.warned
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .cloned()
            .collect()
    }

    /// Each pass recomputes coverage from scratch, so the next one can repair
    /// a partial set left by a panic while holding this guard.
    fn running(&self) -> MutexGuard<'_, BTreeMap<PathBuf, WatchedCheckout>> {
        self.running.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Bring the running set in line with what is covered and on the board.
    /// BLOCKING: starting a watcher registers a watch per directory. Runs on
    /// the reconcile thread, the off-lock drain or `spawn_blocking`.
    ///
    /// The running set is locked BEFORE the inputs are read, so passes apply
    /// in the order they read: a pass holding an older snapshot can never
    /// apply it after a newer one and restart a watcher that one stopped.
    pub(in crate::app) fn reconcile(&self, bus: &Arc<ChangeBus>) {
        let mut running = self.running();
        let roots = self.roots.lock().unwrap().clone();
        let covered = bus.covered_worktrees();
        let wanted: BTreeMap<&str, &PathBuf> = roots
            .iter()
            .filter(|(id, _)| covered.contains(*id))
            .map(|(id, root)| (id.as_str(), root))
            .collect();
        #[cfg(test)]
        {
            let hold = self.after_snapshot.lock().unwrap().clone();
            if let Some(hold) = hold {
                hold();
            }
        }
        self.forget_uncovered(bus, &roots, &wanted);
        let mut subscribed = entities_by_checkout(&wanted);
        for (root, checkout) in running.iter() {
            checkout.serve(subscribed.get(root).cloned().unwrap_or_default());
        }
        self.drop_unwanted(&mut running);
        subscribed.retain(|root, entities| match running.get(root) {
            Some(checkout) if !checkout.is_due(root) => {
                entities.iter().for_each(|id| bus.clear_polled(id));
                false
            }
            _ => true,
        });
        for (root, entities) in subscribed {
            self.start_for(entities, root, &mut running, bus);
        }
    }

    /// Watch a checkout for its subscribers, in place of a watcher that lost
    /// track of it if there was one.
    fn start_for(
        &self,
        entities: BTreeSet<String>,
        root: PathBuf,
        running: &mut BTreeMap<PathBuf, WatchedCheckout>,
        bus: &Arc<ChangeBus>,
    ) {
        // Dropped first: the two would need twice the watches between them.
        let restarted = self.stop(&root, running);
        let named = entities.iter().cloned().collect::<Vec<_>>().join(", ");
        match WatchedCheckout::start(&root, entities.clone(), bus, &self.wake) {
            Ok(checkout) => {
                let (watched, skipped) = checkout.extent();
                crate::logline::say(format!(
                    "watch: {named} watching {watched} directories, {skipped} ignored subtrees left unwatched"
                ));
                self.install(root, checkout, running);
                for id in &entities {
                    bus.clear_polled(id);
                    if restarted {
                        // Nobody saw what happened while it was away.
                        bus.note_kind(id, crate::changes::Kind::Git);
                    }
                }
            }
            Err(error) => {
                for id in &entities {
                    self.warn_once(id, &error);
                    bus.mark_polled(id);
                }
            }
        }
    }

    fn install(
        &self,
        root: PathBuf,
        checkout: WatchedCheckout,
        running: &mut BTreeMap<PathBuf, WatchedCheckout>,
    ) {
        self.counts.attach(&root, checkout.coverage());
        running.insert(root, checkout);
    }

    fn stop(&self, root: &Path, running: &mut BTreeMap<PathBuf, WatchedCheckout>) -> bool {
        self.counts.detach(root);
        running.remove(root).is_some()
    }

    fn drop_unwanted(&self, running: &mut BTreeMap<PathBuf, WatchedCheckout>) {
        let counted = self.counted.lock().unwrap_or_else(PoisonError::into_inner);
        running.retain(|root, checkout| {
            let wanted = checkout.has_subscribers() || counted.contains(root);
            if !wanted {
                self.counts.detach(root);
            }
            wanted
        });
    }

    /// Watch the active checkouts whose counts the board keeps asking for, and
    /// let go of those that went quiet. BLOCKING, but a checkout's start does
    /// not hold the running set, so a subscriber never waits for this pass.
    pub(in crate::app) fn watch_counted(&self, bus: &Arc<ChangeBus>) {
        let active = self.counts.active_roots();
        *self.counted.lock().unwrap_or_else(PoisonError::into_inner) = active.clone();
        self.refused().retain(|root, _| active.contains(root));
        let missing: Vec<PathBuf> = {
            let mut running = self.running();
            self.drop_unwanted(&mut running);
            active
                .into_iter()
                .filter(|root| needs_start(running.get(root), root) && !self.was_refused(root))
                .collect()
        };
        if missing.is_empty() {
            return;
        }
        let (began, mut started, mut directories) = (Instant::now(), 0, 0);
        for root in missing {
            if let Some(watched) = self.start_counted(root, bus) {
                started += 1;
                directories += watched;
            }
        }
        crate::logline::say(format!(
            "watch: started {started} checkouts for their counts, {directories} directories in {} ms",
            began.elapsed().as_millis()
        ));
    }

    fn start_counted(&self, root: PathBuf, bus: &Arc<ChangeBus>) -> Option<usize> {
        {
            let mut running = self.running();
            if !needs_start(running.get(&root), &root) {
                return None;
            }
            self.stop(&root, &mut running);
        }
        let checkout = match WatchedCheckout::start(&root, BTreeSet::new(), bus, &self.wake) {
            Ok(checkout) => checkout,
            Err(error) => {
                if self.refused().insert(root, Instant::now()).is_none() {
                    eprintln!("[watch] {error}; its counts are taken in full every refresh");
                }
                return None;
            }
        };
        self.refused().remove(&root);
        let (watched, _) = checkout.extent();
        let mut running = self.running();
        // A subscriber may have started one meanwhile. Theirs stays.
        if running.contains_key(&root) {
            return None;
        }
        self.install(root, checkout, &mut running);
        Some(watched)
    }

    fn refused(&self) -> MutexGuard<'_, BTreeMap<PathBuf, Instant>> {
        self.refused.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn was_refused(&self, root: &Path) -> bool {
        self.refused()
            .get(root)
            .is_some_and(|at| at.elapsed() < SWEEP_INTERVAL)
    }

    /// Sooner than usual while a watcher that lost track waits to start again.
    fn next_sweep(&self) -> Duration {
        let waiting = self
            .running()
            .iter()
            .any(|(root, checkout)| !checkout.holds(root));
        if waiting {
            RESTART_AFTER
        } else {
            SWEEP_INTERVAL
        }
    }

    /// A worktree nobody covers any more, or that left the board, is neither
    /// polled nor remembered as unwatchable: the next time it is covered it
    /// gets a fresh start and, if that fails again, a fresh line in the log.
    fn forget_uncovered(
        &self,
        bus: &ChangeBus,
        roots: &WorktreeRoots,
        wanted: &BTreeMap<&str, &PathBuf>,
    ) {
        let mut warned = self
            .warned
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        warned.retain(|id| wanted.contains_key(id.as_str()));
        for id in roots.keys().filter(|id| !wanted.contains_key(id.as_str())) {
            bus.clear_polled(id);
        }
    }

    fn warn_once(&self, entity_id: &str, error: &WatchError) {
        if self
            .warned
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(entity_id.to_string())
        {
            eprintln!("[watch] {error}; git and files for {entity_id} come from the TTL refresh");
        }
    }

    /// The task that reconciles whenever [`board_moved`](Self::board_moved)
    /// or [`wake`](Self::wake) rings, and once per [`SWEEP_INTERVAL`] anyway.
    /// A build with no runtime under it (the synchronous unit tests) gets no
    /// task, exactly as the bus gets no flusher.
    pub(in crate::app) fn spawn_reconciler(watchers: Arc<Self>, bus: Arc<ChangeBus>) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut sweep = SWEEP_INTERVAL;
                loop {
                    let _ = tokio::time::timeout(sweep, watchers.wake.notified()).await;
                    let (watchers, bus) = (Arc::clone(&watchers), Arc::clone(&bus));
                    let pass = tokio::task::spawn_blocking(move || {
                        watchers.reconcile(&bus);
                        watchers.watch_counted(&bus);
                        watchers.next_sweep()
                    });
                    sweep = pass.await.unwrap_or(SWEEP_INTERVAL);
                }
            });
        }
    }
}

/// The wanted entities by the checkout they share. A root that cannot be
/// resolved keeps its spelling, and fails to start under it.
fn entities_by_checkout(wanted: &BTreeMap<&str, &PathBuf>) -> BTreeMap<PathBuf, BTreeSet<String>> {
    let mut checkouts: BTreeMap<PathBuf, BTreeSet<String>> = BTreeMap::new();
    for (id, root) in wanted {
        let root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
        checkouts.entry(root).or_default().insert(id.to_string());
    }
    checkouts
}

/// Whether the counts need a watcher started here. One with subscribers is
/// theirs to start again.
fn needs_start(running: Option<&WatchedCheckout>, root: &Path) -> bool {
    running.is_none_or(|checkout| checkout.is_due(root) && !checkout.has_subscribers())
}

#[cfg(test)]
mod count_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::carrier::SessionSender;
    use crate::changes::{Kind, Mode, Priority, Scope, SubscriptionSpec, WatchState};

    fn bus_over(watchers: &Arc<WorktreeWatchers>) -> Arc<ChangeBus> {
        let entities = Arc::clone(watchers);
        ChangeBus::with_sources(
            Duration::from_millis(250),
            Arc::new(move || entities.entity_ids()),
            Arc::new(|_| Vec::new()),
        )
    }

    fn worktree_spec(id: &str, scope: Scope) -> SubscriptionSpec {
        SubscriptionSpec {
            id: id.into(),
            scope,
            kinds: [Kind::Git, Kind::Files].into_iter().collect(),
            mode: Mode::Realtime,
            priority: Priority::Foreground,
        }
    }

    fn roots_of(pairs: &[(&str, &std::path::Path)]) -> WorktreeRoots {
        pairs
            .iter()
            .map(|(id, root)| (id.to_string(), root.to_path_buf()))
            .collect()
    }

    /// The first subscription covering a worktree starts its watcher; the
    /// last one leaving drops it.
    #[test]
    fn a_covering_subscription_starts_the_watcher_and_the_last_unsubscribe_drops_it() {
        let dir = tempfile::tempdir().unwrap();
        let watchers = WorktreeWatchers::new();
        let bus = bus_over(&watchers);
        watchers.set_roots(roots_of(&[("run-7", dir.path())]));
        let session = SessionSender::detached("s-1");

        watchers.reconcile(&bus);
        assert!(!watchers.is_watching("run-7"), "nothing covers it yet");

        bus.subscribe(
            &session,
            worktree_spec("s-a", Scope::Entity("run-7".into())),
        );
        watchers.reconcile(&bus);
        assert!(watchers.is_watching("run-7"));

        bus.subscribe(
            &session,
            worktree_spec("s-b", Scope::Entity("run-7".into())),
        );
        bus.unsubscribe_one("s-1", "s-a");
        watchers.reconcile(&bus);
        assert!(
            watchers.is_watching("run-7"),
            "one covering subscription remains"
        );

        bus.unsubscribe_one("s-1", "s-b");
        watchers.reconcile(&bus);
        assert!(!watchers.is_watching("run-7"));
    }

    /// A state-only subscription wants no watcher, whatever its scope.
    #[test]
    fn a_state_only_subscription_starts_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let watchers = WorktreeWatchers::new();
        let bus = bus_over(&watchers);
        watchers.set_roots(roots_of(&[("run-7", dir.path())]));
        bus.subscribe(
            &SessionSender::detached("s-1"),
            SubscriptionSpec {
                kinds: [Kind::State, Kind::Thread].into_iter().collect(),
                ..worktree_spec("s-a", Scope::All)
            },
        );
        watchers.reconcile(&bus);
        assert!(!watchers.is_watching("run-7"));
    }

    /// `{"kind":"all"}` covers every board worktree, tracked as the board
    /// changes: an entity leaving the board loses its watcher, one arriving
    /// gets one.
    #[test]
    fn scope_all_follows_the_board() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let watchers = WorktreeWatchers::new();
        let bus = bus_over(&watchers);
        watchers.set_roots(roots_of(&[("run-a", a.path())]));
        bus.subscribe(
            &SessionSender::detached("s-1"),
            worktree_spec("s-bg", Scope::All),
        );
        watchers.reconcile(&bus);
        assert!(watchers.is_watching("run-a"));
        assert!(!watchers.is_watching("run-b"));

        watchers.set_roots(roots_of(&[("run-b", b.path())]));
        watchers.reconcile(&bus);
        assert!(!watchers.is_watching("run-a"), "left the board");
        assert!(watchers.is_watching("run-b"), "arrived on it");
    }

    /// A root `notify` cannot watch is logged once, marks the worktree polled
    /// for every subscription covering it, and is forgotten again once
    /// nothing covers it.
    #[test]
    fn an_unwatchable_root_is_logged_once_and_answers_polled() {
        let dir = tempfile::tempdir().unwrap();
        let watchers = WorktreeWatchers::new();
        let bus = bus_over(&watchers);
        watchers.set_roots(roots_of(&[("run-7", &dir.path().join("missing"))]));
        let spec = worktree_spec("s-a", Scope::Entity("run-7".into()));
        let session = SessionSender::detached("s-1");
        bus.subscribe(&session, spec.clone());

        watchers.reconcile(&bus);
        watchers.reconcile(&bus);
        assert_eq!(watchers.warned(), vec!["run-7".to_string()]);
        assert!(!watchers.is_watching("run-7"));
        assert_eq!(bus.watch_state(&spec), WatchState::Polled);
        assert_eq!(
            bus.watch_state(&worktree_spec("s-all", Scope::All)),
            WatchState::Polled
        );

        bus.unsubscribe_one("s-1", "s-a");
        watchers.reconcile(&bus);
        assert!(watchers.warned().is_empty());
        assert_eq!(bus.watch_state(&spec), WatchState::Live);
    }

    /// Two racing passes never leave an old roots snapshot applied last. A
    /// pass that read the roots before a source was removed holds the running
    /// set until it has applied them, so the pass that read the removal goes
    /// after it and stops the watcher (#550).
    #[test]
    fn a_stale_reconcile_cannot_restart_a_removed_watcher() {
        let dir = tempfile::tempdir().unwrap();
        let watchers = WorktreeWatchers::new();
        let bus = bus_over(&watchers);
        watchers.set_roots(roots_of(&[("run-7", dir.path())]));
        bus.subscribe(
            &SessionSender::detached("s-1"),
            worktree_spec("s-a", Scope::Entity("run-7".into())),
        );
        watchers.reconcile(&bus);
        assert!(watchers.is_watching("run-7"));

        let (snapshotted, has_snapshot) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let released = Mutex::new(Some(released));
        *watchers.after_snapshot.lock().unwrap() = Some(Arc::new(move || {
            let first = released.lock().unwrap().take();
            if let Some(released) = first {
                snapshotted.send(()).unwrap();
                released.recv().unwrap();
            }
        }));
        let pass = |watchers: &Arc<WorktreeWatchers>| {
            let (watchers, bus) = (Arc::clone(watchers), Arc::clone(&bus));
            std::thread::spawn(move || watchers.reconcile(&bus))
        };
        let stale = pass(&watchers);
        has_snapshot.recv().unwrap();
        watchers.set_roots(WorktreeRoots::new());
        let fresh = pass(&watchers);
        // Before the fix the fresh pass finished here, and the stale one then
        // restarted the watcher it had read. Now it waits for the stale pass.
        let waited = std::time::Instant::now();
        while !fresh.is_finished() && waited.elapsed() < Duration::from_millis(200) {
            std::thread::sleep(Duration::from_millis(5));
        }
        release.send(()).unwrap();
        stale.join().unwrap();
        fresh.join().unwrap();
        assert!(
            !watchers.is_watching("run-7"),
            "the removed root is watched"
        );
    }
}
