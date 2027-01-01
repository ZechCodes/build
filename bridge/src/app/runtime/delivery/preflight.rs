use super::compaction::compact_before_turn;
use super::voice::{self, Recordings};
use crate::agent_message::MessageKind;
use crate::app::conversations::FrozenLegacyDelivery;
use crate::app::runtime::agents::scoped::spawn::{assert_agent, device};
use crate::app::scopes::{self, ScopeKey};
use crate::app::transactions::AgentWrite;
use crate::app::{
    ensure_agent_tab, AgentSpawnRequest, AppMutex, AppState, DeliveryOutcome, DeliveryPreflight,
    LifecycleDiagnostic, PendingAgentTurn, Spawned, TabKey, TabRole, TurnText,
    TAB_CLOSED_UNDER_A_TURN,
};
use crate::delivery::StartFailure;
use crate::harness::{AgentSession, AgentStatus, Turn, TurnChoiceSupport, TurnReceiptSupport};
use crate::store::now_rfc3339;
use crate::templates::without_trailing_standing_notes;
use crate::thread::SessionInstance;
use crate::timing::{FrameTimer, LockedFor};
use serde_json::Value;
use std::sync::Arc;

/// Mint the `Compaction` row for a command said to a terminal session, which
/// has no event stream of its own to report the compaction's start.
fn record_command_activity(
    state: &Arc<AppMutex>,
    timer: &FrameTimer,
    turn: &PendingAgentTurn,
    session: &Arc<dyn AgentSession>,
    instance: Option<&SessionInstance>,
    prompt: &str,
) {
    if session.terminal().is_none()
        || !crate::harness::harness_for(turn.model_choice.provider).starts_compaction(prompt)
    {
        return;
    }
    let app = state.lock_agent(timer, &turn.owner, &turn.agent_id);
    if !instance.is_some_and(|instance| app.session_registry.owns_execution(instance))
        || !app
            .session_registry
            .agent_snapshot(&turn.tab_key())
            .is_some_and(|tab| {
                Arc::ptr_eq(&tab.session, session) && tab.instance.as_ref() == instance
            })
    {
        return;
    }
    AgentWrite::reserved(state, timer, app).record_agent_activity(
        &turn.owner,
        &turn.agent_id,
        &crate::harness::AgentActivity::Compaction { completed: false },
        None,
    );
}

fn delivered_prompt(
    prompt: &str,
    payload: Option<&crate::operation::OperationPayload>,
    provider: crate::models::AgentProvider,
) -> String {
    match payload {
        Some(payload) if payload.requires_unadorned_delivery(provider) => {
            payload.legacy_delivery_prompt(false, provider)
        }
        Some(payload) => format!(
            "{prompt}\n\n{}",
            payload.legacy_delivery_prompt(false, provider)
        ),
        None => prompt.to_string(),
    }
}

/// What a turn sends `provider`: a provider command in the unread thread it
/// reads, else the kind its own text was rendered as (an idle-workspaces
/// digest reads its thread too, #958), else the thread's delivery, else read
/// from the text as typed.
fn turn_kind(
    prompt: &str,
    say: Option<&TurnText>,
    payload: Option<&crate::operation::OperationPayload>,
    provider: crate::models::AgentProvider,
) -> MessageKind {
    let payload_kind = payload.map(|payload| payload.message_kind(provider));
    if payload_kind == Some(MessageKind::ProviderCommand) {
        return MessageKind::ProviderCommand;
    }
    say.and_then(|say| say.kind)
        .or(payload_kind)
        .unwrap_or_else(|| {
            crate::agent_message::turn_message(
                crate::harness::harness_for(provider),
                prompt.to_string(),
            )
            .kind
        })
}

/// Naming claims are captured at the provider write, never while a turn waits.
#[derive(Default)]
struct NameRequests {
    agent: bool,
    workspace: Option<String>,
}
impl NameRequests {
    fn claim(
        state: &mut AgentWrite<'_>,
        owner: &str,
        agent: &str,
        kind: MessageKind,
        may_name_workspace: bool,
    ) -> Self {
        if kind == MessageKind::ProviderCommand {
            return Self::default();
        }
        let workspace = if may_name_workspace {
            state.claim_workspace_name_request(owner, agent)
        } else {
            None
        };
        Self {
            agent: state.claim_agent_name_request(owner, agent),
            workspace,
        }
    }

    fn is_empty(&self) -> bool {
        !self.agent && self.workspace.is_none()
    }

    fn release(&self, state: &mut AgentWrite<'_>, owner: &str, agent: &str) {
        if self.agent {
            state.release_agent_name_request(owner, agent);
        }
        if let Some(workspace) = &self.workspace {
            scopes::assert_exclusive(&ScopeKey::Device);
            state.workspaces.release_name_request(workspace);
        }
    }

    fn tools(&self) -> Vec<crate::agent_message::BuildTool> {
        let mut tools = Vec::new();
        if self.agent {
            tools.push(crate::agent_message::BuildTool::SetName);
        }
        if self.workspace.is_some() {
            tools.push(crate::agent_message::BuildTool::SetWorkspaceName);
        }
        tools
    }
}

