use super::{assert_can_reserve, report_wait, ScopeKey, ScopeMode, ScopeSet};
use std::cmp::Ordering;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[cfg(test)]
thread_local! {
    static QUEUED_SCOPE_WITNESS: std::cell::RefCell<Option<std::sync::mpsc::Sender<Arc<ScopeSet>>>> =
        const { std::cell::RefCell::new(None) };
}

/// Reports the next queued reservation on this thread, before it can proceed.
#[cfg(test)]
pub(crate) fn observe_queued_scope(signal: std::sync::mpsc::Sender<Arc<ScopeSet>>) {
    QUEUED_SCOPE_WITNESS.with_borrow_mut(|slot| *slot = Some(signal));
}

/// The per-device reservation table. The mutex protects only admission metadata.
#[derive(Clone, Default)]
pub(crate) struct ScopeTable {
    inner: Arc<Table>,
}

struct Table {
    legacy: Arc<ScopeSet>,
    state: Mutex<State>,
    changed: Condvar,
    #[cfg(test)]
    queued: Condvar,
}

struct State {
    next_ticket: u64,
    held: HashMap<ScopeKey, Held>,
    queue: VecDeque<Request>,
}

impl Default for Table {
    fn default() -> Self {
        // Uncontended spawn admission must not allocate. The legacy set is
        // immutable and its sole map slot is allocated with the device.
        Self {
            legacy: Arc::new(ScopeSet::legacy_exclusive()),
            state: Mutex::new(State {
                next_ticket: 0,
                held: HashMap::with_capacity(1),
                queue: VecDeque::new(),
            }),
            changed: Condvar::new(),
            #[cfg(test)]
            queued: Condvar::new(),
        }
    }
}

enum Held {
    Shared(usize),
    Exclusive,
}

struct Request {
    ticket: u64,
    set: Arc<ScopeSet>,
    deadline: Option<Instant>,
}

#[derive(Debug)]
pub(crate) struct ScopeWaitExpired;

/// A complete set of claims. Dropping the token releases all claims at once.
pub(crate) struct Reservation {
    table: ScopeTable,
    set: Arc<ScopeSet>,
    family: &'static str,
    waited: Duration,
    charged: bool,
}

impl ScopeTable {
    pub(crate) fn legacy(&self, family: &'static str) -> Reservation {
        self.reserve_set(family, Arc::clone(&self.inner.legacy), None)
            .expect("a reservation without a deadline cannot expire")
    }

    pub(crate) fn reserve(
        &self,
        family: &'static str,
        set: ScopeSet,
        deadline: Option<Instant>,
    ) -> Result<Reservation, ScopeWaitExpired> {
        self.reserve_set(family, Arc::new(set), deadline)
    }

    fn reserve_set(
        &self,
        family: &'static str,
        set: Arc<ScopeSet>,
        deadline: Option<Instant>,
    ) -> Result<Reservation, ScopeWaitExpired> {
        assert_can_reserve();
        assert_valid(&set);
        let started = Instant::now();
        let outcome = self.acquire(&set, deadline);
        let waited = started.elapsed();
        if outcome.is_err() {
            report_wait(family, waited);
        }
        outcome.map(|()| self.reservation(family, set, waited))
    }

    pub(crate) fn try_reserve(&self, family: &'static str, set: ScopeSet) -> Option<Reservation> {
        assert_can_reserve();
        assert_valid(&set);
        let started = Instant::now();
        let set = Arc::new(set);
        let mut state = self.inner.state.try_lock().ok()?;
        let granted = state.can_grant(&set, None, Instant::now());
        if granted {
            state.grant(&set);
        }
        drop(state);
        let waited = started.elapsed();
        if !granted {
            report_wait(family, waited);
        }
        granted.then(|| self.reservation(family, set, waited))
    }

    fn acquire(
        &self,
        set: &Arc<ScopeSet>,
        deadline: Option<Instant>,
    ) -> Result<(), ScopeWaitExpired> {
        let mut state = self.inner.state.lock().unwrap();
        let now = Instant::now();
        if state.can_grant(set, None, now) && !expired(deadline, Instant::now()) {
            state.grant(set);
            return Ok(());
        }
        let ticket = state.next_ticket;
        state.next_ticket = ticket.wrapping_add(1);
        state.queue.push_back(Request {
            ticket,
            set: Arc::clone(set),
            deadline,
        });
        #[cfg(test)]
        {
            self.inner.queued.notify_all();
            crate::timing::witness_scope_wait();
            if let Some(signal) = QUEUED_SCOPE_WITNESS.with_borrow_mut(Option::take) {
                let _ = signal.send(Arc::clone(set));
            }
        }
        loop {
            let now = Instant::now();
            let eligible = !expired(deadline, now) && state.can_grant(set, Some(ticket), now);
            if expired(deadline, Instant::now()) {
                state.remove_waiter(ticket);
                #[cfg(test)]
                self.inner.queued.notify_all();
                drop(state);
                self.inner.changed.notify_all();
                return Err(ScopeWaitExpired);
            }
            if eligible {
                state.remove_waiter(ticket);
                state.grant(set);
                #[cfg(test)]
                self.inner.queued.notify_all();
                return Ok(());
            }
            state = self.inner.wait(state, deadline);
        }
    }

    /// Whether any grant holds `key`, ignoring queued requests.
    #[cfg(test)]
    pub(crate) fn is_held(&self, key: &ScopeKey) -> bool {
        self.inner.state.lock().unwrap().held.contains_key(key)
    }

