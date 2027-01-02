use super::super::sessions::SessionEndReason;
use super::super::stall_activity::is_stall_maintenance_message;
use super::compaction::has_qualified_compaction_command;
use crate::app::runtime::agents::scoped::drain::covers_turn;
use crate::app::scopes::{ScopeKey, ScopeMode};
use crate::app::{AppState, SettlingHandle, Spawned, TabKey};
use crate::models::ModelChoice;
use crate::operation::{OperationPayload, OperationReceipt};
use crate::orchestrator::{ActivePlan, ActiveRun, AgentTurn};
use crate::store::now_rfc3339;
use crate::timing::{FrameClock, LockedFor};
use std::collections::HashSet;
use std::sync::Arc;

/// An [`AgentTurn`] addressed to a worktree, waiting for the state lock to be
/// free.
///
/// Every lifecycle verb runs inside `state.lock().unwrap().dispatch(..)`, and
/// [`deliver`] takes that same lock and holds nothing while it blocks for
/// seconds spawning a cold harness. So a verb records what it wants said and
/// [`dispatch_frame`] — which holds the `Arc` and no guard — sends it the moment
/// the verb returns.
pub(in crate::app) struct PendingAgentTurn {
    /// Durable reviewer operation this turn delivers. Lifecycle turns predate
    /// operation receipts and carry none.
    pub(in crate::app) operation_id: Option<String>,
    /// Physical checkout captured when accepting the turn. Retry and
    /// recovery copy this identity even if a symlink now occupies its path.
    /// Only the owner's live path is resolved again before provider effects.
    pub(in crate::app) root: std::path::PathBuf,
    /// The plan/run whose lifecycle this turn moves.
    pub(in crate::app) owner: String,
    /// The agent that hears it. Entity-level work addresses the entity's first
    /// agent; a verb the rail addressed names the agent whose bubble was open.
    pub(in crate::app) agent_id: String,
    /// Canonical conversation binding captured with the addressed agent. A
    /// queued turn must not follow an agent id after that binding was removed
    /// or changed while the delivery sat outside the app lock.
    pub(in crate::app) conversation_id: String,
    pub(in crate::app) model_choice: ModelChoice,
    pub(in crate::app) choice_revision: u64,
    pub(in crate::app) interrupt: bool,
    /// What to say once the tab is open — `None` for a turn that only wants
    /// the agent there.
    ///
    /// "Start this agent" and "tell this agent something" are one job with one
    /// queue: the tab has to exist either way, and the spawn is the same spawn.
    /// The difference is whether anything is written into it afterwards.
    pub(in crate::app) say: Option<TurnText>,
    /// The phase recorded on the conversation's session lineage if the turn
    /// turns out to be cold — a cold delivery is a new agent process.
    pub(in crate::app) phase: &'static str,
    /// Whether `cold` is closed with the durable conversation — the catch-up
    /// packet and the previous completion report — when the turn is handed
    /// over.
    ///
    /// True for every turn addressed to an entity's conversation, false for
    /// the router's: a router is one decision long, works no conversation, and
    /// its prompt deliberately carries none.
    pub(in crate::app) wants_catch_up: bool,
    /// Whether this turn outlives a refusal of the request that queued it.
    ///
    /// False for almost everything: a turn speaks for a mutation, and a request
    /// that failed wrote no mutation to speak for.
    pub(in crate::app) survives_refusal: bool,
}

impl PendingAgentTurn {
    pub(in crate::app) fn for_delivery_operation(receipt: &OperationReceipt) -> Option<Self> {
        let delivery = receipt.delivery.as_ref()?;
        let payload = delivery.payload.as_ref()?;
        Some(Self {
            operation_id: Some(receipt.operation_id.clone()),
            // Recovery must not follow a symlink installed after acceptance.
            root: delivery.root.clone(),
            owner: delivery.owner_id.clone(),
            agent_id: delivery.agent_id.clone(),
            conversation_id: receipt.conversation_id.clone(),
            model_choice: delivery.model_choice.clone(),
            choice_revision: delivery.choice_revision,
            interrupt: delivery.interrupt,
            say: Some(TurnText::for_operation(
                payload,
                &receipt.operation_id,
                delivery.model_choice.provider,
            )),
            phase: "revive",
            wants_catch_up: false,
            survives_refusal: true,
        })
    }

