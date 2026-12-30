//! Admission for writers on one device. The table mutex protects only the
//! key map and the wait queue. A transferable grant owns the keys, and a
//! synchronous section enters it on the thread doing the actual work.

pub(super) mod gate;
mod keys;
#[cfg(test)]
pub(in crate::app) mod legacy_waiter;
pub(super) mod owners;
mod table;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) mod trace;

use std::cell::{Cell, RefCell};
use std::marker::PhantomData;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

pub(crate) use keys::{OwnerChain, ScopeKey, ScopeLevel, ScopeMode, ScopeSet, ScopeSetBuilder};
#[cfg(test)]
pub(crate) use table::observe_queued_scope;
pub(crate) use table::{Reservation, ScopeTable};
#[cfg(test)]
pub(crate) use trace::{ScopeTraceContext, ScopeTracePhase};

fn report_wait(family: &'static str, waited: Duration) {
    report_wait_to(family, waited, |line| crate::logline::say(line));
}

fn report_wait_to(family: &str, waited: Duration, sink: impl FnOnce(&str)) {
    if waited > Duration::from_millis(100) {
        sink(&format!(
            "scope_wait={family}/{:.1}",
            waited.as_secs_f64() * 1000.0
        ));
    }
}

struct EnteredScopes {
    current: Option<EnteredScope>,
    outer: Vec<EnteredScope>,
}

struct EnteredScope {
    set: Arc<ScopeSet>,
    family: &'static str,
}

thread_local! {
    static ENTERED: RefCell<EnteredScopes> = const {
        RefCell::new(EnteredScopes { current: None, outer: Vec::new() })
    };
    static STATE_GUARDS: Cell<usize> = const { Cell::new(0) };
    static GIT_HOLDS: Cell<usize> = const { Cell::new(0) };
}

const CHECK_ORDER: bool = cfg!(any(debug_assertions, test));

fn assert_can_reserve() {
    if CHECK_ORDER {
        assert!(GIT_HOLDS.get() == 0, "cannot reserve under a SyncLock");
        assert_eq!(STATE_GUARDS.get(), 0, "cannot reserve under a state guard");
        assert!(!is_entered(), "one reservation per operation");
    }
}

pub(crate) fn is_entered() -> bool {
    ENTERED.with_borrow(|entered| entered.current.is_some())
}

#[cfg(test)]
pub(in crate::app) fn state_guard_held() -> bool {
    STATE_GUARDS.get() != 0
}

/// Lock classes, outermost first: reservation, review fences, Git common
/// directory, state guards, SQLite (#11 S9). Review fences (the merge lease,
/// the opening journal) are taken outside Git. A reserved section may wait
/// for Git; a thread holding the app mutex may not, and a Git holder may not
/// reserve.
pub(crate) fn assert_git_order() {
    if CHECK_ORDER {
        assert_eq!(
            STATE_GUARDS.get(),
            0,
            "cannot wait for Git under a state guard"
        );
    }
}

/// Marks a held common Git directory lock on this thread. The lock is not
/// `Send`, so its release always runs on the thread that counted it.
pub(crate) struct GitHold(PhantomData<Rc<()>>);

impl GitHold {
    pub(crate) fn enter() -> Self {
        if CHECK_ORDER {
            GIT_HOLDS.set(GIT_HOLDS.get() + 1);
        }
        Self(PhantomData)
    }
}

impl Drop for GitHold {
    fn drop(&mut self) {
        if CHECK_ORDER {
            GIT_HOLDS.set(GIT_HOLDS.get() - 1);
        }
    }
}

pub(crate) fn assert_no_reserved_wait(fence: &'static str) {
    if CHECK_ORDER {
        assert!(!is_entered(), "cannot wait for {fence} under a reservation");
    }
}

/// The owners of the synchronous operation entered on this thread. Writers
/// use these claims for validation in release builds too.
pub(crate) fn entered_set() -> Option<Arc<ScopeSet>> {
    ENTERED.with_borrow(|entered| entered.current.as_ref().map(|scope| Arc::clone(&scope.set)))
}

/// The fixed operation family for diagnostics on this synchronous section.
pub(crate) fn entered_family() -> Option<&'static str> {
    ENTERED.with_borrow(|entered| entered.current.as_ref().map(|scope| scope.family))
}

pub(crate) fn assert_exclusive(key: &ScopeKey) {
    if CHECK_ORDER {
        ENTERED.with_borrow(|entered| {
            assert!(
                entered
                    .current
                    .as_ref()
                    .is_some_and(|scope| scope.set.covers(key, ScopeMode::Exclusive)),
                "missing exclusive owner scope for {key:?}"
            );
        });
    }
}

/// The grant may move between threads. Its entered section, like an app
/// guard, may not. Never leave thread state installed across an await.
pub(crate) struct ActiveReservation {
    _local: Activation,
    reservation: Reservation,
}

impl ActiveReservation {
    pub(crate) fn enter(reservation: Reservation) -> Self {
        assert_can_reserve();
        ENTERED.with_borrow_mut(|entered| {
            let scope = EnteredScope {
                set: Arc::clone(reservation.shared_set()),
                family: reservation.family(),
            };
            if let Some(previous) = entered.current.replace(scope) {
                entered.outer.push(previous);
            }
        });
        Self {
            reservation,
            _local: Activation(PhantomData),
        }
    }

    /// End this worker's synchronous section while retaining the keys.
    pub(crate) fn leave(self) -> Reservation {
        self.reservation
    }

    pub(crate) fn grant(&self) -> &Reservation {
        &self.reservation
    }
}

struct Activation(PhantomData<Rc<()>>);

impl Drop for Activation {
    fn drop(&mut self) {
        ENTERED.with_borrow_mut(|entered| entered.current = entered.outer.pop());
    }
}

/// Installed immediately before taking the app mutex, removed with its guard.
pub(crate) struct StateGuard(PhantomData<Rc<()>>);

impl StateGuard {
    pub(crate) fn enter() -> Self {
        if CHECK_ORDER {
            assert!(is_entered(), "app mutex requires an active reservation");
            STATE_GUARDS.set(STATE_GUARDS.get() + 1);
        }
        Self(PhantomData)
    }
}

impl Drop for StateGuard {
    fn drop(&mut self) {
        if CHECK_ORDER {
            STATE_GUARDS.set(STATE_GUARDS.get() - 1);
        }
    }
}
