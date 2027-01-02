//! Agent writes operate on an owned roster while the committed one remains
//! readable. Only the original grant crosses SQL. No app-wide checkpoint,
//! borrowed owner, candidate snapshot or queue mark crosses that boundary.
use super::{
    committed, locate_conversations, plan_state_str, run_state_str, save_plan_record,
    save_run_record, AppState, PendingOperationAcceptance, PersistedPlan, PersistedRun,
    RunMutationKind, Store,
};
use crate::agent::AgentRoster;
use crate::app::scopes::{ActiveReservation, Reservation, ScopeKey, ScopeMode};
use crate::app::AppMutex;
use crate::orchestrator::ActiveRun;
use crate::store::now_rfc3339;
use crate::timing::{FrameTimer, LockedFor, PublicationPhase};
use std::ops::{Deref, DerefMut};
use std::path::Path;

pub(in crate::app) enum AgentWrite<'a> {
    Inline(&'a mut AppState),
    Reserved {
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        guard: Option<LockedFor<'a, AppState>>,
        detach_device_io: bool,
    },
}

impl Deref for AgentWrite<'_> {
    type Target = AppState;
    fn deref(&self) -> &AppState {
        match self {
            Self::Inline(app) => app,
            Self::Reserved { guard, .. } => guard.as_deref().expect("agent state locked"),
        }
    }
}

impl DerefMut for AgentWrite<'_> {
    fn deref_mut(&mut self) -> &mut AppState {
        match self {
            Self::Inline(app) => app,
            Self::Reserved { guard, .. } => guard.as_deref_mut().expect("agent state locked"),
        }
    }
}

impl<'a> AgentWrite<'a> {
    pub(in crate::app) fn inline(app: &'a mut AppState) -> Self {
        Self::Inline(app)
    }

    pub(in crate::app) fn reserved(
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        guard: LockedFor<'a, AppState>,
    ) -> Self {
        Self::Reserved {
            state,
            timer,
            guard: Some(guard),
            detach_device_io: false,
        }
    }

    /// For legacy paths that can build fully owned writes under Device, keep
    /// the grant while letting the main mutex go during the save.
    pub(in crate::app) fn reserved_with_device_io(
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        guard: LockedFor<'a, AppState>,
    ) -> Self {
        Self::Reserved {
            state,
            timer,
            guard: Some(guard),
            detach_device_io: true,
        }
    }

    pub(in crate::app) fn uses_candidate(&self) -> bool {
        matches!(self, Self::Reserved { guard: Some(guard), detach_device_io, .. }
            if (*detach_device_io || !guard.reservation().covers(&ScopeKey::Device, ScopeMode::Exclusive))
                && guard.store.is_some())
    }

    pub(in crate::app) fn edit_roster<T>(
        &mut self,
        owner: &str,
        agent_id: &str,
        edit: impl FnOnce(&mut AgentRoster) -> Result<T, String>,
    ) -> Result<T, String> {
        if self.uses_candidate() {
            let mut roster = self.roster_copy(owner)?;
            let result = edit(&mut roster);
            let saved = self.save_roster(owner, agent_id, roster, None);
            return result.and_then(|value| saved.map(|()| value));
        }
        let (result, saved) = if self.plans.contains_key(owner) {
            let mut active = self.take_plan(owner)?;
            let result = edit(&mut active.agents);
            (result, self.finish_plan_mutation(owner.into(), active))
        } else {
            let mut active = self.take_run(owner)?;
            let result = edit(&mut active.agents);
            (result, self.finish_run_mutation(owner.into(), active))
        };
        result.and_then(|value| saved.map(|()| value))
    }

    pub(in crate::app) fn roster_copy(&self, owner: &str) -> Result<AgentRoster, String> {
        let mut agents = self.entity_agents(owner)?.clone();
        if let Some(run) = self.runs.get(owner) {
            locate_conversations(&mut agents, &run.worktree.path);
        } else if let Some(checkout) = self
            .current_task_implementation(owner)
            .map(|run| &run.worktree.path)
            .or_else(|| {
                self.plans
                    .get(owner)?
                    .workspace
                    .as_ref()
                    .map(|w| &w.checkout)
            })
        {
            locate_conversations(&mut agents, checkout);
        }
        Ok(agents)
    }

