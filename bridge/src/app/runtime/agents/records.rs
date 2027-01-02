use super::scoped::spawn::assert_agent;
use crate::alert::{AttentionLevel, LevelSetBy};
use crate::app::transactions::AgentWrite;
use crate::app::{
    activity_event_kind, open_session_id, open_session_lineage, record_session_loss_in_thread,
    AppState, PendingAgentTurn, TabKey, AGENT_START_DECLINED_SESSION_OVER,
};
use crate::delivery::SessionProbes;
use crate::harness::{AgentSession, AgentStatus};
use crate::models::{AgentProvider, ModelChoice};
use crate::store::now_rfc3339;
use crate::thread::{PendingSessionOpening, SessionInstance, SessionLoss};
use std::sync::Arc;
use tokio::sync::broadcast;

pub(in crate::app) enum PumpWake {
    Reported(Result<crate::harness::ActivityReport, broadcast::error::RecvError>),
    SurfacesMoved,
    SurfacesUnwatchable,
}

/// What a session says about itself: the conversation it is having, and the
/// model it is running.
///
/// Read from the session, never through the registry. For a terminal the name
/// comes from a locator listing the harness's transcript tree — a filesystem
/// walk that grows with every conversation the human has ever had — so the
/// caller holds an `Arc` and asks with the app mutex released.
pub(in crate::app) struct SelfReport {
    pub(in crate::app) named: Option<String>,
    pub(in crate::app) model: Option<String>,
    pub(in crate::app) effort: Option<String>,
}

pub(in crate::app) struct SessionOpening<'a> {
    pub(in crate::app) choice: &'a ModelChoice,
    pub(in crate::app) phase: &'a str,
    pub(in crate::app) verified_id: Option<&'a str>,
}

impl SelfReport {
    pub(in crate::app) fn read(session: &Arc<dyn AgentSession>) -> SelfReport {
        let (model, effort) = session.active_choice();
        SelfReport {
            named: session.session_id(),
            model,
            effort,
        }
    }
}

/// What a call's row says when its answer never came, named by the boundary
/// that closed it. Pending is a claim too — "this is still running" — so a call
/// nothing will ever answer says which thing ended instead.
pub(in crate::app) const NO_ANSWER_TURN_ENDED: &str = "no answer — turn ended";

pub(in crate::app) const NO_ANSWER_SESSION_ENDED: &str = "no answer — session ended";

pub(in crate::app) fn record_activity(
    state: &mut AppState,
    key: &TabKey,
    owner: &str,
    agent_id: &str,
    report: &crate::harness::ActivityReport,
) -> bool {
    record_activity_in(&mut AgentWrite::inline(state), key, owner, agent_id, report)
}

pub(in crate::app) fn record_activity_in(
    state: &mut AgentWrite<'_>,
    key: &TabKey,
    owner: &str,
    agent_id: &str,
    report: &crate::harness::ActivityReport,
) -> bool {
    use crate::harness::AgentActivity;
    let parent_sequence = parent_row_sequence(state, key, report.parent_call_id.as_deref());
    // Only the canonical owner commit carries this owner's runtime projection.
    // Shared conversations and unsuccessful saves still need the pump's fallback.
    let publishes_owner = state
        .resolve_conversation_address(owner, Some(agent_id))
        .is_ok_and(|address| address.conversation_entity_id == owner);
    let saved = match &report.activity {
        AgentActivity::TurnFailed {
            summary,
            operation_id,
            episode_id,
        } if report.parent_call_id.is_none() => {
            if let Some(episode_id) = episode_id {
                if let Err(error) =
                    state.record_provider_recovery_failure(owner, agent_id, episode_id)
                {
                    eprintln!("persist provider failure {episode_id}: {error}");
                }
            } else {
                state.record_agent_turn_failure(owner, agent_id, operation_id.as_deref(), summary);
            }
            // Failure handling can mutate more than the canonical conversation.
            false
        }
        AgentActivity::TurnFailed { summary, .. } => state
            .record_activity_row(
                owner,
                agent_id,
                crate::thread::ThreadEventKind::TaskUpdate,
                summary.clone(),
                parent_sequence,
            )
            .is_some(),
        AgentActivity::Compaction { completed: true } => {
            assert_agent(agent_id);
            state.clear_managed_compaction_failure(owner, agent_id);
            let execution = state
                .session_registry
                .execution_instance(owner, agent_id)
                .map(|instance| instance.id.clone());
            let landed = state
                .edit_agent_conversation(owner, agent_id, |thread, _artifact| {
                    let session_id = execution.or_else(|| open_session_id(thread, agent_id));
                    Ok(thread.resolve_compaction(session_id.as_deref()))
                })
                .unwrap_or(false);
            landed
                || state
                    .record_agent_activity(owner, agent_id, &report.activity, parent_sequence)
                    .is_some()
        }
        AgentActivity::ToolUse { call_id, .. } => {
            let minted =
                state.record_agent_activity(owner, agent_id, &report.activity, parent_sequence);
            if let Some(sequence) = minted {
                assert_agent(agent_id);
                state
                    .session_registry
                    .insert_call_sequence(key, call_id.clone(), sequence);
            }
            minted.is_some()
        }
        AgentActivity::ToolResult {
            call_id,
            outcome,
            summary,
        } => {
            let answer = match outcome {
                crate::harness::ToolOutcome::Unanswered => NO_ANSWER_TURN_ENDED,
                _ => summary.as_str(),
            };
            assert_agent(agent_id);
            let landed = mark_call_answered(state, key, call_id).is_some_and(|sequence| {
                state.resolve_agent_tool_call(
                    owner,
                    agent_id,
                    sequence,
                    tool_call_outcome(*outcome),
                    answer,
                )
            });
            // An empty answer mints nothing, exactly as it never did: a row
            // saying only that some tool answered says nothing at all.
            landed
                || (!answer.is_empty()
                    && state
                        .record_activity_row(
                            owner,
                            agent_id,
                            crate::thread::ThreadEventKind::ToolResult,
                            answer.to_string(),
                            parent_sequence,
                        )
                        .is_some())
        }
        _ => state
            .record_agent_activity(owner, agent_id, &report.activity, parent_sequence)
            .is_some(),
    };
    publishes_owner && saved
}

pub(in crate::app) fn parent_row_sequence(
    state: &AppState,
    key: &TabKey,
    parent_call_id: Option<&str>,
) -> Option<u64> {
    let call_id = parent_call_id?;
    state.session_registry.parent_call_sequence(key, call_id)
}

pub(in crate::app) fn mark_call_answered(
    state: &mut AppState,
    key: &TabKey,
    call_id: &str,
) -> Option<u64> {
    state.session_registry.mark_call_answered(key, call_id)
}

/// The conversation's word for what the harness saw.
pub(in crate::app) fn tool_call_outcome(
    outcome: crate::harness::ToolOutcome,
) -> crate::thread::ToolCallOutcome {
    use crate::harness::ToolOutcome;
    use crate::thread::ToolCallOutcome;
    match outcome {
        ToolOutcome::Ok => ToolCallOutcome::Ok,
        ToolOutcome::Error => ToolCallOutcome::Error,
        ToolOutcome::Unanswered => ToolCallOutcome::Unanswered,
    }
}

