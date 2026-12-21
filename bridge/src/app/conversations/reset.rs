use super::{reset_files::ResetFiles, AppState, ConversationAddress, ResetScope};
use crate::agent::{Agent, AgentLifecycle};
use crate::app::runtime::delivery::queue::{DeliveryCompletion, HeldConversationTurns};
use crate::app::scopes::{self, ScopeKey};
use crate::app::{model_choice_from, require_str, DigestScope, TabKey, VerbReply};
use crate::harness::{harness_for, AgentSession, HarnessConversationCleanup};
use crate::lifecycle::{PendingRow, PendingState, Performed, WorktreeChange, WorktreeMutation};
use crate::models::{AgentProvider, ModelChoice};
use crate::thread::{SessionInstance, SessionLineage, Thread};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

const DELIVERY_BUSY: &str =
    "conversation.reset: session delivery is in progress; try again shortly";

impl AppState {
    /// Replace history, keeping every durable identity and ownership link.
    pub(crate) fn conversation_reset(&mut self, params: &Value) -> Result<VerbReply, String> {
        let entity_id = require_str(params, "entity_id")?;
        let project_id = require_str(params, "project_id")?;
        require_str(params, "agent_id")?;
        require_str(params, "conversation_id")?;
        let expected = require_str(params, "expected_thread_id")?;
        let address = self.resolve_conversation_params(&entity_id, params)?;
        self.guard_conversation_reservation(&address)?;
        self.validate_reset_project(&address, &project_id)?;
        self.guard_thread_id(&address, Some(&Value::String(expected.clone())))?;
        let addressed = self
            .entity_agents(&entity_id)?
            .by_id(&address.agent_id)
            .expect("resolved agent");
        let choice = reset_choice(params, &addressed.choice)?;
        if let Some(why) = crate::harness::installed::held_refusal(&self.cli_readings, &choice) {
            return Err(why);
        }
        let agents = self.reset_agents(&address, params, choice)?;
        let selected_limit = params.get("max_context_tokens").is_some();
        let native = self.reset_native_inputs(&address, &agents)?;
        let (homes, leaves) = self.reset_file_inputs(&address, &agents)?;
        let row = PendingRow::on_directory(
            format!("reset:{}", address.conversation_id),
            "Clearing conversation".into(),
            PendingState::Updating,
        );
        let state_root = self.state_root.clone();
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or("conversation.reset: HOME is unavailable")?;
        let scope = ResetScope::new(&address, &agents);
        let footprint = reset_footprint(&home, &state_root, &native, &homes);
        self.defer_scoped_lifecycle_holding(row, scope, footprint, move |state| {
            // The claim and this recheck share the app lock. A dispatch that
            // drained after initial validation cannot spawn from old resume data.
            let held = state.reserve_reset_turns(&address, &agents);
            let refusal = held.as_ref().err().cloned();
            let held = held.ok();
            let owns_reset_authority = held.is_some();
            let completions = state.reset_delivery_completions(&native);
            let native = if refusal.is_none() {
                state.retire_reset_sessions(native)
            } else {
                Vec::new()
            };
            let work = ResetConversationWork {
                state_root,
                home,
                native,
                homes,
                leaves,
                completions,
                refusal,
            };
            let settle = move |state: &mut AppState, outcome: Result<ResetArtifacts, String>| {
                // Settlement has a new grant. Check every alias before
                // removing the fence or committing any replacement.
                state.assert_reset_scope(&address.conversation_id, &agents);
                if owns_reset_authority {
                    state
                        .resetting_conversations
                        .remove(&address.conversation_id);
                }
                let outcome = outcome.and_then(|artifacts| {
                    state.commit_conversation_reset(
                        address.clone(),
                        expected.clone(),
                        agents,
                        selected_limit,
                        artifacts,
                    )
                });
                if outcome.is_err()
                    && state
                        .conversation_at(&address)
                        .is_ok_and(|thread| thread.id == expected)
                {
                    if let Some(held) = held {
                        state.delivery_queue.restore_conversation(held);
                    }
                }
                // Keep independent readers fenced through the complete commit
                // (including committed cleanup errors) or failure restoration.
                // A refused operation never clears another reset's reservation.
                if owns_reset_authority {
                    state
                        .session_registry
                        .set_mcp_resetting(&address.conversation_id, false);
                }
                outcome
            };
            (work, settle)
        })
    }