    /// What this turn says, for a test that queued one that says something.
    #[cfg(test)]
    pub(in crate::app) fn said(&self) -> &TurnText {
        self.say.as_ref().expect("this turn carries text")
    }

    /// Whether the agent is TOLD anything once the tab is open. A turn that
    /// says nothing opens a harness and sends it nothing, so it promises the
    /// agent nothing to read.
    pub(in crate::app) fn says_something(&self) -> bool {
        self.say.is_some()
    }

    /// Whether this turn reads the agent's unread thread messages when it is
    /// sent — every line posted before it goes, not a snapshot taken when it
    /// was queued.
    pub(in crate::app) fn reads_unread_thread(&self) -> bool {
        self.operation_id.is_none() && self.wants_catch_up
    }

    /// Whether this turn was queued to hand over something the user said into
    /// the recorder. A turn that reads the unread thread learns that when it
    /// is sent.
    pub(in crate::app) fn must_be_heard(&self) -> bool {
        self.say
            .as_ref()
            .is_some_and(|say| say.attachments.must_be_heard)
    }

    /// Whether this turn has nothing to say but "read what is unread".
    pub(in crate::app) fn only_points_at_unread(&self) -> bool {
        self.reads_unread_thread()
            && self.say.as_ref().is_some_and(|say| {
                say.warm == TurnText::reading_unread(self.model_choice.provider).warm
            })
    }

    /// An automatic wake that does not itself advance the stalled-task clock.
    pub(in crate::app) fn is_stall_maintenance(&self) -> bool {
        matches!(self.phase, "stalled_tasks" | "task_custody")
            || self
                .say
                .as_ref()
                .is_some_and(|say| say.kind == Some(crate::agent_message::MessageKind::Restarted))
    }

    /// A maintenance wake can coalesce with unread work. Classify the input
    /// that actually travels instead of suppressing activity by phase alone.
    pub(in crate::app) fn only_stall_maintenance(
        &self,
        payload: Option<&OperationPayload>,
    ) -> bool {
        self.is_stall_maintenance()
            && payload
                .is_none_or(|payload| payload.messages.iter().all(is_stall_maintenance_message))
    }

    /// Whether sending this turn also delivers what `other` was queued to
    /// say: both read the same agent's unread thread, so one is enough.
    pub(in crate::app) fn carries(&self, other: &PendingAgentTurn) -> bool {
        self.reads_unread_thread()
            && other.reads_unread_thread()
            && (!self.is_stall_maintenance() || other.is_stall_maintenance())
            && self.owner == other.owner
            && self.tab_key() == other.tab_key()
    }

    /// The registry entry this turn is on its way to. The same key
    /// [`ensure_agent_tab`] will reserve, so a turn in the queue, a turn
    /// mid-delivery and a spawn in flight are all one agent's under one name.
    pub(in crate::app) fn tab_key(&self) -> TabKey {
        TabKey::agent(&self.root, &self.agent_id)
    }

    /// Address a run's turn to the run's worktree. Canonical, because the same
    /// worktree reaches the tab registry under several scope shapes.
    ///
    /// The turn goes to the run's primary agent, and mints one on a roster the
    /// human emptied: this is Build about to run something, and something Build
    /// runs must be heard by somebody.
    pub(in crate::app) fn for_run(owner: &str, active: &mut ActiveRun, turn: AgentTurn) -> Self {
        let choice = active.model_choice.clone().for_new_agent();
        let agent_id = active
            .agents
            .ensure_primary(owner, choice, &now_rfc3339())
            .id
            .clone();
        Self::for_run_agent(owner, &agent_id, active, turn)
    }