impl AgentWrite<'_> {
    /// A cold delivery started a new harness for `turn.owner`: open the
    /// conversation's session lineage for it, exactly as the phase spawner used
    /// to. A warm delivery never calls this — the session it continues is
    /// already open, and a second `start_session` would read back as an agent
    /// restart that never happened.
    ///
    /// `cwd` is where the process stands, which a provider files its
    /// conversation by: the checkout, for every agent but a project agent.
    pub(in crate::app) fn record_agent_session_start_in(
        &mut self,
        owner: &str,
        agent_id: &str,
        checkout: &std::path::Path,
        cwd: &std::path::Path,
        opening: SessionOpening<'_>,
    ) -> Result<Option<SessionInstance>, String> {
        // A router owns no conversation — it decides which one the capture
        // becomes. What its session start records is that there is now a
        // process to have lost, which is what makes a dead one detectable.
        if let Some(session) = self.router_sessions.get_mut(owner) {
            session.mark_started();
            self.note_board_changed();
            return Ok(None);
        }
        let checkout = checkout.display().to_string();
        let cwd = cwd.display().to_string();
        // Only the successful roster save may give the pumps a new identity.
        let start = |thread: &mut crate::thread::Thread| {
            let instance = open_session_lineage(
                thread,
                owner,
                agent_id,
                &checkout,
                &cwd,
                opening.choice,
                opening.phase,
            );
            if let Some(id) = opening.verified_id {
                thread.name_session_instance(&instance, id);
            }
            thread.pending_session_openings.remove(agent_id);
            instance
        };
        let opened = match opening.verified_id {
            Some(id) => self.save_verified_session_opening(
                agent_id,
                PendingSessionOpening {
                    id: id.into(),
                    owner: owner.into(),
                    checkout: checkout.clone(),
                    cwd: cwd.clone(),
                    provider: crate::harness::harness_for(opening.choice.provider)
                        .lineage_name()
                        .into(),
                },
                start,
            )?,
            None => self.edit_agent_conversation(owner, agent_id, |thread, _| Ok(start(thread)))?,
        };
        assert_agent(agent_id);
        self.session_registry.forget_stall_nudge(owner, agent_id);
        self.note_owner_board_changed(owner);
        Ok(Some(opened))
    }

    fn save_verified_session_opening(
        &mut self,
        agent_id: &str,
        opening: PendingSessionOpening,
        start: impl FnOnce(&mut crate::thread::Thread) -> SessionInstance,
    ) -> Result<SessionInstance, String> {
        let owner = opening.owner.as_str();
        let address = self.resolve_conversation_address(owner, Some(agent_id))?;
        self.guard_conversation_reservation(&address)?;
        if address.conversation_entity_id == owner {
            return self.edit_roster(owner, agent_id, |agents| {
                let instance =
                    start(&mut agents.resolve_mut(Some(&address.conversation_id))?.thread);
                let agent = agents.resolve_mut(Some(agent_id))?;
                agent.resume_session_id = Some(opening.id);
                Ok(instance)
            });
        }
        // An alias needs its own roster write. Checkpoint the verified native
        // ID without publishing any process or run event until both owners save.
        self.edit_agent_conversation(owner, agent_id, |thread, _| {
            thread
                .pending_session_openings
                .insert(agent_id.into(), opening.clone());
            Ok(())
        })?;
        #[cfg(test)]
        before_verified_alias_record::run(self);
        self.edit_agent_record_checked(owner, agent_id, |agent| {
            agent.resume_session_id = Some(opening.id);
        })?;
        self.edit_agent_conversation(owner, agent_id, |thread, _| Ok(start(thread)))
    }
}

impl AppState {
    #[cfg(test)]
    pub(in crate::app) fn record_agent_session_start_in(
        &mut self,
        owner: &str,
        agent_id: &str,
        checkout: &std::path::Path,
        cwd: &std::path::Path,
        model_choice: &ModelChoice,
        phase: &str,
    ) -> Option<SessionInstance> {
        // Some tab fixtures intentionally model an unmanaged checkout with
        // no roster. Those tabs have no session lineage.
        AgentWrite::inline(self)
            .record_agent_session_start_in(
                owner,
                agent_id,
                checkout,
                cwd,
                SessionOpening {
                    choice: model_choice,
                    phase,
                    verified_id: None,
                },
            )
            .ok()
            .flatten()
    }

    /// A session started in its own checkout.
    #[cfg(test)]
    pub(in crate::app) fn record_agent_session_start(
        &mut self,
        owner: &str,
        agent_id: &str,
        checkout: &std::path::Path,
        model_choice: &ModelChoice,
        phase: &str,
    ) -> Option<SessionInstance> {
        self.record_agent_session_start_in(owner, agent_id, checkout, checkout, model_choice, phase)
    }

    /// The agent process an id owns has ended: close the conversation's session
    /// lineage for it, and close the turn it died holding. The mirror of
    /// [`AgentWrite::record_agent_session_start_in`], and it
    /// is the PUMP that calls it — the only place that learns a harness died on
    /// its own. An owner that no longer exists (its record was deleted with the
    /// tab) has no lineage left to close, which is why this is quiet.
    /// Returns whether a successful canonical save carries this owner's runtime
    /// projection, including publication deferred behind an outer mutation.
    /// Callers that removed runtime state can otherwise schedule its projection.
    pub(in crate::app) fn record_agent_session_lost(
        &mut self,
        instance: &SessionInstance,
        loss: SessionLoss,
    ) -> bool {
        self.settle_ended_session(&instance.entity_id, &instance.agent_id, instance, loss)
    }

    /// The process died on its own.
    #[cfg(test)]
    pub(in crate::app) fn record_agent_session_end(
        &mut self,
        owner: &str,
        agent_id: &str,
        instance: &SessionInstance,
    ) -> bool {
        self.settle_ended_session(owner, agent_id, instance, SessionLoss::Died)
    }

    /// [`Self::record_agent_session_lost`] for a session Build itself is
    /// closing, which is not the agent crashing.
    pub(in crate::app) fn record_agent_session_closed(
        &mut self,
        instance: &SessionInstance,
    ) -> bool {
        self.record_agent_session_lost(instance, SessionLoss::Closed)
    }

    fn settle_ended_session(
        &mut self,
        owner: &str,
        agent_id: &str,
        instance: &SessionInstance,
        loss: SessionLoss,
    ) -> bool {
        let now = now_rfc3339();
        let owns_execution = self.session_registry.owns_execution(instance);
        let has_execution = self.session_registry.has_execution(agent_id);
        let mut ended_current = false;
        let publishes_owner = self
            .resolve_conversation_address(owner, Some(agent_id))
            .is_ok_and(|address| address.conversation_entity_id == owner);
        let saved = self.edit_agent_conversation(owner, agent_id, |thread, _artifact| {
            let was_current = owns_execution
                || (!has_execution
                    && thread.open_session_instance(agent_id).as_ref() == Some(instance));
            ended_current = thread.finish_session_instance(instance, &now) && was_current;
            Ok(())
        });
        if let Err(error) = &saved {
            eprintln!("settle_ended_session {owner}: {error}");
        }
        let published_owner = publishes_owner && saved.is_ok();
        self.session_registry.release_execution(instance);
        self.compactions.end_session(instance);
        if !ended_current {
            return published_owner;
        }
        self.close_turn_of_dead_agent(owner, agent_id, loss);
        self.record_agent_working_since(owner, agent_id, None);
        self.session_registry.forget_stall_nudge(owner, agent_id);
        // A compaction asked for this session goes with it: one still
        // waiting for its turn would otherwise hold the agent's queued turns.
        self.compactions.withdraw(owner, agent_id);
        if !self.entity_agents_working(owner)
            && self
                .board
                .attention_mut()
                .observe_working(owner, false, &now)
        {
            self.persist_attention();
        }
        // Agent liveness is feed state, and it is the one kind that moves with
        // no verb behind it: the pump learned a harness died. Noted here rather
        // than left to the mutation tails above, which do nothing at all for an
        // owner whose record is already gone.
        self.note_board_changed();
        published_owner
    }

    /// `agent_id`'s process is gone. If it died mid-turn, say so on the
    /// conversation that agent speaks in — which closes the turn, and with it
    /// the row's and the bubble's claim that work is in flight.
    ///
    /// The conversation is chosen exactly the way
    /// [`agent_conversation`](Self::agent_conversation) reads it: through the
    /// addressed agent's stable binding. A turn that is already closed —
    /// the agent replied, reported `done`, or was told the branch was abandoned
    /// — is left alone: this marker exists only for a turn nobody else will
    /// ever close.
    pub(in crate::app) fn close_turn_of_dead_agent(
        &mut self,
        owner: &str,
        agent_id: &str,
        loss: SessionLoss,
    ) {
        let died_mid_turn = self
            .entity_agents(owner)
            .ok()
            .and_then(|agents| agents.by_id(agent_id))
            .is_some_and(|agent| agent.working_since.is_some());
        if !died_mid_turn {
            return;
        }
        let now = now_rfc3339();
        if let Err(error) = self.edit_agent_conversation(owner, agent_id, |thread, _artifact| {
            record_session_loss_in_thread(thread, loss, &now);
            Ok(())
        }) {
            eprintln!("close_turn_of_dead_agent {owner}: {error}");
        }
    }
}

