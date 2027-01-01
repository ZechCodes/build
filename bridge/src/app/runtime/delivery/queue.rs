//! This type owns queue order and in-flight accounting only. AppState-dependent
//! preparation and the per-turn SettlingHandle guard remain in the runtime adapter.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::Duration;
use std::time::Instant;

use super::types::{PendingAgentTurn, StartupRetries};
use crate::app::runtime::resume::RESUME_PHASE;
use crate::app::scopes::{self, ScopeKey};
use crate::app::TabKey;
use crate::operation::OperationReceipt;
use crate::templates::{without_trailing_standing_notes, USER_ASK_NOTE};

mod settling;

pub(in crate::app) use settling::NOTICE_SETTLE_WINDOW;

#[derive(Default)]
pub(in crate::app) struct DeliveryQueue {
    operations: Vec<Weak<()>>,
    queued: Vec<QueuedTurn>,
    comment_resumes: Vec<PendingAgentTurn>,
    /// Turns that do not wake their agent yet. Not "on their way" to anyone:
    /// [`Self::holds_owner`] and [`Self::holds_agent`] do not count them, so no
    /// verb skips a turn of its own because one of these is waiting.
    settling: settling::SettlingTurns,
    #[cfg(test)]
    notice_settle_window_for_test: Option<Duration>,
    owners_in_flight: HashMap<String, usize>,
    agents_in_flight: HashMap<TabKey, usize>,
    /// Includes textless starts, which may send a naming turn. Keep both
    /// later sends and reset behind the ticket while the start is in flight.
    executions_in_flight: HashMap<TabKey, Executions>,
    regular_wakes_in_flight: HashMap<TabKey, usize>,
    resumes_in_flight: HashMap<TabKey, usize>,
    /// Standalone commands retain this ticket across checkout changes.
    compactions_in_flight: HashMap<String, Weak<()>>,
}

#[derive(Default)]
struct Executions {
    completion: DeliveryCompletion,
    /// A final report can arrive before the first clock starts. Both sides
    /// of the status poll would then see an empty clock.
    clock_stops: u64,
}

/// A snapshot of an agent's accepted executions. Reset waits for their final
/// callbacks off the app lock before discarding the generation they belong to.
#[derive(Clone, Default)]
pub(in crate::app) struct DeliveryCompletion(Arc<(Mutex<usize>, Condvar)>);

impl DeliveryCompletion {
    fn start(&self) {
        let (count, _) = &*self.0;
        *count.lock().unwrap() += 1;
    }

    fn settle(&self) -> bool {
        let (count, waiting) = &*self.0;
        let mut count = count.lock().unwrap();
        *count -= 1;
        let complete = *count == 0;
        if complete {
            waiting.notify_all();
        }
        complete
    }

    pub(in crate::app) fn wait(&self, timeout: Duration) -> bool {
        let (count, waiting) = &*self.0;
        let (count, _) = waiting
            .wait_timeout_while(count.lock().unwrap(), timeout, |count| *count > 0)
            .unwrap();
        *count == 0
    }
}

pub(in crate::app) struct HeldConversationTurns {
    conversation_id: String,
    queued: Vec<QueuedTurn>,
    settling: settling::SettlingTurns,
}

/// One synchronous mutation, entirely within its app guard. Dropping the
/// checkpoint accepts its turns. Only refusal needs to visit the queue.
#[must_use]
pub(in crate::app) struct DeliveryCheckpoint {
    operation: Arc<()>,
    _local: std::marker::PhantomData<std::rc::Rc<()>>,
}

pub(super) struct QueuedTurn {
    pub(super) turn: PendingAgentTurn,
    /// In-memory pre-handoff history for this durable operation. On acceptance
    /// the entry is consumed, so the next message begins with a fresh count.
    pub(super) startup_retries: StartupRetries,
    operation: Weak<()>,
}

impl QueuedTurn {
    fn survives(&self, refused: &Weak<()>) -> bool {
        if self.turn.survives_refusal || !self.operation.ptr_eq(refused) {
            return true;
        }
        assert_conversation_scope(&self.turn.conversation_id);
        false
    }

    /// A tentative turn cannot be the only carrier of another mutation's
    /// notice. A committed turn can carry any later notice it will read.
    fn carries(&self, other: &Self) -> bool {
        self.turn.carries(&other.turn)
            && (self.committed()
                || (self.operation.ptr_eq(&other.operation) && !other.turn.survives_refusal))
    }

