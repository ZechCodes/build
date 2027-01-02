use super::notices::MutationNotice;
use crate::agent::Agent;
use crate::app::scopes::ScopeKey;
use crate::store::{PersistedPlan, PersistedRun, RetentionBoundary, RESIDENT_CONVERSATION_TAIL};
use std::collections::{HashMap, HashSet};

/// Durable owner fields are independent of process lifetime. These records
/// contain no session/PTY handles. Reuse the owned SQL payload after commit and
/// keep only the same bounded conversation tail that boot recovery loads.
#[derive(Default)]
pub(in crate::app) struct CommittedEntities {
    plans: HashMap<String, PersistedPlan>,
    runs: HashMap<String, PersistedRun>,
    notices: Vec<MutationNotice>,
    pub(super) delay_notices: bool,
}

impl CommittedEntities {
    pub(super) fn queue_notice(&mut self, notice: MutationNotice) {
        self.notices.push(notice);
    }

    pub(super) fn has_notices(&self) -> bool {
        !self.notices.is_empty()
    }

    pub(super) fn take_notices(&mut self) -> Vec<MutationNotice> {
        std::mem::take(&mut self.notices)
    }

    pub(in crate::app) fn remember_plan(&mut self, mut record: PersistedPlan) {
        bound_histories(&mut record.agents);
        self.plans.insert(record.id.clone(), record);
    }

    pub(in crate::app) fn remember_run(&mut self, mut record: PersistedRun) {
        bound_histories(&mut record.agents);
        self.runs.insert(record.id.clone(), record);
    }

    pub(super) fn plan(&self, id: &str) -> Option<&PersistedPlan> {
        self.plans.get(id)
    }

    pub(super) fn run(&self, id: &str) -> Option<&PersistedRun> {
        self.runs.get(id)
    }

    /// Stall timing commits on its own, so roster rollback must preserve it.
    pub(in crate::app) fn apply_agent_stall_activity(
        &mut self,
        owner: &str,
        agent_id: &str,
        at_ms: i64,
    ) {
        let roster = self
            .plans
            .get_mut(owner)
            .map(|record| &mut record.agents)
            .or_else(|| self.runs.get_mut(owner).map(|record| &mut record.agents));
        if let Some(agent) =
            roster.and_then(|agents| agents.iter_mut().find(|agent| agent.id == agent_id))
        {
            agent.last_turn_activity_ms = Some(at_ms);
        }
    }

    /// A separate Store message transaction already committed these rows.
    /// Rollback of a later roster save must preserve them and their allocator.
    pub(in crate::app) fn apply_thread_items(
        &mut self,
        delta: &crate::store::CommittedThreadItems,
    ) {
        for agents in self
            .plans
            .values_mut()
            .map(|record| &mut record.agents)
            .chain(self.runs.values_mut().map(|record| &mut record.agents))
        {
            for agent in agents {
                delta.apply_to(&mut agent.thread);
            }
        }
    }

    /// A committed prune survives rollback of the next owner save.
    pub(in crate::app) fn apply_retention_boundary(
        &mut self,
        owner: &ScopeKey,
        conversation_id: &str,
        boundary: &RetentionBoundary,
        deleted: usize,
    ) {
        let agents = match owner {
            ScopeKey::Plan(id) => self.plans.get_mut(id).map(|record| &mut record.agents),
            ScopeKey::Run(id) => self.runs.get_mut(id).map(|record| &mut record.agents),
            _ => unreachable!("only a plan or run has a checkpoint"),
        };
        if let Some(agent) = agents.and_then(|agents| {
            agents
                .iter_mut()
                .find(|agent| agent.id == conversation_id && agent.thread.id == boundary.thread_id)
        }) {
            agent.thread.apply_retention_boundary(
                boundary.history_start_sequence,
                boundary.high_watermark,
                deleted,
            );
        }
    }

    /// Reset commits independently of an owner save. Patch only its exact
    /// durable payload so a later failed save cannot restore the erased
    /// generation, including aliases owned by other plans or runs.
    pub(in crate::app) fn apply_conversation_reset(
        &mut self,
        agents: &[Agent],
        summary_owners: &HashSet<String>,
    ) {
        for agent in agents {
            if let Some(record) = self.plans.get_mut(&agent.owner_id) {
                replace_reset_agent(&mut record.agents, agent);
            }
            if let Some(record) = self.runs.get_mut(&agent.owner_id) {
                replace_reset_agent(&mut record.agents, agent);
            }
        }
        for owner in summary_owners {
            if let Some(record) = self.plans.get_mut(owner) {
                record.last_summary = None;
                record.last_error = None;
            }
            if let Some(record) = self.runs.get_mut(owner) {
                record.last_summary = None;
                record.last_error = None;
            }
        }
    }

    pub(in crate::app) fn forget(&mut self, key: &ScopeKey) {
        match key {
            ScopeKey::Plan(id) => {
                self.plans.remove(id);
            }
            ScopeKey::Run(id) => {
                self.runs.remove(id);
            }
            _ => unreachable!("only a plan or run has a checkpoint"),
        }
    }