    /// The same, for a caller that knows which of the run's agents it means:
    /// `run.request_changes` addresses the agent whose conversation the
    /// reviewer was reading, and — when that is the first one — swaps the run's
    /// roster for its Task's so the comments land on the conversation the
    /// Task renders. Either way the turn must reach the run's OWN agent.
    pub(in crate::app) fn for_run_agent(
        owner: &str,
        agent_id: &str,
        active: &ActiveRun,
        turn: AgentTurn,
    ) -> Self {
        let agent = active
            .agents
            .by_id(agent_id)
            .expect("a run turn is addressed to one of its agents");
        PendingAgentTurn {
            operation_id: None,
            root: AppState::canonical_root(&active.worktree.path),
            owner: owner.to_string(),
            agent_id: agent_id.to_string(),
            conversation_id: agent.conversation_id().to_string(),
            model_choice: agent.choice.clone(),
            choice_revision: agent.choice_revision,
            interrupt: false,
            say: Some(TurnText {
                attachments: Default::default(),
                kind: None,
                cold: turn.cold,
                warm: turn.warm,
            }),
            phase: turn.phase,
            wants_catch_up: true,
            survives_refusal: false,
        }
    }

    /// Address a plan's turn to the primary checkout its planning agent runs
    /// in. `None` once the workspace is gone (approve/abandon drop it): a plan
    /// with no workspace has no agent, and every plan surface renders the empty
    /// state rather than a tab that cannot exist.
    pub(in crate::app) fn for_plan(
        owner: &str,
        active: &ActivePlan,
        turn: AgentTurn,
    ) -> Option<Self> {
        let workspace = active.workspace.as_ref()?;
        let agent_id = active.agents.sole().id.clone();
        Some(PendingAgentTurn {
            operation_id: None,
            root: AppState::canonical_root(&workspace.checkout),
            owner: owner.to_string(),
            conversation_id: active.agents.sole().conversation_id().to_string(),
            model_choice: active.agents.sole().choice.clone(),
            choice_revision: active.agents.sole().choice_revision,
            interrupt: false,
            agent_id,
            say: Some(TurnText {
                attachments: Default::default(),
                kind: None,
                cold: turn.cold,
                warm: turn.warm,
            }),
            phase: turn.phase,
            wants_catch_up: true,
            survives_refusal: false,
        })
    }
}

/// The two halves of one turn's text: which one travels is decided by whether
/// the tab had to be spawned to hear it.
///
/// `cold` carries the full run context, because an agent that was just started
/// has none to read the words into; `warm` is the bare instruction, because a
/// live agent is already in the conversation and everything said to it is
/// already durable on the thread and included in the delivered prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::app) struct TurnText {
    pub(in crate::app) cold: String,
    pub(in crate::app) warm: String,
    /// Where the agent answers and which Build tools the words name, decided
    /// from the operation the turn delivers. A turn that reads the unread
    /// thread learns its own when it is sent.
    pub(in crate::app) attachments: crate::agent_message::TurnAttachments,
    /// What kind of message the text is, decided where it was rendered from
    /// an operation. `None` reads it from the text: a provider command the
    /// harness parses travels bare, anything else as a delivery.
    pub(in crate::app) kind: Option<crate::agent_message::MessageKind>,
}

impl TurnText {
    /// The turn that sends an agent on `provider` to its unread thread: the
    /// nudge, wrapped for a cold agent in the conversation protocol. What the
    /// thread attaches is learned when the turn is sent.
    pub(in crate::app) fn reading_unread(provider: crate::models::AgentProvider) -> TurnText {
        let nudge = crate::orchestrator::new_thread_messages_prompt(provider);
        TurnText {
            attachments: Default::default(),
            kind: None,
            cold: crate::orchestrator::conversation_prompt(&nudge),
            warm: nudge,
        }
    }