    fn commit_conversation_reset(
        &mut self,
        address: ConversationAddress,
        expected: String,
        agents: Vec<Agent>,
        selected_limit: bool,
        mut artifacts: ResetArtifacts,
    ) -> Result<Value, String> {
        self.guard_thread_id(&address, Some(&Value::String(expected.clone())))?;
        self.guard_reset_members(&address.conversation_id, &agents)?;
        for agent in &agents {
            let current = self.resolve_conversation_address(&agent.owner_id, Some(&agent.id))?;
            if current.conversation_id != address.conversation_id
                || self.projects.project_id_of(&current.entity_id)
                    != self.projects.project_id_of(&address.entity_id)
            {
                return Err("stale conversation binding; reset target changed".into());
            }
        }
        let agents = self.rebase_reset_agents(&address, agents, selected_limit)?;
        if artifacts
            .lineages
            .iter()
            .any(|lineage| self.native_history_is_shared(&address, lineage))
        {
            return Err(
                "conversation.reset: native history became shared; try again shortly".into(),
            );
        }
        let attention = self.reset_attention(&agents);
        let summary_owners = self.reset_summary_owners(&agents);
        let summary_rows = self.reset_summary_rows(&agents)?;
        if let Some(store) = self.store.as_ref() {
            let exclusive = store
                .reset_attachment_leaves(&address.conversation_id)
                .map_err(|error| error.to_string())?;
            artifacts.files.retain_only(&exclusive)?;
            store
                .reset_conversation(
                    &address.conversation_id,
                    &agents,
                    &attention,
                    &summary_owners,
                )
                .map_err(|error| format!("conversation.reset store: {error}"))?;
        }
        self.committed_entities
            .apply_conversation_reset(&agents, &summary_owners);
        // Once the database commits, no later failure may restore resumable
        // history. Finalize every guard, retaining an unlink error until the
        // replacement generation has been published.
        let cleanup_result = artifacts.commit();
        // A retiring delivery may have deferred/requeued before its ticket
        // settled. Its captured callbacks are finished now, and its old turn
        // must leave with the history rather than run on the replacement.
        self.delivery_queue
            .take_conversation(&address.conversation_id);
        self.operation_ledger
            .forget_conversation(&address.conversation_id);
        self.board.attention_mut().replace_entries(attention);
        let mut owners = HashSet::new();
        for agent in agents {
            self.operation_ledger.forget_conversation(&agent.id);
            owners.insert(agent.owner_id.clone());
            self.install_reset_agent(agent)?;
        }
        self.replace_session_summaries(summary_rows);
        let session_result = self.restore_device_session_summaries();
        let thread_id = self.conversation_at(&address)?.id.clone();
        self.board
            .attention_mut()
            .advance_conversation(thread_id, 0);
        // Every alias and canonical generation belongs to one committed reset.
        // Stage the complete affected set before the first sparse publication.
        for owner in &owners {
            self.mark_observation_owner_changed(owner);
        }
        self.publish_read_owners(&owners);
        for owner in owners {
            self.note_entity_changed(&owner);
            #[cfg(test)]
            reset_observer::record(&self.read_view.load());
            self.publish_live_roster_for(&owner);
        }
        self.note_board_changed();
        cleanup_result?;
        session_result?;
        let agent = self
            .entity_agents(&address.entity_id)?
            .by_id(&address.agent_id)
            .expect("installed agent");
        let thread = self.conversation_at(&address)?;
        let root = self.entity_agent_root(&address.entity_id).ok();
        Ok(json!({
            "entity_id": address.entity_id, "agent_id": agent.id,
            "conversation_id": address.conversation_id,
            "previous_thread_id": expected, "thread_id": thread.id,
            "thread_generation_revision": thread.generation_revision,
            "agent": self.agent_digest(&address.entity_id, agent, root.as_deref(), DigestScope::Detail),
            "thread": thread.wire_value_page(None, 100),
        }))
    }

