//! The counts last taken from each checkout, and when one can be served again
//! instead of walking the tree.
//!
//! A watched board asks for external checkout counts every ten seconds. An answer is
//! reused while the commits it was measured between stand still and a watcher
//! vouches that nothing in the checkout has moved since it was taken. A
//! watched checkout is still counted in full every [`FULL_CHECK`], which is
//! what bounds an event the kernel, `notify` or the ignore rules kept from us.
//! An uncovered checkout is counted on every board refresh. Run stats can
//! reuse an inactive checkout's count until the slow check.
//!
//! The reconciler in [`super::watchers`] watches checkouts while the board has demand,
//! and active checkouts whose run counts are used.
//!
//! Every read here touches the disk, so nothing in this module but
//! [`CheckoutCounts::set_agent_roots`] runs under the app mutex.

mod activity;
mod answers;
mod basis;
mod coverage;

use activity::Activity;
pub(in crate::app) use answers::Answers;
use basis::Basis;
pub(in crate::app) use coverage::Coverage;
use std::any::{Any, TypeId};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// The longest an answer is served without counting again.
const FULL_CHECK: Duration = Duration::from_secs(5 * 60);

/// How long a checkout nobody asks about keeps its answers and its watcher.
const FORGET_AFTER: Duration = Duration::from_secs(5 * 60);

/// Whether a caller can take an answer counted earlier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::app) enum Reuse {
    /// Its cached value only aged out.
    Unmoved,
    /// Something is known to have changed, possibly moments ago, and the
    /// event may still be on its way.
    Never,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CountDemand {
    Run,
    Board,
}

#[derive(Default)]
pub(in crate::app) struct CheckoutCounts {
    checkouts: Mutex<HashMap<PathBuf, Checkout>>,
    /// Where agents are running, in whatever spelling their tabs hold.
    agents: Mutex<BTreeSet<PathBuf>>,
    /// The watcher reconciler's doorbell.
    wake: Arc<tokio::sync::Notify>,
}

struct Checkout {
    /// Last request for a run stat.
    asked: Option<Instant>,
    /// Last request for an external scan or workspace summary.
    board_asked: Option<Instant>,
    activity: Activity,
    coverage: Option<Arc<Coverage>>,
    /// Bumped whenever a watcher comes or goes. What a watcher saw is not
    /// read once it has gone, so a count it began is not kept after.
    watching: u64,
    answers: HashMap<Question, Answer>,
}

/// The type of an answer and the base branch it was measured against.
type Question = (TypeId, String);

struct Answer {
    basis: Basis,
    counted: Instant,
    /// The watcher that covered the count, and its moves when it began.
    vouched: Option<(Arc<Coverage>, u64)>,
    value: Arc<dyn Any + Send + Sync>,
}

impl Checkout {
    fn new() -> Self {
        Self {
            asked: None,
            board_asked: None,
            activity: Activity::Unknown,
            coverage: None,
            watching: 0,
            answers: HashMap::new(),
        }
    }

    /// A watcher came or went: no answer kept so far can be vouched for.
    fn rewatch(&mut self, coverage: Option<Arc<Coverage>>) {
        self.coverage = coverage;
        self.watching += 1;
        self.answers.clear();
    }

    fn is_asked_about(&self) -> bool {
        self.asked.is_some_and(|at| at.elapsed() < FORGET_AFTER)
    }

    fn is_asked_about_on_board(&self) -> bool {
        self.board_asked
            .is_some_and(|at| at.elapsed() < FORGET_AFTER)
    }

    fn vouched(&self) -> Option<(Arc<Coverage>, u64)> {
        let coverage = self.coverage.as_ref()?;
        Some((Arc::clone(coverage), coverage.moves()))
    }

    /// Whether `answer` still stands, its basis aside.
    fn stands(&self, root: &Path, answer: &Answer) -> bool {
        if answer.counted.elapsed() >= FULL_CHECK {
            return false;
        }
        match (&self.coverage, &answer.vouched) {
            (None, None) => self.activity.is_inactive(),
            (None, Some(_)) => false,
            (Some(now), Some((then, moves))) => {
                Arc::ptr_eq(now, then) && now.moves() == *moves && now.holds(root)
            }
            (Some(_), None) => false,
        }
    }
}

impl Reuse {
    /// For a refresh replacing a value computed then. Nothing cached means it
    /// was never computed, or was thrown away because the tree moved.
    pub(in crate::app) fn replacing(computed: Option<Instant>) -> Self {
        match computed {
            Some(_) => Self::Unmoved,
            None => Self::Never,
        }
    }
}

impl CheckoutCounts {
    pub(in crate::app) fn waking(wake: Arc<tokio::sync::Notify>) -> Self {
        Self {
            wake,
            ..Self::default()
        }
    }

