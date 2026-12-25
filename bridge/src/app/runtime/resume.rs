//! Putting the agents back after the binary was rolled under them.
//!
//! Two halves, at the two ends of a restart. While the daemon runs,
//! [`AppState::publish_live_roster_for`] hands who is working on an entity to
//! the [`crate::resume::LiveRoster`] as each run and plan mutation settles,
//! and the daemon's clean shutdown writes the last of those as the
//! [`crate::resume::ResumeRoster`]. At boot [`AppState::resume_recorded_agents`]
//! reads that roster back — or the live one, when no shutdown ran — puts a
//! notice from Build on each agent's conversation, and queues the same turn the
//! `agent.start` button queues — so the relaunch is the spawn path that already
//! works, resume session id and all, rather than a second one to keep in step.
//! The agents with a notice they were never woken for are then woken from what
//! is stored ([`waiting_notices`]).

use crate::app::scopes::{owners::record_id, ScopeKey};
use crate::app::{AppMutex, AppState, DeliveryRunner, PendingAgentTurn, TabKey, TurnText};
use crate::resume::{
    clear_opt_out_file, restart_notice, resume_is_wanted, LiveRoster, ResumeRoster, ResumingAgent,
};
use crate::store::now_rfc3339;
use crate::timing::LoggedAppLock;
use std::path::Path;
use std::sync::Arc;

mod waiting_notices;

/// What a resume is timed under. It is not a relay method and not a tool call,
/// so it gets a name of its own rather than borrowing one.
const RESUME_METHOD: &str = "bridge.resume";
pub(super) const RESUME_PHASE: &str = "resume";

impl AppState {
    /// Keep `live` told who is working from here on, starting with who is
    /// working now.
    pub fn with_live_roster(mut self, live: LiveRoster) -> Self {
        for (entity_id, roster) in self.resumable_rosters() {
            live.set_entity(entity_id, agents_to_resume_on(&self, entity_id, roster));
        }
        self.live_roster = Some(live);
        self
    }

    /// Tell the live roster who on `entity_id` a crash would have to bring
    /// back. Called with the app mutex held as each run and plan mutation
    /// settles — turn starts and stops, spawns and retirements all land in
    /// one — so it reads that one entity and hands its list over: the writing
    /// is the roster's own thread's. One entity at a time, because a
    /// transaction may have another checked out of the maps right now, and
    /// that entity's list must stand as it last settled.
    pub(in crate::app) fn publish_live_roster_for(&self, entity_id: &str) {
        let Some(live) = &self.live_roster else {
            return;
        };
        match self.entity_agents(entity_id) {
            Ok(roster) => live.set_entity(entity_id, agents_to_resume_on(self, entity_id, roster)),
            Err(_) => live.forget_entity(entity_id),
        }
    }

    /// The entity has left the maps for good: nobody on it is resumed.
    pub(in crate::app) fn forget_live_roster_entity(&mut self, key: ScopeKey) {
        let entity_id = record_id(&key).expect("only a plan or run has a live roster");
        self.session_registry.forget_retired_owner(entity_id);
        self.forget_read_owner(&key);
        if let Some(live) = &self.live_roster {
            live.forget_entity(entity_id);
        }
    }

    /// Read that roster back and bring its agents up. The whole of the boot
    /// half, and the only entry point the daemon calls.
    ///
    /// The roster is consumed whether or not it is acted on, and the per-roll
    /// marker with it: opting out of one roll must not opt out of the next, and
    /// a roster left on disk would resurrect the same agents at every boot
    /// from here on.
    pub fn resume_after_restart(state: &Arc<AppMutex>, dir: &Path, version: &str) -> Vec<String> {
        let admission =
            LoggedAppLock::lock_device_read(state, "bridge.resume.admission").update_admission();
        let _lease = match admission {
            Some(gate) => match gate.try_enter() {
                Some(lease) => Some(lease),
                None => return Vec::new(),
            },
            None => None,
        };
        let wanted = resume_is_wanted(dir, |key| std::env::var(key).ok());
        clear_opt_out_file(dir);
        let clock =
            Arc::clone(&LoggedAppLock::lock_device_read(state, "bridge.resume.clock").frame_clock);
        let timer = clock.frame(RESUME_METHOD);
        let mut roster = ResumeRoster::take(dir).unwrap_or_default();
        if !wanted {
            eprintln!(
                "resume: opted out of this roll; {} agent(s) skipped",
                roster.agents.len()
            );
            roster.agents.clear();
        }
        Self::drop_agents_whose_workspace_is_gone(state, &mut roster);
        let gone = wanted.then(|| waiting_notices::missing_checkouts(state));
        let resumed = {
            // Restart reconciles working clocks across every roster.
            let mut app = timer.lock(state);
            let resumed = app.resume_recorded_agents(&roster, version);
            if let Some(gone) = &gone {
                app.wake_for_waiting_notices(&resumed, gone);
            }
            app.reconcile_working_clocks();
            resumed
        };
        DeliveryRunner::drain(state, &timer);
        if !resumed.is_empty() {
            eprintln!(
                "resume: brought back {} agent(s) that were working at {}",
                resumed.len(),
                roster.recorded_at
            );
        }
        resumed
    }