    fn rebase_reset_agents(
        &self,
        address: &ConversationAddress,
        agents: Vec<Agent>,
        selected_limit: bool,
    ) -> Result<Vec<Agent>, String> {
        agents
            .into_iter()
            .map(|desired| {
                let mut current = self
                    .entity_agents(&desired.owner_id)?
                    .by_id(&desired.id)
                    .ok_or("reset agent disappeared")?
                    .clone();
                reset_process_fields(&mut current);
                current.thread = desired.thread;
                if current.id == address.conversation_id && selected_limit {
                    current.max_context_tokens = desired.max_context_tokens;
                }
                if current.id == address.agent_id {
                    current.choose(desired.choice);
                } else {
                    current.choose(current.choice.clone());
                }
                Ok(current)
            })
            .collect()
    }

    fn reset_summary_owners(&self, agents: &[Agent]) -> HashSet<String> {
        agents
            .iter()
            .filter(|agent| {
                self.entity_agents(&agent.owner_id)
                    .is_ok_and(|roster| roster.is_primary(&agent.id))
            })
            .map(|agent| agent.owner_id.clone())
            .collect()
    }

    fn reset_summary_rows(
        &self,
        agents: &[Agent],
    ) -> Result<Vec<crate::store::SessionMessageTime>, String> {
        let Some(store) = self.store.as_ref() else {
            return Ok(Vec::new());
        };
        let mut rows = store
            .session_message_times()
            .map_err(|error| error.to_string())?;
        rows.retain(|(_, _, id, _, _)| !agents.iter().any(|agent| agent.id == *id));
        Ok(rows)
    }

    fn validate_reset_project(
        &self,
        address: &ConversationAddress,
        project_id: &str,
    ) -> Result<(), String> {
        for owner in [&address.entity_id, &address.conversation_entity_id] {
            if self.projects.project_id_of(owner) != Some(project_id) {
                return Err("conversation.reset: conversation does not belong to project".into());
            }
        }
        Ok(())
    }

    fn reset_agents(
        &self,
        address: &ConversationAddress,
        params: &Value,
        choice: ModelChoice,
    ) -> Result<Vec<Agent>, String> {
        let limit = params
            .get("max_context_tokens")
            .map(|value| {
                if value.is_null() {
                    Ok(None)
                } else {
                    crate::compaction::parse_tokens(value)
                        .map(Some)
                        .map_err(|why| format!("invalid max_context_tokens: {why}"))
                }
            })
            .transpose()?;
        let mut agents = Vec::new();
        for owner in self.runs.keys().chain(self.plans.keys()) {
            for old in self
                .entity_agents(owner)?
                .iter()
                .filter(|agent| agent.conversation_id() == address.conversation_id)
            {
                let mut agent = old.clone();
                reset_process_fields(&mut agent);
                agent.thread = Thread::for_agent(&agent.id);
                if agent.id == address.conversation_id {
                    agent.thread.id = format!("thread:{}:{}", agent.id, uuid::Uuid::new_v4());
                    agent.thread.generation_revision =
                        old.thread.generation_revision.saturating_add(1);
                    if let Some(limit) = limit {
                        agent.max_context_tokens = limit;
                    }
                }
                if agent.id == address.agent_id {
                    agent.choose(choice.clone());
                } else {
                    agent.choose(agent.choice.clone());
                }
                agents.push(agent);
            }
        }
        Ok(agents)
    }

    pub(in crate::app) fn refuse_reset_in_flight(
        &self,
        address: &ConversationAddress,
        agents: &[Agent],
    ) -> Result<(), String> {
        for agent in agents {
            self.reset_agent_sessions(address, agent)?;
        }
        Ok(())
    }