    /// A moment's hold over plain maps, left whole by a panicking holder.
    fn checkouts(&self) -> MutexGuard<'_, HashMap<PathBuf, Checkout>> {
        self.checkouts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// The answer `count` would give for the checkout at `root`, counted only
    /// when an earlier one no longer stands. A count that failed, in whole or
    /// in part, is an `Err` and is never kept, so the next ask tries again.
    fn answer<T: Clone + Send + Sync + 'static, E>(
        &self,
        root: &Path,
        base: &str,
        project_base: Option<git2::Oid>,
        reuse: Reuse,
        demand: CountDemand,
        count: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        let Ok(root) = root.canonicalize() else {
            return count();
        };
        // Both the basis and the watcher's moves are read before counting: a
        // change that lands during the count leaves the answer already stale.
        let Some(basis) = Basis::read(&root, base, project_base) else {
            return count();
        };
        let question = (TypeId::of::<T>(), base.to_string());
        let kept = self.ask(&root, &question, &basis, reuse, demand);
        if let Some(value) = kept.as_ref().and_then(|value| value.downcast_ref::<T>()) {
            return Ok(value.clone());
        }
        let (watching, vouched) = self
            .checkouts()
            .get(&root)
            .map(|checkout| (checkout.watching, checkout.vouched()))
            .unwrap_or_default();
        let value = count()?;
        let still = |checkout: &&mut Checkout| checkout.watching == watching;
        if let Some(checkout) = self.checkouts().get_mut(&root).filter(still) {
            checkout.answers.insert(
                question,
                Answer {
                    basis,
                    counted: Instant::now(),
                    vouched,
                    value: Arc::new(value.clone()),
                },
            );
        }
        Ok(value)
    }

    /// The kept answer if it stands. Otherwise it is dropped, so a count that
    /// then fails cannot bring it back.
    fn ask(
        &self,
        root: &Path,
        question: &Question,
        basis: &Basis,
        reuse: Reuse,
        demand: CountDemand,
    ) -> Option<Arc<dyn Any + Send + Sync>> {
        let mut checkouts = self.checkouts();
        let checkout = checkouts
            .entry(root.to_path_buf())
            .or_insert_with(Checkout::new);
        let now = Instant::now();
        let wake = match demand {
            CountDemand::Run => checkout.asked.replace(now).is_none(),
            CountDemand::Board => {
                checkout.board_asked = Some(now);
                checkout.coverage.is_none()
            }
        };
        if wake {
            self.wake.notify_one();
        }
        let kept = checkout.answers.get(question)?;
        // Edits must appear while the board is open even in old checkouts.
        let can_reuse = demand == CountDemand::Run || checkout.coverage.is_some();
        if reuse == Reuse::Unmoved
            && can_reuse
            && kept.basis == *basis
            && checkout.stands(root, kept)
        {
            return Some(Arc::clone(&kept.value));
        }
        if checkout.activity.is_inactive() && !kept.basis.same_head(basis) {
            checkout.activity = Activity::Unknown;
            self.wake.notify_one();
        }
        checkout.answers.remove(question);
        None
    }

    /// Where agents are running now. Those checkouts count as active.
    pub(in crate::app) fn set_agent_roots(&self, roots: BTreeSet<PathBuf>) {
        let mut agents = self.agents.lock().unwrap_or_else(PoisonError::into_inner);
        if *agents != roots {
            *agents = roots;
            self.wake.notify_one();
        }
    }

    /// Forget the checkouts nobody asks about any more, look again at those
    /// whose activity is due, and name the ones that should have a watcher.
    /// BLOCKING: looking again can walk a tree.
    pub(in crate::app) fn active_roots(&self, watching_board: bool) -> BTreeSet<PathBuf> {
        let board_wants =
            |checkout: &Checkout| watching_board && checkout.is_asked_about_on_board();
        let due: Vec<PathBuf> = {
            let mut checkouts = self.checkouts();
            checkouts.retain(|_, checkout| {
                checkout.is_asked_about()
                    || checkout.is_asked_about_on_board()
                    || checkout.coverage.is_some()
            });
            checkouts
                .iter()
                .filter(|(_, checkout)| {
                    checkout.is_asked_about()
                        && !board_wants(checkout)
                        && checkout.activity.is_due()
                })
                .map(|(root, _)| root.clone())
                .collect()
        };
        for root in due {
            let activity = Activity::probe(&root);
            if let Some(checkout) = self.checkouts().get_mut(&root) {
                checkout.activity = activity;
            }
        }
        let agents = self.canonical_agent_roots();
        self.checkouts()
            .iter()
            .filter(|(root, checkout)| {
                board_wants(checkout)
                    || (checkout.is_asked_about()
                        && (checkout.activity.is_active()
                            || agents.iter().any(|agent| shares(root, agent))))
            })
            .map(|(root, _)| root.clone())
            .collect()
    }

    fn canonical_agent_roots(&self) -> Vec<PathBuf> {
        let agents = self
            .agents
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        agents
            .iter()
            .filter_map(|root| root.canonicalize().ok())
            .collect()
    }

    /// A watcher now covers `root`. Counts taken before this are not its to
    /// vouch for.
    pub(in crate::app) fn attach(&self, root: &Path, coverage: Arc<Coverage>) {
        self.checkouts()
            .entry(root.to_path_buf())
            .or_insert_with(Checkout::new)
            .rewatch(Some(coverage));
    }

    /// The watcher on `root` is gone, and with it what it saw: no count it
    /// vouched for, or was vouching for, is served again.
    pub(in crate::app) fn detach(&self, root: &Path) {
        if let Some(checkout) = self.checkouts().get_mut(root) {
            if checkout.coverage.is_some() {
                checkout.rewatch(None);
            }
        }
    }

    /// Whether every answer kept for `root` would be served again.
    #[cfg(test)]
    pub(in crate::app) fn stands_for_test(&self, root: &Path) -> bool {
        self.checkouts().get(root).is_some_and(|checkout| {
            !checkout.answers.is_empty()
                && checkout
                    .answers
                    .values()
                    .all(|answer| checkout.stands(root, answer))
        })
    }
}

/// An agent works in a checkout, in a workspace holding it, or in a directory
/// inside it.
fn shares(checkout: &Path, agent: &Path) -> bool {
    checkout.starts_with(agent) || agent.starts_with(checkout)
}

#[cfg(test)]
mod tests;