impl AgentWrite<'_> {
    /// Apply `edit` to `agent_id`'s own RECORD — what the agent IS, not what it
    /// said — and persist the entity that owns it.
    ///
    /// Separate from [`edit_agent_conversation`](Self::edit_agent_conversation), which edits
    /// the conversation an agent SPEAKS in: for a planned implementation's
    /// first agent that is the Task's thread, which is not the agent.
    ///
    /// Quiet about an owner or agent it cannot find: a record deleted with its
    /// tab has no roster left to write onto.
    pub(in crate::app) fn edit_agent_record(
        &mut self,
        context: &str,
        owner: &str,
        agent_id: &str,
        edit: impl FnOnce(&mut crate::agent::Agent),
    ) {
        if let Err(error) = self.edit_agent_record_checked(owner, agent_id, edit) {
            eprintln!("{context} {owner}: {error}");
        }
    }

    /// User mutations must propagate the durable result before acknowledging
    /// an edited record or staging any event for it.
    fn edit_agent_record_checked(
        &mut self,
        owner: &str,
        agent_id: &str,
        edit: impl FnOnce(&mut crate::agent::Agent),
    ) -> Result<(), String> {
        if !self.plans.contains_key(owner) && !self.runs.contains_key(owner) {
            return Ok(());
        }
        self.edit_roster(owner, agent_id, |roster| {
            if let Some(agent) = roster.by_id_mut(agent_id) {
                edit(agent);
            }
            Ok(())
        })
    }
}

impl AppState {
    /// Clearing a durable failure uses the full conversation recovery path.
    /// Pumps and delivery check the loaded marker before choosing admission.
    pub(in crate::app) fn has_managed_compaction_failure(
        &self,
        owner: &str,
        agent_id: &str,
    ) -> bool {
        self.agent_conversation(owner, Some(agent_id))
            .is_ok_and(|thread| thread.managed_compaction_failure_reported)
    }

    /// The transcript-tree reads a spawn makes, taken together so the
    /// disk work can be handed over in one piece.
    pub(in crate::app) fn session_probes(&self) -> SessionProbes {
        SessionProbes {
            resume_id: Arc::clone(&self.resume_id_probe),
            locator: Arc::clone(&self.session_locator_factory),
        }
    }

    /// The name the agent's record says its conversation has — `None` for one
    /// no session of its has ever announced.
    pub(in crate::app) fn recorded_resume_id(&self, owner: &str, agent_id: &str) -> Option<String> {
        self.entity_agents(owner)
            .ok()?
            .by_id(agent_id)?
            .resume_session_id
            .clone()
    }

    /// An exact provider id is resumable only when persisted lineage binds it
    /// to this agent, provider, and checkout, and to the directory the process
    /// about to start will stand in: a provider files a conversation by where
    /// it was had, so one had elsewhere — a project agent's, from before it
    /// moved into its project's base — is not picked up from here, however
    /// the provider would choose between two directories' copies of it.
    /// Legacy/partial records start fresh and catch up from canonical history
    /// instead of guessing.
    pub(in crate::app) fn resumable_session_id(
        &self,
        owner: &str,
        agent_id: &str,
        root: &std::path::Path,
        provider: AgentProvider,
    ) -> Option<String> {
        self.resumable_session_id_in(owner, agent_id, root, provider, || {
            self.agent_process_cwd(owner, root)
        })
    }

    /// A queued coding turn already has its canonical working directory.
    /// A physical spawn still checks where the child will actually stand.
    pub(in crate::app) fn resumable_session_id_in(
        &self,
        owner: &str,
        agent_id: &str,
        root: &std::path::Path,
        provider: AgentProvider,
        cwd: impl FnOnce() -> std::path::PathBuf,
    ) -> Option<String> {
        let lineage_provider = crate::harness::harness_for(provider).lineage_name();
        let thread = self.agent_conversation(owner, Some(agent_id)).ok()?;
        if let Some(opening) = thread
            .pending_session_openings
            .get(agent_id)
            .filter(|opening| opening.owner == owner && opening.provider == lineage_provider)
        {
            return (root.to_str() == Some(opening.checkout.as_str())
                && cwd().to_str() == Some(opening.cwd.as_str()))
            .then(|| opening.id.clone());
        }
        let named = self.recorded_resume_id(owner, agent_id)?;
        let checkout = root.display().to_string();
        let cwd = cwd().display().to_string();
        thread
            .sessions
            .iter()
            .rev()
            .any(|session| {
                session.agent_id == agent_id
                    && session.checkout.as_deref() == Some(checkout.as_str())
                    && session.stood_in() == Some(cwd.as_str())
                    && session.provider == lineage_provider
                    && session.resume_session_id.as_deref() == Some(named.as_str())
            })
            .then_some(named)
    }

    /// Whether a queued turn still names the same executable agent and
    /// canonical conversation it named when accepted.
    ///
    /// This is deliberately stricter than owner liveness. A drained batch can
    /// outlive `agent.remove`, and a Task implementation can share history
    /// with its Task while retaining a distinct process identity. Neither may
    /// be reconstructed from roster position after the turn left the queue.
    pub(in crate::app) fn queued_agent_target_exists(&self, turn: &PendingAgentTurn) -> bool {
        self.agent_target_exists(
            &turn.owner,
            &turn.agent_id,
            &turn.conversation_id,
            &turn.root,
        )
    }

    pub(in crate::app) fn agent_target_exists(
        &self,
        owner: &str,
        agent_id: &str,
        conversation_id: &str,
        root: &std::path::Path,
    ) -> bool {
        if crate::router::is_router_agent(agent_id) {
            return self.router_sessions.get(owner).is_some_and(|session| {
                session.agent_id() == agent_id
                    && conversation_id == agent_id
                    && Self::canonical_root(session.scratch_dir()) == root
            });
        }
        self.agent_binding_exists(owner, agent_id, conversation_id)
            && self
                .entity_agent_root(owner)
                .is_ok_and(|actual| Self::canonical_root(&actual) == root)
    }

    pub(in crate::app) fn agent_binding_exists(
        &self,
        owner: &str,
        agent_id: &str,
        conversation_id: &str,
    ) -> bool {
        let Ok(address) = self.resolve_conversation_address(owner, Some(agent_id)) else {
            return false;
        };
        address.conversation_id == conversation_id
            && self.guard_conversation_reservation(&address).is_ok()
    }

    /// Whether the exact process behind `instance` was launched with `choice`.
    pub(in crate::app) fn session_instance_uses_choice(
        &self,
        instance: &SessionInstance,
        choice: &ModelChoice,
    ) -> bool {
        self.agent_conversation(&instance.entity_id, Some(&instance.agent_id))
            .ok()
            .and_then(|thread| {
                thread
                    .sessions
                    .iter()
                    .find(|session| session.id == instance.id)
            })
            .is_some_and(|session| {
                session.conversation_id == instance.conversation_id
                    && session.checkout.as_deref().unwrap_or_default() == instance.checkout
                    && session.provider
                        == crate::harness::harness_for(choice.provider).lineage_name()
                    && session.model == choice.model
                    && session.effort == choice.effort
            })
    }
}

impl AgentWrite<'_> {
    /// Write down the name the agent's live session gave its conversation, so
    /// the next spawn resumes it BY NAME instead of guessing the newest
    /// transcript in the checkout.
    ///
    /// `None` clears it, which is what a session that ended having never
    /// announced one asks for: that is the shape of a spawn whose `--resume`
    /// id no longer resolved, and clearing costs one restart where keeping it
    /// would cost every restart.
    pub(in crate::app) fn record_agent_resume_id(
        &mut self,
        owner: &str,
        agent_id: &str,
        named: Option<String>,
    ) {
        self.edit_agent_record("record_agent_resume_id", owner, agent_id, |agent| {
            agent.resume_session_id = named;
        });
    }
}

impl AppState {
    pub(in crate::app) fn recorded_active_model(
        &self,
        owner: &str,
        agent_id: &str,
    ) -> Option<String> {
        self.entity_agents(owner)
            .ok()?
            .by_id(agent_id)?
            .active_model
            .clone()
    }

