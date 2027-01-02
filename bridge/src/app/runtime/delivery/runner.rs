use super::super::sessions::SessionEndReason;
#[cfg(test)]
#[path = "settlement_probe.rs"]
pub(in crate::app) mod settlement_probe;
#[cfg(test)]
mod tests;

use super::compaction::{send_compaction, CompactionSend};
use crate::app::runtime::agents::scoped::{drain, spawn::device};
use crate::app::runtime::busy_ticks::BackgroundAdmission;
#[cfg(test)]
use crate::app::scopes::{ScopeTraceContext, ScopeTracePhase};
use crate::app::transactions::AgentWrite;
use crate::app::{
    deliver, AppMutex, AppState, DeliveryOutcome, PendingAgentTurn, PendingTurns,
    AGENT_START_DECLINED_SESSION_OVER,
};
use crate::operation::OperationStatus;
use crate::timing::{FrameClock, FrameTimer, LockedFor, Priority, WaitTimer};
use crate::update::AdmissionLease;
use std::sync::Arc;
use std::time::Duration;

/// Sending the queued turns, off the frame that queued them.
///
/// DELIBERATE, and the whole of spec step 2: a cold delivery spawns a harness
/// and waits on its readiness for up to [`HARNESS_READY_GRACE`], and the
/// browser gives up at twelve seconds. The verb's own state change is durable
/// before the queue is even taken, so nothing about the reply depends on the
/// agent being up. What the delivery does reaches the browser the way every
/// other background outcome does: the entity's own record
/// ([`AppState::record_agent_session_start_in`],
/// [`AppState::record_agent_delivery_failure`]) and a push invalidation.
///
/// [`HARNESS_READY_GRACE`]: crate::orchestrator::HARNESS_READY_GRACE
pub(in crate::app) struct DeliveryRunner;

/// A periodic producer can retry handoff without keeping its write grant or
/// joining the scope queue on each attempt.
#[derive(Default)]
pub(in crate::app) struct BackgroundDrain {
    pending: bool,
    discovery: BackgroundAdmission,
    claim: BackgroundAdmission,
}

impl BackgroundDrain {
    pub(in crate::app) fn request(&mut self) {
        self.pending = true;
    }

    pub(in crate::app) fn run(
        &mut self,
        state: &Arc<AppMutex>,
        clock: &Arc<FrameClock>,
        discover: &'static str,
        claim: &'static str,
    ) {
        if self.pending {
            self.pending = !self.try_run(state, clock, discover, claim);
        }
    }

    fn try_run(
        &mut self,
        state: &Arc<AppMutex>,
        clock: &Arc<FrameClock>,
        discover: &'static str,
        claim: &'static str,
    ) -> bool {
        let Ok(lease) = try_update_lease(state) else {
            return false;
        };
        let timer = clock.frame(discover);
        let Some(app) = self
            .discovery
            .framed_scoped(state, &timer, drain::discovery_set())
        else {
            return false;
        };
        let Some(required) = drain::missing_batch_scope(&app) else {
            self.claim.clear(claim);
            DeliveryRunner::drain_claimed(state, &timer, app, lease);
            return true;
        };
        drop(app);
        drop(timer);
        let timer = clock.frame(claim);
        let Some(app) = self.claim.framed_scoped(state, &timer, required) else {
            return false;
        };
        if drain::missing_batch_scope(&app).is_some() {
            return false;
        }
        DeliveryRunner::drain_claimed(state, &timer, app, lease);
        true
    }

    pub(in crate::app) fn delay(&mut self, idle: Duration) -> Duration {
        let delay = self.discovery.delay(idle).min(self.claim.delay(idle));
        if self.pending {
            delay.min(Duration::from_millis(100))
        } else {
            delay
        }
    }
}

fn try_update_lease(state: &AppMutex) -> Result<Option<AdmissionLease>, ()> {
    state
        .update_admission()
        .map(|gate| gate.try_enter().ok_or(()))
        .transpose()
}