    /// A checkout link can move even under Device. Only the current checkout
    /// may have a live process, but every retained EOF registration still
    /// owns its own screen, artifacts and callback identity.
    fn reset_agent_sessions(
        &self,
        address: &ConversationAddress,
        agent: &Agent,
    ) -> Result<(TabKey, Vec<ResetSession>), String> {
        if self.projects.project_id_of(&agent.owner_id)
            != self.projects.project_id_of(&address.entity_id)
        {
            return Err("conversation.reset: conversation does not belong to project".into());
        }
        let key = TabKey::agent(&self.entity_agent_root(&agent.owner_id)?, &agent.id);
        if self.session_registry.agent_spawn_claim_is_held(&key) {
            return Err(DELIVERY_BUSY.into());
        }
        let mut sessions = Vec::new();
        let mut established = false;
        for tab in self.session_registry.agent_snapshots_for(&agent.id) {
            let instance = tab.instance.ok_or(DELIVERY_BUSY)?;
            if (tab.live && tab.key != key)
                || tab.role.agent() != Some((agent.owner_id.as_str(), agent.id.as_str()))
                || instance.entity_id != agent.owner_id
                || instance.agent_id != agent.id
                || instance.conversation_id != address.conversation_id
                || instance.checkout != tab.key.root.display().to_string()
            {
                return Err(DELIVERY_BUSY.into());
            }
            established |= tab.live;
            sessions.push(ResetSession {
                key: tab.key,
                session: tab.session,
                instance,
                retirement: None,
                captured_native_id: None,
            });
        }
        if self
            .delivery_queue
            .execution_keys_for(&agent.id)
            .any(|execution| execution != &key || !established)
        {
            return Err(DELIVERY_BUSY.into());
        }
        Ok((key, sessions))
    }

    fn assert_reset_scope(&self, conversation: &str, agents: &[Agent]) {
        if cfg!(any(debug_assertions, test)) && (self.self_handle.is_some() || scopes::is_entered())
        {
            scopes::assert_exclusive(&ScopeKey::Conversation(conversation.into()));
            for agent in agents {
                scopes::assert_exclusive(&ScopeKey::Agent(agent.id.clone()));
                self.assert_owner_record_scope(&agent.owner_id);
            }
        }
    }

    pub(in crate::app) fn reserve_reset_turns(
        &mut self,
        address: &ConversationAddress,
        agents: &[Agent],
    ) -> Result<HeldConversationTurns, String> {
        self.guard_conversation_reservation(address)?;
        self.assert_reset_scope(&address.conversation_id, agents);
        self.resetting_conversations
            .insert(address.conversation_id.clone());
        self.session_registry
            .set_mcp_resetting(&address.conversation_id, true);
        if let Err(error) = self.refuse_reset_in_flight(address, agents) {
            self.resetting_conversations
                .remove(&address.conversation_id);
            self.session_registry
                .set_mcp_resetting(&address.conversation_id, false);
            return Err(error);
        }
        Ok(self
            .delivery_queue
            .take_conversation(&address.conversation_id))
    }

    fn reset_delivery_completions(&self, native: &[ResetNativeAgent]) -> Vec<DeliveryCompletion> {
        native
            .iter()
            .filter_map(|input| self.delivery_queue.execution_completion(&input.key))
            .collect()
    }

    fn retire_reset_sessions(&mut self, native: Vec<ResetNativeAgent>) -> Vec<ResetNativeAgent> {
        native
            .into_iter()
            .map(|mut input| {
                for tab in &mut input.sessions {
                    tab.retirement = self.retire_tab(&tab.key, "conversation_reset");
                }
                self.retire_agent(&input.key.root, &input.agent.id);
                input
            })
            .collect()
    }

    fn reset_attention(&self, agents: &[Agent]) -> HashMap<String, crate::attention::Attention> {
        let mut entries: HashMap<_, _> = self
            .board
            .attention()
            .persistence()
            .into_entries()
            .into_iter()
            .collect();
        for agent in agents {
            if let Some(attention) = entries.get_mut(&agent.owner_id) {
                attention.agent_read_sequences.remove(&agent.id);
                attention.agent_dismissed_through.remove(&agent.id);
                if self
                    .entity_agents(&agent.owner_id)
                    .is_ok_and(|roster| roster.is_primary(&agent.id))
                {
                    attention.last_read_sequence = 0;
                    attention.dismissed_through = 0;
                }
            }
        }
        entries
    }

    fn reset_file_inputs(
        &self,
        address: &ConversationAddress,
        agents: &[Agent],
    ) -> Result<(Vec<PathBuf>, HashSet<String>), String> {
        let leaves = match self.store.as_ref() {
            Some(store) => store
                .reset_attachment_leaves(&address.conversation_id)
                .map_err(|error| error.to_string())?,
            None => HashSet::new(),
        };
        let mut homes = HashSet::new();
        for agent in agents {
            homes.extend(self.attachment_homes(&agent.owner_id)?.in_read_order());
        }
        Ok((homes.into_iter().collect(), leaves))
    }