/// An unnamed workspace can be claimed only by its first delivery, across
/// all its agents. Discover the possible write before touching either claim.
fn lock_handoff<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    turn: &PendingAgentTurn,
) -> LockedFor<'a, AppState> {
    state.lock_spawn(timer, &turn.tab_key(), &turn.owner, &turn.agent_id, |app| {
        !turn.is_stall_maintenance()
            && !app.workspaces.iter().any(|row| {
                row.waiting_for_name
                    && (row.id == turn.owner || app.cached_snapshot_root(&row.root) == turn.root)
            })
    })
}

/// A pending assignment can be promoted by the working clock. A Sent
/// receipt can also restore one from a durable tracker intent after restart.
fn lock_writeback<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    turn: &PendingAgentTurn,
    sent_operation: Option<&str>,
) -> (AgentWrite<'a>, bool) {
    let guard = state.lock_agent(timer, &turn.owner, &turn.agent_id);
    let may_consume_task = device(&guard);
    let mut app = AgentWrite::reserved(state, timer, guard);
    if may_consume_task {
        return (app, true);
    }
    let task_receipt = sent_operation.is_some_and(|id| {
        app.with_store(|store| !matches!(store.delivery_intent_for_operation(id), Ok(None)))
            .unwrap_or(false)
    });
    if !task_receipt
        && !app
            .pending_task_completion_authority
            .contains_key(&turn.agent_id)
    {
        return (app, false);
    }
    drop(app);
    (AgentWrite::reserved(state, timer, timer.lock(state)), true)
}

/// Everything the turn and any unread thread it reads ask for.
fn turn_asks(
    say: Option<&TurnText>,
    payload: Option<&crate::operation::OperationPayload>,
) -> crate::agent_message::TurnAttachments {
    let mut asks = say.map(|say| say.attachments.clone()).unwrap_or_default();
    if let Some(payload) = payload {
        asks.merge(payload.turn_attachments());
    }
    asks
}

/// The exact text a turn of `kind` hands `provider`'s session: its own words
/// with any unread thread it reads, the naming request, and every attachment
/// it asks for, framed by the harness.
fn framed_turn(
    prompt: &str,
    mut asks: crate::agent_message::TurnAttachments,
    payload: Option<&crate::operation::OperationPayload>,
    (kind, names): (MessageKind, &NameRequests),
    provider: crate::models::AgentProvider,
) -> String {
    let mut text = delivered_prompt(prompt, payload, provider);
    if names.workspace.is_some() {
        text = format!("{}{text}", crate::operation::workspace_name_note(provider));
    }
    if names.agent {
        text = format!("{}{text}", crate::operation::agent_name_note(provider));
    }
    asks.merge(crate::agent_message::TurnAttachments {
        replies: Vec::new(),
        tools: names.tools(),
        ..Default::default()
    });
    crate::agent_message::turn_text(crate::harness::harness_for(provider), text, kind, asks)
}

/// Passive preflight can use the observation. Before any provider effect
/// the caller must also validate the physical root via lock_spawn or Device.
pub(super) fn current_target(app: &LockedFor<'_, AppState>, turn: &PendingAgentTurn) -> bool {
    if device(app) {
        return app.queued_agent_target_exists(turn);
    }
    app.agent_binding_exists(&turn.owner, &turn.agent_id, &turn.conversation_id)
        && app.entity_agent_snapshot_root(&turn.owner).as_ref() == Some(&turn.root)
}

fn cold_preflight(app: &LockedFor<'_, AppState>, turn: &PendingAgentTurn) -> DeliveryPreflight {
    if crate::harness::harness_for(turn.model_choice.provider).resumes_with_choice_change() {
        return DeliveryPreflight::Proceed { force_fresh: false };
    }
    let named = app.resumable_session_id_in(
        &turn.owner,
        &turn.agent_id,
        &turn.root,
        turn.model_choice.provider,
        || {
            if device(app) {
                app.agent_process_cwd(&turn.owner, &turn.root)
            } else {
                turn.root.clone()
            }
        },
    );
    let force_fresh = named
        .and_then(|named| {
            app.agent_conversation(&turn.owner, Some(&turn.agent_id))
                .ok()?
                .sessions
                .iter()
                .rev()
                .find(|session| {
                    session.agent_id == turn.agent_id
                        && session.resume_session_id.as_deref() == Some(named.as_str())
                })
        })
        .is_some_and(|session| {
            session.model != turn.model_choice.model || session.effort != turn.model_choice.effort
        });
    DeliveryPreflight::Proceed { force_fresh }
}

/// A PTY status poll can wait behind a reaper. Read the provider outside
/// admission, then use its answer only for the same live registration.
struct SessionChoice {
    session: Arc<dyn AgentSession>,
    instance: SessionInstance,
    ended: bool,
    waits: bool,
    accepts: bool,
}

impl SessionChoice {
    fn observe(
        session: Arc<dyn AgentSession>,
        instance: SessionInstance,
        turn: &PendingAgentTurn,
    ) -> Self {
        let ended = matches!(session.status(), AgentStatus::Ended { .. });
        let waits = !ended && !turn.interrupt && session.waits_for_turn_choice(&turn.model_choice);
        let accepts = !ended
            && !waits
            && session.turn_choice_support(&turn.model_choice) == TurnChoiceSupport::Native;
        Self {
            session,
            instance,
            ended,
            waits,
            accepts,
        }
    }