impl DeliveryRunner {
    /// Discover and claim whatever the verbs that just ran queued, charging
    /// admission to `timer`, and deliver it off this thread. The one call every
    /// path that queues a turn makes once its own state change is durable.
    ///
    /// A turn left settling (a task notice waiting out its window) has
    /// nothing else to drain it when the window ends, so the same acquisition
    /// asks for a wake then.
    pub(in crate::app) fn drain(state: &Arc<AppMutex>, timer: &FrameTimer) {
        #[cfg(test)]
        timer.mark_request("delivery_admission_start");
        let Ok(lease) = try_update_lease(state) else {
            // The turns remain in the queue until admission reopens.
            return;
        };
        Self::drain_admitted(state, timer, lease);
    }

    /// Claim queued work using an admission already held by the complete RPC.
    /// The caller retains its original lease through the reply; background
    /// delivery and compaction own this clone until their work finishes.
    pub(in crate::app) fn drain_admitted(
        state: &Arc<AppMutex>,
        timer: &FrameTimer,
        lease: Option<AdmissionLease>,
    ) {
        // Attribute the drain to the request that entered it, including when
        // the batch picks up turns that earlier requests queued.
        #[cfg(test)]
        let _scope_trace = ScopeTraceContext::current().map(|mut context| {
            context.phase = ScopeTracePhase::Delivery;
            context.enter()
        });
        let app = match drain::claim(state, timer, drain::discover(state, timer)) {
            Ok(app) => app,
            Err(reason) => {
                // An already committed turn may have no other caller
                // coming to drain it. Retry from fresh admission.
                eprintln!("delivery drain: {reason}");
                Self::wake_at(
                    state,
                    timer,
                    std::time::Instant::now(),
                    SETTLE_WAKE_METHOD,
                    |_, _| {},
                );
                return;
            }
        };
        Self::drain_claimed(state, timer, app, lease);
    }

    fn drain_claimed(
        state: &Arc<AppMutex>,
        timer: &FrameTimer,
        mut app: LockedFor<'_, AppState>,
        lease: Option<AdmissionLease>,
    ) {
        let global = device(&app);
        let resumes = app.take_comment_workspace_resumes();
        if !global && app.delivery_queue.is_idle() && resumes.is_empty() {
            return;
        }
        // An agent with a queued turn sends its own compaction first.
        let compactions = if global {
            app.take_ready_compactions()
        } else {
            Vec::new()
        };
        let turns = app.take_pending_turns();
        let settle_wake = app.delivery_queue.settle_wake_due();
        let usage_limit_wake = if global {
            app.usage_limit_wake_due()
        } else {
            None
        };
        drop(app);
        if let Some(at) = settle_wake {
            DeliveryRunner::wake_at(state, timer, at, SETTLE_WAKE_METHOD, |app, at| {
                app.delivery_queue.settle_wake_fired(at)
            });
        }
        // Wake once at a reported reset to retry agents stopped by that limit.
        if let Some(at) = usage_limit_wake {
            let wait = at - time::OffsetDateTime::now_utc();
            let wait = std::time::Duration::try_from(wait).unwrap_or_default();
            DeliveryRunner::wake_at(
                state,
                timer,
                std::time::Instant::now() + wait,
                USAGE_LIMIT_WAKE_METHOD,
                |_, _| {},
            );
        }
        DeliveryRunner::spawn_compactions(state, timer, compactions, lease.clone());
        Self::spawn_comment_resumes(state, timer, resumes, lease.clone());
        DeliveryRunner::spawn(state, turns, lease);
    }

    fn spawn_comment_resumes(
        state: &Arc<AppMutex>,
        timer: &FrameTimer,
        resumes: Vec<PendingAgentTurn>,
        lease: Option<AdmissionLease>,
    ) {
        if resumes.is_empty() {
            return;
        }
        let state = Arc::clone(state);
        let clock = Arc::clone(timer.clock());
        let restore = move || {
            let timer = clock.frame("workspace.comment_resume");
            for turn in resumes {
                let app = timer.lock(&state);
                AgentWrite::reserved(&state, &timer, app).resume_workspace_for_comment(&turn);
            }
            Self::drain_admitted(&state, &timer, lease);
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn_blocking(restore);
        } else {
            restore();
        }
    }