    /// Both halves of the turn that delivers `payload` as `operation_id` to
    /// `provider`, with what the payload attaches.
    pub(in crate::app) fn for_operation(
        payload: &crate::operation::OperationPayload,
        operation_id: &str,
        provider: crate::models::AgentProvider,
    ) -> TurnText {
        TurnText {
            attachments: payload.turn_attachments(),
            kind: Some(payload.message_kind(provider)),
            cold: payload.delivery_prompt(operation_id, true, provider),
            warm: payload.delivery_prompt(operation_id, false, provider),
        }
    }
}

/// The live implementation a Task's conversation actually speaks to: the
/// Task owns the words, its implementation owns the checkout and the PTY they
/// have to reach. Read off the run before the Task is taken out of the map, so
/// the agent can be woken — or brought back — without borrowing it again.
pub(in crate::app) struct ImplementationTarget {
    pub(in crate::app) run_id: String,
    pub(in crate::app) worktree_path: std::path::PathBuf,
    pub(in crate::app) agent_id: String,
    pub(in crate::app) model_choice: ModelChoice,
    pub(in crate::app) choice_revision: u64,
}

pub(in crate::app) enum DeliveryOutcome {
    Delivered(Option<(String, Spawned)>),
    /// No provider turn has started. The durable intent is safe to queue.
    Deferred,
    /// A transient fault before provider input needs a scheduled retry.
    RetryBeforeHandoff {
        /// The end of the exact session ensured for this native turn.
        /// Legacy submission errors carry no session end.
        session_end: Option<SessionEndReason>,
    },
    /// A live model change must wait for this session's open turn to finish.
    WaitingForTurnEnd,
    /// The agent's session was not running, and starting one was refused
    /// before anything started: the installed CLI cannot run its model. The
    /// sentence says so to the person who chose it. Certainly not delivered.
    Refused(String),
    /// The turn would have handed over a voice message the agent's connection
    /// cannot pass on, so nothing was sent and its session was left alone. The
    /// recording stays with its message. The sentence says why.
    Unheard(String),
}

/// In-memory restart history for one queued native message.
#[derive(Clone, Copy, Default)]
pub(in crate::app) struct StartupRetries {
    provider_exits: u8,
    unknown_exits: Option<u8>,
}

const STARTUP_EXIT_LIMIT: u8 = 3;

impl StartupRetries {
    pub(super) fn note(&mut self, end: SessionEndReason) {
        match end {
            SessionEndReason::ProviderExit => self.provider_exits += 1,
            SessionEndReason::Unknown => *self.unknown_exits.get_or_insert(0) += 1,
            SessionEndReason::RequestedStop | SessionEndReason::BridgeShutdown => {}
        }
    }

    pub(super) fn next_provider_exit_reaches_limit(self) -> bool {
        self.provider_exits == STARTUP_EXIT_LIMIT - 1
    }

    pub(super) fn provider_limit_reached(self) -> bool {
        self.provider_exits >= STARTUP_EXIT_LIMIT
    }

    pub(super) fn is_paused(self) -> bool {
        self.unknown_exits
            .is_some_and(|exits| exits >= STARTUP_EXIT_LIMIT)
    }

    pub(super) fn preserves_order(self) -> bool {
        self.provider_exits != 0 || self.unknown_exits.is_some()
    }

    pub(super) fn resume(&mut self) {
        // Keep the ordering claim through the newly granted attempts.
        self.unknown_exits = Some(0);
    }
}

pub(in crate::app) enum DeliveryPreflight {
    Proceed { force_fresh: bool },
    Deferred,
    WaitingForTurnEnd,
    Declined,
}