    #[cfg(test)]
    pub(crate) fn wait_for_queue_len(&self, len: usize) {
        let state = self.inner.state.lock().unwrap();
        let (state, _) = self
            .inner
            .queued
            .wait_timeout_while(state, Duration::from_secs(5), |state| {
                state.queue.len() != len
            })
            .unwrap();
        let queued = state.queue.len();
        drop(state);
        assert_eq!(queued, len, "scope queue length");
    }

    fn reservation(
        &self,
        family: &'static str,
        set: Arc<ScopeSet>,
        waited: Duration,
    ) -> Reservation {
        Reservation {
            table: self.clone(),
            set,
            family,
            waited,
            charged: false,
        }
    }
}

impl Table {
    fn wait<'a>(
        &self,
        state: MutexGuard<'a, State>,
        deadline: Option<Instant>,
    ) -> MutexGuard<'a, State> {
        match deadline {
            Some(deadline) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                self.changed.wait_timeout(state, remaining).unwrap().0
            }
            None => self.changed.wait(state).unwrap(),
        }
    }
}

impl State {
    // Older waiters order overlapping requests. Disjoint requests can pass
    // them, while an older writer prevents later readers from extending its wait.
    fn can_grant(&self, set: &ScopeSet, ticket: Option<u64>, now: Instant) -> bool {
        !set.0
            .iter()
            .any(|(key, mode)| self.held.get(key).is_some_and(|held| held.conflicts(*mode)))
            && !self
                .queue
                .iter()
                .take_while(|request| Some(request.ticket) != ticket)
                .any(|request| !expired(request.deadline, now) && conflicts(&request.set, set))
    }

    fn grant(&mut self, set: &ScopeSet) {
        for (key, mode) in &set.0 {
            match self.held.get_mut(key) {
                Some(held) => held.add_reader(),
                None => {
                    self.held.insert(key.clone(), Held::new(*mode));
                }
            }
        }
    }

    fn release(&mut self, set: &ScopeSet) {
        for (key, _) in &set.0 {
            let held = self.held.get_mut(key).expect("scope claim must be held");
            if held.release_last() {
                self.held.remove(key);
            }
        }
    }

    fn remove_waiter(&mut self, ticket: u64) {
        let position = self
            .queue
            .iter()
            .position(|request| request.ticket == ticket)
            .expect("scope request must be queued");
        self.queue.remove(position);
    }
}

impl Held {
    fn new(mode: ScopeMode) -> Self {
        match mode {
            ScopeMode::Shared => Self::Shared(1),
            ScopeMode::Exclusive => Self::Exclusive,
        }
    }

    fn conflicts(&self, mode: ScopeMode) -> bool {
        matches!(self, Self::Exclusive) || mode == ScopeMode::Exclusive
    }

    fn add_reader(&mut self) {
        let Self::Shared(readers) = self else {
            unreachable!("an exclusive claim cannot gain readers");
        };
        *readers += 1;
    }

    fn release_last(&mut self) -> bool {
        match self {
            Self::Exclusive => true,
            Self::Shared(readers) => {
                *readers -= 1;
                *readers == 0
            }
        }
    }
}

impl Reservation {
    pub(crate) fn belongs_to(&self, table: &ScopeTable) -> bool {
        Arc::ptr_eq(&self.table.inner, &table.inner)
    }

    pub(crate) fn covers(&self, key: &ScopeKey, mode: ScopeMode) -> bool {
        self.set().covers(key, mode)
    }

    pub(crate) fn recompute(
        self,
        table: &ScopeTable,
        set: ScopeSet,
        deadline: Option<Instant>,
    ) -> Result<Reservation, ScopeWaitExpired> {
        let family = self.family();
        drop(self);
        table.reserve(family, set, deadline)
    }

    pub(crate) fn set(&self) -> &ScopeSet {
        &self.set
    }

    pub(crate) fn shared_set(&self) -> &Arc<ScopeSet> {
        &self.set
    }

    /// One admission can cover several separate app holds.
    pub(crate) fn take_frame_wait(&mut self) -> Option<Duration> {
        (!std::mem::replace(&mut self.charged, true)).then_some(self.waited)
    }

    #[cfg(test)]
    pub(crate) fn waited(&self) -> Duration {
        self.waited
    }

    pub(crate) fn family(&self) -> &'static str {
        self.family
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let mut state = self.table.inner.state.lock().unwrap();
        state.release(self.set());
        drop(state);
        self.table.inner.changed.notify_all();
        report_wait(self.family, self.waited);
    }
}

fn expired(deadline: Option<Instant>, now: Instant) -> bool {
    deadline.is_some_and(|deadline| now >= deadline)
}

fn assert_valid(set: &ScopeSet) {
    if cfg!(any(debug_assertions, test)) {
        assert!(!set.0.is_empty(), "scope set must be nonempty");
        assert!(
            set.0.windows(2).all(|pair| pair[0].0 < pair[1].0),
            "scope set keys must be strictly sorted"
        );
    }
}

fn conflicts(left: &ScopeSet, right: &ScopeSet) -> bool {
    let (mut left, mut right) = (left.0.as_slice(), right.0.as_slice());
    while let (Some((left_key, left_mode)), Some((right_key, right_mode))) =
        (left.first(), right.first())
    {
        match left_key.cmp(right_key) {
            Ordering::Less => left = &left[1..],
            Ordering::Greater => right = &right[1..],
            Ordering::Equal => {
                if *left_mode == ScopeMode::Exclusive || *right_mode == ScopeMode::Exclusive {
                    return true;
                }
                left = &left[1..];
                right = &right[1..];
            }
        }
    }
    false
}

#[cfg(test)]
mod tests;