    /// A legacy writer temporarily removes owners from the live maps. Whole
    /// board refreshes must retain their previous publication until it settles.
    pub(in crate::app) fn has_borrowed(&self, app: &crate::app::AppState) -> bool {
        self.plans.keys().any(|id| !app.plans.contains_key(id))
            || self.runs.keys().any(|id| !app.runs.contains_key(id))
    }

    pub(in crate::app) fn attention_owner_ids(&self) -> impl Iterator<Item = &String> {
        self.plans.keys().chain(self.runs.keys())
    }

    pub(in crate::app) fn has_attention_owner(&self, id: &str) -> bool {
        self.plans.contains_key(id) || self.runs.contains_key(id)
    }
}

impl crate::app::AppState {
    /// Ticketed deliveries own their settlement and outlive queue removal.
    pub(in crate::app) fn discard_queued_turns_for_owner(&mut self, owner: &str) {
        self.delivery_queue
            .retain_queued(|turn| turn.owner != owner);
    }

    /// A project binding is keyed by bare ID. It outlives either typed
    /// checkpoint if the sibling is live or temporarily out of the maps.
    pub(in crate::app) fn retire_record(&mut self, key: ScopeKey) {
        self.committed_entities.forget(&key);
        let (id, sibling) = match &key {
            ScopeKey::Plan(id) => (id, ScopeKey::Run(id.clone())),
            ScopeKey::Run(id) => (id, ScopeKey::Plan(id.clone())),
            _ => unreachable!("only a plan or run can retire"),
        };
        if !self.plans.contains_key(id)
            && !self.runs.contains_key(id)
            && self.committed_entities.plan(id).is_none()
            && self.committed_entities.run(id).is_none()
            && !self.has_read_owner(&sibling)
        {
            self.discard_queued_turns_for_owner(id);
            self.projects.unbind_entity(id);
            self.board.attention_mut().remove_entity_clocks(id);
            self.schedule_attention_prune();
        }
        self.forget_live_roster_entity(key);
    }
}

fn replace_reset_agent(agents: &mut [Agent], replacement: &Agent) {
    if let Some(agent) = agents.iter_mut().find(|agent| agent.id == replacement.id) {
        *agent = replacement.clone();
    }
}

/// The committed copy of a live roster: each conversation's newest
/// [`RESIDENT_CONVERSATION_TAIL`] items, exactly what [`bound_histories`]
/// leaves of a whole copy, without first copying the since-boot history.
pub(in crate::app) fn committed_roster(agents: &[crate::agent::Agent]) -> Vec<crate::agent::Agent> {
    agents.iter().map(committed_agent).collect()
}

fn committed_agent(agent: &crate::agent::Agent) -> crate::agent::Agent {
    let mut copy = agent.clone_without_conversation_items();
    let thread = &agent.thread;
    if thread.items.len() <= RESIDENT_CONVERSATION_TAIL {
        copy.thread.items = thread.items.clone();
        return copy;
    }
    // Only a truncated history needs a new summary. A short rollback
    // snapshot must match the original thread field for field.
    copy.thread.stored_message_summary = thread.message_summary();
    copy.thread.adopt_stored_tail(
        thread.items[thread.items.len() - RESIDENT_CONVERSATION_TAIL..].to_vec(),
        thread.total_item_count() - RESIDENT_CONVERSATION_TAIL as u64,
        thread.last_sequence(),
    );
    copy
}

fn bound_histories(agents: &mut [crate::agent::Agent]) {
    for agent in agents {
        let thread = &mut agent.thread;
        if thread.items.len() <= RESIDENT_CONVERSATION_TAIL {
            continue;
        }
        thread.remember_message_summary();
        let count = thread.total_item_count();
        let sequence = thread.last_sequence();
        let tail = thread
            .items
            .split_off(thread.items.len() - RESIDENT_CONVERSATION_TAIL);
        thread.adopt_stored_tail(tail, count - RESIDENT_CONVERSATION_TAIL as u64, sequence);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::thread::MessageOutcome;

    #[test]
    fn bounded_copies_preserve_sent_dates_below_a_tail_of_notices() {
        let at = "2026-12-14T12:00:00Z";
        let mut agent = Agent::new("agent-copy", "run-copy", Default::default(), 1, at);
        agent
            .thread
            .post_outcome(MessageOutcome::Completed, "finished", None, at);
        agent.thread.wear_thread_post(crate::thread::NewPost::Said);
        for _ in 0..RESIDENT_CONVERSATION_TAIL {
            agent
                .thread
                .post_user_from_build("notice", "2026-12-14T12:01:00Z");
        }
        let copy = committed_agent(&agent);
        bound_histories(std::slice::from_mut(&mut agent));
        for bounded in [copy, agent] {
            assert_eq!(bounded.thread.items.len(), RESIDENT_CONVERSATION_TAIL);
            assert_eq!(bounded.thread.last_message_at().as_deref(), Some(at));
            assert_eq!(bounded.thread.completed_at().as_deref(), Some(at));
        }
    }
}