    fn decide(
        &self,
        app: LockedFor<'_, AppState>,
        turn: &PendingAgentTurn,
        key: &TabKey,
    ) -> DeliveryPreflight {
        let same = app.session_instance_uses_choice(&self.instance, &turn.model_choice);
        if self.ended {
            return reopen_for_choice(&turn.model_choice, same);
        }
        if self.waits {
            return DeliveryPreflight::WaitingForTurnEnd;
        }
        if same || self.accepts {
            return DeliveryPreflight::Proceed { force_fresh: false };
        }
        if !turn.interrupt
            && app
                .entity_agents(&turn.owner)
                .ok()
                .and_then(|agents| agents.by_id(&turn.agent_id))
                .is_some_and(|agent| agent.working_since.is_some())
        {
            return DeliveryPreflight::Deferred;
        }
        if turn.interrupt {
            let provider_thread_id = app.recorded_resume_id(&turn.owner, &turn.agent_id);
            app.session_registry.log_if_agent_current(
                key,
                &self.session,
                &self.instance,
                LifecycleDiagnostic {
                    event: "interrupt_requested",
                    origin: "delivery_preflight_model_change",
                    reason: Some("replace_session_for_turn_choice"),
                    operation_id: turn.operation_id.as_deref(),
                    provider_thread_id: provider_thread_id.as_deref(),
                    caller: None,
                },
            );
            drop(app);
            if let Err(refused) = self.session.interrupt() {
                eprintln!("thread.post {}: interrupt refused: {refused}", turn.owner);
            }
        }
        DeliveryPreflight::Proceed { force_fresh: true }
    }
}

/// A fresh post can already name a new checkout while the snapshot still
/// names the old one. Resolve disagreements on Device before declining it.
fn lock_preflight<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    turn: &PendingAgentTurn,
    may_interrupt: bool,
) -> LockedFor<'a, AppState> {
    if may_interrupt {
        return state.lock_spawn(timer, &turn.tab_key(), &turn.owner, &turn.agent_id, |_| {
            true
        });
    }
    let app = state.lock_agent(timer, &turn.owner, &turn.agent_id);
    if device(&app) || app.entity_agent_snapshot_root(&turn.owner).as_ref() == Some(&turn.root) {
        return app;
    }
    drop(app);
    timer.lock(state)
}

/// Decide how one frozen turn reaches its exact captured destination.
pub(in crate::app) fn preflight_delivery(
    state: &Arc<AppMutex>,
    turn: &PendingAgentTurn,
    timer: &FrameTimer,
) -> DeliveryPreflight {
    let key = turn.tab_key();
    let mut observed: Option<SessionChoice> = None;
    let mut project_resume = false;
    for _ in 0..=3 {
        let app = if project_resume {
            timer.lock(state)
        } else {
            lock_preflight(state, timer, turn, turn.interrupt && observed.is_some())
        };
        if app.delivery_owner_held(&turn.owner) {
            return DeliveryPreflight::Deferred;
        }
        if !current_target(&app, turn) {
            return DeliveryPreflight::Declined;
        }
        let Some(tab) = app.session_registry.agent_snapshot(&key) else {
            // A project resume also depends on physical project availability.
            if !device(&app)
                && app.is_project_snapshot_conversation_owner(&turn.owner)
                && app
                    .recorded_resume_id(&turn.owner, &turn.agent_id)
                    .is_some()
            {
                project_resume = true;
                continue;
            }
            return cold_preflight(&app, turn);
        };
        let Some(instance) = tab.instance.filter(|instance| {
            tab.role.agent() == Some((turn.owner.as_str(), turn.agent_id.as_str()))
                && instance.entity_id == turn.owner
                && instance.agent_id == turn.agent_id
                && instance.conversation_id == turn.conversation_id
                && instance.checkout == turn.root.display().to_string()
        }) else {
            return DeliveryPreflight::Proceed { force_fresh: false };
        };
        if !tab.live {
            return reopen_for_choice(
                &turn.model_choice,
                app.session_instance_uses_choice(&instance, &turn.model_choice),
            );
        }
        if let Some(choice) = observed.as_ref().filter(|choice| {
            Arc::ptr_eq(&tab.session, &choice.session) && choice.instance == instance
        }) {
            return choice.decide(app, turn, &key);
        }
        drop(app);
        observed = Some(SessionChoice::observe(tab.session, instance, turn));
    }
    DeliveryPreflight::Deferred
}

fn reopen_for_choice(choice: &crate::models::ModelChoice, same: bool) -> DeliveryPreflight {
    DeliveryPreflight::Proceed {
        force_fresh: !same
            && !crate::harness::harness_for(choice.provider).resumes_with_choice_change(),
    }
}

/// Callers have already checked the queued router against its registered
/// owner, agent id, conversation binding, and scratch root.
fn exact_router_tab(
    owner: &str,
    agent_id: &str,
    role: &TabRole,
    instance: Option<&SessionInstance>,
) -> bool {
    crate::router::is_router_agent(agent_id)
        && role.agent() == Some((owner, agent_id))
        && instance.is_none()
}

fn exact_delivery_tab(
    owner: &str,
    agent_id: &str,
    conversation_id: &str,
    role: &TabRole,
    instance: Option<&SessionInstance>,
) -> bool {
    if crate::router::is_router_agent(agent_id) {
        exact_router_tab(owner, agent_id, role, instance)
    } else {
        instance.is_some_and(|instance| {
            instance.entity_id == owner
                && instance.agent_id == agent_id
                && instance.conversation_id == conversation_id
        })
    }
}