/// The turns one lock acquisition took off the queue, on their way to their
/// agents.
///
/// A frame answers the moment its own state change is durable, so the queue is
/// taken here and delivered somewhere else. The owners are marked in flight
/// under the SAME acquisition that empties the queue, so there is no instant in
/// which a queued turn is invisible to the idle sweep and its entity looks
/// agentless.
/// The batch OWES those marks back. Each turn settles its own as it lands, and
/// [`Drop`] settles whatever is left, because an owner still marked in flight is
/// spared by the idle sweep forever — a run left Working with no agent and
/// nothing in the daemon able to demote it.
///
/// A mark travels with the turn it was taken for, so the turn that landed is
/// the only one whose mark can be given back. Found by owner instead, a batch
/// carrying two turns for one owner on two agents could settle the OTHER
/// agent's mark and leave its undelivered turn reading as absent.
pub(in crate::app) struct PendingTurns {
    pub(in crate::app) turns: std::collections::VecDeque<(PendingAgentTurn, TurnMark)>,
    pub(in crate::app) state: SettlingHandle,
    pub(in crate::app) clock: Arc<FrameClock>,
}

impl PendingTurns {
    pub(in crate::app) fn is_empty(&self) -> bool {
        self.turns.is_empty()
    }
    pub(in crate::app) fn next_turn(&mut self) -> Option<(PendingAgentTurn, TurnMark)> {
        self.turns.pop_front()
    }

    /// A notice (or another input) already taken in the same batch must wait
    /// behind the retried message. Keep other checkouts moving.
    pub(super) fn requeue(
        &mut self,
        app: &mut AppState,
        retry: PendingAgentTurn,
        startup_retries: StartupRetries,
    ) {
        if !startup_retries.preserves_order() {
            app.delivery_queue.requeue(retry, startup_retries);
            return;
        }
        let key = retry.tab_key();
        let mut followers = Vec::new();
        let mut next = std::collections::VecDeque::new();
        for (turn, mark) in std::mem::take(&mut self.turns) {
            if turn.owner == retry.owner
                && turn.conversation_id == retry.conversation_id
                && turn.tab_key() == key
            {
                followers.push((turn, mark.startup_retries));
                mark.settle(app);
            } else {
                next.push_back((turn, mark));
            }
        }
        self.turns = next;
        app.delivery_queue
            .requeue_startup(retry, startup_retries, followers);
    }
}

impl Drop for PendingTurns {
    fn drop(&mut self) {
        let undelivered = std::mem::take(&mut self.turns);
        if undelivered.is_empty() {
            return;
        }
        self.state.settle(|app| {
            for (_, mark) in undelivered {
                mark.settle(app);
            }
        });
    }
}

pub(in crate::app) struct TurnMark {
    ticket: Option<super::queue::DeliveryTicket>,
    state: SettlingHandle,
    pub(super) startup_retries: StartupRetries,
}

impl TurnMark {
    fn new(
        ticket: super::queue::DeliveryTicket,
        state: SettlingHandle,
        startup_retries: StartupRetries,
    ) -> Self {
        Self {
            ticket: Some(ticket),
            state,
            startup_retries,
        }
    }
    pub(in crate::app) fn settle(mut self, app: &mut AppState) {
        if let Some(ticket) = self.ticket.take() {
            app.delivery_queue.settle(ticket);
        }
    }
}

impl Drop for TurnMark {
    fn drop(&mut self) {
        let Some(ticket) = self.ticket.take() else {
            return;
        };
        self.state
            .settle(move |app| app.delivery_queue.settle(ticket));
    }
}

/// What a delivery reports when the tab it just ensured is already gone.
pub(in crate::app) const TAB_CLOSED_UNDER_A_TURN: &str =
    "the agent tab closed before its turn could be delivered";

/// What a start says on its agent when the entity's session is over and no
/// harness is opened for it — the third answer to a start, beside "live" and
/// a spawn that failed.
pub(in crate::app) const AGENT_START_DECLINED_SESSION_OVER: &str =
    crate::agent::START_DECLINED_SESSION_OVER;