    /// Send the compactions agents asked for that a drain took, off this
    /// thread the way a turn is sent, and return at once. With no runtime
    /// under it they are sent here.
    fn spawn_compactions(
        state: &Arc<AppMutex>,
        timer: &FrameTimer,
        compactions: Vec<CompactionSend>,
        lease: Option<AdmissionLease>,
    ) {
        if compactions.is_empty() {
            return;
        }
        let send_all = {
            let queued_since = WaitTimer::start();
            let state = Arc::clone(state);
            let clock = Arc::clone(timer.clock());
            #[cfg(test)]
            let scope_trace = ScopeTraceContext::current();
            move || {
                #[cfg(test)]
                let _scope_trace = scope_trace.map(|context| context.enter());
                let timer = clock
                    .queued_since(Priority::Foreground, queued_since)
                    .start(AGENT_DELIVERY_METHOD);
                for compaction in compactions {
                    send_compaction(&state, &timer, compaction);
                }
                // A drain that found the ticket still held left later work
                // queued. Dropping the last send makes that work eligible.
                Self::drain_admitted(&state, &timer, lease);
            }
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            send_all();
            return;
        };
        let sending = runtime.spawn_blocking(send_all);
        runtime.spawn(async move {
            if let Err(joined) = sending.await {
                eprintln!("requested compaction failed: {joined}");
            }
        });
    }