/// The one pipe from Build to a worktree's agent.
///
/// Ensures the tab exists, then hands the agent the turn it was queued with —
/// a value the carrier decides how to say, which for a PTY is the harness's own
/// submit key and bracketed paste framing and never a raw write with a
/// hardcoded `\r`. Which half of the text travels is decided by whether the tab
/// had to be spawned; a turn that says nothing at all is a start, and the tab
/// existing is the whole of it. Returns the tab's wire id and which half
/// travelled — a `Fresh` delivery is a new agent process, which the
/// conversation records as the start of a session.
pub(in crate::app) fn deliver(
    state: &Arc<AppMutex>,
    turn: &PendingAgentTurn,
    timer: &FrameTimer,
) -> Result<DeliveryOutcome, String> {
    let PendingAgentTurn {
        root,
        owner,
        agent_id,
        model_choice,
        choice_revision,
        interrupt,
        phase,
        say,
        ..
    } = turn;
    if let Some(unheard) = voice::refuse_unheard(state, turn, timer) {
        return Ok(unheard);
    }
    let force_fresh = match preflight_delivery(state, turn, timer) {
        DeliveryPreflight::Proceed { force_fresh } => force_fresh,
        DeliveryPreflight::Deferred => return Ok(DeliveryOutcome::Deferred),
        DeliveryPreflight::WaitingForTurnEnd => return Ok(DeliveryOutcome::WaitingForTurnEnd),
        DeliveryPreflight::Declined => return Ok(DeliveryOutcome::Delivered(None)),
    };
    let opened = ensure_agent_tab(
        state,
        root,
        AgentSpawnRequest {
            owner,
            agent_id,
            conversation_id: &turn.conversation_id,
            model_choice,
            force_fresh,
            phase,
        },
        timer,
    );
    let Some((ensured, spawned)) = (match opened {
        Ok(opened) => opened,
        Err(StartFailure::Deferred(_)) => return Ok(DeliveryOutcome::Deferred),
        Err(StartFailure::Refused(why)) => return Ok(DeliveryOutcome::Refused(why)),
        Err(StartFailure::Failed(error)) => return Err(error),
    }) else {
        return Ok(DeliveryOutcome::Delivered(None));
    };
    let wire_id = ensured.wire_id;
    let prompt = say.as_ref().map(|say| match spawned {
        Spawned::Fresh => say.cold.as_str(),
        Spawned::Warm => say.warm.as_str(),
    });
    if let Some(outcome) = compact_before_turn(state, turn, spawned, prompt, timer) {
        return Ok(outcome);
    }
    let key = turn.tab_key();
    // The handle comes out of the registry so the turn travels with the
    // app-wide state lock RELEASED: every RPC, every terminal pump and the idle
    // sweep wait on that lock, and how long a session takes to accept a turn is
    // its own business — a protocol write to a full pipe, an ack a harness
    // answers late, the exit-race wait below.
    let mut guard = lock_handoff(state, timer, turn);
    let (session, instance, legacy_payload, (kind, names), maintenance, recordings, clock_stops) = loop {
        let s = guard;
        if !current_target(&s, turn) {
            return Ok(DeliveryOutcome::Delivered(None));
        }
        let tab = s.session_registry.agent_snapshot(&key);
        if turn.operation_id.is_some() && tab.as_ref().is_none_or(|tab| !tab.live) {
            // The frozen target still exists, and no provider input was
            // attempted. Let the next admission reopen the session.
            return Ok(DeliveryOutcome::RetryBeforeHandoff {
                session_end: Some(
                    ensured
                        .end
                        .reason()
                        .unwrap_or(crate::app::runtime::sessions::SessionEndReason::Unknown),
                ),
            });
        }
        let tab = tab.ok_or(TAB_CLOSED_UNDER_A_TURN)?;
        if !tab.live
            || !exact_delivery_tab(
                owner,
                agent_id,
                &turn.conversation_id,
                &tab.role,
                tab.instance.as_ref(),
            )
        {
            return Ok(DeliveryOutcome::Delivered(None));
        }
        let device_wide = device(&s);
        let mut s = AgentWrite::reserved(state, timer, s);
        let legacy_payload = if !turn.reads_unread_thread() {
            None
        } else if device_wide {
            s.freeze_legacy_delivery(owner, agent_id)?
        } else {
            let pending = s.freeze_legacy_input(owner, agent_id)?;
            if pending
                .as_ref()
                .is_some_and(FrozenLegacyDelivery::has_attachments)
            {
                // Resolve physical paths only under Device. Check the same
                // target, tab and pending input again after changing scope.
                drop(s);
                guard = timer.lock(state);
                continue;
            }
            pending
        };
        let recordings = match Recordings::settle(&s, turn, legacy_payload) {
            Ok(recordings) => recordings,
            Err(unheard) => return Ok(unheard),
        };
        let legacy_payload = recordings.legacy_payload;
        // Every entry path reaches this point: native and legacy posts,
        // notices, reminders, catch-up, and starts with no existing text.
        // Slash commands must remain unadorned for the provider to parse.
        let kind = turn_kind(
            prompt.unwrap_or_default(),
            say.as_ref(),
            legacy_payload.as_ref().map(|frozen| &frozen.payload),
            model_choice.provider,
        );
        // Claim before the textless-turn guard, then release if pre-send
        // bookkeeping fails. Workspace claims perform no disk I/O.
        let names = NameRequests::claim(&mut s, owner, agent_id, kind, device_wide);
        if say.is_none() && names.is_empty() {
            return Ok(DeliveryOutcome::Delivered(Some((wire_id, spawned))));
        }
        if (names.agent || turn.reads_unread_thread())
            && s.store.is_some()
            && !handoff_still_current(
                &mut s,
                turn,
                device_wide,
                &tab.session,
                tab.instance.as_ref(),
            )
        {
            names.release(&mut s, owner, agent_id);
            return Ok(DeliveryOutcome::Delivered(None));
        }
        if let Err(outcome) = submit_legacy_input(&mut s, turn, legacy_payload.as_ref()) {
            names.release(&mut s, owner, agent_id);
            return Ok(outcome);
        }
        if let Some(instance) = tab.instance.as_ref() {
            s.session_registry.select_execution(&key, instance);
        }
        if let (true, Some(instance)) = (
            *interrupt && spawned == Spawned::Warm,
            tab.instance.as_ref(),
        ) {
            let provider_thread_id = s.recorded_resume_id(owner, agent_id);
            s.session_registry.log_if_agent_current(
                &key,
                &tab.session,
                instance,
                LifecycleDiagnostic {
                    event: "interrupt_requested",
                    origin: "deliver_warm_turn",
                    reason: Some("thread_post_interrupt"),
                    operation_id: turn.operation_id.as_deref(),
                    provider_thread_id: provider_thread_id.as_deref(),
                    caller: None,
                },
            );
        }
        let maintenance =
            turn.only_stall_maintenance(legacy_payload.as_ref().map(|legacy| &legacy.payload));
        if maintenance && tab.instance.is_some() {
            assert_agent(agent_id);
            s.begin_stall_nudge(owner, agent_id, &tab.session, spawned);
        }
        break (
            Arc::clone(&tab.session),
            tab.instance.clone(),
            legacy_payload,
            (kind, names),
            maintenance,
            (recordings.heard, recordings.withheld),
            s.delivery_queue.clock_stops(&key),
        );
    };
    let (heard, withheld) = recordings;
    if withheld {
        timer.lock(state).tell_held_recordings(owner, agent_id);
    }
    if *interrupt && spawned == Spawned::Warm {
        if let Err(refused) = session.interrupt() {
            eprintln!("thread.post {owner}: interrupt refused: {refused}");
        }
    }
    let reports_turn_boundaries = session.reports_turn_ends();
    let asks = turn_asks(
        say.as_ref(),
        legacy_payload.as_ref().map(|frozen| &frozen.payload),
    );
    // Paths a checkout's messages carry are relative to it.
    let recordings: Vec<_> = asks.recordings.iter().map(|path| root.join(path)).collect();
    let prompt = framed_turn(
        prompt.unwrap_or_default(),
        asks,
        legacy_payload.as_ref().map(|frozen| &frozen.payload),
        (kind, &names),
        model_choice.provider,
    );
    let mut native_turn = Turn::with_choice(prompt, model_choice.clone(), *choice_revision);
    if heard {
        native_turn.audio = recordings;
    }
    native_turn.operation_id = turn.operation_id.clone().or_else(|| {
        legacy_payload.as_ref().map(|payload| {
            let sequences = payload
                .payload
                .messages
                .iter()
                .map(|message| message.sequence.to_string())
                .collect::<Vec<_>>()
                .join(",");
            format!("@legacy/{sequences}")
        })
    });
    if let Err(error) = session.send_turn(&native_turn) {
        if !names.is_empty() {
            let app = if names.workspace.is_some() {
                timer.lock(state)
            } else {
                state.lock_agent(timer, owner, agent_id)
            };
            names.release(
                &mut AgentWrite::reserved(state, timer, app),
                owner,
                agent_id,
            );
        }
        // A harness that exits immediately still owns its tab: PTYs return EIO
        // once the child's side is closed, and the child closes it BEFORE the
        // OS makes its exit status reapable, so a single poll here races the
        // kernel. The bounded wait covers that lag; a genuinely wedged session
        // (live but unwritable) still surfaces its error.
        session.exited_within(crate::orchestrator::PROMPT_WRITE_EXIT_GRACE);
        if let Some(payload) = legacy_payload.as_ref() {
            let app = state.lock_agent(timer, owner, agent_id);
            if let Err(record_error) = AgentWrite::reserved(state, timer, app)
                .record_legacy_delivery_status(
                    owner,
                    agent_id,
                    payload,
                    crate::thread::MessageDeliveryStatus::Uncertain,
                )
            {
                eprintln!("record legacy delivery failure {owner}/{agent_id}: {record_error}");
            }
            if payload.has_attachments() {
                timer
                    .lock(state)
                    .tell_unconfirmed_recordings(Some(&turn.conversation_id));
            }
        }
        return Err(error.to_string());
    }
    record_command_activity(
        state,
        timer,
        turn,
        &session,
        instance.as_ref(),
        &native_turn.text,
    );
    // Keep the time of handoff even if recording the receipt takes a while.
    let now = now_rfc3339();
    let support = session.turn_receipt_support();
    let sent_operation = turn
        .operation_id
        .as_deref()
        .filter(|_| support == TurnReceiptSupport::Sent);
    let (mut app, may_consume_task) = lock_writeback(state, timer, turn, sent_operation);
    if let Some(payload) = legacy_payload
        .as_ref()
        .filter(|_| support == TurnReceiptSupport::Sent)
    {
        if let Err(error) = app.record_legacy_delivery_status(
            owner,
            agent_id,
            payload,
            crate::thread::MessageDeliveryStatus::Sent,
        ) {
            eprintln!("record legacy delivery status {owner}/{agent_id}: {error}");
        }
    }
    record_sent_operation_delivery(&mut app, turn, support, may_consume_task);
    let delivered = DeliveryOutcome::Delivered(Some((wire_id, spawned)));
    if let Some(instance) = instance.as_ref() {
        // A process can exit during receipt SQL while EOF is still queued.
        // Poll outside admission, then fence both the binding and the exact
        // session before restarting the clock. Keep the pre-handoff
        // counter across the send, receipt and poll to catch a final report
        // even if neither the binding nor the session changed.
        drop(app);
        let status = session.status();
        let (mut app, _) = lock_writeback(state, timer, turn, None);
        assert_agent(agent_id);
        if !app.agent_binding_exists(owner, agent_id, &turn.conversation_id)
            || !app.session_registry.mark_delivered_if_current(
                &key,
                &session,
                instance,
                status,
                std::time::Instant::now(),
            )
            || app.delivery_queue.clock_stops(&key) != clock_stops
        {
            return Ok(delivered);
        }
        record_delivered_turn_activity(
            state,
            &mut app,
            turn,
            instance,
            maintenance,
            reports_turn_boundaries,
            &now,
        );
    } else if crate::router::is_router_agent(agent_id) {
        assert_agent(agent_id);
        app.session_registry.mark_router_delivered_if_current(
            &key,
            &session,
            owner,
            agent_id,
            std::time::Instant::now(),
        );
    }
    Ok(delivered)
}

