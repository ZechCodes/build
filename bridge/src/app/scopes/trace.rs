//! Reservation diagnostics for the timing fixtures.
use super::{ScopeKey, ScopeMode, ScopeSet};
use serde::Serialize;
use std::cell::Cell;
use std::collections::BTreeMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::marker::PhantomData;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Instant;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ScopeTraceContext {
    pub(crate) request_id: u64,
    pub(crate) phase: ScopeTracePhase,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ScopeTracePhase {
    Action,
    Delivery,
}

thread_local! {
    static CONTEXT: Cell<Option<ScopeTraceContext>> = const { Cell::new(None) };
}

impl ScopeTraceContext {
    pub(crate) fn current() -> Option<Self> {
        CONTEXT.get()
    }

    /// Enter on the thread doing synchronous work. Carry the context value
    /// across a worker boundary and enter it there.
    pub(crate) fn enter(self) -> ScopeTraceGuard {
        ScopeTraceGuard(CONTEXT.replace(Some(self)), PhantomData)
    }
}

pub(crate) struct ScopeTraceGuard(Option<ScopeTraceContext>, PhantomData<Rc<()>>);

impl Drop for ScopeTraceGuard {
    fn drop(&mut self) {
        CONTEXT.set(self.0);
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct ScopeTraceRecord {
    /// Identifies any attempt in this capture, including an immediate grant.
    pub(crate) ticket: usize,
    /// Matches the table's admission ticket when the attempt actually queued.
    pub(crate) queue_ticket: Option<u64>,
    pub(crate) family: &'static str,
    pub(crate) context: Option<ScopeTraceContext>,
    /// All timestamps are microseconds from the capture's monotonic epoch.
    pub(crate) attempted_us: u64,
    pub(crate) finished_us: Option<u64>,
    pub(crate) granted_us: Option<u64>,
    pub(crate) released_us: Option<u64>,
    pub(crate) outcome: ScopeTraceOutcome,
    pub(crate) blockers: Vec<ScopeTraceBlocker>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ScopeTraceOutcome {
    Pending,
    Granted,
    Expired,
    ProbeRejected,
}

#[derive(Debug, Serialize)]
pub(crate) struct ScopeTraceBlocker {
    pub(crate) ticket: usize,
    pub(crate) family: &'static str,
    pub(crate) context: Option<ScopeTraceContext>,
    pub(crate) kind: ScopeTraceBlockerKind,
    pub(crate) observed_us: u64,
    pub(crate) keys: Vec<ScopeTraceKey>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ScopeTraceBlockerKind {
    Held,
    Queued,
}

/// Keep the kind and the identity of a key without publishing input strings.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ScopeTraceKey {
    kind: &'static str,
    id: Option<u64>,
}

impl From<&ScopeKey> for ScopeTraceKey {
    fn from(key: &ScopeKey) -> Self {
        let kind = match key {
            ScopeKey::Device => "device",
            ScopeKey::Project(_) => "project",
            ScopeKey::ProjectConversation(_) => "project_conversation",
            ScopeKey::Workspace(_) => "workspace",
            ScopeKey::Task(_) => "task",
            ScopeKey::Plan(_) => "plan",
            ScopeKey::Run(_) => "run",
            ScopeKey::Conversation(_) => "conversation",
            ScopeKey::Agent(_) => "agent",
        };
        let id = (*key != ScopeKey::Device).then(|| {
            let mut hasher = DefaultHasher::new();
            key.hash(&mut hasher);
            hasher.finish()
        });
        Self { kind, id }
    }
}

pub(super) struct ScopeTraceCapture {
    started: Instant,
    pub(super) records: Vec<ScopeTraceRecord>,
    held: BTreeMap<usize, Arc<ScopeSet>>,
}

impl ScopeTraceCapture {
    pub(super) fn new(started: Instant) -> Self {
        Self {
            started,
            records: Vec::new(),
            held: BTreeMap::new(),
        }
    }

    pub(super) fn begin(&mut self, family: &'static str, started: Instant) -> usize {
        let ticket = self.records.len();
        self.records.push(ScopeTraceRecord {
            ticket,
            queue_ticket: None,
            family,
            context: ScopeTraceContext::current(),
            attempted_us: self.offset(started),
            finished_us: None,
            granted_us: None,
            released_us: None,
            outcome: ScopeTraceOutcome::Pending,
            blockers: Vec::new(),
        });
        ticket
    }

    pub(super) fn queue(&mut self, ticket: usize, queue_ticket: u64) {
        self.records[ticket].queue_ticket = Some(queue_ticket);
    }

    pub(super) fn grant(&mut self, ticket: usize, set: &Arc<ScopeSet>) {
        let at = self.offset(Instant::now());
        let record = &mut self.records[ticket];
        record.finished_us = Some(at);
        record.granted_us = Some(at);
        record.outcome = ScopeTraceOutcome::Granted;
        self.held.insert(ticket, Arc::clone(set));
    }

    pub(super) fn reject(&mut self, ticket: usize, outcome: ScopeTraceOutcome) {
        let finished = self.offset(Instant::now());
        let record = &mut self.records[ticket];
        record.outcome = outcome;
        record.finished_us = Some(finished);
    }

    pub(super) fn release(&mut self, ticket: usize) {
        self.records[ticket].released_us = Some(self.offset(Instant::now()));
        self.held.remove(&ticket);
    }

    pub(super) fn observe_blockers<'a>(
        &mut self,
        ticket: usize,
        set: &ScopeSet,
        queued: impl Iterator<Item = (usize, &'a ScopeSet)>,
        now: Instant,
    ) {
        use ScopeTraceBlockerKind::{Held, Queued};
        let observed_us = self.offset(now);
        let existing = &self.records[ticket].blockers;
        let observed: Vec<_> = self
            .held
            .iter()
            .map(|(&blocker, claims)| (blocker, claims.as_ref(), Held))
            .chain(queued.map(|(blocker, claims)| (blocker, claims, Queued)))
            .filter(|(blocker, _, kind)| {
                !existing
                    .iter()
                    .any(|seen| seen.ticket == *blocker && seen.kind == *kind)
            })
            .filter_map(|(blocker, claims, kind)| {
                let keys = conflicting_keys(set, claims);
                if keys.is_empty() {
                    return None;
                }
                let record = &self.records[blocker];
                Some(ScopeTraceBlocker {
                    ticket: blocker,
                    family: record.family,
                    context: record.context,
                    kind,
                    observed_us,
                    keys,
                })
            })
            .collect();
        self.records[ticket].blockers.extend(observed);
    }

    fn offset(&self, at: Instant) -> u64 {
        at.saturating_duration_since(self.started)
            .as_micros()
            .try_into()
            .unwrap_or(u64::MAX)
    }
}

fn conflicting_keys(set: &ScopeSet, blocker: &ScopeSet) -> Vec<ScopeTraceKey> {
    set.0
        .iter()
        .filter(|(key, mode)| {
            blocker
                .0
                .binary_search_by(|(candidate, _)| candidate.cmp(key))
                .is_ok_and(|index| {
                    *mode == ScopeMode::Exclusive || blocker.0[index].1 == ScopeMode::Exclusive
                })
        })
        .map(|(key, _)| ScopeTraceKey::from(key))
        .collect()
}

#[test]
fn scope_trace_context_is_nested_and_thread_local() {
    let action = ScopeTraceContext {
        request_id: 11,
        phase: ScopeTracePhase::Action,
    };
    let delivery = ScopeTraceContext {
        phase: ScopeTracePhase::Delivery,
        ..action
    };
    assert_eq!(ScopeTraceContext::current(), None);
    {
        let _action = action.enter();
        assert_eq!(ScopeTraceContext::current(), Some(action));
        std::thread::spawn(move || {
            assert_eq!(ScopeTraceContext::current(), None);
            let _delivery = delivery.enter();
            assert_eq!(ScopeTraceContext::current(), Some(delivery));
        })
        .join()
        .unwrap();
        {
            let _delivery = delivery.enter();
            assert_eq!(ScopeTraceContext::current(), Some(delivery));
        }
        assert_eq!(ScopeTraceContext::current(), Some(action));
    }
    assert_eq!(ScopeTraceContext::current(), None);
}
