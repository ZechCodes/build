//! Compacting a session before the turn that would grow it past its limit.
//!
//! A turn is where a context grows, so the turn is where it is measured: the
//! status pump writes down what each turn cost ([`AppState::record_agent_turn_context`]),
//! and the next eligible delivery to an agent whose last turn reached its
//! threshold asks the session to `/compact` first. The turn itself waits in
//! the queue and travels on the drain the session's return to waiting sets
//! off, so it lands on the compacted context.

use crate::app::runtime::agents::scoped::spawn::{assert_agent, device};
use crate::app::scopes::{self, ScopeKey};
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState, DeliveryOutcome, PendingAgentTurn, Spawned, TabKey};
use crate::harness::{harness_for, AgentSession, Turn};
use crate::models::ModelChoice;
use crate::thread::{CompactionDetail, SessionInstance};
use crate::timing::{FrameTimer, LockedFor};
use std::sync::Arc;

mod ledger;
mod tools;

pub(in crate::app) use crate::harness::COMPACT_COMMAND;
pub(in crate::app) use ledger::CompactionLedger;
use ledger::SentCompaction;
pub(in crate::app) use tools::has_qualified_compaction_command;

/// Whether `prompt` is itself a compaction, focus instructions and all.
fn is_compaction(prompt: &str) -> bool {
    prompt.split_whitespace().next() == Some(COMPACT_COMMAND)
}

/// One compaction about to be sent: who to, on what settings, through which
/// session, and the focus it was asked for — `None` for an automatic one.
pub(in crate::app) struct CompactionSend {
    owner: String,
    agent_id: String,
    thread_id: String,
    key: TabKey,
    instance: SessionInstance,
    model_choice: ModelChoice,
    choice_revision: u64,
    session: Arc<dyn AgentSession>,
    instructions: Option<String>,
    maintenance: bool,
    _standalone_ticket: Option<Arc<()>>,
}

const BLOCKED_COMPACTION: &str = "Automatic compaction unavailable: ";

/// A blocked compaction can fail a task and wake a different conversation.
/// Check for that possibility on every admission. After switching to Device
/// the caller reads the policy, context and request again under the same lock.
fn lock_compaction<'a>(
    state: &'a AppMutex,
    turn: &PendingAgentTurn,
    timer: &'a FrameTimer,
    due: bool,
) -> LockedFor<'a, AppState> {
    let app = if due {
        state.lock_spawn(timer, &turn.tab_key(), &turn.owner, &turn.agent_id, |_| {
            !turn.is_stall_maintenance()
        })
    } else {
        state.lock_agent(timer, &turn.owner, &turn.agent_id)
    };
    if device(&app) {
        return app;
    }
    let needs_device = app.session_for_turn(turn).is_some_and(|session| {
        session.admitted_compaction_policy().is_some_and(|policy| {
            !policy.capabilities.between_turn_compact
                || app.has_managed_compaction_failure(&turn.owner, &turn.agent_id)
        })
    });
    if needs_device {
        drop(app);
        return timer.lock(state);
    }
    app
}

/// Polling a terminal can wait for its process. Keep the session and the
/// exact inputs to that decision, then check them again before withdrawing.
struct CompactionCandidate {
    session: Arc<dyn AgentSession>,
    instructions: Option<String>,
    context: Option<u64>,
}

impl CompactionCandidate {
    fn due(&self, spawned: Spawned) -> bool {
        self.instructions.is_some()
            || (spawned == Spawned::Warm && self.session.automatic_compaction_due(self.context))
            || managed_resume_compaction_due(self.session.as_ref(), self.context)
    }

    fn still_matches(&self, current: &Self) -> bool {
        Arc::ptr_eq(&self.session, &current.session)
            && self.instructions == current.instructions
            // An explicit request takes precedence at any context size.
            && (self.instructions.is_some() || self.context == current.context)
    }
}

impl AppState {
    /// A managed command disable only blocks input once the fallback threshold
    /// is reached. Keep one durable failure on this agent's conversation so a
    /// later wake (or bridge restart) cannot generate another attention row.
    pub(in crate::app) fn refuse_blocked_compaction(
        &mut self,
        turn: &PendingAgentTurn,
    ) -> Option<String> {
        let session = self.session_for_turn(turn)?;
        let policy = session.admitted_compaction_policy()?;
        let agent = self
            .entity_agents(&turn.owner)
            .ok()?
            .by_id(&turn.agent_id)?;
        if policy.capabilities.between_turn_compact
            || !policy.automatic_due(agent.last_context_tokens)
        {
            assert_agent(&turn.agent_id);
            self.clear_managed_compaction_failure(&turn.owner, &turn.agent_id);
            return None;
        }
        let summary = format!(
            "{BLOCKED_COMPACTION}{}",
            policy
                .reason
                .as_deref()
                .unwrap_or("managed policy disables the compact command")
        );
        let reported = self
            .agent_conversation(&turn.owner, Some(&turn.agent_id))
            .ok()?
            .managed_compaction_failure_reported;
        if !reported {
            scopes::assert_exclusive(&ScopeKey::Device);
            self.record_agent_compaction_failure(
                &turn.owner,
                &turn.agent_id,
                turn.operation_id.as_deref(),
                &summary,
            );
        }
        Some(summary)
    }