/// Submit only once the exact binding and live tab have been checked. The
/// same reservation protects them while SQLite checks the physical checkout.
fn submit_legacy_input(
    app: &mut AgentWrite<'_>,
    turn: &PendingAgentTurn,
    payload: Option<&FrozenLegacyDelivery>,
) -> Result<(), DeliveryOutcome> {
    let Some(payload) = payload else {
        return Ok(());
    };
    let raw = app.stored_checkout(&turn.owner);
    match app.submit_legacy_delivery(&turn.owner, &turn.agent_id, payload, || {
        #[cfg(test)]
        crate::app::transactions::save_probe::at_save_boundary();
        raw.is_some_and(|raw| AppState::canonical_root(&raw) == turn.root)
    }) {
        Ok(true) => Ok(()),
        Ok(false) => Err(DeliveryOutcome::Delivered(None)),
        Err(error) => {
            eprintln!(
                "submit legacy delivery {}/{}: {error}",
                turn.owner, turn.agent_id
            );
            Err(DeliveryOutcome::RetryBeforeHandoff { session_end: None })
        }
    }
}

/// Update turn activity under the same grant that checked for a concurrent completion.
fn record_delivered_turn_activity(
    state: &AppMutex,
    app: &mut AgentWrite<'_>,
    turn: &PendingAgentTurn,
    instance: &SessionInstance,
    maintenance: bool,
    reports_turn_boundaries: bool,
    now: &str,
) {
    if !reports_turn_boundaries {
        state
            .tabs()
            .working_turns()
            .delivered_to_terminal(&turn.tab_key(), &instance.id);
    }
    let PendingAgentTurn {
        owner, agent_id, ..
    } = turn;
    let was_working = app
        .entity_agents(owner)
        .ok()
        .and_then(|agents| agents.by_id(agent_id))
        .is_some_and(|agent| agent.working_since.is_some());
    if !maintenance {
        app.record_work_after_stall_maintenance(owner, agent_id, now);
    }
    if !reports_turn_boundaries {
        if was_working {
            app.record_agent_stall_activity_at(owner, agent_id, now);
        } else {
            app.record_agent_working_since(owner, agent_id, Some(now.to_owned()));
            app.observe_working_state(owner, true, now);
        }
    }
}