    pub(in crate::app) fn save_roster(
        &mut self,
        owner: &str,
        agent_id: &str,
        agents: AgentRoster,
        acceptance: Option<&PendingOperationAcceptance>,
    ) -> Result<(), String> {
        self.commit_candidate(
            Candidate::prepare(self, owner, agent_id, agents, false)?,
            RunMutationKind::for_post(acceptance),
        )
    }

    pub(in crate::app) fn save_custody_roster(
        &mut self,
        owner: &str,
        agent_id: &str,
        agents: AgentRoster,
        delivery: &crate::store::task_custody::CustodyDelivery<'_>,
    ) -> Result<(), String> {
        let candidate = Candidate::prepare(self, owner, agent_id, agents, false)?;
        if !matches!(&candidate.record, Record::Run(_)) {
            return Err(format!("unknown run_id: {owner}"));
        }
        self.commit_candidate(
            candidate,
            RunMutationKind::Notice(crate::store::RunNotice::Custody(delivery)),
        )
    }

    /// A first project owner has no published run or agent to reserve. Its
    /// project conversation slot stays exclusive through SQL and publication.
    pub(in crate::app) fn save_new_project_run(
        &mut self,
        project: &str,
        active: ActiveRun,
        root: &Path,
        custody: Option<&crate::store::task_custody::CustodyDelivery<'_>>,
    ) -> Result<(), String> {
        crate::app::scopes::assert_exclusive(&ScopeKey::ProjectConversation(project.into()));
        self.refuse_archived_project(project)
            .map_err(|error| error.message().to_owned())?;
        if self.project_snapshot_conversation_run(project).is_some() {
            return Err("project conversation was created during provisioning".into());
        }
        let project_key = self.tracker_project_path(project)?;
        let owner = &active.run.id.0;
        let now = now_rfc3339();
        let state = run_state_str(&active.run.state);
        let clock = self.board.attention().mutation_clock(owner, &state, &now);
        let mut record = self.run_record_with_branch(
            owner,
            &active,
            clock,
            active.worktree.recorded_branch.clone(),
        );
        record.project_path = project_key;
        let kind = custody.map_or(RunMutationKind::Existing, |delivery| {
            RunMutationKind::Notice(crate::store::RunNotice::Custody(delivery))
        });
        self.with_store(|store| save_run_record(store, &record, active.agents.agents(), kind))
            .ok_or("no task store configured")??;
        self.install_new_project_run(project, active, root, record, state, now);
        Ok(())
    }

    fn install_new_project_run(
        &mut self,
        project: &str,
        active: ActiveRun,
        root: &Path,
        mut record: PersistedRun,
        state: String,
        now: String,
    ) {
        let owner = record.id.clone();
        let raw = active.worktree.path.clone();
        self.projects.bind_entity(owner.clone(), project.into());
        self.record_snapshot_root_observation(&raw, root);
        self.record_repaired_scratch(&owner, raw);
        self.record_snapshot_run_branch(&owner, record.branch.clone());
        let dirty = self.commit_mutation_clock(&owner, state, now);
        let news = self.roster_news(&active.agents);
        self.note_run_messages(&owner, &active);
        record.agents = committed::committed_roster(active.agents.agents());
        self.committed_entities.remember_run(record);
        self.runs.insert(owner.clone(), active);
        self.invalidate_run_stat(&owner);
        let projection = self.prepare_committed_agent_projection(&owner);
        self.settle_committed_mutation(owner, news, dirty, projection);
    }

    /// A parked reply or an alias needs a second durable update. The first
    /// transaction already owns its receipt. Keep its turn private until the
    /// second has either committed or returned its operation error.
    pub(in crate::app) fn save_followup(
        &mut self,
        owner: &str,
        agent_id: &str,
        resume: bool,
    ) -> Result<(), String> {
        let candidate =
            Candidate::prepare(self, owner, agent_id, self.roster_copy(owner)?, resume)?;
        self.commit_candidate(candidate, RunMutationKind::Existing)
    }

    /// Query only the supplied store. The writer cannot reach live records
    /// or enqueue a turn while its state guard is absent.
    pub(in crate::app) fn with_store<T>(&mut self, query: impl FnOnce(&Store) -> T) -> Option<T> {
        let store = self.store.clone()?;
        Some(self.during_io(|| query(&store)))
    }