    pub(in crate::app) fn recorded_active_effort(
        &self,
        owner: &str,
        agent_id: &str,
    ) -> Option<String> {
        self.entity_agents(owner)
            .ok()?
            .by_id(agent_id)?
            .active_effort
            .clone()
    }

    /// A turn is on its way to this agent, so why the LAST one never arrived is
    /// history: the row the client is about to wear a "starting" state on must
    /// not be answered by the failure before it.
    ///
    /// Written only when there is one to forget, so an ordinary delivery costs
    /// no store write.
    pub(in crate::app) fn forget_agent_start_error(&mut self, owner: &str, agent_id: &str) {
        let recorded = self
            .entity_agents(owner)
            .ok()
            .and_then(|roster| roster.by_id(agent_id))
            .and_then(|agent| agent.start_error.as_ref());
        if recorded.is_none() {
            return;
        }
        self.edit_agent_record("forget_agent_start_error", owner, agent_id, |agent| {
            agent.start_error = None;
        });
    }
}

impl AgentWrite<'_> {
    /// Build ended the agent's session before it ran a turn (task #72: a child
    /// that opened another model than the agent asks for). The reason is the
    /// agent's `start_error`, so the row says why it never started instead of
    /// sitting idle with nothing on it.
    pub(in crate::app) fn record_agent_start_refused(
        &mut self,
        owner: &str,
        agent_id: &str,
        reason: &str,
    ) {
        eprintln!("agent start_refused: agent={agent_id} owner={owner} {reason}");
        self.edit_agent_record("record_agent_start_refused", owner, agent_id, |agent| {
            agent.start_error = Some(reason.to_string());
        });
    }

    pub(in crate::app) fn record_agent_start_paused(
        &mut self,
        owner: &str,
        agent_id: &str,
        reason: &str,
    ) {
        self.edit_agent_record("record_agent_start_paused", owner, agent_id, |agent| {
            agent.start_error = Some(match agent.start_error.take() {
                Some(previous) => format!("{previous} {reason}"),
                None => reason.to_string(),
            });
        });
    }

    /// What the agent says its conversation is about, written onto its record
    /// and answered back so the tool result confirms what the header now wears.
    pub(in crate::app) fn set_agent_topic(
        &mut self,
        owner: &str,
        agent_id: &str,
        topic: &str,
    ) -> Result<serde_json::Value, String> {
        let mut found = false;
        self.edit_agent_record_checked(owner, agent_id, |agent| {
            found = true;
            agent.topic = Some(topic.to_string());
        })?;
        if !found {
            return Err(format!("agent {agent_id} is not on {owner}"));
        }
        Ok(serde_json::json!({ "topic": topic }))
    }

    /// What to call this agent, written onto its record once it is nobody
    /// else's name.
    ///
    /// Unique among the agents of this conversation, case- and
    /// spacing-insensitively: the name exists to tell two agents apart in a
    /// rail, and two agents wearing one name would be worse than the ordinals
    /// it replaces. An agent renaming itself to what it is already called is
    /// not a clash — it is a no-op somebody asked for twice.
    ///
    /// The refusal is a sentence, because the agent reads it and repeats it to
    /// the user.
    pub(in crate::app) fn set_agent_name(
        &mut self,
        owner: &str,
        agent_id: &str,
        name: &str,
    ) -> Result<serde_json::Value, String> {
        let agents = self.entity_agents(owner)?;
        if agents.resolve(Some(agent_id))?.has_user_name() {
            return Err("The user chose your name. Only the user can change or clear it.".into());
        }
        self.check_agent_name(agents, Some(agent_id), name)?;
        self.edit_agent_record_checked(owner, agent_id, |agent| {
            agent.set_automatic_name(Some(name.to_string()));
        })?;
        Ok(serde_json::json!({ "name": name }))
    }

    /// Reserve the one request to name an unnamed coding agent as its turn is
    /// being sent. The project's pinned agent is exempt; its workers are
    /// named like any other agent.
    pub(in crate::app) fn claim_agent_name_request(&mut self, owner: &str, agent_id: &str) -> bool {
        if self.is_project_coordinator(owner, agent_id) {
            return false;
        }
        let needs_name = self
            .entity_agents(owner)
            .ok()
            .and_then(|agents| agents.by_id(agent_id))
            .is_some_and(|agent| agent.name.is_none() && !agent.name_asked);
        if needs_name {
            self.edit_agent_record("ask_agent_to_name_itself", owner, agent_id, |agent| {
                agent.name_asked = true;
            });
        }
        needs_name
    }

    /// A rejected provider write was never an ask. Keep the next turn able to
    /// carry it, unless the agent named itself while that write was in flight.
    pub(in crate::app) fn release_agent_name_request(&mut self, owner: &str, agent_id: &str) {
        self.edit_agent_record("retry_agent_name_request", owner, agent_id, |agent| {
            if agent.name.is_none() {
                agent.name_asked = false;
            }
        });
    }
}

impl AppState {
    pub(super) fn check_agent_name(
        &self,
        agents: &crate::agent::AgentRoster,
        except: Option<&str>,
        name: &str,
    ) -> Result<(), String> {
        let taken = agents.iter().any(|agent| {
            Some(agent.id.as_str()) != except
                && self
                    .displayed_agent_name(agent)
                    .is_some_and(|theirs| crate::agent::same_agent_name(&theirs, name))
        });
        if taken {
            return Err(format!(
                "Another agent on this conversation is already called \"{name}\". Pick a different name."
            ));
        }
        Ok(())
    }

    /// The durable agent outlives its current thread. A reset in progress
    /// still owns the roster until it has installed the new generation.
    pub(crate) fn rename_agent(
        &mut self,
        owner: &str,
        agent_id: &str,
        name: Option<String>,
    ) -> Result<Option<String>, crate::api::ApiError> {
        use crate::api::ApiError;
        let address = self
            .resolve_conversation_address(owner, Some(agent_id))
            .map_err(ApiError::classify)?;
        self.guard_conversation_reservation(&address)
            .map_err(ApiError::classify)?;
        let agents = self.entity_agents(owner).map_err(ApiError::classify)?;
        let available = |name: &str| self.check_agent_name(agents, Some(agent_id), name);
        if let Some(name) = name {
            available(&name).map_err(|message| ApiError::conflict(message, None))?;
            self.edit_agent_record_checked(owner, agent_id, |agent| agent.set_user_name(name))
                .map_err(ApiError::classify)?;
        } else {
            let agent = agents.resolve(Some(agent_id)).map_err(ApiError::classify)?;
            if !agent.has_user_name() {
                return Ok(self.displayed_agent_name(agent));
            }
            // A sibling may own the old automatic name now. In that case
            // return to the ordinary unnamed state and allow a new prompt.
            let restored = agent
                .automatic_name()
                .filter(|old| available(old).is_ok())
                .map(str::to_string);
            if let Some(default) = self
                .coordinator_default(owner, agent_id)
                .filter(|_| restored.is_none())
            {
                available(&default).map_err(|message| ApiError::conflict(message, None))?;
            }
            self.edit_agent_record_checked(owner, agent_id, |agent| {
                agent.set_automatic_name(restored);
            })
            .map_err(ApiError::classify)?;
        }
        Ok(self.agent_name(owner, agent_id))
    }

    /// `conversation.watch` / `conversation.unwatch` — whether this
    /// conversation is in the user's inbox.
    ///
    /// Unwatching is what Mute means on its row: the row goes and nothing else
    /// changes, so the agent keeps working and the user keeps not hearing
    /// about it.
    pub(crate) fn set_conversation_watched(
        &mut self,
        owner: &str,
        agent_id: &str,
        watching: bool,
    ) -> Result<serde_json::Value, String> {
        self.set_conversation_level(owner, agent_id, AttentionLevel::from_watch(watching))?;
        Ok(serde_json::json!({ "agent_id": agent_id, "watched": watching }))
    }

    /// The user's choice of how much of this conversation reaches them.
    pub(crate) fn set_conversation_level(
        &mut self,
        owner: &str,
        agent_id: &str,
        level: AttentionLevel,
    ) -> Result<(), String> {
        let address = self.resolve_conversation_address(owner, Some(agent_id))?;
        self.guard_conversation_reservation(&address)?;
        let baseline = self.conversation_at(&address)?.last_sequence();
        let mut found = false;
        self.edit_agent_record_checked(owner, agent_id, |agent| {
            found = true;
            agent.set_level(level, LevelSetBy::User, baseline);
        })?;
        if !found {
            return Err(format!("agent {agent_id} is not on {owner}"));
        }
        Ok(())
    }