    /// Drain again at `at`, on a timer of the runtime's. Holds the state
    /// weakly: a daemon shutting down is not kept alive for a notice.
    ///
    /// With no runtime under it there is no timer to set, and the synchronous
    /// tests end the window by hand instead.
    fn wake_at(
        state: &Arc<AppMutex>,
        timer: &FrameTimer,
        at: std::time::Instant,
        method: &'static str,
        fired: fn(&mut AppState, std::time::Instant),
    ) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let state = Arc::downgrade(state);
        let clock = Arc::clone(timer.clock());
        runtime.spawn(async move {
            tokio::time::sleep_until(tokio::time::Instant::from_std(at)).await;
            // The app mutex is a blocking lock, and a runtime worker must not
            // wait on it behind a slow frame.
            let drained = tokio::task::spawn_blocking(move || {
                let Some(state) = state.upgrade() else {
                    return;
                };
                let timer = clock.frame(method);
                fired(&mut drain::discover(&state, &timer), at);
                DeliveryRunner::drain(&state, &timer);
            });
            if let Err(joined) = drained.await {
                eprintln!("{method} failed: {joined}");
            }
        });
    }

    /// Deliver `turns` on a thread of the runtime's, and return at once.
    ///
    /// With no runtime under it — the synchronous unit tests — there is no
    /// thread to hand the work to and it runs here, which is the same
    /// delivery, made on the caller's time.
    ///
    /// The delivery is JOINED by a task of its own rather than detached, so a
    /// delivery that panicked, or one a shutting-down runtime never ran, says
    /// so on the log instead of vanishing. Either way the batch's in-flight
    /// marks come back with it: [`PendingTurns`] settles what it owes on drop.
    ///
    /// The blocking half is submitted BEFORE the joiner, and not from inside
    /// it: a single-threaded runtime runs a spawned task only when something
    /// awaits, and a delivery that waited for its caller to await would be a
    /// delivery that never left the frame.
    pub(in crate::app) fn spawn(
        state: &Arc<AppMutex>,
        turns: PendingTurns,
        lease: Option<AdmissionLease>,
    ) {
        if turns.is_empty() {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            let _lease = lease;
            DeliveryRunner::run(state, turns);
            return;
        };
        let state = Arc::clone(state);
        let queued_since = WaitTimer::start();
        #[cfg(test)]
        let scope_trace = ScopeTraceContext::current();
        let delivering = runtime.spawn_blocking(move || {
            let _lease = lease;
            #[cfg(test)]
            let _scope_trace = scope_trace.map(|context| context.enter());
            #[cfg(test)]
            let _background = settlement_probe::background();
            DeliveryRunner::run_queued(&state, turns, queued_since)
        });
        runtime.spawn(async move {
            if let Err(joined) = delivering.await {
                eprintln!("agent delivery failed: {joined}");
            }
        });
    }

    /// Send every turn, one at a time, and write down what each one did.
    ///
    /// A cold delivery starts a new harness process, so it opens the
    /// conversation's session lineage — the record the thread reads back as
    /// "the revise agent started here". A warm delivery continues the session
    /// already open.
    pub(in crate::app) fn run(state: &Arc<AppMutex>, turns: PendingTurns) {
        Self::run_queued(state, turns, WaitTimer::start());
    }

    fn run_queued(state: &Arc<AppMutex>, mut turns: PendingTurns, queued_since: WaitTimer) {
        let timer = turns
            .clock
            .queued_since(Priority::Foreground, queued_since)
            .start(AGENT_DELIVERY_METHOD);
        let mut completed_delivery_freed_capacity = false;
        let mut retry_before_handoff = false;
        while let Some((turn, mark)) = turns.next_turn() {
            if let Some(operation_id) = turn.operation_id.as_deref() {
                let guard = drain::lock_turn(state, &timer, &turn);
                let mut app = AgentWrite::reserved(state, &timer, guard);
                let claimed = app.transition_delivery_operation(
                    operation_id,
                    OperationStatus::Queued,
                    OperationStatus::Claimed,
                    None,
                );
                match claimed {
                    Ok(true) => {}
                    Ok(false) => {
                        mark.settle(&mut app);
                        completed_delivery_freed_capacity = true;
                        continue;
                    }
                    Err(error) => {
                        eprintln!("claim delivery {operation_id}: {error}");
                        turns.requeue(&mut app, turn, mark.startup_retries);
                        mark.settle(&mut app);
                        continue;
                    }
                }
            }
            let mut delivered = deliver(state, &turn, &timer);
            #[cfg(test)]
            settlement_probe::before_settlement(state, turn.operation_id.as_deref());
            let session_end = match &delivered {
                Ok(DeliveryOutcome::RetryBeforeHandoff { session_end }) => *session_end,
                _ => None,
            };
            let mut startup_retries = mark.startup_retries;
            let at_limit = session_end == Some(SessionEndReason::ProviderExit)
                && startup_retries.next_provider_exit_reaches_limit();
            // A start refusal updates the owner using Device admission.
            let guard = if at_limit {
                timer.lock(state)
            } else {
                drain::lock_settlement(state, &timer, &turn, &delivered)
            };
            let mut s = AgentWrite::reserved(state, &timer, guard);
            // Check again at settlement in case shutdown began after the pump recorded the exit.
            if let Some(end) = session_end.filter(|_| !state.signals().is_shutting_down()) {
                startup_retries.note(end);
            }
            if startup_retries.provider_limit_reached() {
                delivered = Ok(DeliveryOutcome::Refused(STARTUP_EXIT_LIMIT_REACHED.into()));
            }
            let waiting_for_turn_end = matches!(&delivered, Ok(DeliveryOutcome::WaitingForTurnEnd));
            let completed = !matches!(
                &delivered,
                Ok(DeliveryOutcome::Deferred
                    | DeliveryOutcome::WaitingForTurnEnd
                    | DeliveryOutcome::RetryBeforeHandoff { .. })
            );
            settle_operation(&mut s, &turn, &delivered);
            match delivered {
                // A task whose session is over (approved, abandoned) holds no
                // workspace — and its checkout is the project's primary one,
                // which is emphatically not a place to spawn a replacement for
                // work nobody is doing. The turn stays on its thread; the
                // agent says why nothing opened.
                Ok(DeliveryOutcome::Delivered(None)) => s.record_agent_start_declined(&turn),
                Ok(DeliveryOutcome::Delivered(Some(_))) => {}
                Ok(DeliveryOutcome::Refused(why)) => s.record_agent_start_unrunnable(&turn, &why),
                Ok(DeliveryOutcome::Unheard(_)) => s.record_recording_withheld(&turn),
                Ok(DeliveryOutcome::Deferred | DeliveryOutcome::WaitingForTurnEnd) => {
                    completed_delivery_freed_capacity |=
                        waiting_for_turn_end && turn_end_observed(&s, &turn);
                    turns.requeue(&mut s, turn, startup_retries);
                }
                Ok(DeliveryOutcome::RetryBeforeHandoff { .. }) => {
                    if startup_retries.is_paused() {
                        s.record_agent_start_paused(
                            &turn.owner,
                            &turn.agent_id,
                            STARTUP_RETRY_PAUSED,
                        );
                    } else {
                        retry_before_handoff = true;
                    }
                    turns.requeue(&mut s, turn, startup_retries);
                }
                // The message stays durable with its delivery failure, so the
                // entity carries the reason without silently replaying an
                // input whose handoff may have succeeded. The idle sweep finishes the
                // job: an entity left working with no agent tab is demoted on
                // the next pass.
                Err(error) => {
                    eprintln!("deliver to {}: {error}", turn.owner);
                    s.record_agent_delivery_failure(&turn, &error);
                }
            }
            // Off the queue and out of flight: from here the entity's agent tab
            // is the whole truth about whether an agent is there.
            mark.settle(&mut s);
            completed_delivery_freed_capacity |= completed;
        }
        if retry_before_handoff {
            // Retry only after settlement puts the input back on the queue.
            // Without another event, a continuing fault gets one wake per
            // delay rather than recursively triggering its own drain.
            Self::wake_at(
                state,
                &timer,
                std::time::Instant::now() + std::time::Duration::from_secs(1),
                "agent.delivery_retry",
                |_, _| {},
            );
        }
        if completed_delivery_freed_capacity {
            DeliveryRunner::drain(state, &timer);
        }
    }
}