    /// Resolve the post's destination before saving the receipt. Keep the
    /// owner's grant across this single path lookup, as for the save itself.
    pub(in crate::app) fn delivery_root(&mut self, raw: &std::path::Path) -> std::path::PathBuf {
        self.during_io(|| AppState::canonical_root(raw))
    }

    pub(in crate::app) fn during_io<T>(&mut self, work: impl FnOnce() -> T) -> T {
        self.during_guarded_io(false, work)
    }

    pub(in crate::app) fn during_workspace_io<T>(&mut self, work: impl FnOnce() -> T) -> T {
        self.during_guarded_io(true, work)
    }

    fn during_guarded_io<T>(&mut self, release_device: bool, work: impl FnOnce() -> T) -> T {
        let Self::Reserved {
            state,
            timer,
            guard,
            detach_device_io,
        } = self
        else {
            return work();
        };
        let held = guard.take().expect("locked before I/O");
        if !release_device
            && !*detach_device_io
            && held
                .reservation()
                .covers(&ScopeKey::Device, ScopeMode::Exclusive)
        {
            *guard = Some(held);
            return work();
        }
        let active = ActiveReservation::enter(Reservation::from(held));
        #[cfg(test)]
        let result = timer.sample_read_work(work);
        #[cfg(not(test))]
        let result = work();
        *guard = Some(timer.lock_reserved(state, active.leave()));
        result
    }

    fn commit_candidate(
        &mut self,
        candidate: Candidate,
        kind: RunMutationKind<'_>,
    ) -> Result<(), String> {
        self.commit_candidate_with_publication(candidate, kind, |_| {})
    }

    /// Stage accompanying projection inputs only after the roster commit
    /// succeeds. Another owner publishing during SQLite must see neither.
    pub(in crate::app) fn save_roster_with_publication(
        &mut self,
        owner: &str,
        agent: &str,
        roster: AgentRoster,
        before_publish: impl FnOnce(&mut AppState),
    ) -> Result<(), String> {
        let candidate = Candidate::prepare(self, owner, agent, roster, false)?;
        self.commit_candidate_with_publication(candidate, RunMutationKind::Existing, before_publish)
    }

    fn commit_candidate_with_publication(
        &mut self,
        mut candidate: Candidate,
        kind: RunMutationKind<'_>,
        before_publish: impl FnOnce(&mut AppState),
    ) -> Result<(), String> {
        let Self::Reserved {
            timer,
            guard: Some(guard),
            ..
        } = self
        else {
            unreachable!("candidate requires a reservation")
        };
        let acceptance = kind.acceptance();
        // A reply to an old implementation can write its parent task's
        // thread. Keep the Device grant used by the legacy post path.
        if acceptance.is_some()
            && matches!(&candidate.record, Record::Plan(_))
            && !guard
                .reservation()
                .covers(&ScopeKey::Device, ScopeMode::Exclusive)
        {
            return Err("legacy task posts require an exclusive Device reservation".into());
        }
        candidate.validate(guard)?;
        let timer = *timer;
        let result = self
            .with_store(|store| candidate.persist(store, kind, timer))
            .expect("validated candidate store");
        let Self::Reserved {
            guard: Some(locked),
            ..
        } = self
        else {
            unreachable!("locked after persistence")
        };
        if let Err(error) = result {
            locked.settle_failed_mutation(&candidate.owner);
            return Err(error);
        }
        candidate.validate(locked)?;
        locked.notify_bound_post_secrets(acceptance.and_then(|a| a.secrets.as_ref()));
        before_publish(locked);
        candidate.install(locked);
        Ok(())
    }
}

enum Record {
    Plan(Box<PersistedPlan>),
    Run(Box<PersistedRun>),
}

struct Candidate {
    owner: String,
    key: ScopeKey,
    agent_id: String,
    state: String,
    now: String,
    record: Record,
    agents: AgentRoster,
}