/// Why a screen the spawn was supposed to fill is closed instead.
///
/// Both screens [`ensure_agent_tab`] may be holding — the retained grid of the
/// session being replaced, and the one clients that mounted the Agent tab early
/// are waiting on — exist to be carried onto the new session's screen. A
/// session with no terminal has none, so there is nothing to carry them to and
/// the carry would drop their clients silently: attached to a grid nothing will
/// ever paint, waiting on a basement that is never coming.
///
/// So they are told, the way [`AppState::retire_agent`] and the orphan reaper
/// tell one. The rail reads `has_terminal: false` off the digest by then and
/// stops offering the terminal; this is what closes the door for a client that
/// was already through it.
pub(in crate::app) const NO_TERMINAL_LEFT: &str = "no_terminal";

/// Why a screen a spawn was holding is closed when that spawn never opened.
///
/// The reservation takes the dead session's tab out of the registry and keeps
/// its grid, telling the clients on it NOTHING, because they are about to be
/// handed to the session replacing it. A spawn that fails has nobody to hand
/// them to, and the grid it is holding is in no registry for a reaper or a
/// close to reach: they are told here or they are told never.
pub(in crate::app) const SPAWN_NEVER_OPENED: &str = "spawn_failed";

/// Whether `turn` is held behind a compaction its agent asked for: it does not
/// interrupt, and its agent is one of `compacting_first`.
fn waits_for_compaction(compacting_first: &[(String, String)], turn: &PendingAgentTurn) -> bool {
    !turn.interrupt
        && compacting_first
            .iter()
            .any(|(owner, agent_id)| *owner == turn.owner && *agent_id == turn.agent_id)
}

// Address a queued turn even when two records share a tab or conversation.
#[derive(Eq, Hash, PartialEq)]
struct DrainTarget {
    tab: TabKey,
    owner: String,
    conversation: String,
}

impl From<&PendingAgentTurn> for DrainTarget {
    fn from(turn: &PendingAgentTurn) -> Self {
        Self {
            tab: turn.tab_key(),
            owner: turn.owner.clone(),
            conversation: turn.conversation_id.clone(),
        }
    }
}

impl LockedFor<'_, AppState> {
    /// Verify coverage against the live grant, then remove turns and issue
    /// their tickets before this guard can be released.
    pub(in crate::app) fn take_pending_turns(&mut self) -> PendingTurns {
        if self
            .reservation()
            .covers(&ScopeKey::Device, ScopeMode::Exclusive)
        {
            return self.take_device_turns();
        }
        let context = self.read_context.load_full();
        let allowed = self.delivery_targets(|turn| {
            !self.delivery_turn_held(turn) && covers_turn(self, context.as_deref(), turn)
        });
        self.take_unheld_turns(|turn| !allowed.contains(&DrainTarget::from(turn)))
    }
}

impl AppState {
    /// Every agent whose compaction waits for its current turn to end, whose
    /// session reports that end, so its status pump can release a turn held
    /// behind the compaction, and can still take the compaction then. A
    /// failed compaction extension withdraws the command and ends the hold:
    /// Pi's telemetry reports nothing after it fails.
    fn compactions_held_for_turn_end(&self) -> Vec<(String, String)> {
        self.compactions
            .waiting_for_turn()
            .into_iter()
            .filter(|(owner, agent_id)| {
                self.live_agent_session(owner, agent_id)
                    .is_some_and(|session| {
                        session.reports_turn_ends()
                            && has_qualified_compaction_command(session.as_ref())
                    })
            })
            .collect()
    }

    pub(in crate::app) fn held_delivery_owners(&self) -> std::collections::HashSet<String> {
        self.runs
            .keys()
            .chain(self.plans.keys())
            .filter(|owner| self.delivery_owner_held(owner))
            .cloned()
            .collect()
    }

    pub(in crate::app) fn delivery_turn_held(&self, turn: &PendingAgentTurn) -> bool {
        self.lifecycle_claims.holds_entity(&turn.owner)
            || self.suspended_workspace_at(&turn.root).is_some()
            || self.workspace_claims.reclaim_contains(&turn.root)
            || self.checkout_removal_blocks_writers(&turn.root)
            || self.session_registry.reset_fenced(&turn.conversation_id)
            || ((self.plans.contains_key(&turn.owner) || self.runs.contains_key(&turn.owner))
                && self.delivery_owner_held(&turn.owner))
    }

