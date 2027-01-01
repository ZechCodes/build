use super::board_index::EntityClock;
use super::conversations::operation_ledger::PendingOperationAcceptance;
use crate::app::{locate_conversations, plan_state_str, run_state_str, AppState, DigestScope};
use crate::orchestrator::{ActivePlan, ActiveRun};
use crate::store::{now_rfc3339, PersistedPlan, PersistedRun, Store};
use crate::thread::ThreadDetail;

mod agent_write;
pub(in crate::app) use agent_write::AgentWrite;
mod committed;
pub(super) mod direct;
mod notices;
#[cfg(test)]
pub(super) mod save_probe;
mod staging;
pub(in crate::app) use committed::CommittedEntities;
use serde_json::Value;

/// Adoption installs its compatibility workspace in the same publication as
/// the durable owner. Ordinary mutations leave registry maintenance alone.
enum RunMutationKind<'a> {
    Existing,
    WorkspaceConversation(&'a str),
    Adoption,
    Notice(crate::store::RunNotice<'a>),
    Post(&'a PendingOperationAcceptance),
}

impl<'a> RunMutationKind<'a> {
    fn for_post(acceptance: Option<&'a PendingOperationAcceptance>) -> Self {
        acceptance.map_or(Self::Existing, Self::Post)
    }

    fn acceptance(&self) -> Option<&'a PendingOperationAcceptance> {
        match self {
            Self::Post(acceptance) => Some(*acceptance),
            _ => None,
        }
    }
}

/// Each candidate explicitly selects its atomic write. A custody or stall
/// notice cannot pick up a receipt from a concurrent post to the same run.
fn save_run_record(
    store: &Store,
    record: &PersistedRun,
    roster: &[crate::agent::Agent],
    kind: RunMutationKind<'_>,
) -> Result<(), String> {
    #[cfg(test)]
    save_probe::at_save_boundary();
    match kind {
        RunMutationKind::Post(acceptance) => {
            acceptance.check_owner(&record.id)?;
            store
                .save_run_accepting_post(
                    record,
                    roster,
                    &acceptance.receipt,
                    acceptance.secrets.as_ref(),
                    acceptance.webhook.as_ref(),
                )
                .map(|_| ())
        }
        RunMutationKind::Notice(notice) => store.save_run_with_roster(record, roster, Some(notice)),
        RunMutationKind::Existing
        | RunMutationKind::WorkspaceConversation(_)
        | RunMutationKind::Adoption => store.save_run_with_roster(record, roster, None),
    }
    .map_err(|e| format!("run store: {e}"))
}

fn save_plan_record(
    store: &Store,
    record: &PersistedPlan,
    roster: &[crate::agent::Agent],
    acceptance: Option<&PendingOperationAcceptance>,
) -> Result<(), String> {
    match acceptance {
        Some(acceptance) => {
            acceptance.check_owner(&record.id)?;
            store
                .save_task_plan_accepting_post(
                    record,
                    roster,
                    &acceptance.receipt,
                    acceptance.secrets.as_ref(),
                    acceptance.webhook.as_ref(),
                )
                .map(|_| ())
        }
        None => store.save_task_plan_with_roster(record, roster),
    }
    .map_err(|e| format!("task store: {e}"))
}

impl AppState {
    /// Write a plan's durable core to the store (atomic replace). A no-op
    /// without a configured store (unit tests); an error surfaces to the caller
    /// — a plan the store cannot hold would silently vanish on the next
    /// restart. Docs are NOT snapshotted here: the store copy is canonical and
    /// written transactionally at each plan/revise `done`.
    pub(in crate::app) fn persist_plan_record(
        &mut self,
        plan_id: &str,
        active: &ActivePlan,
    ) -> Result<(), String> {
        let clock = self.board.attention().clock(plan_id);
        self.persist_plan_record_at(plan_id, active, clock, None)
    }

    fn persist_plan_record_at(
        &mut self,
        plan_id: &str,
        active: &ActivePlan,
        clock: EntityClock,
        acceptance: Option<&PendingOperationAcceptance>,
    ) -> Result<(), String> {
        let publication_clock = std::sync::Arc::clone(&self.frame_clock);
        let _publication =
            publication_clock.publication_phase(crate::timing::PublicationPhase::Persist);
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("finisher.save");
        let Some(store) = self.store.as_ref() else {
            if let Some(acceptance) = acceptance {
                acceptance.check_owner(plan_id)?;
                self.operation_ledger
                    .remember_in_memory_acceptance(&acceptance.receipt);
            }
            return Ok(());
        };
        let mut record = self.plan_record(plan_id, active, clock);
        let roster = active.agents.agents();
        save_plan_record(store, &record, roster, acceptance)?;
        self.notify_bound_post_secrets(acceptance.and_then(|post| post.secrets.as_ref()));
        self.board
            .attention_mut()
            .record_created_if_absent(plan_id, record.created_at.clone());
        record.agents = committed::committed_roster(roster);
        self.committed_entities.remember_plan(record);
        Ok(())
    }

    fn plan_record(&self, plan_id: &str, active: &ActivePlan, clock: EntityClock) -> PersistedPlan {
        let now = now_rfc3339();
        let created_at = clock.created_at.unwrap_or_else(|| now.clone());
        let updated_at = clock.updated_at.unwrap_or(now);
        let project_path = self.projects.project_key_for(plan_id);
        PersistedPlan {
            id: plan_id.to_string(),
            goal: active.plan.goal.clone(),
            project_path,
            base_branch: active.base_branch.clone(),
            state: active.plan.state,
            archived_at: active.plan.archived_at.clone(),
            implementation_intent: active.plan.implementation_intent.clone(),
            implementation_activity: active.plan.implementation_activity.clone(),
            plan_path: active.plan_path.clone(),
            stages: active.stages.clone(),
            provider: active.model_choice.provider,
            model: active.model_choice.model.clone(),
            effort: active.model_choice.effort.clone(),
            // Saved from the live roster and committed as its bounded tail,
            // never copied whole: see `persist_*_record_at`.
            agents: Vec::new(),
            legacy_thread: crate::thread::Thread::default(),
            last_summary: active.last_summary.clone(),
            last_error: active.last_error.clone(),
            created_at,
            updated_at,
            state_changed_at: clock.state_changed_at,
        }
    }

    /// Write a run's durable core to the store (atomic replace). Same discipline
    /// as [`persist_plan_record`](Self::persist_plan_record); a run stores its
    /// `plan_id`, never plan docs.
    pub(in crate::app) fn persist_run_record(
        &mut self,
        run_id: &str,
        active: &ActiveRun,
    ) -> Result<(), String> {
        let clock = self.board.attention().clock(run_id);
        self.persist_run_record_at(run_id, active, clock, RunMutationKind::Existing)
    }

    fn persist_run_record_at(
        &mut self,
        run_id: &str,
        active: &ActiveRun,
        clock: EntityClock,
        kind: RunMutationKind<'_>,
    ) -> Result<(), String> {
        let publication_clock = std::sync::Arc::clone(&self.frame_clock);
        let _publication =
            publication_clock.publication_phase(crate::timing::PublicationPhase::Persist);
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("finisher.save");
        let acceptance = kind.acceptance();
        let Some(store) = self.store.as_ref() else {
            if let Some(acceptance) = acceptance {
                acceptance.check_owner(run_id)?;
                self.operation_ledger
                    .remember_in_memory_acceptance(&acceptance.receipt);
            }
            self.note_run_messages(run_id, active);
            return Ok(());
        };
        let mut record = {
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("finisher.save.record");
            self.run_record(run_id, active, clock)
        };
        let roster = active.agents.agents();
        save_run_record(store, &record, roster, kind)?;
        self.notify_bound_post_secrets(acceptance.and_then(|post| post.secrets.as_ref()));
        self.board
            .attention_mut()
            .record_created_if_absent(run_id, record.created_at.clone());
        {
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("finisher.save.remember");
            record.agents = committed::committed_roster(roster);
            self.committed_entities.remember_run(record);
        }
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("finisher.save.note_messages");
        self.note_run_messages(run_id, active);
        Ok(())
    }

    /// The exact durable revision, without probing Git while a recovery job
    /// captures or checks its optimistic write fence under the app mutex.
    pub(in crate::app) fn committed_run_snapshot(&self, id: &str) -> Option<PersistedRun> {
        self.committed_entities.run(id).cloned()
    }

    fn run_record(&self, run_id: &str, active: &ActiveRun, clock: EntityClock) -> PersistedRun {
        self.run_record_with_branch(run_id, active, clock, active.worktree.branch())
    }

    fn run_record_with_branch(
        &self,
        run_id: &str,
        active: &ActiveRun,
        clock: EntityClock,
        branch: String,
    ) -> PersistedRun {
        let now = now_rfc3339();
        let created_at = clock.created_at.unwrap_or_else(|| now.clone());
        let updated_at = clock.updated_at.unwrap_or(now);
        let project_path = self.projects.project_key_for(run_id);
        PersistedRun {
            id: run_id.to_string(),
            plan_id: active.run.plan_id.as_ref().map(|p| p.0.clone()),
            goal: active.run.goal.clone(),
            project_path,
            base_branch: active.worktree.base_branch.clone(),
            state: active.run.state,
            branch,
            worktree_name: active.worktree.name.clone(),
            worktree_path: active.worktree.path.display().to_string(),
            base_sha: active.base_sha.clone(),
            stages: active.stages.clone(),
            current_stage_id: active.current_stage_id.clone(),
            revising_stage_id: active.revising_stage_id.clone(),
            auto_advance: active.auto_advance,
            adopted: active.adopted,
            publication_attempt: active.publication_attempt.clone(),
            provider: active.model_choice.provider,
            model: active.model_choice.model.clone(),
            effort: active.model_choice.effort.clone(),
            // Saved from the live roster and committed as its bounded tail,
            // never copied whole: see `persist_*_record_at`.
            agents: Vec::new(),
            legacy_thread: crate::thread::Thread::default(),
            pinned_agent_id: active.pinned_agent_id.clone(),
            first_agent_level: active.agents.first_level(),
            last_summary: active.last_summary.clone(),
            last_error: active.last_error.clone(),
            created_at,
            updated_at,
            state_changed_at: clock.state_changed_at,
        }
    }

    /// The shared tail of every plan mutation: stamp times, persist the durable
    /// core, throttle a notify, put the plan back in the map, and prompt
    /// terminal closure + pump start.
    pub(in crate::app) fn finish_plan_mutation(
        &mut self,
        plan_id: String,
        active: ActivePlan,
    ) -> Result<(), String> {
        self.finish_plan_post(plan_id, active, None)
    }

    pub(in crate::app) fn finish_plan_post(
        &mut self,
        plan_id: String,
        active: ActivePlan,
        acceptance: Option<&PendingOperationAcceptance>,
    ) -> Result<(), String> {
        self.assert_record_scope(|| super::scopes::ScopeKey::Plan(plan_id.to_string()));
        let now = now_rfc3339();
        let state = plan_state_str(&active.plan.state);
        let clock = self
            .board
            .attention()
            .mutation_clock(&plan_id, &state, &now);
        let (active, projection) =
            self.prepare_plan_mutation_snapshot(&plan_id, active, &state, &now);
        if let Err(error) = self.persist_plan_record_at(&plan_id, &active, clock, acceptance) {
            self.restore_plan_after_failed_save(&plan_id, active);
            self.settle_failed_mutation(&plan_id);
            return Err(error);
        }
        let attention_dirty = self.commit_mutation_clock(&plan_id, state, now);
        let news = self.roster_news(&active.agents);
        self.plans.insert(plan_id.clone(), active);
        self.settle_committed_mutation(plan_id, news, attention_dirty, projection);
        Ok(())
    }

    pub(in crate::app) fn answer_plan_mutation(
        &mut self,
        plan_id: String,
        active: ActivePlan,
        thread_detail: ThreadDetail,
    ) -> (Value, Result<(), String>) {
        self.answer_plan_post(plan_id, active, thread_detail, None)
    }

    pub(in crate::app) fn answer_plan_post(
        &mut self,
        plan_id: String,
        active: ActivePlan,
        thread_detail: ThreadDetail,
        acceptance: Option<&PendingOperationAcceptance>,
    ) -> (Value, Result<(), String>) {
        let settled = self.finish_plan_post(plan_id.clone(), active, acceptance);
        let Some(active) = self.plans.get(&plan_id) else {
            return (Value::Null, settled);
        };
        (
            self.plan_view(&plan_id, active, thread_detail, DigestScope::Detail),
            settled,
        )
    }

    /// The run-half twin of
    /// [`finish_plan_mutation`](Self::finish_plan_mutation).
    pub(in crate::app) fn finish_run_mutation(
        &mut self,
        run_id: String,
        active: ActiveRun,
    ) -> Result<(), String> {
        self.finish_run_mutation_kind(run_id, active, RunMutationKind::Existing)
    }

    pub(in crate::app) fn finish_workspace_conversation(
        &mut self,
        workspace: &str,
        active: ActiveRun,
    ) -> Result<(), String> {
        let owner = active.run.id.0.clone();
        self.finish_run_mutation_kind(
            owner,
            active,
            RunMutationKind::WorkspaceConversation(workspace),
        )
    }

    pub(in crate::app) fn finish_run_post(
        &mut self,
        run_id: String,
        active: ActiveRun,
        acceptance: Option<&PendingOperationAcceptance>,
    ) -> Result<(), String> {
        self.finish_run_mutation_kind(run_id, active, RunMutationKind::for_post(acceptance))
    }

    pub(in crate::app) fn finish_idle_workspace_digest(
        &mut self,
        run_id: String,
        active: ActiveRun,
        days: &crate::store::IdleDigestsSent,
    ) -> Result<(), String> {
        self.finish_run_mutation_kind(
            run_id,
            active,
            RunMutationKind::Notice(crate::store::RunNotice::IdleDigest(days)),
        )
    }

    pub(in crate::app) fn finish_task_stall_report(
        &mut self,
        run_id: String,
        active: ActiveRun,
        project_key: &str,
        report: &crate::store::TaskStallReports,
    ) -> Result<(), String> {
        self.finish_run_mutation_kind(
            run_id,
            active,
            RunMutationKind::Notice(crate::store::RunNotice::StallReports(project_key, report)),
        )
    }

    pub(in crate::app) fn finish_task_custody_notice(
        &mut self,
        run_id: String,
        active: ActiveRun,
        delivery: &crate::store::task_custody::CustodyDelivery<'_>,
    ) -> Result<(), String> {
        self.finish_run_mutation_kind(
            run_id,
            active,
            RunMutationKind::Notice(crate::store::RunNotice::Custody(delivery)),
        )
    }

    /// Save the run after the user removed one of its agents.
    pub(in crate::app) fn finish_run_without_users_agent(
        &mut self,
        run_id: String,
        active: ActiveRun,
        removed: &str,
    ) -> Result<(), String> {
        let notice = crate::store::RunNotice::UserRemoved(removed);
        self.finish_run_mutation_kind(run_id, active, RunMutationKind::Notice(notice))
    }

    pub(in crate::app) fn finish_adopted_run_mutation(
        &mut self,
        run_id: String,
        active: ActiveRun,
    ) -> Result<(), String> {
        if let Err(error) = self.mark_device_lifecycle_dirty() {
            self.restore_run_after_failed_save(&run_id, active);
            self.settle_failed_mutation(&run_id);
            return Err(error);
        }
        self.device_lifecycle_holds += 1;
        let result = self.finish_run_mutation_kind(run_id, active, RunMutationKind::Adoption);
        self.device_lifecycle_holds -= 1;
        self.settle_device_lifecycle();
        result
    }

    fn finish_run_mutation_kind(
        &mut self,
        run_id: String,
        active: ActiveRun,
        kind: RunMutationKind<'_>,
    ) -> Result<(), String> {
        if let RunMutationKind::WorkspaceConversation(workspace) = kind {
            // The owner is private until its first save. The workspace
            // serializes the lookup and creation of that owner.
            assert!(
                !self.runs.contains_key(&run_id),
                "workspace owner already exists"
            );
            if self.self_handle.is_some() || super::scopes::is_entered() {
                super::scopes::assert_exclusive(&super::scopes::ScopeKey::Workspace(
                    workspace.into(),
                ));
            }
        } else {
            self.assert_record_scope(|| super::scopes::ScopeKey::Run(run_id.to_string()));
        }
        let staged_adoption = match kind {
            RunMutationKind::Existing
            | RunMutationKind::WorkspaceConversation(_)
            | RunMutationKind::Notice(..)
            | RunMutationKind::Post(..) => None,
            RunMutationKind::Adoption => self.stage_adoption_workspace(&run_id, &active),
        };
        let now = now_rfc3339();
        let state = run_state_str(&active.run.state);
        let clock = self.board.attention().mutation_clock(&run_id, &state, &now);
        let (active, projection) =
            self.prepare_run_mutation_snapshot(&run_id, active, &state, &now);
        if let Err(error) = self.persist_run_record_at(&run_id, &active, clock, kind) {
            // Restore the alias before this failure can publish any deferred
            // notices belonging to successful nested owner mutations.
            self.rollback_adoption_workspace(staged_adoption);
            self.restore_run_after_failed_save(&run_id, active);
            self.settle_failed_mutation(&run_id);
            return Err(error);
        }
        let attention_dirty = self.commit_mutation_clock(&run_id, state, now);
        self.invalidate_run_stat(&run_id);
        let news = self.roster_news(&active.agents);
        self.runs.insert(run_id.clone(), active);
        self.settle_committed_mutation(run_id, news, attention_dirty, projection);
        Ok(())
    }

    /// The run-half twin of
    /// [`answer_plan_mutation`](Self::answer_plan_mutation).
    pub(in crate::app) fn answer_run_mutation(
        &mut self,
        run_id: String,
        active: ActiveRun,
        thread_detail: ThreadDetail,
    ) -> (Value, Result<(), String>) {
        let settled = self.finish_run_mutation(run_id.clone(), active);
        self.run_mutation_answer(&run_id, thread_detail, settled)
    }

    /// Adoption's settlement boundary also owns its compatibility workspace.
    pub(in crate::app) fn answer_adopted_run_mutation(
        &mut self,
        run_id: String,
        active: ActiveRun,
        thread_detail: ThreadDetail,
    ) -> (Value, Result<(), String>) {
        let settled = self.finish_adopted_run_mutation(run_id.clone(), active);
        self.run_mutation_answer(&run_id, thread_detail, settled)
    }

    fn run_mutation_answer(
        &self,
        run_id: &str,
        thread_detail: ThreadDetail,
        settled: Result<(), String>,
    ) -> (Value, Result<(), String>) {
        let Some(active) = self.runs.get(run_id) else {
            return (Value::Null, settled);
        };
        (
            self.run_view(run_id, active, thread_detail, DigestScope::Detail),
            settled,
        )
    }

    fn commit_mutation_clock(&mut self, owner: &str, state: String, now: String) -> bool {
        let created = self
            .board
            .attention()
            .clock(owner)
            .created_at
            .unwrap_or_else(|| now.clone());
        self.board
            .attention_mut()
            .record_created_if_absent(owner, created.clone());
        self.board
            .attention_mut()
            .record_updated(owner, now.clone());
        self.stamp_state_change(owner, state, now);
        self.board.attention_mut().seed_anchor(owner, &created)
    }

    fn restore_plan_after_failed_save(&mut self, plan_id: &str, candidate: ActivePlan) {
        if let Some(record) = self.committed_entities.plan(plan_id) {
            let mut restored = ActivePlan::reattach(record);
            // Physical workspace cleanup may already have happened. Process
            // handles live in session_registry and are never rolled back.
            restored.workspace = candidate.workspace;
            // This routes the actual in-flight revision session, independently
            // of the canonical plan fields restored above.
            restored.revising_stage_id = candidate.revising_stage_id;
            self.plans.insert(plan_id.to_string(), restored);
        }
    }

    pub(in crate::app) fn restore_run_after_failed_save(
        &mut self,
        run_id: &str,
        candidate: ActiveRun,
    ) {
        if let Some(record) = self.committed_entities.run(run_id) {
            let restored = ActiveRun::reattach(record, candidate.plan_path);
            self.runs.insert(run_id.to_string(), restored);
        }
    }

    // ---- Store accessor + take/finish plumbing --------------------------------

    /// The durable store, or a clean error. Plans and runs both require one:
    /// plan docs are canonical in the store, and `prepare_run_checkout`
    /// writes/reads through it. Only unit tests that never create a plan/run skip it.
    pub(in crate::app) fn require_store(&self) -> Result<&Store, String> {
        self.store
            .as_ref()
            .ok_or_else(|| "no task store configured".to_string())
    }

    /// Take a plan out for mutation, having told its conversations which
    /// checkout they are about: a Task's is the checkout of the
    /// implementation working it right now, or the primary checkout its own
    /// agent runs in when nothing is implementing it yet.
    pub(in crate::app) fn take_plan(&mut self, plan_id: &str) -> Result<ActivePlan, String> {
        self.assert_record_scope(|| super::scopes::ScopeKey::Plan(plan_id.to_string()));
        let implementation_checkout = self
            .current_task_implementation(plan_id)
            .map(|run| run.worktree.path.clone());
        let mut active = self
            .plans
            .remove(plan_id)
            .ok_or_else(|| "unknown plan_id".to_string())?;
        let checkout = implementation_checkout
            .or_else(|| active.workspace.as_ref().map(|w| w.checkout.clone()));
        if let Some(checkout) = checkout {
            locate_conversations(&mut active.agents, &checkout);
        }
        Ok(active)
    }

    pub(in crate::app) fn take_run(&mut self, run_id: &str) -> Result<ActiveRun, String> {
        self.assert_record_scope(|| super::scopes::ScopeKey::Run(run_id.to_string()));
        let mut active = self
            .runs
            .remove(run_id)
            .ok_or_else(|| "unknown run_id".to_string())?;
        let checkout = active.worktree.path.clone();
        locate_conversations(&mut active.agents, &checkout);
        Ok(active)
    }
}
