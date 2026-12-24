//! Turns that wait before they wake their agent (#67).
//!
//! Every turn re-reads the agent's whole context, so what a turn costs is that
//! context times the number of turns. A task notice is posted on its
//! tracker's thread the moment it lands, and the turn that tells the agent to
//! read it waits here instead of going at once: a burst of changes wakes the
//! agent once.
//!
//! The waiting turn is a catch-up turn — it reads everything unread off the
//! thread when it is sent — so one of them per agent covers every line posted
//! before it goes. Coalesce on enqueue where the operations allow it, and
//! again on release when the earlier wait ends.
//!
//! A turn waits one of two ways: until its settle window ends, or with no end
//! of its own, for the next delivery to its agent (the Complete reminder). Both
//! stop waiting the moment anything else is delivered to that agent: a direct
//! message, an assignment or the answer to its ask is never delayed, and it
//! takes what is waiting with it.

use std::collections::HashSet;
use std::time::{Duration, Instant};

use super::super::types::PendingAgentTurn;
use super::QueuedTurn;
use crate::app::TabKey;

/// How long an idle tracker's notice waits for the rest of its burst.
pub(in crate::app) const NOTICE_SETTLE_WINDOW: Duration = Duration::from_secs(30);

struct WaitingTurn {
    entry: QueuedTurn,
    /// When the settle window ends. `None` waits for the next delivery.
    until: Option<Instant>,
}

impl WaitingTurn {
    fn window_ended(&self, now: Instant) -> bool {
        self.until.is_some_and(|until| until <= now)
    }
}

#[derive(Default)]
pub(super) struct SettlingTurns {
    waiting: Vec<WaitingTurn>,
    /// The window end a timer has already been asked to wake the queue at.
    wake_asked_for: Option<Instant>,
}

impl SettlingTurns {
    pub(super) fn len(&self) -> usize {
        self.waiting.len()
    }

    pub(super) fn take_conversation(&mut self, conversation_id: &str) -> Self {
        let (taken, remaining) = std::mem::take(&mut self.waiting)
            .into_iter()
            .partition(|waiting| waiting.entry.turn.conversation_id == conversation_id);
        self.waiting = remaining;
        Self {
            waiting: taken,
            wake_asked_for: None,
        }
    }

    pub(super) fn restore(&mut self, mut held: Self) {
        self.waiting.append(&mut held.waiting);
    }

    /// A tentative wake must not shorten another operation's wait. Keep
    /// both until the outcome is known, including a passive reminder that
    /// would otherwise acquire a timer on refusal.
    pub(super) fn add(&mut self, entry: QueuedTurn, until: Option<Instant>) {
        for waiting in &mut self.waiting {
            if !waiting.entry.carries(&entry) {
                continue;
            }
            let next = earlier(waiting.until, until);
            if next != waiting.until && !entry.committed() && waiting.entry.committed() {
                continue;
            }
            waiting.until = next;
            return;
        }
        self.waiting.push(WaitingTurn { entry, until });
    }