    fn reset_native_inputs(
        &self,
        address: &ConversationAddress,
        agents: &[Agent],
    ) -> Result<Vec<ResetNativeAgent>, String> {
        let thread = self.conversation_at(address)?;
        let mut native = Vec::new();
        for agent in agents {
            let old = self
                .entity_agents(&agent.owner_id)?
                .by_id(&agent.id)
                .expect("resolved alias")
                .clone();
            let (key, mut sessions) = self.reset_agent_sessions(address, agent)?;
            let mut lineages: Vec<_> = thread
                .sessions
                .iter()
                .filter(|lineage| lineage.agent_id == agent.id)
                .cloned()
                .collect();
            for tab in &mut sessions {
                tab.refresh_native_id(&mut lineages)?;
            }
            lineages.retain(|lineage| !self.native_history_is_shared(address, lineage));
            native.push(ResetNativeAgent {
                agent: old,
                key,
                lineages,
                sessions,
            });
        }
        Ok(native)
    }

    pub(in crate::app) fn native_history_is_shared(
        &self,
        address: &ConversationAddress,
        native: &SessionLineage,
    ) -> bool {
        let Some(named) = native.resume_session_id.as_deref() else {
            return false;
        };
        let Some(provider) = crate::models::AgentProvider::from_wire(&native.provider) else {
            return true;
        };
        let namespace = crate::harness::harness_for(provider).native_history_namespace();
        self.runs.keys().chain(self.plans.keys()).any(|owner| {
            self.entity_agents(owner).is_ok_and(|roster| {
                roster
                    .iter()
                    .filter(|agent| agent.conversation_id() != address.conversation_id)
                    .any(|agent| self.agent_shares_native(owner, agent, native, named, namespace))
            })
        })
    }

    fn agent_shares_native(
        &self,
        owner: &str,
        agent: &Agent,
        native: &SessionLineage,
        named: &str,
        namespace: &str,
    ) -> bool {
        let current = crate::harness::harness_for(agent.choice.provider);
        if agent.resume_session_id.as_deref() == Some(named)
            && current.native_history_namespace() == namespace
        {
            return true;
        }
        // A peer may have an unpublished native ID at an earlier checkout.
        if self
            .session_registry
            .agent_snapshots_for(&agent.id)
            .any(|tab| tab.session.session_id().as_deref() == Some(named))
        {
            return true;
        }
        self.agent_conversation(owner, Some(&agent.id))
            .is_ok_and(|thread| {
                thread
                    .sessions
                    .iter()
                    .any(|session| native_lineages_share(native, session))
            })
    }

    fn install_reset_agent(&mut self, agent: Agent) -> Result<(), String> {
        self.assert_reset_scope(agent.conversation_id(), std::slice::from_ref(&agent));
        let root = self.entity_agent_root(&agent.owner_id)?;
        self.retire_agent(&root, &agent.id);
        self.compactions.forget(&agent.owner_id, &agent.id);
        self.usage_limits.forget_agent(&agent.owner_id, &agent.id);
        self.clear_task_completion_state(&agent.id);
        self.agent_failures.forget_agent(&agent.id);
        self.replace_reset_agent_record(agent);
        Ok(())
    }
}

fn reset_process_fields(agent: &mut Agent) {
    agent.watch_started_after = 0;
    agent.state = AgentLifecycle::Idle;
    agent.resume_session_id = None;
    agent.topic = None;
    agent.active_model = None;
    agent.active_effort = None;
    agent.working_since = None;
    agent.start_error = None;
    agent.last_context_tokens = None;
    agent.last_context_at = None;
    agent.session_cache_read_tokens = None;
}

fn reset_choice(params: &Value, old: &ModelChoice) -> Result<ModelChoice, String> {
    let parsed = model_choice_from(params, old.provider)?;
    let mut choice = old.clone();
    if parsed.provider != old.provider {
        choice = parsed.clone();
    }
    if params.get("model").is_some() {
        choice.model = parsed.model;
    }
    if params.get("effort").is_some() {
        choice.effort = parsed.effort;
    }
    choice.provider = parsed.provider;
    choice.validate()?;
    Ok(choice)
}