    fn committed(&self) -> bool {
        self.turn.survives_refusal || self.operation.strong_count() == 0
    }
}

fn assert_conversation_scope(id: &str) {
    if cfg!(any(debug_assertions, test)) && scopes::is_entered() {
        scopes::assert_exclusive(&ScopeKey::Conversation(id.to_owned()));
    }
}

/// An exact pair of counters owed by one turn.
///
/// This deliberately owns no callback or application handle and has no Drop.
/// The runtime adapter must immediately wrap every returned ticket in its
/// per-turn SettlingHandle RAII guard.
pub(in crate::app) struct DeliveryTicket {
    owner: String,
    told_agent: Option<TabKey>,
    execution: TabKey,
    wakes_for_work: bool,
    resuming: bool,
}

impl DeliveryQueue {
    pub(in crate::app) fn memory_counts(&self) -> [(&'static str, usize); 4] {
        [
            ("delivery_queued", self.queued.len()),
            ("delivery_settling", self.settling.len()),
            ("delivery_active_agents", self.agents_in_flight.len()),
            (
                "delivery_active_executions",
                self.executions_in_flight.len(),
            ),
        ]
    }

    pub(in crate::app) fn take_conversation(
        &mut self,
        conversation_id: &str,
    ) -> HeldConversationTurns {
        assert_conversation_scope(conversation_id);
        let (queued, remaining) = std::mem::take(&mut self.queued)
            .into_iter()
            .partition(|entry| entry.turn.conversation_id == conversation_id);
        self.queued = remaining;
        HeldConversationTurns {
            conversation_id: conversation_id.to_owned(),
            queued,
            settling: self.settling.take_conversation(conversation_id),
        }
    }

    pub(in crate::app) fn restore_conversation(&mut self, mut held: HeldConversationTurns) {
        assert_conversation_scope(&held.conversation_id);
        // Each turn keeps the operation it originally spoke for.
        self.queued.append(&mut held.queued);
        self.settling.restore(held.settling);
    }

    pub(in crate::app) fn enqueue(&mut self, turn: PendingAgentTurn) {
        assert_conversation_scope(&turn.conversation_id);
        self.queued.push(QueuedTurn {
            turn,
            startup_retries: StartupRetries::default(),
            operation: self.operation(),
        });
    }

    /// Queue a turn that waits out [`NOTICE_SETTLE_WINDOW`] before it wakes
    /// its agent, so whatever else lands in the window rides the same turn.
    pub(in crate::app) fn enqueue_after_settle_window(&mut self, turn: PendingAgentTurn) {
        let window = NOTICE_SETTLE_WINDOW;
        #[cfg(test)]
        let window = self.notice_settle_window_for_test.unwrap_or(window);
        self.enqueue_waiting(turn, Some(Instant::now() + window));
    }

    /// Queue a turn that wakes its agent now, taking what waits for it along.
    /// Unlike [`Self::enqueue`] it joins a turn that already carries it.
    pub(in crate::app) fn enqueue_with_what_waits(&mut self, turn: PendingAgentTurn) {
        self.enqueue_waiting(turn, Some(Instant::now()));
    }

    /// Queue a turn that never wakes its agent on its own: it goes with the
    /// next turn that does.
    pub(in crate::app) fn enqueue_with_next_delivery(&mut self, turn: PendingAgentTurn) {
        self.enqueue_waiting(turn, None);
    }

    fn enqueue_waiting(&mut self, turn: PendingAgentTurn, until: Option<Instant>) {
        assert_conversation_scope(&turn.conversation_id);
        let entry = QueuedTurn {
            turn,
            startup_retries: StartupRetries::default(),
            operation: self.operation(),
        };
        if self.queued.iter().any(|queued| queued.carries(&entry)) {
            return;
        }
        self.settling.add(entry, until);
    }

    pub(in crate::app) fn checkpoint(&mut self) -> DeliveryCheckpoint {
        self.operations
            .retain(|operation| operation.strong_count() > 0);
        let operation = Arc::new(());
        self.operations.push(Arc::downgrade(&operation));
        DeliveryCheckpoint {
            operation,
            _local: std::marker::PhantomData,
        }
    }

    /// A nested action has its own outcome. After it returns, any more
    /// enqueues belong to the enclosing action again.
    fn operation(&self) -> Weak<()> {
        self.operations
            .iter()
            .rev()
            .find(|operation| operation.strong_count() > 0)
            .cloned()
            .unwrap_or_default()
    }

    pub(in crate::app) fn refuse_since(&mut self, checkpoint: DeliveryCheckpoint) {
        let refused = Arc::downgrade(&checkpoint.operation);
        self.queued.retain(|entry| entry.survives(&refused));
        self.settling.refuse(&refused);
    }

    pub(in crate::app) fn queue_comment_resume(&mut self, turn: PendingAgentTurn) {
        if !self
            .comment_resumes
            .iter()
            .any(|pending| pending.conversation_id == turn.conversation_id)
        {
            self.comment_resumes.push(turn);
        }
    }

    pub(super) fn take_comment_resumes(
        &mut self,
        held: impl Fn(&PendingAgentTurn) -> bool,
    ) -> Vec<PendingAgentTurn> {
        let (held, ready) = self.comment_resumes.drain(..).partition(held);
        self.comment_resumes = held;
        ready
    }

    /// Include every timed wake, even one that may expire during admission.
    /// A passive reminder needs coverage only when a carrier exists.
    pub(in crate::app) fn drain_candidates(&self) -> impl Iterator<Item = &PendingAgentTurn> {
        self.queued()
            .chain(self.settling.candidates(&self.queued))
            .filter(|turn| !self.provider_send_blocked(&turn.tab_key()))
    }

    /// Partition under the caller's existing AppState guard.
    ///
    /// The caller must prepare all returned turns before calling `start` and
    /// must not release the guard between this call and ticket creation.
    ///
    /// A settling turn comes too once its window has ended, or at once when
    /// another turn to its agent is going.
    pub(super) fn take_ready_for_delivery(
        &mut self,
        mut hold: impl FnMut(&PendingAgentTurn) -> bool,
    ) -> Vec<QueuedTurn> {
        let paused: std::collections::HashSet<_> = self
            .queued
            .iter()
            .filter(|entry| entry.startup_retries.is_paused())
            .map(|entry| (entry.turn.tab_key(), entry.turn.conversation_id.clone()))
            .collect();
        let mut hold = |turn: &PendingAgentTurn| {
            hold(turn)
                || (!paused.is_empty()
                    && paused.contains(&(turn.tab_key(), turn.conversation_id.clone())))
        };
        let mut ready = Vec::new();
        let mut held = Vec::new();
        for entry in std::mem::take(&mut self.queued) {
            if hold(&entry.turn) || self.provider_send_blocked(&entry.turn.tab_key()) {
                held.push(entry);
            } else {
                ready.push(entry);
            }
        }
        self.queued = held;
        let mut settling = std::mem::take(&mut self.settling);
        settling.release(
            &mut ready,
            |turn| !hold(turn) && !self.provider_send_blocked(&turn.tab_key()),
            Instant::now(),
        );
        self.settling = settling;
        ready
    }

    #[cfg(test)]
    pub(in crate::app) fn take_ready(
        &mut self,
        hold: impl FnMut(&PendingAgentTurn) -> bool,
    ) -> Vec<PendingAgentTurn> {
        self.take_ready_for_delivery(hold)
            .into_iter()
            .map(|entry| entry.turn)
            .collect()
    }

    fn provider_send_blocked(&self, key: &TabKey) -> bool {
        self.executions_in_flight.contains_key(key) || self.compaction_in_flight(&key.tab_id)
    }

    pub(super) fn compaction_in_flight(&self, tab_id: &str) -> bool {
        self.compactions_in_flight
            .get(tab_id)
            .is_some_and(|ticket| ticket.strong_count() != 0)
    }

    pub(super) fn reserve_compaction(&mut self, tab: &TabKey) -> Arc<()> {
        self.compactions_in_flight
            .retain(|_, ticket| ticket.strong_count() != 0);
        let ticket = Arc::new(());
        self.compactions_in_flight
            .insert(tab.tab_id.clone(), Arc::downgrade(&ticket));
        ticket
    }

    /// When a timer should drain the queue for a settle window that ends, if
    /// one is open that no timer has been asked to wake yet.
    pub(in crate::app) fn settle_wake_due(&mut self) -> Option<Instant> {
        self.settling.wake_due(Instant::now())
    }

    /// The timer asked for at `at` has fired.
    pub(in crate::app) fn settle_wake_fired(&mut self, at: Instant) {
        self.settling.wake_fired(at);
    }

    /// Mint accounting only after AppState-dependent preparation is complete.
    /// The caller must put this ticket into a per-turn RAII guard immediately.
    pub(in crate::app) fn start(&mut self, turn: &PendingAgentTurn) -> DeliveryTicket {
        assert_conversation_scope(&turn.conversation_id);
        let ticket = DeliveryTicket {
            owner: turn.owner.clone(),
            told_agent: turn.says_something().then(|| turn.tab_key()),
            execution: turn.tab_key(),
            wakes_for_work: !turn.is_stall_maintenance(),
            resuming: turn.phase == RESUME_PHASE,
        };
        self.executions_in_flight
            .entry(ticket.execution.clone())
            .or_default()
            .completion
            .start();
        *self
            .owners_in_flight
            .entry(ticket.owner.clone())
            .or_default() += 1;
        if let Some(agent) = &ticket.told_agent {
            *self.agents_in_flight.entry(agent.clone()).or_default() += 1;
        }
        if ticket.wakes_for_work {
            *self
                .regular_wakes_in_flight
                .entry(ticket.execution.clone())
                .or_default() += 1;
        }
        if ticket.resuming {
            *self
                .resumes_in_flight
                .entry(ticket.execution.clone())
                .or_default() += 1;
        }
        ticket
    }

    pub(in crate::app) fn settle(&mut self, ticket: DeliveryTicket) {
        if self
            .executions_in_flight
            .get(&ticket.execution)
            .is_some_and(|active| active.completion.settle())
        {
            self.executions_in_flight.remove(&ticket.execution);
        }
        Self::drop_one(&mut self.owners_in_flight, &ticket.owner);
        if let Some(agent) = &ticket.told_agent {
            Self::drop_one(&mut self.agents_in_flight, agent);
        }
        if ticket.wakes_for_work {
            Self::drop_one(&mut self.regular_wakes_in_flight, &ticket.execution);
        }
        if ticket.resuming {
            Self::drop_one(&mut self.resumes_in_flight, &ticket.execution);
        }
    }

    /// Re-entry happens before settling the old ticket under the same app lock.
    pub(in crate::app) fn requeue(
        &mut self,
        turn: PendingAgentTurn,
        startup_retries: StartupRetries,
    ) {
        self.queued.push(Self::retry_entry(turn, startup_retries));
    }

    fn retry_entry(turn: PendingAgentTurn, startup_retries: StartupRetries) -> QueuedTurn {
        assert_conversation_scope(&turn.conversation_id);
        // Once ticketed, the retry is independent of any open mutation.
        QueuedTurn {
            turn,
            startup_retries,
            operation: Weak::new(),
        }
    }

    /// Preserve the order of a startup retry and its same-session followers.
    /// They were selected before any entries still queued for this tab.
    pub(super) fn requeue_startup(
        &mut self,
        turn: PendingAgentTurn,
        startup_retries: StartupRetries,
        followers: Vec<(PendingAgentTurn, StartupRetries)>,
    ) {
        let key = turn.tab_key();
        let first_same_tab = self
            .queued
            .iter()
            .position(|entry| entry.turn.tab_key() == key)
            .unwrap_or(self.queued.len());
        let entries = std::iter::once(Self::retry_entry(turn, startup_retries)).chain(
            followers
                .into_iter()
                .map(|(turn, retries)| Self::retry_entry(turn, retries)),
        );
        self.queued.splice(first_same_tab..first_same_tab, entries);
    }

    /// A user post or explicit start gives a paused message a new unknown-exit
    /// budget. Verified provider exits still belong to that same message.
    /// A paused turn at an old checkout also gets an admission, which can
    /// settle it as stale without delivering it to the new checkout.
    pub(in crate::app) fn resume_paused_startup(
        &mut self,
        owner: &str,
        agent_id: &str,
        conversation_id: &str,
    ) {
        assert_conversation_scope(conversation_id);
        for entry in &mut self.queued {
            if entry.startup_retries.is_paused()
                && entry.turn.owner == owner
                && entry.turn.agent_id == agent_id
                && entry.turn.conversation_id == conversation_id
            {
                entry.startup_retries.resume();
            }
        }
    }

    pub(in crate::app) fn holds_owner(&self, owner: &str) -> bool {
        self.owners_in_flight.contains_key(owner) || self.queued().any(|turn| turn.owner == owner)
    }

    /// Archive admission includes waiting wakes, silent starts and executions.
    pub(in crate::app) fn archive_holds_owner(&self, owner: &str) -> bool {
        self.holds_owner(owner) || self.settling.holds_owner(owner)
    }

    pub(in crate::app) fn holds_agent(&self, key: &TabKey) -> bool {
        self.agents_in_flight.contains_key(key)
            || self
                .queued()
                .any(|turn| turn.says_something() && turn.tab_key() == *key)
    }

    /// A queued or in-flight delivery or timer can still start this exact
    /// agent. A reminder that rides the next delivery has no wake of its own.
    pub(in crate::app) fn has_pending_wake(&self, key: &TabKey) -> bool {
        self.regular_wakes_in_flight.contains_key(key)
            || self
                .queued()
                .any(|turn| !turn.is_stall_maintenance() && turn.tab_key() == *key)
            || self.settling.has_pending_wake(key)
    }

    pub(in crate::app) fn agent_in_flight(&self, key: &TabKey) -> bool {
        self.executions_in_flight.contains_key(key)
    }

    /// A checkout may change while a ticket is out. Reset and compaction
    /// must still see every execution of this agent, including silent starts.
    pub(in crate::app) fn execution_keys_for(
        &self,
        agent_id: &str,
    ) -> impl Iterator<Item = &TabKey> {
        let tab_id = crate::app::agent_tab_id(agent_id);
        self.executions_in_flight
            .keys()
            .filter(move |key| key.tab_id == tab_id)
    }

    pub(in crate::app) fn agent_is_resuming(&self, key: &TabKey) -> bool {
        self.resumes_in_flight.contains_key(key) || self.agent_has_queued_resume(key)
    }

    pub(in crate::app) fn agent_has_queued_resume(&self, key: &TabKey) -> bool {
        self.queued()
            .any(|turn| turn.phase == RESUME_PHASE && turn.tab_key() == *key)
    }

    pub(in crate::app) fn execution_completion(&self, key: &TabKey) -> Option<DeliveryCompletion> {
        self.executions_in_flight
            .get(key)
            .map(|active| active.completion.clone())
    }

    pub(in crate::app) fn clock_stops(&self, key: &TabKey) -> Option<u64> {
        self.executions_in_flight
            .get(key)
            .map(|active| active.clock_stops)
    }

    /// The clock belongs to the agent even if its checkout was redirected.
    /// Invalidate every outstanding poll for it. The last ticket removes
    /// the counter so no history survives execution settlement.
    pub(in crate::app) fn note_clock_stop(&mut self, agent_id: &str) {
        let tab_id = crate::app::agent_tab_id(agent_id);
        for (key, active) in &mut self.executions_in_flight {
            if key.tab_id == tab_id {
                active.clock_stops += 1;
            }
        }
    }

    pub(in crate::app) fn has_in_flight_at_root(&self, root: &std::path::Path) -> bool {
        self.in_flight_agent_roots()
            .any(|candidate| candidate == root)
    }

    pub(in crate::app) fn in_flight_agent_roots(&self) -> impl Iterator<Item = &std::path::Path> {
        self.agents_in_flight.keys().map(|key| key.root.as_path())
    }

    /// Every execution can use the checkout, including a start without text.
    pub(in crate::app) fn has_execution_within(&self, root: &std::path::Path) -> bool {
        self.execution_roots().any(|path| path.starts_with(root))
    }

    pub(in crate::app) fn execution_roots(&self) -> impl Iterator<Item = &std::path::Path> {
        self.executions_in_flight
            .keys()
            .map(|key| key.root.as_path())
    }

    pub(in crate::app) fn retain_queued(
        &mut self,
        mut keep: impl FnMut(&PendingAgentTurn) -> bool,
    ) {
        let mut checked = |turn: &PendingAgentTurn| {
            let retained = keep(turn);
            if !retained {
                assert_conversation_scope(&turn.conversation_id);
            }
            retained
        };
        self.queued.retain(|entry| checked(&entry.turn));
        self.settling.retain(checked);
    }

    /// Attach an accepted plan operation to the newest unassigned turn for its
    /// exact owner and agent. This is the one intentional queued-turn mutation;
    /// callers do not receive mutable access to the backing vector.
    pub(in crate::app) fn attach_plan_operation(
        &mut self,
        receipt: &OperationReceipt,
    ) -> Result<(), String> {
        let delivery = receipt
            .delivery
            .as_ref()
            .ok_or("thread.post: accepted plan operation has no delivery intent")?;
        let payload = delivery
            .payload
            .as_ref()
            .ok_or("thread.post: accepted plan operation has no bounded payload")?;
        let operation = self.operation();
        let turn = self
            .queued
            .iter_mut()
            .rev()
            .filter(|entry| entry.operation.ptr_eq(&operation))
            .map(|entry| &mut entry.turn)
            .find(|turn| {
                turn.operation_id.is_none()
                    && turn.owner == delivery.owner_id
                    && turn.agent_id == delivery.agent_id
            })
            .ok_or("thread.post: plan session opened without a delivery turn")?;
        assert_conversation_scope(&turn.conversation_id);
        assert_conversation_scope(&receipt.conversation_id);
        turn.operation_id = Some(receipt.operation_id.clone());
        turn.conversation_id = receipt.conversation_id.clone();
        turn.model_choice = delivery.model_choice.clone();
        turn.choice_revision = delivery.choice_revision;
        turn.interrupt = delivery.interrupt;
        let exact_cold =
            payload.delivery_prompt(&receipt.operation_id, true, delivery.model_choice.provider);
        let exact_warm =
            payload.delivery_prompt(&receipt.operation_id, false, delivery.model_choice.provider);
        if let Some(say) = turn.say.as_mut() {
            say.attachments = payload.turn_attachments();
            say.kind = Some(payload.message_kind(delivery.model_choice.provider));
            if payload.requires_unadorned_delivery(delivery.model_choice.provider) {
                say.cold = exact_cold;
                say.warm = exact_warm;
                turn.wants_catch_up = false;
                turn.survives_refusal = true;
                return Ok(());
            }
            // The queued lifecycle turn's warm half is its protocol-free work
            // instruction. Rebuild the cold half from that source so this
            // operation gets exactly one protocol block. The payload itself is
            // already fenced to the receipt being attached.
            let cold = if say.warm.contains(USER_ASK_NOTE.trim()) {
                without_trailing_standing_notes(&exact_cold)
            } else {
                &exact_cold
            };
            say.cold = format!("{}\n\n{cold}", say.warm);
            say.warm = exact_warm;
        }
        turn.wants_catch_up = false;
        turn.survives_refusal = true;
        Ok(())
    }

    #[cfg(test)]
    pub(in crate::app) fn fixture_is_drained(&self) -> bool {
        self.queued.is_empty()
            && self.settling.fixture_is_drained()
            && self.owners_in_flight.is_empty()
            && self.agents_in_flight.is_empty()
            && self.executions_in_flight.is_empty()
            && self.resumes_in_flight.is_empty()
    }

    #[cfg(test)]
    pub(in crate::app) fn queued_len(&self) -> usize {
        self.queued.len()
    }

    #[cfg(test)]
    pub(in crate::app) fn queued_is_empty(&self) -> bool {
        self.queued.is_empty()
    }

    pub(in crate::app) fn queued(&self) -> impl Iterator<Item = &PendingAgentTurn> {
        self.queued.iter().map(|entry| &entry.turn)
    }

    #[cfg(test)]
    pub(in crate::app) fn queued_nth(&self, index: usize) -> Option<&PendingAgentTurn> {
        self.queued.get(index).map(|entry| &entry.turn)
    }

    #[cfg(test)]
    pub(in crate::app) fn queued_last(&self) -> Option<&PendingAgentTurn> {
        self.queued.last().map(|entry| &entry.turn)
    }

    #[cfg(test)]
    pub(in crate::app) fn clear_queued(&mut self) {
        self.queued.clear();
    }

    #[cfg(test)]
    pub(in crate::app) fn set_notice_settle_window_for_test(&mut self, window: Duration) {
        self.notice_settle_window_for_test = Some(window);
    }

    /// End every open settle window now.
    #[cfg(test)]
    pub(in crate::app) fn lapse_settle_windows(&mut self) {
        self.settling.lapse(Instant::now());
    }

    pub(in crate::app) fn is_idle(&self) -> bool {
        self.queued.is_empty()
            && self.settling.is_empty()
            && self.owners_in_flight.is_empty()
            && self.agents_in_flight.is_empty()
    }

    fn drop_one<K: std::hash::Hash + Eq>(counts: &mut HashMap<K, usize>, key: &K) {
        let Some(count) = counts.get_mut(key) else {
            return;
        };
        *count -= 1;
        if *count == 0 {
            counts.remove(key);
        }
    }
}

#[cfg(test)]
mod tests;