    pub(super) fn candidates<'a>(
        &'a self,
        queued: &'a [QueuedTurn],
    ) -> impl Iterator<Item = &'a PendingAgentTurn> {
        fn tab(entry: &QueuedTurn) -> (&str, &std::path::Path) {
            (&entry.turn.agent_id, &entry.turn.root)
        }
        // Avoid a quadratic search through long-lived passive reminders.
        let mut carriers = HashSet::new();
        if self.waiting.iter().any(|waiting| waiting.until.is_none()) {
            carriers.extend(queued.iter().map(tab));
            carriers.extend(
                self.waiting
                    .iter()
                    .filter(|waiting| waiting.until.is_some())
                    .map(|waiting| tab(&waiting.entry)),
            );
        }
        self.waiting
            .iter()
            .filter(move |waiting| {
                waiting.until.is_some() || carriers.contains(&tab(&waiting.entry))
            })
            .map(|waiting| &waiting.entry.turn)
    }

    /// Move into `ready` every waiting turn that may go: `can_go` allows it,
    /// and either its window has ended or another turn to its agent is going
    /// now. A ready turn that reads the thread already carries it, so the
    /// waiting one is dropped rather than sent as a second turn.
    pub(super) fn release(
        &mut self,
        ready: &mut Vec<QueuedTurn>,
        mut can_go: impl FnMut(&PendingAgentTurn) -> bool,
        now: Instant,
    ) {
        if self.waiting.is_empty() {
            return;
        }
        // A timed wake can have a separate passive rider if the two arrived
        // in independently refusable operations.
        let mut waking: HashSet<_> = ready.iter().map(|entry| entry.turn.tab_key()).collect();
        waking.extend(
            self.waiting
                .iter()
                .filter(|waiting| waiting.window_ended(now) && can_go(&waiting.entry.turn))
                .map(|waiting| waiting.entry.turn.tab_key()),
        );
        let (going, waiting): (Vec<_>, Vec<_>) = std::mem::take(&mut self.waiting)
            .into_iter()
            .partition(|waiting| {
                waking.contains(&waiting.entry.turn.tab_key()) && can_go(&waiting.entry.turn)
            });
        self.waiting = waiting;
        for released in going {
            if !ready
                .iter()
                .any(|entry| entry.turn.carries(&released.entry.turn))
            {
                ready.push(released.entry);
            }
        }
    }

    /// The window end a timer should wake the queue at, once per end: `None`
    /// when no window is still open or a wake no later than it is already
    /// asked for.
    pub(super) fn wake_due(&mut self, now: Instant) -> Option<Instant> {
        let next = self
            .waiting
            .iter()
            .filter_map(|waiting| waiting.until)
            .filter(|until| *until > now)
            .min()?;
        if self
            .wake_asked_for
            .is_some_and(|asked| asked > now && asked <= next)
        {
            return None;
        }
        self.wake_asked_for = Some(next);
        Some(next)
    }

    pub(super) fn wake_fired(&mut self, at: Instant) {
        if self.wake_asked_for == Some(at) {
            self.wake_asked_for = None;
        }
    }

    pub(super) fn holds_owner(&self, owner: &str) -> bool {
        self.waiting
            .iter()
            .any(|waiting| waiting.entry.turn.owner == owner)
    }

    pub(super) fn has_pending_wake(&self, key: &TabKey) -> bool {
        self.waiting.iter().any(|waiting| {
            waiting.until.is_some()
                && !waiting.entry.turn.is_stall_maintenance()
                && waiting.entry.turn.tab_key() == *key
        })
    }

    pub(super) fn is_empty(&self) -> bool {
        self.waiting.is_empty()
    }

    #[cfg(test)]
    pub(super) fn fixture_is_drained(&self) -> bool {
        self.waiting.is_empty() && self.wake_asked_for.is_none()
    }

    pub(super) fn refuse(&mut self, operation: &std::sync::Weak<()>) {
        self.waiting
            .retain(|waiting| waiting.entry.survives(operation));
    }

    pub(super) fn retain(&mut self, mut keep: impl FnMut(&PendingAgentTurn) -> bool) {
        self.waiting.retain(|waiting| keep(&waiting.entry.turn));
    }

    /// End every open window now, for a test that cannot wait thirty seconds.
    #[cfg(test)]
    pub(super) fn lapse(&mut self, now: Instant) {
        for waiting in &mut self.waiting {
            if waiting.until.is_some() {
                waiting.until = Some(now);
            }
        }
    }
}

/// The sooner of two waits, where `None` is no end at all.
fn earlier(one: Option<Instant>, other: Option<Instant>) -> Option<Instant> {
    match (one, other) {
        (Some(one), Some(other)) => Some(one.min(other)),
        (one, other) => one.or(other),
    }
}