struct ResetNativeAgent {
    agent: Agent,
    key: TabKey,
    lineages: Vec<SessionLineage>,
    sessions: Vec<ResetSession>,
}

struct ResetSession {
    key: TabKey,
    session: Arc<dyn AgentSession>,
    instance: SessionInstance,
    retirement: Option<crate::reaper::Retirement>,
    captured_native_id: Option<String>,
}

impl ResetSession {
    fn refresh_native_id(&mut self, lineages: &mut [SessionLineage]) -> Result<(), String> {
        let named = self.session.session_id();
        if named.is_none() || named == self.captured_native_id {
            return Ok(());
        }
        let lineage = lineages
            .iter_mut()
            .find(|lineage| {
                lineage.id == self.instance.id
                    && lineage.entity_id == self.instance.entity_id
                    && lineage.agent_id == self.instance.agent_id
                    && lineage.conversation_id == self.instance.conversation_id
                    && lineage.checkout.as_deref() == Some(self.instance.checkout.as_str())
            })
            .ok_or("conversation.reset: native history has no exact session lineage")?;
        self.captured_native_id = named.clone();
        lineage.resume_session_id = named;
        Ok(())
    }
}

struct ResetConversationWork {
    home: PathBuf,
    state_root: PathBuf,
    native: Vec<ResetNativeAgent>,
    homes: Vec<PathBuf>,
    leaves: HashSet<String>,
    completions: Vec<DeliveryCompletion>,
    refusal: Option<String>,
}

impl ResetConversationWork {
    fn wait_for_retirement(&mut self) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(10);
        for tab in self.native.iter_mut().flat_map(|input| &mut input.sessions) {
            if tab.retirement.take().is_some_and(|retired| {
                !retired.wait(deadline.saturating_duration_since(Instant::now()))
            }) {
                return Err(
                    "conversation.reset: process is still stopping; try again shortly".into(),
                );
            }
        }
        for completion in &self.completions {
            if !completion.wait(deadline.saturating_duration_since(Instant::now())) {
                return Err(DELIVERY_BUSY.into());
            }
        }
        Ok(())
    }
}

struct ResetArtifacts {
    files: ResetFiles,
    native: Vec<HarnessConversationCleanup>,
    lineages: Vec<SessionLineage>,
}