    fn compaction_generation_is_current(&self, send: &CompactionSend) -> bool {
        self.agent_binding_exists(&send.owner, &send.agent_id, &send.instance.conversation_id)
            && self
                .agent_conversation(&send.owner, Some(&send.agent_id))
                .is_ok_and(|thread| thread.id == send.thread_id)
            && self
                .session_registry
                .agent_snapshot(&send.key)
                .is_some_and(|tab| {
                    tab.live
                        && tab.instance.as_ref() == Some(&send.instance)
                        && Arc::ptr_eq(&tab.session, &send.session)
                })
    }
    /// Whether `turn`, about to be said as `prompt` to a session that was
    /// `spawned` for it, should wait for a compaction first. See
    /// [`compaction_before`](Self::compaction_before).
    #[cfg(test)]
    pub(in crate::app) fn compaction_due_before(
        &self,
        turn: &PendingAgentTurn,
        spawned: Spawned,
        prompt: &str,
    ) -> bool {
        self.compaction_before(turn, spawned, prompt)
            .is_some_and(|candidate| candidate.due(spawned))
    }

    /// The session and context to check before this turn. A requested
    /// compaction carries instructions even if the automatic one is not due.
    ///
    /// Warm sessions use their observed policy. A cold Claude managed fallback
    /// also acts on saved context using its captured admission policy: native
    /// recovery is disabled, so its first wake must wait for compaction too.
    /// Other cold sessions remain provider-owned. Never mid-turn: a turn that
    /// reaches a working agent goes as it is, and so does an interrupting
    /// one. On a session that reports its turn ends, a compaction an agent
    /// asked for mid-turn is not lost to that: until the turn ends, a
    /// non-interrupting turn queued for the agent is held in the queue
    /// ([`AppState::take_pending_turns`]), and the status pump's drain at the
    /// turn's end brings it here with the request ready. A session that
    /// reports no turn ends (TUI Claude, Codex PTY, Pi without telemetry) has
    /// no pump to release a held turn, so nothing is held for it and that
    /// ordering is not guaranteed: a turn delivered before the request is
    /// ready goes as it is. Nor is anything held once the session can no
    /// longer take the command: a compaction extension that fails mid-turn
    /// (Pi's telemetry) withdraws it and reports no turn end after that, so
    /// the held turn goes on the next drain. Never for a harness that cannot
    /// compact, and never ahead of a turn that is itself a compaction. A
    /// compaction an agent asked for goes first once it is ready; otherwise
    /// one is due once the last reported context has reached the live
    /// session's captured positive threshold.
    fn compaction_before(
        &self,
        turn: &PendingAgentTurn,
        spawned: Spawned,
        prompt: &str,
    ) -> Option<CompactionCandidate> {
        let eligible = !turn.interrupt
            && harness_for(turn.model_choice.provider).compacts_on_command()
            && !is_compaction(prompt);
        let agent = self
            .entity_agents(&turn.owner)
            .ok()?
            .by_id(&turn.agent_id)
            .filter(|agent| eligible && agent.working_since.is_none())?;
        let instructions = if spawned == Spawned::Warm {
            self.compactions
                .ready(&turn.owner, &turn.agent_id)
                .map(str::to_owned)
        } else {
            None
        };
        Some(CompactionCandidate {
            session: self.session_for_turn(turn)?,
            instructions,
            context: agent.last_context_tokens,
        })
    }

    /// The live session of exactly the agent and conversation `turn` names.
    fn session_for_turn(&self, turn: &PendingAgentTurn) -> Option<Arc<dyn AgentSession>> {
        let tab = self.session_registry.agent_snapshot(&turn.tab_key())?;
        tab.instance
            .as_ref()
            .is_some_and(|instance| {
                instance.entity_id == turn.owner
                    && instance.agent_id == turn.agent_id
                    && instance.conversation_id == turn.conversation_id
            })
            .then(|| Arc::clone(&tab.session))
    }