    /// Pin this roster entry, including when its thread belongs to another owner.
    pub(crate) fn set_conversation_inbox_pin(
        &mut self,
        owner: &str,
        agent_id: &str,
        pinned: bool,
    ) -> Result<serde_json::Value, String> {
        let agent = self.entity_agents(owner)?.resolve(Some(agent_id))?;
        let mut at = agent.inbox_pinned_at.clone();
        if at.is_some() != pinned {
            at = pinned.then(crate::store::inbox_pin_time);
            self.edit_agent_record_checked(owner, agent_id, |agent| {
                agent.inbox_pinned_at.clone_from(&at);
            })?;
        }
        let mut answer = serde_json::json!({ "agent_id": agent_id });
        if let Some(at) = at {
            answer["inbox_pinned_at"] = serde_json::Value::String(at);
        }
        Ok(answer)
    }

    /// `conversation.snooze` / `conversation.unsnooze`. It sits on the record
    /// [`set_conversation_watched`](Self::set_conversation_watched) writes, so
    /// the row a person snoozes is the row that goes quiet.
    pub(crate) fn set_conversation_snooze(
        &mut self,
        owner: &str,
        agent_id: &str,
        snooze: Option<crate::snooze::Snooze>,
    ) -> Result<serde_json::Value, String> {
        let address = self.resolve_conversation_address(owner, Some(agent_id))?;
        self.guard_conversation_reservation(&address)?;
        let mut found = false;
        self.edit_agent_record_checked(owner, agent_id, |agent| {
            found = true;
            agent.snooze.clone_from(&snooze);
        })?;
        if !found {
            return Err(format!("agent {agent_id} is not on {owner}"));
        }
        let mut answer = serde_json::json!({ "agent_id": agent_id });
        if let Some(snooze) = &snooze {
            answer["snooze"] = serde_json::json!(snooze);
        }
        self.device_signals.snoozes().record(agent_id, snooze);
        Ok(answer)
    }

    /// The snooze a client asked for, checked against this bridge's clock.
    pub(crate) fn requested_snooze(
        &self,
        until: Option<&str>,
    ) -> Result<crate::snooze::Snooze, crate::api::ApiError> {
        crate::snooze::Snooze::requested(until, self.device_signals.snoozes().now())
            .map_err(crate::api::ApiError::invalid_params)
    }

    /// `conversation.complete` — the user's word that this chat is finished.
    pub(crate) fn complete_conversation(
        &mut self,
        owner: &str,
        agent_id: &str,
    ) -> Result<serde_json::Value, String> {
        let now = crate::store::now_rfc3339();
        let ended_at = self.edit_agent_conversation(owner, agent_id, |thread, _| {
            Ok(thread.complete_for_user(&now))
        })?;
        Ok(serde_json::json!({ "agent_id": agent_id, "ended_at": ended_at }))
    }

    /// Whether this agent's digest reports it working.
    pub(crate) fn agent_has_turn_in_flight(&self, owner: &str, agent_id: &str) -> bool {
        self.entity_agent_snapshot_root(owner)
            .and_then(|root| {
                self.snapshot_agent_session_facts(
                    &crate::app::TabKey::agent(&root, agent_id),
                    false,
                )
            })
            .is_some_and(|tab| tab.working)
    }

    /// `conversation.settings` — the context size this conversation compacts
    /// at. The canonical conversation owns this override even when the write
    /// arrives through an execution alias. `None` restores inheritance.
    pub(crate) fn set_conversation_context_limit(
        &mut self,
        owner: &str,
        agent_id: &str,
        max_context_tokens: Option<crate::compaction::CompactionThreshold>,
    ) -> Result<serde_json::Value, String> {
        if let Some(tokens) = max_context_tokens.and_then(|threshold| threshold.tokens()) {
            crate::compaction::validate_tokens(tokens)
                .map_err(|why| format!("invalid max_context_tokens: {why}"))?;
        }
        let address = self.resolve_conversation_address(owner, Some(agent_id))?;
        self.guard_conversation_reservation(&address)?;
        let mut found = false;
        self.edit_agent_record_checked(
            &address.conversation_entity_id,
            &address.conversation_id,
            |agent| {
                agent.set_compaction_override(max_context_tokens);
                found = true;
            },
        )?;
        if !found {
            return Err(format!("agent {agent_id} is not on {owner}"));
        }
        let compact_at_tokens = self.resolve_compaction_policy(owner, agent_id)?.tokens();
        self.note_compaction_override_changed(&address.conversation_id);
        self.note_compaction_changed("conversation", Some(&address.conversation_id));
        Ok(serde_json::json!({
            "agent_id": agent_id,
            "max_context_tokens": max_context_tokens,
            "compact_at_tokens": compact_at_tokens,
            "compaction": {"inherited": self.inherited_compaction_policy(owner, agent_id)?.observation()},
        }))
    }

    #[cfg(test)]
    pub(in crate::app) fn record_agent_active_model(
        &mut self,
        owner: &str,
        agent_id: &str,
        running: Option<String>,
    ) {
        if self.recorded_active_model(owner, agent_id) == running {
            return;
        }
        self.edit_agent_record("record_agent_active_model", owner, agent_id, |agent| {
            agent.active_model = running;
        });
    }
}

impl AgentWrite<'_> {
    pub(in crate::app) fn record_agent_runtime_choice(
        &mut self,
        owner: &str,
        agent_id: &str,
        model: Option<String>,
        effort: Option<String>,
    ) {
        let unchanged = self
            .entity_agents(owner)
            .ok()
            .and_then(|agents| agents.by_id(agent_id))
            .is_some_and(|agent| agent.active_model == model && agent.active_effort == effort);
        if unchanged {
            return;
        }
        self.edit_agent_record("record_agent_runtime_choice", owner, agent_id, |agent| {
            agent.active_model = model;
            agent.active_effort = effort;
        });
    }

    /// Set the current execution clock on the addressed agent record, never on
    /// the canonical conversation it may share with another agent.
    pub(in crate::app) fn record_agent_working_since(
        &mut self,
        owner: &str,
        agent_id: &str,
        working_since: Option<String>,
    ) {
        // An explicit stop matters to pending delivery polls even when the
        // durable clock is already empty and no roster edit is necessary.
        if working_since.is_none() {
            self.delivery_queue.note_clock_stop(agent_id);
        }
        let maintenance = self
            .session_registry
            .stall_nudge_only(owner, agent_id, None);
        self.record_agent_turn_boundary(owner, agent_id, working_since, None, None, maintenance);
    }
}

impl AppState {
    /// Retiring an orphaned clock records no new agent activity.
    pub(in crate::app) fn retire_orphaned_agent_clock(&mut self, owner: &str, agent_id: &str) {
        AgentWrite::inline(self).retire_orphaned_agent_clock(owner, agent_id);
    }
}