impl ResetArtifacts {
    fn commit(self) -> Result<(), String> {
        let mut errors = Vec::new();
        if let Err(error) = self.files.commit() {
            errors.push(error);
        }
        for native in self.native {
            if let Err(error) = native.commit() {
                errors.push(error.to_string());
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }
}

impl WorktreeMutation for ResetConversationWork {
    type Output = ResetArtifacts;

    fn perform(mut self) -> Result<Performed<Self::Output>, String> {
        if let Some(refusal) = self.refusal.take() {
            return Err(refusal);
        }
        self.wait_for_retirement()?;
        let mut cleanups = Vec::new();
        let mut lineages = Vec::new();
        for mut input in self.native {
            for tab in &mut input.sessions {
                tab.refresh_native_id(&mut input.lineages)?;
            }
            let mut cleanup = HarnessConversationCleanup::prepare(
                &self.home,
                &self.state_root,
                &input.agent.id,
                input.agent.choice.provider,
                &input.lineages,
            )
            .map_err(|error| error.to_string())?;
            for tab in input.sessions {
                if !tab.session.conversation_artifacts().is_empty() {
                    cleanup
                        .stage_session(&self.state_root, tab.session.as_ref())
                        .map_err(|error| error.to_string())?;
                }
            }
            lineages.extend(input.lineages);
            cleanups.push(cleanup);
        }
        let files = ResetFiles::prepare(&self.homes, &self.leaves)?;
        Ok(Performed {
            change: WorktreeChange::nothing(),
            output: ResetArtifacts {
                files,
                native: cleanups,
                lineages,
            },
        })
    }
}

/// Every directory the reset stages in: the members' attachment homes and
/// the native histories their harnesses keep. An empty footprint is correct
/// when nothing outside the store would be touched; it blocks nothing.
fn reset_footprint(
    home: &std::path::Path,
    state_root: &std::path::Path,
    native: &[ResetNativeAgent],
    homes: &[PathBuf],
) -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = homes.to_vec();
    for input in native {
        let providers = std::iter::once(input.agent.choice.provider).chain(
            input
                .lineages
                .iter()
                .filter_map(|lineage| AgentProvider::from_wire(&lineage.provider)),
        );
        for provider in providers {
            paths.extend(harness_for(provider).conversation_artifact_roots(home, state_root));
        }
        // A session's own artifact is staged beside it.
        let artifacts = input
            .sessions
            .iter()
            .flat_map(|tab| tab.session.conversation_artifacts());
        paths.extend(artifacts.filter_map(|path| path.parent().map(PathBuf::from)));
    }
    paths.sort();
    paths.dedup();
    paths
}

fn native_lineages_share(one: &SessionLineage, other: &SessionLineage) -> bool {
    if one.resume_session_id != other.resume_session_id {
        return false;
    }
    let Some(one_provider) = crate::models::AgentProvider::from_wire(&one.provider) else {
        return true;
    };
    let Some(other_provider) = crate::models::AgentProvider::from_wire(&other.provider) else {
        return true;
    };
    let one_harness = crate::harness::harness_for(one_provider);
    let other_harness = crate::harness::harness_for(other_provider);
    if one_harness.native_history_namespace() != other_harness.native_history_namespace() {
        return false;
    }
    let (Some(one_cwd), Some(other_cwd)) = (one.stood_in(), other.stood_in()) else {
        return true;
    };
    // A removed checkout cannot prove that these references name different
    // provider artifacts. Preserve the exact native id while ownership is uncertain.
    if std::fs::canonicalize(one_cwd).is_err() || std::fs::canonicalize(other_cwd).is_err() {
        return true;
    }
    one_harness.native_history_cwd(std::path::Path::new(one_cwd))
        == other_harness.native_history_cwd(std::path::Path::new(other_cwd))
}

#[cfg(test)]
impl AppState {
    pub(in crate::app) fn observe_reset_publications(
        callback: impl FnMut(&super::super::read_view::ReadView) + 'static,
    ) -> impl Drop {
        reset_observer::install(Box::new(callback))
    }
}

#[cfg(test)]
mod reset_observer {
    use super::super::super::read_view::ReadView;
    use std::cell::RefCell;
    type Callback = Box<dyn FnMut(&ReadView)>;
    thread_local! { static OBSERVER: RefCell<Option<Callback>> = RefCell::new(None); }
    pub(super) struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            OBSERVER.with(|observer| *observer.borrow_mut() = None);
        }
    }
    pub(super) fn install(callback: Callback) -> Guard {
        OBSERVER.with(|observer| {
            assert!(observer.borrow().is_none());
            *observer.borrow_mut() = Some(callback);
        });
        Guard
    }
    pub(super) fn record(view: &ReadView) {
        OBSERVER.with(|observer| {
            if let Some(callback) = observer.borrow_mut().as_mut() {
                callback(view);
            }
        });
    }
}

#[cfg(test)]
mod scope_tests {
    use crate::app::scopes::{
        ScopeKey,
        ScopeLevel::{Agent, Conversation, Record},
    };
    use crate::app::transactions::direct::tests::with_grant;

    #[test]
    #[should_panic(expected = "missing exclusive owner scope for Run")]
    fn uncovered_reset_install() {
        with_grant(
            ScopeKey::Run("run".into()),
            &[Agent, Conversation],
            |state, agent| {
                state.install_reset_agent(agent).unwrap();
            },
        );
    }

    #[test]
    #[should_panic(expected = "missing exclusive owner scope for Agent")]
    fn uncovered_reset_authority() {
        with_grant(
            ScopeKey::Run("run".into()),
            &[Record, Conversation],
            |state, agent| {
                state.install_reset_agent(agent).unwrap();
            },
        );
    }

    #[test]
    #[should_panic(expected = "missing exclusive owner scope for Conversation")]
    fn uncovered_reset_fence() {
        with_grant(
            ScopeKey::Run("run".into()),
            &[Record, Agent],
            |state, agent| {
                let address = state
                    .resolve_conversation_address(&agent.owner_id, Some(&agent.id))
                    .unwrap();
                state.reserve_reset_turns(&address, &[agent]).unwrap();
            },
        );
    }
}