    /// The compaction `turn` waits for, taken out of the ledger to be sent.
    fn take_compaction_before(
        &mut self,
        turn: &PendingAgentTurn,
        current: CompactionCandidate,
    ) -> Option<CompactionSend> {
        let thread_id = self
            .agent_conversation(&turn.owner, Some(&turn.agent_id))
            .ok()?
            .id
            .clone();
        let CompactionCandidate {
            instructions,
            session,
            ..
        } = current;
        let key = turn.tab_key();
        let instance = self.session_registry.agent_snapshot(&key)?.instance?;
        let maintenance = instructions.is_none() && self.compaction_precedes_only_maintenance(turn);
        if instructions.is_some() {
            assert_agent(&turn.agent_id);
            self.compactions.withdraw(&turn.owner, &turn.agent_id);
        }
        Some(CompactionSend {
            thread_id,
            key,
            instance,
            owner: turn.owner.clone(),
            agent_id: turn.agent_id.clone(),
            model_choice: turn.model_choice.clone(),
            choice_revision: turn.choice_revision,
            session,
            instructions,
            maintenance,
            _standalone_ticket: None,
        })
    }

    fn compaction_precedes_only_maintenance(&self, turn: &PendingAgentTurn) -> bool {
        turn.is_stall_maintenance()
            && (!turn.reads_unread_thread()
                || self
                    .freeze_legacy_delivery(&turn.owner, &turn.agent_id)
                    .is_ok_and(|legacy| {
                        turn.only_stall_maintenance(legacy.as_ref().map(|legacy| &legacy.payload))
                    }))
    }

    /// What Build knows as `command` goes to the session: the sequence its
    /// row will follow, the focus the harness will keep, and the context the
    /// agent's last turn left.
    fn compaction_about_to_send(&self, send: &CompactionSend, command: &str) -> SentCompaction {
        let sent_after = self
            .agent_conversation(&send.owner, Some(&send.agent_id))
            .map(|thread| thread.last_sequence())
            .unwrap_or_default();
        let context_before = self
            .entity_agents(&send.owner)
            .ok()
            .and_then(|agents| agents.by_id(&send.agent_id))
            .and_then(|agent| agent.last_context_tokens);
        SentCompaction {
            instance: send.instance.clone(),
            sent_after,
            detail: CompactionDetail {
                instructions: send
                    .instructions
                    .clone()
                    .filter(|_| command != COMPACT_COMMAND),
                context_before,
                context_after: None,
            },
        }
    }
}

impl AgentWrite<'_> {
    /// Stamp the compaction last sent to this agent, if it has not been
    /// measured yet, with `context_after` — the first context reported since
    /// — onto the row it produced.
    pub(in crate::app) fn stamp_sent_compaction(
        &mut self,
        instance: &SessionInstance,
        context_after: u64,
    ) {
        assert_agent(&instance.agent_id);
        self.compactions.measure(instance, context_after);
        self.publish_compaction_measurement(instance);
    }

    /// The activity and status streams can arrive in either order.
    pub(in crate::app) fn publish_compaction_measurement(&mut self, instance: &SessionInstance) {
        let Some(sent) = self.compactions.measured(instance).cloned() else {
            return;
        };
        let owner = &instance.entity_id;
        let agent_id = &instance.agent_id;
        let session_id = Some(instance.id.as_str());
        if !self
            .agent_conversation(owner, Some(agent_id))
            .is_ok_and(|thread| {
                thread
                    .compaction_row_after(sent.sent_after, session_id)
                    .is_some()
            })
        {
            return;
        }
        let stamped = self.edit_agent_conversation(owner, agent_id, |thread, _| {
            Ok(thread.stamp_compaction_for(sent.sent_after, session_id, &sent.detail))
        });
        if matches!(stamped, Ok(true)) {
            self.compactions.take_sent(instance);
        }
    }
}

/// A captured Claude managed fallback is actionable before init. This does
/// not promote it to an active provider observation or enable cold scheduling
/// for a harness whose native compaction remains available.
fn managed_resume_compaction_due(session: &dyn AgentSession, context: Option<u64>) -> bool {
    use crate::harness::AgentStatus;
    matches!(
        session.status(),
        AgentStatus::Starting | AgentStatus::Waiting
    ) && session.admitted_compaction_policy().is_some_and(|policy| {
        harness_for(policy.choice.provider).compacts_before_opening()
            && policy.capabilities.between_turn_compact
            && policy.automatic_due(context)
    })
}