    /// Only a registered session or a turn accepted for restart can carry a
    /// working interval forward. Reconcile even when there was no roster.
    fn reconcile_working_clocks(&mut self) {
        let mut orphaned = Vec::new();
        for (owner, roster) in self.resumable_rosters() {
            let root = self.entity_agent_snapshot_root(owner);
            orphaned.extend(
                roster
                    .iter()
                    .filter(|agent| {
                        agent.working_since.is_some()
                            && !self.agent_clock_has_session(owner, &agent.id, root.as_deref())
                    })
                    .map(|agent| (owner.clone(), agent.id.clone())),
            );
        }
        for (owner, agent) in orphaned {
            self.retire_orphaned_agent_clock(&owner, &agent);
        }
    }

    pub(in crate::app) fn agent_clock_has_session(
        &self,
        owner: &str,
        agent: &str,
        root: Option<&Path>,
    ) -> bool {
        root.is_some_and(|root| {
            let key = TabKey::agent(root, agent);
            self.session_registry
                .has_live_agent_session(&key, owner, agent)
                || self.delivery_queue.agent_is_resuming(&key)
        })
    }

    /// Never resume an agent into a checkout that is not there: a workspace
    /// deleted from disk while the daemon was down — or in the minutes a crash
    /// left it down — would start a harness in a directory that does not
    /// exist. The stored paths are copied under the mutex and looked for with
    /// it released: nothing here touches the filesystem while it is held.
    fn drop_agents_whose_workspace_is_gone(state: &Arc<AppMutex>, roster: &mut ResumeRoster) {
        let roots: Vec<_> = {
            let app = LoggedAppLock::lock_device_read(state, "bridge.resume.checkouts");
            roster
                .agents
                .iter()
                .map(|entry| app.stored_checkout(&entry.entity_id))
                .collect()
        };
        let mut roots = roots.into_iter();
        roster.agents.retain(|entry| {
            let root = roots.next().flatten();
            let standing = root.as_deref().is_some_and(Path::is_dir);
            if !standing {
                eprintln!(
                    "resume: {} on {} was not brought back: its workspace is gone",
                    entry.agent_id, entry.entity_id
                );
            }
            standing
        });
    }

    /// Who a restart would have to bring back, as the roster that records it.
    /// The daemon writes the live roster's copy of the list instead; this is
    /// the same list read straight off the maps.
    #[cfg(test)]
    pub(crate) fn resume_roster(&self, version: &str) -> ResumeRoster {
        let mut agents: Vec<ResumingAgent> = self
            .resumable_rosters()
            .flat_map(|(entity_id, roster)| agents_to_resume_on(self, entity_id, roster))
            .collect();
        agents.sort_by(|a, b| (&a.entity_id, &a.agent_id).cmp(&(&b.entity_id, &b.agent_id)));
        ResumeRoster {
            recorded_at: now_rfc3339(),
            version: version.to_string(),
            agents,
        }
    }

    /// Where an entity's agents run, exactly as it was stored: no
    /// canonicalising, which would read the filesystem.
    pub(in crate::app::runtime) fn stored_checkout(
        &self,
        entity_id: &str,
    ) -> Option<std::path::PathBuf> {
        if let Some(plan) = self.plans.get(entity_id) {
            return plan
                .workspace
                .as_ref()
                .map(|workspace| workspace.checkout.clone());
        }
        self.runs
            .get(entity_id)
            .map(|run| run.worktree.path.clone())
    }