/// History reads and pre-send saves can outlive the filesystem observation
/// from lock_handoff. Probe the owner's raw path again under the same roster
/// grant, then check the binding and exact live process after reentry.
fn handoff_still_current(
    app: &mut AgentWrite<'_>,
    turn: &PendingAgentTurn,
    device_wide: bool,
    session: &Arc<dyn AgentSession>,
    instance: Option<&SessionInstance>,
) -> bool {
    let current = if device_wide {
        app.queued_agent_target_exists(turn)
    } else {
        let Some(raw) = app.stored_checkout(&turn.owner) else {
            return false;
        };
        app.delivery_root(&raw) == turn.root
            && app.stored_checkout(&turn.owner).as_ref() == Some(&raw)
            && app.agent_binding_exists(&turn.owner, &turn.agent_id, &turn.conversation_id)
    };
    current
        && app
            .session_registry
            .agent_snapshot(&turn.tab_key())
            .is_some_and(|tab| {
                tab.live
                    && Arc::ptr_eq(&tab.session, session)
                    && tab.instance.as_ref() == instance
                    && tab.role.agent() == Some((turn.owner.as_str(), turn.agent_id.as_str()))
                    && instance.is_none_or(|i| i.checkout == turn.root.display().to_string())
            })
}

fn record_sent_operation_delivery(
    app: &mut AgentWrite<'_>,
    turn: &PendingAgentTurn,
    support: TurnReceiptSupport,
    may_consume_task: bool,
) {
    assert_agent(&turn.agent_id);
    let Some(operation_id) = turn.operation_id.as_deref() else {
        app.agent_failures.forget_consumed(&turn.agent_id);
        return;
    };
    if support != TurnReceiptSupport::Sent {
        return;
    }
    match app.record_native_delivery_receipt(
        &turn.owner,
        &turn.agent_id,
        operation_id,
        crate::thread::MessageDeliveryStatus::Sent,
    ) {
        Ok(()) if !may_consume_task => {
            app.record_consumed_failure_operation(&turn.owner, &turn.agent_id, operation_id)
        }
        Ok(()) => app.consume_task_completion_operation(&turn.owner, &turn.agent_id, operation_id),
        Err(error) => eprintln!("record delivery status {operation_id}: {error}"),
    }
}