impl AgentWrite<'_> {
    pub(in crate::app) fn retire_orphaned_agent_clock(&mut self, owner: &str, agent_id: &str) {
        if !self
            .entity_agents(owner)
            .ok()
            .and_then(|agents| agents.by_id(agent_id))
            .is_some_and(|agent| agent.working_since.is_some())
        {
            return;
        }
        self.record_agent_turn_boundary(owner, agent_id, None, None, None, true);
        let now = now_rfc3339();
        if !self.uses_candidate() {
            self.observe_conversation_working(owner, &now);
            return;
        }
        let working = self.entity_effectively_working(owner);
        if self
            .board
            .attention_mut()
            .observe_working(owner, working, &now)
        {
            self.save_scoped_status_attention(owner);
            self.mark_snapshot_owner_pending(owner);
            self.note_owner_board_changed(owner);
        }
    }

    fn record_agent_turn_boundary(
        &mut self,
        owner: &str,
        agent_id: &str,
        working_since: Option<String>,
        last_worked_at: Option<&str>,
        observed_at: Option<&str>,
        maintenance: bool,
    ) {
        use crate::session_summary::message_millis;

        let Some(agent) = self
            .entity_agents(owner)
            .ok()
            .and_then(|agents| agents.by_id(agent_id))
        else {
            return;
        };
        let starts_turn = working_since.is_some() && agent.working_since.is_none();
        let ends_turn = working_since.is_none() && agent.working_since.is_some();
        let completed_at = last_worked_at.and_then(message_millis).or_else(|| {
            ends_turn
                .then(|| observed_at.map_or_else(|| message_millis(&now_rfc3339()), message_millis))
                .flatten()
        });
        let activity_at = if maintenance {
            agent.last_turn_activity_ms
        } else {
            completed_at
                .max(working_since.as_deref().and_then(message_millis))
                .max(agent.last_turn_activity_ms)
        };
        let activity_advanced = activity_at > agent.last_turn_activity_ms;
        if agent.working_since == working_since {
            if let Some(at_ms) = activity_at.filter(|_| activity_advanced) {
                self.record_agent_stall_activity_ms(owner, agent_id, at_ms);
            }
            return;
        }
        if starts_turn {
            // A consumed dispatch can transfer completion authority here.
            assert_agent(agent_id);
            self.begin_task_completion_turn(agent_id);
        }
        self.save_stall_activity(
            owner,
            agent_id,
            !maintenance && (starts_turn || activity_advanced),
            |agent| {
                agent.working_since = working_since;
                agent.last_turn_activity_ms = activity_at;
            },
        );
    }
}

impl AppState {
    /// A provider's background work can outlive its parent turn.
    pub(in crate::app) fn record_agent_stall_activity_at(
        &mut self,
        owner: &str,
        agent_id: &str,
        at: &str,
    ) {
        if self
            .session_registry
            .stall_nudge_only(owner, agent_id, None)
        {
            return;
        }
        let Some(at_ms) = crate::session_summary::message_millis(at) else {
            return;
        };
        self.record_agent_stall_activity_ms(owner, agent_id, at_ms);
    }
}

impl AgentWrite<'_> {
    fn save_stall_activity(
        &mut self,
        owner: &str,
        agent_id: &str,
        wake: bool,
        edit: impl FnOnce(&mut crate::agent::Agent),
    ) {
        match self.edit_agent_record_checked(owner, agent_id, edit) {
            Ok(()) if wake => self.nudge_stall_sweep(),
            Ok(()) => {}
            Err(error) => eprintln!("record agent activity {owner}/{agent_id}: {error}"),
        }
    }

    /// Write down what the agent's session said its last turn cost in
    /// context, and when it said so. Compared before it is written, so a snapshot that repeats the
    /// reading costs nothing. The first reading after a compaction Build sent
    /// is also that compaction's size afterwards.
    pub(in crate::app) fn record_agent_turn_context(
        &mut self,
        owner: &str,
        agent_id: &str,
        context: crate::harness::TurnContext,
        instance: Option<&SessionInstance>,
    ) {
        assert_agent(agent_id);
        if let Some(instance) = instance.filter(|instance| {
            !self
                .compactions
                .observe_sending(instance, context.context_tokens)
        }) {
            self.stamp_sent_compaction(instance, context.context_tokens);
        }
        let unchanged = self
            .entity_agents(owner)
            .ok()
            .and_then(|agents| agents.by_id(agent_id))
            .is_some_and(|agent| {
                agent.last_context_tokens == Some(context.context_tokens)
                    && agent.session_cache_read_tokens == Some(context.cache_read_tokens)
            });
        if unchanged {
            return;
        }
        let now = crate::store::now_rfc3339();
        self.edit_agent_record("record_agent_turn_context", owner, agent_id, |agent| {
            agent.last_context_tokens = Some(context.context_tokens);
            agent.last_context_at = Some(now);
            agent.session_cache_read_tokens = Some(context.cache_read_tokens);
        });
    }

    /// Forget the context an agent's last turn left, once a compaction has
    /// been asked for: the reading describes a context that is going away, and
    /// one left standing would ask for the compaction again.
    pub(in crate::app) fn forget_agent_context(&mut self, owner: &str, agent_id: &str) {
        self.edit_agent_record("forget_agent_context", owner, agent_id, |agent| {
            agent.last_context_tokens = None;
            agent.last_context_at = None;
        });
    }

    /// Start one agent's execution interval without moving an interval already
    /// in flight. A second read or a turn queued onto a native session is more
    /// work for the same execution, not a new start time.
    pub(in crate::app) fn start_agent_working(&mut self, owner: &str, agent_id: &str, now: &str) {
        let already_working = self
            .entity_agents(owner)
            .ok()
            .and_then(|agents| agents.by_id(agent_id))
            .is_some_and(|agent| agent.working_since.is_some());
        if !already_working {
            self.record_agent_working_since(owner, agent_id, Some(now.to_string()));
        }
    }
}

impl AppState {
    /// Apply one provider-reported boundary to the exact agent whose session
    /// emitted it. The entity attention clock remains the aggregate of all
    /// agent intervals, while the execution clock itself never moves onto the
    /// canonical conversation another agent may share.
    pub(in crate::app) fn record_agent_status_snapshot(
        &mut self,
        owner: &str,
        agent_id: &str,
        snapshot: &crate::harness::SessionStatusSnapshot,
    ) {
        if AgentWrite::inline(self).update_agent_status_snapshot(owner, agent_id, snapshot, None) {
            self.persist_attention_for_owner(owner);
            self.changes.note_entity(owner);
        }
    }
}