    /// Every entity's agents worth recording: the runs and the plans,
    /// which between them own every conversation an agent can be on — a
    /// workspace's, a project's, and a task's alike.
    fn resumable_rosters(
        &self,
    ) -> impl Iterator<Item = (&String, &crate::agent::AgentRoster)> + '_ {
        let runs = self.runs.iter().map(|(id, run)| (id, &run.agents));
        let plans = self.plans.iter().map(|(id, plan)| (id, &plan.agents));
        runs.chain(plans)
    }

    /// Bring one roster's agents back, and tell each of them why it is awake.
    ///
    /// Returns the agents it actually queued, which is what the caller logs and
    /// what the tests read. An entry whose entity or agent is gone — deleted
    /// while the daemon was down, or on a workspace that no longer stands — is
    /// skipped rather than refused: a stale line in the roster must not cost
    /// the boot, or the agents beside it.
    ///
    /// The notice goes on the conversation BEFORE the turn is queued, so the
    /// catch-up packet the cold session is handed already contains it. An agent
    /// coming back cold reads it as the newest thing said to it, which is what
    /// it is.
    pub(crate) fn resume_recorded_agents(
        &mut self,
        roster: &ResumeRoster,
        version: &str,
    ) -> Vec<String> {
        if let Err(error) = self.replay_provider_recovery_episodes() {
            eprintln!("resume: provider failure notices remain pending: {error}");
        }
        let mut resumed = Vec::new();
        for entry in &roster.agents {
            match self.resume_one_agent(entry, &roster.recorded_at, version) {
                Ok(()) => resumed.push(entry.agent_id.clone()),
                Err(why) => eprintln!(
                    "resume: {} on {} was not brought back: {why}",
                    entry.agent_id, entry.entity_id
                ),
            }
        }
        resumed
    }

    fn resume_one_agent(
        &mut self,
        entry: &ResumingAgent,
        went_down_at: &str,
        version: &str,
    ) -> Result<(), String> {
        self.refuse_archived_entity(&entry.entity_id)?;
        self.refuse_run_recovery(&entry.entity_id)?;
        let mut params = serde_json::json!({
            "id": entry.entity_id,
            "agent_id": entry.agent_id,
            "conversation_id": entry.conversation_id,
        });
        if let Some(thread_id) = &entry.thread_id {
            params["thread_id"] = thread_id.as_str().into();
        }
        // The roster was observed before an unlocked filesystem check. Its
        // generation is retained, never replaced with the one now at this id.
        let addressed = self.addressed_agent(&params)?;
        if self.provider_recovery_blocks_resume(&entry.entity_id, &entry.agent_id)? {
            return Err(
                "checkpointed provider recovery was abandoned; new input is required".into(),
            );
        }
        let tasks_renamed = self
            .store
            .as_ref()
            .is_some_and(|store| store.renamed_tasks_on_open());
        let notice = restart_notice(went_down_at, version, entry.was_working, tasks_renamed);
        let now = now_rfc3339();
        self.edit_agent_conversation(&entry.entity_id, &entry.agent_id, |thread, _| {
            thread.post_user_from_build(notice, &now);
            Ok(serde_json::Value::Null)
        })?;
        let mut say = TurnText::reading_unread(addressed.model_choice.provider);
        // Resuming actual interrupted work is itself work. An idle restart
        // and the continuation of an automatic notice preserve the clock.
        say.kind = (!entry.was_working || entry.was_stall_maintenance)
            .then_some(crate::agent_message::MessageKind::Restarted);
        self.delivery_queue.enqueue(PendingAgentTurn {
            operation_id: None,
            root: addressed.root.clone(),
            owner: addressed.entity_id.clone(),
            agent_id: addressed.agent_id.clone(),
            conversation_id: addressed.conversation_id.clone(),
            model_choice: addressed.model_choice.clone(),
            choice_revision: addressed.choice_revision,
            interrupt: false,
            // The notice is already on the thread, so what the turn says is the
            // same nudge every other unread message gets: go and read it. A
            // resumed session is a new process with no memory of the turn that
            // died, so it gets the cold form — the protocol and the catch-up
            // packet — exactly as a hand-started agent does.
            say: Some(say),
            phase: RESUME_PHASE,
            wants_catch_up: true,
            survives_refusal: false,
        });
        self.touch_attention(&addressed.entity_id);
        Ok(())
    }
}

/// Who on one entity a restart would have to bring back: every agent that
/// was live, and every agent that was mid-turn.
///
/// Both, because they are two different losses. A working agent loses a
/// turn nobody will finish. A live one loses a session the human was in the
/// middle of using, and finds an empty rail when they come back to it. An
/// agent that was idle is left alone — it was waiting for somebody to speak
/// before the roll and it can go on waiting after one.
///
/// In roster order, so an unchanged entity compares equal and costs the live
/// roster no write.
fn agents_to_resume_on(
    state: &AppState,
    entity_id: &str,
    roster: &crate::agent::AgentRoster,
) -> Vec<ResumingAgent> {
    roster
        .iter()
        .filter(|agent| {
            agent.working_since.is_some() || agent.state == crate::agent::AgentLifecycle::Live
        })
        .map(|agent| {
            let conversation_id = agent.conversation_id();
            let was_working = agent.working_since.is_some();
            let was_stall_maintenance = was_working
                && state.session_registry.stall_maintenance_for_resume(
                    entity_id,
                    &agent.id,
                    conversation_id,
                );
            ResumingAgent {
                entity_id: entity_id.to_string(),
                agent_id: agent.id.clone(),
                conversation_id: conversation_id.to_owned(),
                thread_id: state
                    .agent_conversation(entity_id, Some(&agent.id))
                    .ok()
                    .map(|thread| thread.id.clone()),
                resume_session_id: agent.resume_session_id.clone(),
                was_working,
                was_stall_maintenance,
            }
        })
        .collect()
}
