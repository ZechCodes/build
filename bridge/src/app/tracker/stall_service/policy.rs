//! Reduce the open task tree from the leaves so every child's activity counts
//! toward its ancestors, even when that child is in a different column.

use crate::app::runtime::stall_activity::StallAgentActivity;
use crate::reclaim::TaskStallThresholds;
use crate::store::{TaskStallChange, TaskStallFact};
use crate::tracker::Assignee;
use std::collections::{HashMap, VecDeque};

#[cfg(test)]
mod tests;

pub(super) struct Decision<'a> {
    pub changes: Vec<TaskStallChange>,
    pub deepest: Vec<(&'a TaskStallFact, u64)>,
}

#[derive(Default)]
struct Branch {
    pending_children: usize,
    latest_ms: i64,
    working: bool,
    pending: bool,
    has_stalled_descendant: bool,
    has_user_waiting_child: bool,
    has_other_child: bool,
}

pub(super) fn decide<'a>(
    facts: &'a [TaskStallFact],
    agents: &HashMap<String, StallAgentActivity>,
    coordinator: Option<&str>,
    thresholds: &TaskStallThresholds,
    now_ms: i64,
) -> Decision<'a> {
    let by_id: HashMap<&str, &TaskStallFact> =
        facts.iter().map(|fact| (fact.id.as_str(), fact)).collect();
    let mut branches = initialize(facts, agents, coordinator);
    let mut ready: VecDeque<&str> = branches
        .iter()
        .filter_map(|(&id, branch)| (branch.pending_children == 0).then_some(id))
        .collect();
    let mut decision = Decision {
        changes: Vec::new(),
        deepest: Vec::new(),
    };
    while let Some(id) = ready.pop_front() {
        let branch = branches.remove(id).expect("each task is visited once");
        let fact = by_id[id];
        let idle_secs = branch.eligible_idle(fact, thresholds, now_ms);
        decision.record(fact, &branch, idle_secs);
        if let Some(parent) = fact
            .parent_id
            .as_deref()
            .and_then(|id| branches.get_mut(id))
        {
            parent.include_child(
                &branch,
                fact.assignee.as_ref(),
                idle_secs.is_some() && !branch.pending && fact.touched,
            );
            if parent.pending_children == 0 {
                ready.push_back(fact.parent_id.as_deref().expect("parent in task tree"));
            }
        }
    }
    decision
        .deepest
        .sort_unstable_by_key(|(fact, _)| (fact.number, fact.id.as_str()));
    decision
}

fn initialize<'a>(
    facts: &'a [TaskStallFact],
    agents: &HashMap<String, StallAgentActivity>,
    coordinator: Option<&str>,
) -> HashMap<&'a str, Branch> {
    let mut branches: HashMap<_, _> = facts
        .iter()
        .map(|fact| {
            // The coordinator works across the project. A global turn cannot
            // establish progress on one of its tasks without a task action.
            let agent = assignee_id(fact, coordinator)
                .filter(|id| Some(*id) != coordinator)
                .and_then(|id| agents.get(id));
            let branch = Branch {
                working: agent.is_some_and(|agent| agent.working),
                pending: agent.is_some_and(|agent| agent.active && !agent.working),
                latest_ms: agent
                    .and_then(|agent| agent.last_activity_ms)
                    .map_or(fact.last_activity_ms, |last| {
                        last.max(fact.last_activity_ms)
                    }),
                ..Branch::default()
            };
            (fact.id.as_str(), branch)
        })
        .collect();
    for parent in facts.iter().filter_map(|fact| fact.parent_id.as_deref()) {
        if let Some(branch) = branches.get_mut(parent) {
            branch.pending_children += 1;
        }
    }
    branches
}

pub(super) fn assignee_id<'a>(
    fact: &'a TaskStallFact,
    coordinator: Option<&'a str>,
) -> Option<&'a str> {
    match fact.assignee.as_ref() {
        Some(Assignee::Agent { agent_id }) => Some(agent_id),
        Some(Assignee::ProjectAgent) => coordinator,
        _ => None,
    }
}

impl Branch {
    fn eligible_idle(
        &self,
        fact: &TaskStallFact,
        thresholds: &TaskStallThresholds,
        now_ms: i64,
    ) -> Option<u64> {
        let threshold = match fact.status.as_str() {
            "in_progress" => thresholds.in_progress_secs,
            "in_review" => thresholds.in_review_secs,
            _ => return None,
        };
        let idle = u64::try_from(now_ms.saturating_sub(self.latest_ms)).ok()? / 1_000;
        (!self.working
            && !fact.blocked
            && fact.assignee != Some(Assignee::User)
            && !self.waiting_only_on_user()
            && idle >= threshold
            && !self.acted_since_mark(fact))
        .then_some(idle)
    }

    fn acted_since_mark(&self, fact: &TaskStallFact) -> bool {
        fact.stalled
            .as_deref()
            .and_then(crate::session_summary::message_millis)
            .is_some_and(|marked| self.latest_ms > marked)
    }

    fn include_child(&mut self, child: &Self, assignee: Option<&Assignee>, child_stalled: bool) {
        self.pending_children -= 1;
        let waits_on_user = assignee == Some(&Assignee::User) || child.waiting_only_on_user();
        self.has_user_waiting_child |= waits_on_user;
        self.has_other_child |= !waits_on_user;
        self.working |= child.working;
        self.pending |= child.pending;
        self.latest_ms = self.latest_ms.max(child.latest_ms);
        self.has_stalled_descendant |= child_stalled || child.has_stalled_descendant;
    }

    fn waiting_only_on_user(&self) -> bool {
        self.has_user_waiting_child && !self.has_other_child
    }
}

impl<'a> Decision<'a> {
    fn record(&mut self, fact: &'a TaskStallFact, branch: &Branch, idle_secs: Option<u64>) {
        if branch.pending && idle_secs.is_some() {
            return;
        }
        if fact.stalled.is_some() != idle_secs.is_some() {
            self.changes.push(TaskStallChange {
                task_id: fact.id.clone(),
                idle_secs,
            });
        }
        if let Some(idle) = idle_secs {
            // One still since before an upgrade is marked, not reported (#476).
            if fact.touched && !branch.has_stalled_descendant {
                self.deepest.push((fact, idle));
            }
        }
    }
}