    fn delivery_targets(
        &self,
        include: impl Fn(&PendingAgentTurn) -> bool,
    ) -> HashSet<DrainTarget> {
        self.delivery_queue
            .drain_candidates()
            .filter(|turn| include(turn))
            .map(DrainTarget::from)
            .collect()
    }

    /// Direct fixtures own the entire state without a timed guard.
    #[cfg(test)]
    pub(in crate::app) fn take_pending_turns(&mut self) -> PendingTurns {
        self.take_device_turns()
    }

    pub(in crate::app) fn take_comment_workspace_resumes(&mut self) -> Vec<PendingAgentTurn> {
        self.delivery_queue
            .take_comment_resumes(|turn| self.workspace_claims.suspension_contains(&turn.root))
    }

    fn take_device_turns(&mut self) -> PendingTurns {
        // Retry stopped agents once when a reported reset is due. Remembered
        // limits never gate delivery: account, credit, and model changes can
        // make a request succeed before that reset.
        self.release_due_usage_limits();
        let held = self.delivery_targets(|turn| self.delivery_turn_held(turn));
        self.take_unheld_turns(|turn| !held.is_empty() && held.contains(&DrainTarget::from(turn)))
    }

    fn take_unheld_turns(&mut self, hold: impl Fn(&PendingAgentTurn) -> bool) -> PendingTurns {
        let compacting_first = self.compactions_held_for_turn_end();
        // A non-interrupting turn for an agent whose compaction waits for its
        // current turn waits too, so the compaction goes ahead of it. Keyed on
        // the request, not on `working_since`: a report closes the thread's
        // turn while the provider's runs on. The status pump releases it on
        // the turn's last snapshot, and a session end withdraws it. A session
        // with no status pump is never held: nothing would release it.
        let mut ready = self.delivery_queue.take_ready_for_delivery(|turn| {
            hold(turn) || waits_for_compaction(&compacting_first, turn)
        });
        for entry in &mut ready {
            let turn = &mut entry.turn;
            self.forget_agent_start_error(&turn.owner, &turn.agent_id);
            let Some(say) = turn.say.as_mut() else {
                continue;
            };
            say.cold = if turn.wants_catch_up {
                self.cold_prompt_with_catch_up(&turn.owner, &turn.agent_id, &say.cold)
            } else {
                self.cold_prompt_of_its_own(
                    &turn.owner,
                    &turn.agent_id,
                    turn.model_choice.provider,
                    &say.cold,
                )
            };
        }
        let state = self.settling_handle();
        let mut turns = std::collections::VecDeque::with_capacity(ready.len());
        for entry in ready {
            let ticket = self.delivery_queue.start(&entry.turn);
            let mark = TurnMark::new(ticket, state.clone(), entry.startup_retries);
            turns.push_back((entry.turn, mark));
        }
        PendingTurns {
            turns,
            state,
            clock: Arc::clone(&self.frame_clock),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::TurnText;
    use crate::models::AgentProvider;

    /// Both halves of the read-your-thread turn name the reporting tool as
    /// the agent's harness does, and the cold half opens on the warm one.
    #[test]
    fn reading_unread_speaks_to_the_agents_harness() {
        let turn = TurnText::reading_unread(AgentProvider::Pi);
        assert!(turn.warm.contains("`post_thread_message`"), "{}", turn.warm);
        assert!(!turn.warm.contains("mcp__build__"), "{}", turn.warm);
        assert!(turn.cold.starts_with(&turn.warm), "{}", turn.cold);
        assert!(turn.cold.contains("Build conversation protocol"));
        assert_eq!(turn.kind, None);
        assert_eq!(turn.attachments, Default::default());

        let claude = TurnText::reading_unread(AgentProvider::Claude);
        assert!(claude.warm.contains("`mcp__build__post_thread_message`"));
    }
}
