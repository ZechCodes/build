//! One watched checkout: its watcher, and who is told what it sees.
use crate::app::checkout_counts::Coverage;
use crate::changes::{ChangeBus, Kind};
use crate::watch::{ChangeSink, WatchError, WorktreeWatcher};
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// The least time between two starts of one checkout's watcher. A checkout
/// whose ignore rules are rewritten over and over must not walk its tree over
/// and over too; its counts are simply taken in full meanwhile.
pub(super) const RESTART_AFTER: Duration = Duration::from_secs(10);

pub(super) struct WatchedCheckout {
    watcher: WorktreeWatcher,
    audience: Arc<Audience>,
    started: Instant,
}

impl WatchedCheckout {
    /// BLOCKING: registers a watch per directory.
    pub(super) fn start(
        root: &Path,
        entities: BTreeSet<String>,
        bus: &Arc<ChangeBus>,
        wake: &Arc<Notify>,
    ) -> Result<Self, WatchError> {
        let audience = Arc::new(Audience {
            entities: Mutex::new(entities),
            bus: Arc::clone(bus),
            coverage: Arc::new(Coverage::of(root)),
            wake: Arc::clone(wake),
        });
        Ok(Self {
            watcher: WorktreeWatcher::start(root, Arc::clone(&audience))?,
            audience,
            started: Instant::now(),
        })
    }

    /// The directories watched, and the ignored subtrees left alone.
    pub(super) fn extent(&self) -> (usize, usize) {
        self.watcher.coverage()
    }

    pub(super) fn coverage(&self) -> Arc<Coverage> {
        Arc::clone(&self.audience.coverage)
    }

    pub(super) fn holds(&self, root: &Path) -> bool {
        self.audience.coverage.holds(root)
    }

    /// Whether it has to be started again, and may be by now.
    pub(super) fn is_due(&self, root: &Path) -> bool {
        !self.holds(root) && self.started.elapsed() >= RESTART_AFTER
    }

    pub(super) fn serve(&self, entities: BTreeSet<String>) {
        *self.audience.entities() = entities;
    }

    pub(super) fn has_subscribers(&self) -> bool {
        !self.audience.entities().is_empty()
    }

    #[cfg(test)]
    pub(super) fn serves(&self, entity: &str) -> bool {
        self.audience.entities().contains(entity)
    }

    #[cfg(test)]
    pub(super) fn age(&mut self, by: Duration) {
        self.started -= by;
    }
}

/// Everyone the checkout's watcher speaks to: the subscribed entities whose
/// checkout it is, and the counts taken from it.
struct Audience {
    entities: Mutex<BTreeSet<String>>,
    bus: Arc<ChangeBus>,
    coverage: Arc<Coverage>,
    wake: Arc<Notify>,
}

impl Audience {
    fn entities(&self) -> MutexGuard<'_, BTreeSet<String>> {
        self.entities.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl ChangeSink for Audience {
    fn note_files(&self, paths: &[String]) {
        for entity in self.entities().iter() {
            self.bus.note_files(entity, paths);
        }
    }

    fn note_git(&self) {
        for entity in self.entities().iter() {
            self.bus.note_kind(entity, Kind::Git);
        }
    }

    fn note_counts_moved(&self) {
        self.coverage.note_move();
    }

    fn note_coverage_lost(&self, reason: &str) {
        if self.coverage.lose() {
            crate::logline::say(format_args!("watch: starting again, {reason}"));
            self.wake.notify_one();
        }
    }
}