impl AgentWrite<'_> {
    /// The private status observer always publishes this owner after applying
    /// context and usage observations. Keep the independently committed roster
    /// write, but let that final publication carry the attention stamp too.
    pub(in crate::app) fn record_agent_status_snapshot_for_pump(
        &mut self,
        owner: &str,
        agent_id: &str,
        snapshot: &crate::harness::SessionStatusSnapshot,
        carried_clock: Option<String>,
    ) -> bool {
        if !self.update_agent_status_snapshot(owner, agent_id, snapshot, carried_clock) {
            return false;
        }
        let refresh_metadata = if self.uses_candidate() {
            #[cfg(test)]
            let _phase = crate::timing::phase_samples::phase("finisher.attention");
            self.note_status_attention_before_final_publication(owner);
            true
        } else {
            self.persist_status_attention_before_final_publication(owner)
        };
        self.changes.note_entity(owner);
        refresh_metadata
    }

    /// Save the agent interval before deriving aggregate attention. Callers
    /// decide when to publish the changed stamp, without combining its save
    /// with the roster transaction or changing either failure boundary.
    fn update_agent_status_snapshot(
        &mut self,
        owner: &str,
        agent_id: &str,
        snapshot: &crate::harness::SessionStatusSnapshot,
        carried_clock: Option<String>,
    ) -> bool {
        let working_since = carried_clock.or_else(|| {
            matches!(snapshot.status, AgentStatus::Working).then(|| {
                snapshot
                    .working_since
                    .as_ref()
                    .unwrap_or(&snapshot.changed_at)
                    .clone()
            })
        });
        let maintenance = self
            .session_registry
            .stall_nudge_only(owner, agent_id, Some(snapshot));
        assert_agent(agent_id);
        let promoted = !maintenance && self.session_registry.forget_stall_nudge(owner, agent_id);
        self.record_agent_turn_boundary(
            owner,
            agent_id,
            working_since,
            snapshot.last_worked_at.as_deref(),
            Some(&snapshot.changed_at),
            maintenance,
        );
        if promoted {
            self.publish_work_after_stall_maintenance(owner);
        }
        let working = self.entity_agents_working(owner);
        // A repeated working interval can advance attention without a roster save.
        self.assert_owner_record_scope(owner);
        let changed = self.board.attention_mut().observe_status(
            owner,
            working,
            &snapshot.changed_at,
            snapshot.last_worked_at.as_deref(),
        );
        if changed && self.uses_candidate() {
            // Install the observation before dropping the lock. A disjoint
            // writer can still save the whole attention map and must carry
            // this owner's new clock. The pump publishes after the save.
            self.save_scoped_status_attention(owner);
        }
        changed
    }

    fn save_scoped_status_attention(&mut self, owner: &str) {
        let observed = self
            .board
            .attention()
            .attention(owner)
            .expect("status observation changed this owner's attention")
            .clone();
        if let Some(Err(error)) =
            self.with_store(|store| store.save_status_attention(owner, &observed))
        {
            eprintln!("attention: {error}");
            self.queue_attention_save(owner);
        }
    }

    /// Post one thing the agent reported doing into the conversation it speaks
    /// in.
    ///
    /// Activity is conversation: an event-stream harness has no second tab and
    /// no second scrollback, so its reasoning, tool calls and narration ride the
    /// timeline the human already reads, told apart from what the agent SAID by
    /// class rather than by living somewhere else.
    ///
    /// Quiet about an owner it cannot find, for the reason
    /// [`Self::edit_agent_conversation`] is: a router owns no
    /// conversation, and an entity whose record was deleted with its tab has
    /// none left to speak in. Neither is worth a line per tool call.
    pub(in crate::app) fn record_agent_activity(
        &mut self,
        owner: &str,
        agent_id: &str,
        activity: &crate::harness::AgentActivity,
        parent_sequence: Option<u64>,
    ) -> Option<u64> {
        let instance = self
            .session_registry
            .execution_instance(owner, agent_id)
            .filter(|_| matches!(activity, crate::harness::AgentActivity::Compaction { .. }))
            .cloned();
        let sequence = self.record_activity_row_in(
            owner,
            agent_id,
            activity_event_kind(activity),
            activity.summary().to_string(),
            parent_sequence,
            instance.as_ref().map(|instance| instance.id.clone()),
        );
        if let (Some(_), Some(instance)) = (sequence, instance.as_ref()) {
            self.publish_compaction_measurement(instance);
        }
        sequence
    }

    /// Mint one activity row, and hand back the counter value it was minted at
    /// — the handle a tool call's answer comes back on. `None` for an owner
    /// with no conversation to speak in, for the reason above.
    pub(in crate::app) fn record_activity_row(
        &mut self,
        owner: &str,
        agent_id: &str,
        event: crate::thread::ThreadEventKind,
        summary: String,
        parent_sequence: Option<u64>,
    ) -> Option<u64> {
        self.record_activity_row_in(owner, agent_id, event, summary, parent_sequence, None)
    }

    fn record_activity_row_in(
        &mut self,
        owner: &str,
        agent_id: &str,
        event: crate::thread::ThreadEventKind,
        summary: String,
        parent_sequence: Option<u64>,
        session_id: Option<String>,
    ) -> Option<u64> {
        let now = now_rfc3339();
        self.edit_agent_conversation(owner, agent_id, |thread, _artifact| {
            let session_id = session_id.or_else(|| open_session_id(thread, agent_id));
            Ok(thread.push_drafted_event(
                crate::thread::ThreadEventDraft {
                    event,
                    summary: Some(summary),
                    session_id,
                    revision_id: None,
                    links: Vec::new(),
                    parent_sequence,
                },
                now,
            ))
        })
        .ok()
    }

    /// Land a tool call's answer on the row the call minted, closing it.
    ///
    /// `false` when that row is not there to be closed — the conversation is
    /// gone, or a reload left the call under the resident tail — which is what
    /// sends the pump back to minting the answer as a row of its own rather
    /// than losing it.
    pub(in crate::app) fn resolve_agent_tool_call(
        &mut self,
        owner: &str,
        agent_id: &str,
        sequence: u64,
        outcome: crate::thread::ToolCallOutcome,
        answer: &str,
    ) -> bool {
        self.edit_agent_conversation(owner, agent_id, |thread, _artifact| {
            Ok(thread.resolve_tool_call(sequence, outcome, answer))
        })
        .unwrap_or(false)
    }

    /// Edit the conversation `agent_id` speaks in, and persist the entity that
    /// owns it.
    ///
    /// Which conversation that is has one rule and this is where it lives: the
    /// addressed agent's persisted binding names the storage owner. The artifact
    /// that conversation is about travels with the addressed entity, since a
    /// plan's links resolve against a document and a run's against a diff.
    ///
    /// The record is persisted whether the edit succeeded or not, and the
    /// edit's own error is what the caller hears: a rejected action must not
    /// take the writes made before it down with it.
    pub(in crate::app) fn edit_agent_conversation<T>(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        edit: impl FnOnce(&mut crate::thread::Thread, crate::thread::ArtifactKind) -> Result<T, String>,
    ) -> Result<T, String> {
        let address = self.resolve_conversation_address(entity_id, Some(agent_id))?;
        self.guard_conversation_reservation(&address)?;
        self.edit_roster(
            &address.conversation_entity_id,
            &address.conversation_id,
            |agents| {
                let agent = agents.resolve_mut(Some(&address.conversation_id))?;
                edit(&mut agent.thread, address.artifact)
            },
        )
    }
}

impl AppState {
    /// A turn never reached an agent: record why on the entity and on the agent
    /// itself, and persist it, so the surface says what happened instead of
    /// showing a working task with nobody working and a row still starting.
    ///
    /// The state is deliberately left alone. The transition that queued this
    /// turn is already durable, and demotion belongs to one place — the idle
    /// sweep, which now reads a working entity with no agent tab as the anomaly
    /// it is. This method's whole job is the reason.
    pub(in crate::app) fn record_agent_delivery_failure(
        &mut self,
        turn: &PendingAgentTurn,
        error: &str,
    ) {
        // A router that never reached a harness is a route that failed, and the
        // capture is where that has to show — there is no entity behind it to
        // carry the reason.
        if self.router_sessions.contains_key(&turn.owner) {
            eprintln!("router {}: {error}", turn.owner);
            self.settle_router_session(&turn.owner);
            return;
        }
        self.record_agent_start_error(turn, format!("could not reach the agent: {error}"));
    }

    /// A turn's agent was not started because the installed CLI cannot run
    /// its model: `why` is already the sentence the person who chose that
    /// model reads, and says what to do.
    pub(in crate::app) fn record_agent_start_unrunnable(
        &mut self,
        turn: &PendingAgentTurn,
        why: &str,
    ) {
        if self.router_sessions.contains_key(&turn.owner) {
            eprintln!("router {}: {why}", turn.owner);
            self.settle_router_session(&turn.owner);
            return;
        }
        self.record_agent_start_error(turn, why.to_string());
    }

    fn record_agent_start_error(&mut self, turn: &PendingAgentTurn, reason: String) {
        self.retire_undelivered_clock(turn);
        // Both facts land in the one mutation. The entity's `last_error` is
        // the surface's line about the work; the agent's `start_error` is its
        // own word about the session it was asked to open, which is what the
        // client laid a "starting" state over the row waiting for.
        // Plan and run ids are disjoint, so the owner lookup is the router.
        if self.plans.contains_key(&turn.owner) {
            let Ok(mut active) = self.take_plan(&turn.owner) else {
                return;
            };
            if let Some(agent) = active.agents.by_id_mut(&turn.agent_id) {
                agent.start_error = Some(reason.clone());
            }
            active.last_error = Some(reason);
            let persisted = self.finish_plan_mutation(turn.owner.clone(), active);
            if let Err(error) = persisted {
                eprintln!("record_agent_delivery_failure {}: {error}", turn.owner);
            }
            return;
        }
        let Ok(mut active) = self.take_run(&turn.owner) else {
            return;
        };
        if let Some(agent) = active.agents.by_id_mut(&turn.agent_id) {
            agent.start_error = Some(reason.clone());
        }
        active.last_error = Some(reason);
        let persisted = self.finish_run_mutation(turn.owner.clone(), active);
        if let Err(error) = persisted {
            eprintln!("record_agent_delivery_failure {}: {error}", turn.owner);
        }
    }

    /// A turn found no session to open: the entity's session is over, so no
    /// agent is spawned for it. Not a failure of the work — the entity's
    /// `last_error` is left alone — but the client laid a "starting" state
    /// over the agent it addressed, and only the agent's own word takes it off.
    pub(in crate::app) fn record_agent_start_declined(&mut self, turn: &PendingAgentTurn) {
        self.retire_undelivered_clock(turn);
        self.edit_agent_record(
            "record_agent_start_declined",
            &turn.owner,
            &turn.agent_id,
            |agent| agent.start_error = Some(AGENT_START_DECLINED_SESSION_OVER.to_string()),
        );
    }