/// Refuse a managed block or defer the turn behind a successful compaction.
/// Otherwise the caller may proceed with delivery. A textless start still
/// checks for a managed block but never schedules a command.
///
/// A compaction carries no operation id, so no receipt it earns can mark
/// this turn delivered. The status pump drains the deferred turn once the
/// session is no longer working.
pub(in crate::app) fn compact_before_turn(
    state: &Arc<AppMutex>,
    turn: &PendingAgentTurn,
    spawned: Spawned,
    prompt: Option<&str>,
    timer: &FrameTimer,
) -> Option<DeliveryOutcome> {
    let mut observed: Option<CompactionCandidate> = None;
    let mut due = false;
    let (send, admission) = loop {
        let mut app = lock_compaction(state, turn, timer, due);
        if (due || device(&app)) && !super::preflight::current_target(&app, turn) {
            // End this attempt even if the checkout returns before handoff.
            // Falling through would let the prompt skip the managed check.
            return Some(DeliveryOutcome::Delivered(None));
        }
        // A reading that changed during the poll can make input forbidden,
        // even when the session would now report compaction due.
        if let Some(reason) = app.refuse_blocked_compaction(turn) {
            return Some(DeliveryOutcome::Refused(reason));
        }
        let current = app.compaction_before(turn, spawned, prompt?)?;
        if observed
            .as_ref()
            .is_some_and(|prior| prior.still_matches(&current))
        {
            if !due {
                return None;
            }
            break (app.take_compaction_before(turn, current)?, app);
        }
        drop(app);
        due = current.due(spawned);
        observed = Some(current);
    };
    // Keep the grant that checked the checkout through the last decision.
    send_admitted_compaction(state, timer, &send, admission).then_some(DeliveryOutcome::Deferred)
}

/// Say one compaction to its session, with the app lock released, and say
/// whether the session took it.
///
/// The agent's recorded context is cleared as the compaction is asked for,
/// and the pump records only a context it has not recorded before, so the
/// stale reading later snapshots still carry cannot ask for a second one.
/// What Build knew as it sent it waits in the ledger for the next context,
/// which [`AgentWrite::stamp_sent_compaction`] writes onto its row. A session
/// that refuses the command is logged and nothing is recorded; its reading is
/// kept for the next turn.
pub(in crate::app) fn send_compaction(
    state: &Arc<AppMutex>,
    timer: &FrameTimer,
    send: CompactionSend,
) -> bool {
    let app = state.lock_spawn(timer, &send.key, &send.owner, &send.agent_id, |_| true);
    // Scoped admission already probed the physical root. Device fallback
    // must check it itself, including if the path changed during admission.
    if !app.session_registry.owns_execution(&send.instance)
        || (device(&app)
            && !app.agent_target_exists(
                &send.owner,
                &send.agent_id,
                &send.instance.conversation_id,
                &send.key.root,
            ))
    {
        return false;
    }
    send_admitted_compaction(state, timer, &send, app)
}

fn send_admitted_compaction(
    state: &Arc<AppMutex>,
    timer: &FrameTimer,
    send: &CompactionSend,
    mut app: LockedFor<'_, AppState>,
) -> bool {
    let command =
        harness_for(send.model_choice.provider).compaction_command(send.instructions.as_deref());
    if !app.compaction_generation_is_current(send) {
        return false;
    }
    app.session_registry
        .select_execution(&send.key, &send.instance);
    if send.maintenance {
        assert_agent(&send.agent_id);
        app.begin_stall_nudge(&send.owner, &send.agent_id, &send.session, Spawned::Warm);
    }
    let sent = app.compaction_about_to_send(send, &command);
    let early_reading = app.compactions.begin_send(&send.instance);
    drop(app);
    let compaction = Turn::with_choice(
        command.as_str(),
        send.model_choice.clone(),
        send.choice_revision,
    );
    if let Err(refused) = send.session.send_turn(&compaction) {
        eprintln!("compact {}/{}: {refused}", send.owner, send.agent_id);
        return false;
    }
    let record_start =
        send.session.terminal().is_some() && !send.session.observes_compaction_start();
    let app = state.lock_agent(timer, &send.owner, &send.agent_id);
    if !app.session_registry.owns_execution(&send.instance)
        || !app.compaction_generation_is_current(send)
    {
        return false;
    }
    let context_after = early_reading.get().copied();
    drop(early_reading);
    let mut app = AgentWrite::reserved(state, timer, app);
    if !send.maintenance {
        app.record_work_after_stall_maintenance(
            &send.owner,
            &send.agent_id,
            &crate::store::now_rfc3339(),
        );
    }
    if record_start {
        app.record_agent_activity(
            &send.owner,
            &send.agent_id,
            &crate::harness::AgentActivity::Compaction { completed: false },
            None,
        );
    }
    if context_after.is_none() {
        app.forget_agent_context(&send.owner, &send.agent_id);
    }
    assert_agent(&send.agent_id);
    app.compactions.sent(sent);
    if let Some(context_after) = context_after {
        app.stamp_sent_compaction(&send.instance, context_after);
    }
    true
}