fn settle_operation(
    app: &mut AgentWrite<'_>,
    turn: &PendingAgentTurn,
    delivered: &Result<DeliveryOutcome, String>,
) {
    if let Some(operation_id) = turn.operation_id.as_deref() {
        let next = match delivered {
            Ok(
                DeliveryOutcome::Deferred
                | DeliveryOutcome::WaitingForTurnEnd
                | DeliveryOutcome::RetryBeforeHandoff { .. },
            ) => OperationStatus::Queued,
            // Settled with its reason: a failure, and a certain one.
            Ok(
                DeliveryOutcome::Delivered(_)
                | DeliveryOutcome::Refused(_)
                | DeliveryOutcome::Unheard(_),
            ) => OperationStatus::Delivered,
            Err(_) => OperationStatus::Uncertain,
        };
        let execution_error = match delivered {
            Ok(DeliveryOutcome::Delivered(None)) => Some(AGENT_START_DECLINED_SESSION_OVER),
            Ok(DeliveryOutcome::Refused(why) | DeliveryOutcome::Unheard(why)) => Some(why.as_str()),
            Err(error) => Some(error.as_str()),
            _ => None,
        };
        if let Err(error) = app.transition_delivery_operation(
            operation_id,
            OperationStatus::Claimed,
            next,
            execution_error,
        ) {
            eprintln!("settle delivery {operation_id}: {error}");
        }
    }
}

const STARTUP_EXIT_LIMIT_REACHED: &str =
    "the agent provider exited three times before accepting the message";
const STARTUP_RETRY_PAUSED: &str =
    "Automatic restarts paused after three unconfirmed session ends. Send another message to retry.";

/// The pump can observe the boundary before this turn is back on the queue.
fn turn_end_observed(app: &AppState, turn: &PendingAgentTurn) -> bool {
    app.session_registry
        .agent_snapshot(&turn.tab_key())
        .is_none_or(|tab| !tab.live || !tab.session.waits_for_turn_choice(&turn.model_choice))
}

/// Where a delivery's own time is charged. A spawn is not the frame that asked
/// for it, and counting it there would make every verb that speaks to an agent
/// look like the daemon's slowest.
pub(in crate::app) const AGENT_DELIVERY_METHOD: &str = "agent.deliver";

/// Where a settle window's wake is charged: a timer, not any client's frame.
pub(in crate::app) const SETTLE_WAKE_METHOD: &str = "agent.settle_wake";
/// The frame a usage limit's reset wakes the delivery queue under (task #58).
pub(in crate::app) const USAGE_LIMIT_WAKE_METHOD: &str = "agent.usage_limit_wake";