    /// A turn was not sent because its voice message could not be heard. The
    /// agent is as it was, so nothing is recorded against it.
    pub(in crate::app) fn record_recording_withheld(&mut self, turn: &PendingAgentTurn) {
        self.retire_undelivered_clock(turn);
        if turn.reads_unread_thread() {
            self.tell_held_recordings(&turn.owner, &turn.agent_id);
        }
    }

    /// The current delivery's ticket still exists at settlement. Only a live
    /// session, a new launch claim, or a separate queued resume can carry work.
    fn retire_undelivered_clock(&mut self, turn: &PendingAgentTurn) {
        let root = self.entity_agent_snapshot_root(&turn.owner);
        let backed = root.is_some_and(|root| {
            let key = TabKey::agent(&root, &turn.agent_id);
            self.session_registry
                .has_live_agent_session(&key, &turn.owner, &turn.agent_id)
                || self.session_registry.claim_is_held(&key)
                || self.delivery_queue.agent_has_queued_resume(&key)
        });
        if !backed {
            self.retire_orphaned_agent_clock(&turn.owner, &turn.agent_id);
        }
    }

    /// Is this entity's agent merely on its way — a turn still queued, or one
    /// off the queue and mid-delivery? Between the verb that transitions an
    /// entity (under the state lock) and the tab its turn spawns (lock free,
    /// seconds for a cold harness), a working entity has no agent tab and is
    /// perfectly healthy. Everywhere else, a working entity without one is an
    /// anomaly.
    pub(in crate::app) fn agent_turn_is_undelivered(&self, owner: &str) -> bool {
        self.delivery_queue.holds_owner(owner)
    }

    /// Is a turn that will TELL this agent to read its thread already coming?
    ///
    /// Asked by every verb that would otherwise queue a SECOND turn for it: two
    /// harnesses in one checkout both report `done` for the same owner, and
    /// even where the spawn claim prevents that, the second turn survives as a
    /// duplicate message delivery. Keyed per (root, agent), so a
    /// branch's second agent is never suppressed by its first agent's turn.
    ///
    /// Only a turn with words counts. The verb that asks is about to leave a
    /// message durable on the thread, and a harness that opens on a cold
    /// prompt includes the pending messages — so that turn carries the
    /// message, and a second turn is a duplicate. A turn that says nothing
    /// (`agent.start` with nothing unread) opens a harness and sends it
    /// nothing: it promises the agent nothing to read, so the message has to
    /// queue its own turn, which lands Warm on the tab the start opened. The
    /// spawn claim is not consulted: a textful delivery gives its mark back
    /// only after settling the claim it became, so the mark already covers the
    /// claim's whole lifetime, and a claim with no textful mark behind it is a
    /// textless spawn.
    ///
    /// Two states, then, and a turn with words is never in neither: queued,
    /// and taken off the queue and mid-delivery.
    pub(in crate::app) fn agent_is_on_its_way(
        &self,
        root: &std::path::Path,
        agent_id: &str,
    ) -> bool {
        let key = TabKey::agent(&Self::canonical_root(root), agent_id);
        self.delivery_queue.holds_agent(&key)
    }

    // Direct producers already have exclusive access. Keep their mutation and
    // failure boundaries identical to the pumps that can unlock for persistence.
    pub(in crate::app) fn edit_agent_record(
        &mut self,
        context: &str,
        owner: &str,
        agent_id: &str,
        edit: impl FnOnce(&mut crate::agent::Agent),
    ) {
        AgentWrite::inline(self).edit_agent_record(context, owner, agent_id, edit)
    }

    fn edit_agent_record_checked(
        &mut self,
        owner: &str,
        agent_id: &str,
        edit: impl FnOnce(&mut crate::agent::Agent),
    ) -> Result<(), String> {
        AgentWrite::inline(self).edit_agent_record_checked(owner, agent_id, edit)
    }

    pub(in crate::app) fn record_agent_resume_id(
        &mut self,
        owner: &str,
        agent_id: &str,
        named: Option<String>,
    ) {
        AgentWrite::inline(self).record_agent_resume_id(owner, agent_id, named)
    }

    #[cfg(test)]
    pub(in crate::app) fn record_agent_runtime_choice(
        &mut self,
        owner: &str,
        agent_id: &str,
        model: Option<String>,
        effort: Option<String>,
    ) {
        AgentWrite::inline(self).record_agent_runtime_choice(owner, agent_id, model, effort)
    }

    pub(in crate::app) fn record_agent_working_since(
        &mut self,
        owner: &str,
        agent_id: &str,
        working_since: Option<String>,
    ) {
        AgentWrite::inline(self).record_agent_working_since(owner, agent_id, working_since)
    }

    #[cfg(test)]
    pub(in crate::app) fn claim_agent_name_request(&mut self, owner: &str, agent_id: &str) -> bool {
        AgentWrite::inline(self).claim_agent_name_request(owner, agent_id)
    }

    #[cfg(test)]
    pub(in crate::app) fn set_agent_name(
        &mut self,
        owner: &str,
        agent_id: &str,
        name: &str,
    ) -> Result<serde_json::Value, String> {
        AgentWrite::inline(self).set_agent_name(owner, agent_id, name)
    }

    #[cfg(test)]
    pub(in crate::app) fn set_agent_topic(
        &mut self,
        owner: &str,
        agent_id: &str,
        topic: &str,
    ) -> Result<serde_json::Value, String> {
        AgentWrite::inline(self).set_agent_topic(owner, agent_id, topic)
    }

    #[cfg(test)]
    pub(in crate::app) fn start_agent_working(&mut self, owner: &str, agent_id: &str, now: &str) {
        AgentWrite::inline(self).start_agent_working(owner, agent_id, now)
    }

    #[cfg(test)]
    pub(in crate::app) fn record_agent_turn_context(
        &mut self,
        owner: &str,
        agent_id: &str,
        context: crate::harness::TurnContext,
    ) {
        let instance = self
            .session_registry
            .execution_instance(owner, agent_id)
            .cloned();
        AgentWrite::inline(self).record_agent_turn_context(
            owner,
            agent_id,
            context,
            instance.as_ref(),
        )
    }

    #[cfg(test)]
    pub(in crate::app) fn record_agent_status_snapshot_for_pump(
        &mut self,
        owner: &str,
        agent_id: &str,
        snapshot: &crate::harness::SessionStatusSnapshot,
        carried_clock: Option<String>,
    ) -> bool {
        AgentWrite::inline(self).record_agent_status_snapshot_for_pump(
            owner,
            agent_id,
            snapshot,
            carried_clock,
        )
    }

    #[cfg(test)]
    pub(in crate::app) fn record_agent_activity(
        &mut self,
        owner: &str,
        agent_id: &str,
        activity: &crate::harness::AgentActivity,
        parent_sequence: Option<u64>,
    ) -> Option<u64> {
        AgentWrite::inline(self).record_agent_activity(owner, agent_id, activity, parent_sequence)
    }

    pub(in crate::app) fn resolve_agent_tool_call(
        &mut self,
        owner: &str,
        agent_id: &str,
        sequence: u64,
        outcome: crate::thread::ToolCallOutcome,
        answer: &str,
    ) -> bool {
        AgentWrite::inline(self).resolve_agent_tool_call(owner, agent_id, sequence, outcome, answer)
    }

    pub(in crate::app) fn edit_agent_conversation<T>(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        edit: impl FnOnce(&mut crate::thread::Thread, crate::thread::ArtifactKind) -> Result<T, String>,
    ) -> Result<T, String> {
        AgentWrite::inline(self).edit_agent_conversation(entity_id, agent_id, edit)
    }
}

#[cfg(test)]
pub(in crate::app) mod before_verified_alias_record {
    use super::AppState;
    use std::cell::RefCell;

    type Hook = Box<dyn FnOnce(&AppState)>;
    thread_local! {
        static NEXT: RefCell<Option<Hook>> = const { RefCell::new(None) };
    }

    pub(in crate::app) fn on_next(hook: impl FnOnce(&AppState) + 'static) {
        NEXT.with(|slot| assert!(slot.replace(Some(Box::new(hook))).is_none()));
    }

    pub(super) fn run(app: &AppState) {
        if let Some(hook) = NEXT.with(RefCell::take) {
            hook(app);
        }
    }
}