impl Candidate {
    fn prepare(
        app: &AppState,
        owner: &str,
        agent_id: &str,
        agents: AgentRoster,
        resume: bool,
    ) -> Result<Self, String> {
        let now = now_rfc3339();
        let clock = |state: &str| app.board.attention().mutation_clock(owner, state, &now);
        let (state, key, record) = if let Some(plan) = app.plans.get(owner) {
            let state = plan_state_str(&plan.plan.state);
            let record = app.plan_record(owner, plan, clock(&state));
            (
                state,
                ScopeKey::Plan(owner.into()),
                Record::Plan(Box::new(record)),
            )
        } else {
            let run = app.runs.get(owner).ok_or("unknown run_id")?;
            let next = if resume {
                crate::run::run_transition(&run.run.state, crate::run::RunEvent::Reply)
                    .expect("parked run reply")
            } else {
                run.run.state
            };
            let state = run_state_str(&next);
            let mut record = app.run_record_with_branch(
                owner,
                run,
                clock(&state),
                app.observed_run_branch(owner, &run.worktree),
            );
            record.state = next;
            (
                state,
                ScopeKey::Run(owner.into()),
                Record::Run(Box::new(record)),
            )
        };
        Ok(Self {
            owner: owner.into(),
            agent_id: agent_id.into(),
            key,
            state,
            now,
            record,
            agents,
        })
    }

    fn validate(&self, app: &LockedFor<'_, AppState>) -> Result<(), String> {
        if !app.reservation().covers(&self.key, ScopeMode::Exclusive) {
            return Err("agent write is missing its roster reservation".into());
        }
        app.assert_record_scope(|| self.key.clone());
        let old = app.entity_agents(&self.owner)?;
        let addressed = old
            .by_id(&self.agent_id)
            .ok_or("missing agent during agent write")?;
        let grant = app.reservation();
        if !grant.covers(
            &ScopeKey::Agent(self.agent_id.clone()),
            ScopeMode::Exclusive,
        ) || !grant.covers(
            &ScopeKey::Conversation(addressed.conversation_id().into()),
            ScopeMode::Exclusive,
        ) {
            return Err("agent write is missing its agent or conversation reservation".into());
        }
        let project = match &self.record {
            Record::Plan(plan) => &plan.project_path,
            Record::Run(run) => &run.project_path,
        };
        if app.projects.project_key_for(&self.owner) != *project
            || old.agents().len() != self.agents.agents().len()
            || old.iter().zip(self.agents.iter()).any(|(before, after)| {
                before.id != after.id
                    || before.conversation_id() != after.conversation_id()
                    || before.thread.id != after.thread.id
                    || before.thread.generation_revision != after.thread.generation_revision
            })
        {
            return Err("conversation binding changed during agent write".into());
        }
        Ok(())
    }

    fn persist(
        &mut self,
        store: &Store,
        kind: RunMutationKind<'_>,
        timer: &FrameTimer,
    ) -> Result<(), String> {
        let _persist = timer.clock().publication_phase(PublicationPhase::Persist);
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("finisher.save");
        let roster = self.agents.agents();
        match &mut self.record {
            Record::Plan(plan) => {
                assert!(
                    matches!(&kind, RunMutationKind::Existing | RunMutationKind::Post(_)),
                    "unsupported legacy task roster write"
                );
                save_plan_record(store, plan, roster, kind.acceptance())?;
                plan.agents = committed::committed_roster(roster);
            }
            Record::Run(run) => {
                save_run_record(store, run, roster, kind)?;
                run.agents = committed::committed_roster(roster);
            }
        }
        Ok(())
    }

    fn install(self, app: &mut AppState) {
        let Self {
            owner,
            state,
            now,
            record,
            agents,
            ..
        } = self;
        let dirty = app.commit_mutation_clock(&owner, state, now);
        let is_run = matches!(record, Record::Run(_));
        let news = match record {
            Record::Plan(plan) => {
                app.committed_entities.remember_plan(*plan);
                let news = app.roster_news(&agents);
                app.plans.get_mut(&owner).expect("validated plan").agents = agents;
                news
            }
            Record::Run(run) => {
                let mut active = app.runs.remove(&owner).expect("validated run");
                active.run.state = run.state;
                app.committed_entities.remember_run(*run);
                active.agents = agents;
                app.note_run_messages(&owner, &active);
                let news = app.roster_news(&active.agents);
                app.runs.insert(owner.clone(), active);
                news
            }
        };
        let projection = app.prepare_committed_agent_projection(&owner);
        if is_run {
            app.invalidate_run_stat(&owner);
        }
        app.settle_committed_mutation(owner, news, dirty, projection);
    }
}
