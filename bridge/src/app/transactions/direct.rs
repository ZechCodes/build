//! Live roster edits whose persistence is independent of a whole-record save.

use super::{AppState, Store};
use crate::agent::Agent;
use crate::app::scopes::ScopeKey;

impl AppState {
    /// Borrow the store alongside the agent so an independent write can
    /// succeed before the live roster changes, without cloning the store.
    pub(in crate::app) fn agent_and_store_for_update(
        &mut self,
        owner: &str,
        agent_id: &str,
    ) -> Option<(&mut Agent, Option<&Store>)> {
        let roster = if self.plans.contains_key(owner) {
            self.assert_record_scope(|| ScopeKey::Plan(owner.into()));
            &mut self.plans.get_mut(owner)?.agents
        } else if self.runs.contains_key(owner) {
            self.assert_record_scope(|| ScopeKey::Run(owner.into()));
            &mut self.runs.get_mut(owner)?.agents
        } else {
            return None;
        };
        Some((roster.by_id_mut(agent_id)?, self.store.as_ref()))
    }

    /// The committed reset also patches checkpoints, even for a borrowed
    /// record. Plan and run IDs can coincide, so check each typed key.
    pub(in crate::app) fn assert_reset_record_scope(&self, owner: &str) {
        if !cfg!(any(debug_assertions, test)) {
            return;
        }
        if self.plans.contains_key(owner) || self.committed_entities.plan(owner).is_some() {
            self.assert_record_scope(|| ScopeKey::Plan(owner.into()));
        }
        if self.runs.contains_key(owner) || self.committed_entities.run(owner).is_some() {
            self.assert_record_scope(|| ScopeKey::Run(owner.into()));
        }
    }

    pub(in crate::app) fn replace_reset_agent_record(&mut self, agent: Agent) {
        let owner = &agent.owner_id;
        self.assert_reset_record_scope(owner);
        let (roster, summary, error) = if let Some(run) = self.runs.get_mut(owner) {
            (&mut run.agents, &mut run.last_summary, &mut run.last_error)
        } else {
            let plan = self
                .plans
                .get_mut(owner)
                .expect("validated conversation owner");
            (
                &mut plan.agents,
                &mut plan.last_summary,
                &mut plan.last_error,
            )
        };
        if roster.is_primary(&agent.id) {
            *summary = None;
            *error = None;
        }
        let slot = roster.by_id_mut(&agent.id).expect("validated agent");
        *slot = agent;
    }
}

#[cfg(test)]
pub(in crate::app) mod tests {
    use crate::agent::{Agent, AgentRoster};
    use crate::app::scopes::{ActiveReservation, ScopeKey, ScopeLevel, ScopeSet, ScopeTable};
    use crate::app::AppState;
    use crate::orchestrator::ActiveRun;
    use crate::plan::PlanId;
    use crate::run::RunId;
    use crate::store::RetentionBoundary;
    use ScopeLevel::{Conversation, Record};

    // The builder still adds shared ancestors for each exclusive key.
    pub(in crate::app) fn with_grant(
        record: ScopeKey,
        exclusive: &[ScopeLevel],
        edit: impl FnOnce(&mut AppState, Agent),
    ) {
        let root = tempfile::tempdir().unwrap();
        let mut state = AppState::new(
            root.path(),
            root.path().join("worktrees"),
            "main",
            true,
            "unused",
        );
        let agent = match &record {
            ScopeKey::Run(id) => {
                let mut run = ActiveRun::workspace_conversation(
                    RunId::new(id),
                    id.clone(),
                    root.path().into(),
                    Default::default(),
                );
                run.agents = AgentRoster::with_first(id, Default::default(), "");
                let agent = run.agents.primary().unwrap().clone();
                state.runs.insert(id.clone(), run);
                agent
            }
            ScopeKey::Plan(id) => {
                let plan = state.projects.get("proj-1").unwrap().orch.create_plan(
                    PlanId::new(id),
                    "goal",
                    "main",
                    Default::default(),
                );
                let agent = plan.agents.primary().unwrap().clone();
                state.plans.insert(id.clone(), plan);
                agent
            }
            _ => unreachable!(),
        };
        state
            .projects
            .bind_entity(agent.owner_id.clone(), "proj-1".into());
        state.initialize_read_context();
        let owner = state
            .resolve_scope_owner(Some(&record), Some(&agent.id))
            .unwrap();
        let set = exclusive
            .iter()
            .fold(ScopeSet::builder(), |set, level| {
                set.exclusive(&owner, *level)
            })
            .build();
        let grant = ScopeTable::default().reserve("direct", set, None).unwrap();
        let _active = ActiveReservation::enter(grant);
        edit(&mut state, agent);
    }

    fn prune(state: &mut AppState, agent: Agent) {
        let boundary = RetentionBoundary {
            thread_id: agent.thread.id,
            history_start_sequence: 2,
            high_watermark: 2,
        };
        state.publish_retention_boundary(&agent.id, boundary, 1);
    }

    #[test]
    fn direct_history_edits_need_only_the_record() {
        with_grant(ScopeKey::Run("run".into()), &[Record], |state, agent| {
            state.record_agent_stall_activity_at(
                &agent.owner_id,
                &agent.id,
                "2026-10-01T00:00:00Z",
            );
            prune(state, agent);
            let current = state.runs["run"].agents.primary().unwrap();
            assert!(current.last_turn_activity_ms.is_some());
            assert_eq!(current.thread.history_start_sequence, Some(2));
        });
    }

    #[test]
    #[should_panic(expected = "missing exclusive owner scope for Plan")]
    fn uncovered_plan_retention() {
        with_grant(
            ScopeKey::Plan("plan".into()),
            &[ScopeLevel::Agent, Conversation],
            prune,
        );
    }

    #[test]
    #[should_panic(expected = "missing exclusive owner scope for Run")]
    fn uncovered_run_retention() {
        with_grant(
            ScopeKey::Run("run".into()),
            &[ScopeLevel::Agent, Conversation],
            prune,
        );
    }

    #[test]
    #[should_panic(expected = "missing exclusive owner scope for Run")]
    fn uncovered_stall_activity() {
        with_grant(
            ScopeKey::Run("run".into()),
            &[ScopeLevel::Agent, Conversation],
            |state, agent| {
                state.record_agent_stall_activity_at(
                    &agent.owner_id,
                    &agent.id,
                    "2026-10-01T00:00:00Z",
                );
            },
        );
    }
}