/// Which of the router's options the user tapped, named either by id or by
/// position — `None` when they typed an answer instead.
///
/// An id or an index that names nothing is refused rather than falling through
/// to the typed answer: a tap that misses is a tap the user thinks landed.
pub(in crate::app) fn chosen_option_id(
    capture: &crate::capture::Capture,
    params: &Value,
) -> Result<Option<String>, String> {
    if let Some(option_id) = params
        .get("option_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|option_id| !option_id.is_empty())
    {
        return Ok(Some(option_id.to_string()));
    }
    let Some(index) = params.get("option_index").and_then(Value::as_u64) else {
        return Ok(None);
    };
    capture
        .question
        .as_ref()
        .and_then(|question| question.option_at(index as usize))
        .map(|option| Some(option.id.clone()))
        .ok_or_else(|| format!("capture.answer: no option was offered at position {index}"))
}

impl AppState {
    // ---- Captures -------------------------------------------------------------

    // ---- Routing --------------------------------------------------------------

    /// The catch-up packet for one conversation: the last `limit` messages to
    /// and from the agent, read out of the store when the tail this process
    /// booted onto does not hold them.
    ///
    /// The gate is answered off two integers, so a conversation held whole —
    /// the common case, and every storeless test daemon — is byte-identical to
    /// what the tail alone said and touches no SQL. A store that cannot answer
    /// falls back to the tail-built packet: a starved packet is today's
    /// behaviour, and it is a far smaller loss than dropping the turn.
    ///
    /// `attachments_root` is for a reader that does not stand where the
    /// conversation's attachments were written — a project agent — and names
    /// the directory their relative paths are read from.
    pub(in crate::app) fn catch_up_packet(
        &self,
        thread: &crate::thread::Thread,
        limit: usize,
        attachments_root: Option<&std::path::Path>,
    ) -> String {
        thread.catch_up_markdown_for_reader_elsewhere(
            &self.catch_up_history(thread, limit),
            limit,
            attachments_root,
        )
    }

    /// The stored messages under `thread`'s resident tail that a catch-up of
    /// `limit` messages reaches — none when the tail alone holds them, and
    /// none when the store cannot be read, which is logged.
    pub(in crate::app) fn catch_up_history(
        &self,
        thread: &crate::thread::Thread,
        limit: usize,
    ) -> Vec<crate::thread::ThreadItem> {
        if !thread.catch_up_reaches_stored_history(limit) {
            return Vec::new();
        }
        let Some(store) = self.store.as_ref() else {
            return Vec::new();
        };
        store
            .thread_message_page(&thread.agent.id, limit)
            .unwrap_or_else(|error| {
                eprintln!(
                    "catch-up packet for {}: {error}; the resident tail is what it carries",
                    thread.agent.id
                );
                Vec::new()
            })
    }

    /// The cold prompt a turn is actually handed over with: the prompt and its
    /// protocol block, closed with the durable conversation.
    ///
    /// Composed here, at the drain, rather than where the turn was built:
    /// transitions hold a conversation and no store, and a packet baked when
    /// the turn was queued would miss whatever was said while it waited for
    /// the lock. An owner whose conversation has gone (an entity closed under
    /// a queued turn) is handed the prompt as it stands — the delivery gate
    /// above has the last word on whether it travels at all.
    pub(in crate::app) fn cold_prompt_with_catch_up(
        &self,
        owner: &str,
        agent_id: &str,
        cold: &str,
    ) -> String {
        self.closed_with_the_conversation(
            owner,
            agent_id,
            self.surface_prompt(owner, agent_id, cold),
        )
    }

    /// `prompt`, closed with the agent's durable conversation.
    fn closed_with_the_conversation(&self, owner: &str, agent_id: &str, prompt: String) -> String {
        let Ok(thread) = self.agent_conversation(owner, Some(agent_id)) else {
            return prompt;
        };
        let attachments_root = self.attachments_root_for_reader_elsewhere(owner);
        crate::orchestrator::append_durable_conversation(
            prompt,
            &self.catch_up_packet(
                thread,
                crate::orchestrator::CATCH_UP_MESSAGES,
                attachments_root.as_deref(),
            ),
        )
    }

    /// The cold prompt of a turn that carries its own conversation — a native
    /// operation, with the exact messages and the context they were accepted
    /// into — as it is handed over.
    ///
    /// Left as it was queued, but for a project agent's: a native post is how
    /// most of its turns arrive, and one that starts its process — the first
    /// after a restart, to an agent idle when the bridge went down — is the
    /// only time it can be told what it is and what was said. The context an
    /// operation carries leaves out every other operation's messages, and a
    /// process can start with nothing to resume — the move into the base
    /// starts a claude one fresh — so its prompt and the whole durable
    /// conversation follow the operation, the catch-up every other turn that
    /// opens a project agent carries. After the reviewer's words rather than
    /// before them: a provider reads a command only as the first thing it is
    /// sent. A turn that IS a command the provider owns goes byte-for-byte, as
    /// it always does.
    pub(in crate::app) fn cold_prompt_of_its_own(
        &self,
        owner: &str,
        agent_id: &str,
        provider: crate::models::AgentProvider,
        cold: &str,
    ) -> String {
        if crate::harness::harness_for(provider).requires_unadorned_command(cold) {
            return cold.to_string();
        }
        let Some(prompt) = self.project_surface_prompt(owner, agent_id) else {
            return cold.to_string();
        };
        // The project role prompt already includes the workspace protocol's standing notes.
        let cold = without_trailing_standing_notes(cold);
        self.closed_with_the_conversation(owner, agent_id, format!("{cold}\n\n{prompt}"))
    }

    /// The cold prompt the SURFACE gets. Every path that opens a conversation
    /// builds the coding one, because that is what an agent with a checkout
    /// needs; a project agent has none, so it is told what it is and what it
    /// can read instead. The swap is here because this is the one place every
    /// cold prompt passes through, and the only one that knows which agent the
    /// turn is for.
    fn surface_prompt(&self, owner: &str, agent_id: &str, cold: &str) -> String {
        self.project_surface_prompt(owner, agent_id)
            .unwrap_or_else(|| cold.to_string())
    }
}

#[cfg(test)]
mod router_identity_tests {
    use super::*;
    use crate::models::AgentProvider;

    fn role(owner: &str, agent_id: &str) -> TabRole {
        TabRole::Agent {
            owner: owner.into(),
            agent_id: agent_id.into(),
            provider: AgentProvider::Claude,
        }
    }

    #[test]
    fn a_router_tab_without_lineage_never_grants_another_owner_or_agent_delivery() {
        let router = "router-first";
        let matching = role("capture-first", router);
        let other_owner = role("capture-second", router);
        let other_agent = role("capture-first", "router-second");
        assert!(exact_delivery_tab(
            "capture-first",
            router,
            router,
            &matching,
            None
        ));
        assert!(!exact_delivery_tab(
            "capture-first",
            router,
            router,
            &other_owner,
            None
        ));
        assert!(!exact_delivery_tab(
            "capture-first",
            router,
            router,
            &other_agent,
            None
        ));
        assert!(!exact_delivery_tab(
            "run-first",
            "agent-first",
            "conversation-first",
            &role("run-first", "agent-first"),
            None,
        ));
        let invented_lineage = SessionInstance {
            id: "session-invented".into(),
            entity_id: "capture-first".into(),
            agent_id: router.into(),
            conversation_id: router.into(),
            checkout: "/scratch".into(),
        };
        assert!(!exact_delivery_tab(
            "capture-first",
            router,
            router,
            &matching,
            Some(&invented_lineage),
        ));
    }

    #[test]
    fn canonical_delivery_still_requires_the_captured_conversation() {
        let instance = SessionInstance {
            id: "session-first".into(),
            entity_id: "run-first".into(),
            agent_id: "agent-first".into(),
            conversation_id: "conversation-first".into(),
            checkout: "/checkout".into(),
        };
        let tab_role = role("run-first", "agent-first");
        assert!(exact_delivery_tab(
            "run-first",
            "agent-first",
            "conversation-first",
            &tab_role,
            Some(&instance),
        ));
        assert!(!exact_delivery_tab(
            "run-first",
            "agent-first",
            "conversation-replaced",
            &tab_role,
            Some(&instance),
        ));
    }
}

#[cfg(test)]
mod scoped_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AgentProvider;
    use crate::operation::OperationPayload;

    fn thread_saying(body: &str) -> OperationPayload {
        OperationPayload {
            start_sequence: 1,
            end_sequence: 1,
            messages: vec![serde_json::from_value(serde_json::json!({
                "id": "message-1",
                "sequence": 1,
                "updated_sequence": 1,
                "role": "user",
                "body": body,
                "created_at": "2026-11-02T09:00:00Z",
            }))
            .unwrap()],
            prior_context: String::new(),
            tells_sender_context: false,
            secret_environment: None,
        }
    }

    fn said_as(kind: MessageKind) -> TurnText {
        TurnText {
            kind: Some(kind),
            ..TurnText::reading_unread(AgentProvider::Claude)
        }
    }

    /// A turn Build wrote for one purpose keeps that purpose when it reads
    /// its unread thread (#958); only a bare provider command overrides it.
    #[test]
    fn a_turns_own_kind_wins_over_the_thread_it_reads() {
        let digest = said_as(MessageKind::IdleWorkspaces);
        let thread = thread_saying("Two workspaces are quiet.");
        assert_eq!(
            turn_kind("", Some(&digest), Some(&thread), AgentProvider::Claude),
            MessageKind::IdleWorkspaces
        );
        let unread = TurnText::reading_unread(AgentProvider::Claude);
        assert_eq!(
            turn_kind("", Some(&unread), Some(&thread), AgentProvider::Claude),
            MessageKind::Delivery
        );
        let command = thread_saying("/compact");
        assert_eq!(
            turn_kind("", Some(&digest), Some(&command), AgentProvider::Claude),
            MessageKind::ProviderCommand
        );
    }
}
