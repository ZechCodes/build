use super::agents::records::record_activity_in;
use super::agents::scoped::spawn::{assert_agent, device};
use super::sessions::SessionEndReason;
use crate::app::transactions::AgentWrite;
use crate::app::{
    off_the_workers, record_activity, AppMutex, AppState, DeliveryRunner, LifecycleDiagnostic,
    PumpWake, SelfReport, TabKey, TabPumps, TabRole, AGENT_DELIVERY_METHOD,
    NO_ANSWER_SESSION_ENDED,
};
use crate::harness::{AgentSession, AgentStatus};
use crate::screen::{ScreenHandle, TERM_FLUSH_MS};
use crate::thread::{SessionInstance, SessionLoss};
use crate::timing::{FrameTimer, LockedFor, LoggedAppLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, watch};

#[cfg(test)]
pub(in crate::app) mod activity_probe;
#[cfg(test)]
pub(in crate::app) mod status_publication_probe;
#[cfg(test)]
pub(in crate::app) mod status_timing;

/// Start whichever pump this tab's session needs: the byte pump for a terminal,
/// the activity pump for a session that reports its own work.
///
/// One or the other and never both, because the two capabilities are
/// alternatives — and never neither, because the death rites hang off a stream
/// closing ([`open_session`] refuses a session with no stream at all).
pub(in crate::app) fn spawn_tab_pumps(
    state: &Arc<AppMutex>,
    key: TabKey,
    pumps: TabPumps,
    frame_clock: Arc<crate::timing::FrameClock>,
) {
    let TabPumps {
        session,
        session_instance,
        screen,
        output,
        push_runtime,
    } = pumps;
    super::delivery::receipts::spawn_receipt_pump(state, &session, session_instance.clone());
    spawn_tab_pump(
        state,
        key.clone(),
        Arc::clone(&session),
        session_instance.clone(),
        BytePump {
            screen,
            rx: output.bytes,
            push_runtime,
        },
    );
    let status_changed = session.status_changed();
    spawn_activity_pump(
        state,
        key.clone(),
        Arc::clone(&session),
        session_instance.clone(),
        output.activity,
        output.surfaces,
        Arc::clone(&frame_clock),
    );
    spawn_status_pump(
        state,
        key,
        session,
        session_instance,
        status_changed,
        frame_clock,
    );
}

pub(in crate::app) fn spawn_status_pump(
    state: &Arc<AppMutex>,
    key: TabKey,
    session: Arc<dyn AgentSession>,
    instance: Option<SessionInstance>,
    mut changed: Option<tokio::sync::watch::Receiver<crate::harness::SessionStatusSnapshot>>,
    frame_clock: Arc<crate::timing::FrameClock>,
) {
    let (Some(mut changed), Some(instance)) = (changed.take(), instance) else {
        return;
    };
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    let mut pump = StatusPump {
        state: Arc::downgrade(state),
        key,
        session: Arc::downgrade(&session),
        instance,
        frame_clock,
        recorded_context: None,
        recorded_context_reset_count: 0,
        recorded_completed_success_count: 0,
        recorded_turn_end_count: 0,
        recorded_turn_open: None,
        recorded_working: false,
        carries_restart_clock: None,
        recorded_limit: super::usage_limits::UsageObservation::default(),
    };
    tokio::spawn(async move {
        loop {
            let snapshot = changed.borrow_and_update().clone();
            let still_watching;
            (pump, still_watching) = off_the_workers(move || {
                let still_watching = pump.observe(&snapshot);
                (pump, still_watching)
            })
            .await;
            if !still_watching || changed.changed().await.is_err() {
                return;
            }
        }
    });
}

/// What the status pump carries from one snapshot to the next. It travels to
/// the blocking pool and back with each snapshot, because writing a snapshot
/// down takes the app mutex.
struct StatusPump {
    state: std::sync::Weak<AppMutex>,
    key: TabKey,
    session: std::sync::Weak<dyn AgentSession>,
    instance: SessionInstance,
    frame_clock: Arc<crate::timing::FrameClock>,
    recorded_context: Option<crate::harness::TurnContext>,
    recorded_context_reset_count: u64,
    recorded_completed_success_count: u64,
    recorded_turn_end_count: u64,
    recorded_turn_open: Option<bool>,
    recorded_working: bool,
    carries_restart_clock: Option<bool>,
    recorded_limit: super::usage_limits::UsageObservation,
}

/// Decide whether this report also needs device-wide recovery before the
/// first write. The caller fences the session under the final admission.
fn lock_for_report<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    instance: &SessionInstance,
    needs_device: impl FnOnce(&AppState) -> bool,
) -> LockedFor<'a, AppState> {
    let app = state.lock_agent(timer, &instance.entity_id, &instance.agent_id);
    if !device(&app) && needs_device(&app) {
        drop(app);
        timer.lock(state)
    } else {
        app
    }
}

impl StatusPump {
    /// A new limit belongs to the device. A successful response can also
    /// resume other agents. Check for that debt before changing any state.
    fn status_write<'a>(
        &self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        snapshot: &crate::harness::SessionStatusSnapshot,
    ) -> AgentWrite<'a> {
        let guard = if snapshot.usage_limit.is_some() {
            timer.lock(state)
        } else {
            let instance = &self.instance;
            let needs_device = |app: &AppState| {
                (self.recorded_limit.succeeded(snapshot) && !app.usage_limits.is_empty())
                    || (new_success(snapshot, self.recorded_completed_success_count)
                        && app.has_managed_compaction_failure(
                            &instance.entity_id,
                            &instance.agent_id,
                        ))
            };
            let app = lock_for_report(state, timer, instance, needs_device);
            let app = if snapshot.status == AgentStatus::Working {
                super::agents::scoped::completion::lock_promotion(
                    state,
                    timer,
                    app,
                    &instance.entity_id,
                    &instance.agent_id,
                )
            } else {
                app
            };
            if !device(&app) && needs_device(&app) {
                drop(app);
                timer.lock(state)
            } else {
                app
            }
        };
        AgentWrite::reserved(state, timer, guard)
    }

    /// Write one snapshot down, and drain if it freed a turn that was waiting.
    /// Whether to go on watching: not once the session has ended, or the tab
    /// has passed to another session.
    fn observe(&mut self, snapshot: &crate::harness::SessionStatusSnapshot) -> bool {
        let Some(state) = self.state.upgrade() else {
            return false;
        };
        let status_timer = self.frame_clock.frame("agent.poll_status");
        let (ended, retry_deferred, clock) = {
            let mut app = self.status_write(&state, &status_timer, snapshot);
            let Some(session) = self.session.upgrade() else {
                return false;
            };
            let instance = &self.instance;
            if !still_pumping_instance(&app, &self.key, &session, instance) {
                return false;
            }
            let ended = matches!(snapshot.status, AgentStatus::Ended { .. });
            let stream_open = app.session_registry.agent_stream_is_open(&self.key);
            if stream_open {
                // A superseded execution can still be working on its old
                // tab, even though its reports cannot settle the new turn.
                state.tabs().working_turns().observe_native(
                    &self.key,
                    &instance.id,
                    snapshot,
                    false,
                );
            }
            if !app.session_registry.accepts_status_from(instance, ended) {
                return !ended;
            }
            // The stream can close while an observed Working snapshot waits
            // for the app mutex. The retained tab still matches the instance.
            if matches!(snapshot.status, AgentStatus::Working) && !stream_open {
                return true; // The final status may still carry a usage limit or refusal.
            }
            let owner = &instance.entity_id;
            let carried_clock = Self::carried_working_clock(
                &mut self.carries_restart_clock,
                instance,
                &app,
                snapshot,
            );
            let refresh_metadata = app.record_agent_status_snapshot_for_pump(
                owner,
                &instance.agent_id,
                snapshot,
                carried_clock,
            );
            let turn_open_changed =
                std::mem::replace(&mut self.recorded_turn_open, snapshot.turn_open)
                    != snapshot.turn_open;
            let working = matches!(snapshot.status, AgentStatus::Working);
            let working_changed = std::mem::replace(&mut self.recorded_working, working) != working;
            if turn_open_changed
                && snapshot.turn_open == Some(true)
                && !app
                    .session_registry
                    .stall_nudge_only(owner, &instance.agent_id, Some(snapshot))
            {
                app.nudge_stall_sweep();
            }
            if snapshot.context_reset_count > self.recorded_context_reset_count {
                app.forget_agent_context(owner, &instance.agent_id);
                self.recorded_context = None;
                self.recorded_context_reset_count = snapshot.context_reset_count;
            }
            record_new_turn_context(&mut app, instance, snapshot, &mut self.recorded_context);
            record_compaction_recovery(
                &mut app,
                instance,
                snapshot,
                session
                    .compaction_launch_identity()
                    .map_or("", |identity| identity.id.as_str()),
                &mut self.recorded_completed_success_count,
            );
            // A limit recorded wants its reset waited for, and one cleared
            // may have left agents to start again: either is a drain.
            let usage_limit_moved = app.record_usage_limit(
                owner,
                &instance.agent_id,
                snapshot,
                &mut self.recorded_limit,
            );
            if let Some(reason) = ended.then(|| session.start_refused()).flatten() {
                app.record_agent_start_refused(owner, &instance.agent_id, &reason);
            }
            let turn_ended = Self::observe_turn_end(
                &mut app,
                &instance.agent_id,
                &mut self.recorded_turn_end_count,
                snapshot.ended_turn_count,
            );
            let retry_deferred = usage_limit_moved
                || match snapshot.status {
                    // ADK can keep reporting Working after the parent turn closes.
                    AgentStatus::Working => {
                        turn_ended && has_queued_delivery(&app, owner, &instance.agent_id)
                    }
                    _ => something_waits_for_the_turn(&mut app, owner, &instance.agent_id),
                };
            // A sibling can keep owner attention working after this session
            // stops. Deliver the individual transition when its snapshot lands.
            if working_changed || turn_open_changed {
                app.mark_deferred_attention_notice(owner);
            }
            #[cfg(test)]
            status_publication_probe::before_final_publication();
            if refresh_metadata {
                let _ownership = app.begin_snapshot_ownership();
                app.publish_owner_snapshot_projection(owner);
                app.publish_read_metadata_only();
            } else {
                app.publish_owner_snapshot_projection(owner);
            }
            (ended, retry_deferred, Arc::clone(&app.frame_clock))
        };
        #[cfg(test)]
        status_timing::record(&status_timer);
        drop(status_timer);
        if retry_deferred {
            let timer = clock.frame(AGENT_DELIVERY_METHOD);
            DeliveryRunner::drain(&state, &timer);
        }
        !ended
    }

    fn observe_turn_end(
        app: &mut AppState,
        agent_id: &str,
        recorded_count: &mut u64,
        ended_turn_count: u64,
    ) -> bool {
        let previous = std::mem::replace(recorded_count, ended_turn_count);
        if ended_turn_count > previous {
            app.delivery_queue.note_clock_stop(agent_id);
            true
        } else {
            false
        }
    }

    /// A new native process reports Starting/Waiting before the restart
    /// prompt reaches it. Carry the old interval through the first turn,
    /// including snapshots that coalesce startup with its first Working.
    fn carried_working_clock(
        carries_restart_clock: &mut Option<bool>,
        instance: &SessionInstance,
        app: &AppState,
        snapshot: &crate::harness::SessionStatusSnapshot,
    ) -> Option<String> {
        if matches!(snapshot.status, AgentStatus::Ended { .. })
            || snapshot.ended_turn_count > 0
            || snapshot.last_worked_at.is_some()
            || snapshot.usage_limit.is_some()
        {
            *carries_restart_clock = Some(false);
            return None;
        }
        let carries_clock = carries_restart_clock.get_or_insert_with(|| {
            app.agent_conversation(&instance.entity_id, Some(&instance.agent_id))
                .is_ok_and(|thread| {
                    thread.sessions.iter().rev().any(|lineage| {
                        lineage.id == instance.id && lineage.phase == super::resume::RESUME_PHASE
                    })
                })
        });
        if !*carries_clock {
            return None;
        }
        app.entity_agents(&instance.entity_id)
            .ok()?
            .by_id(&instance.agent_id)?
            .working_since
            .clone()
    }
}

fn record_compaction_recovery(
    app: &mut AppState,
    instance: &SessionInstance,
    snapshot: &crate::harness::SessionStatusSnapshot,
    launch_id: &str,
    completed_success_count: &mut u64,
) {
    if completed_success(snapshot, completed_success_count) {
        assert_agent(&instance.agent_id);
        app.clear_managed_compaction_failure_after_turn(
            &instance.entity_id,
            &instance.agent_id,
            launch_id,
            snapshot.successful_turn_count,
        );
    }
}

/// A completed parent turn may still have background work. Clear only after
/// the successful terminal result settles to Waiting, never for partial output.
fn new_success(snapshot: &crate::harness::SessionStatusSnapshot, recorded: u64) -> bool {
    snapshot.status == AgentStatus::Waiting
        && snapshot.successful_turn_count > recorded
        && snapshot.usage_limit.is_none()
}

fn completed_success(snapshot: &crate::harness::SessionStatusSnapshot, recorded: &mut u64) -> bool {
    let succeeded = new_success(snapshot, *recorded);
    if snapshot.status == AgentStatus::Waiting {
        *recorded = snapshot.successful_turn_count;
    }
    succeeded
}

#[cfg(test)]
#[test]
fn compaction_recovery_does_not_treat_partial_model_output_as_a_successful_turn() {
    let mut snapshot =
        crate::harness::SessionStatusSnapshot::new(AgentStatus::Working).successful_response();
    let mut recorded = 0;
    assert!(!completed_success(&snapshot, &mut recorded));
    snapshot.status = AgentStatus::Waiting;
    assert!(
        !completed_success(&snapshot, &mut recorded),
        "a response followed by a non-quota failed or interrupted result has not recovered"
    );
}

#[cfg(test)]
#[test]
fn compaction_recovery_keeps_a_successful_turn_until_normal_turn_completion() {
    let mut snapshot =
        crate::harness::SessionStatusSnapshot::new(AgentStatus::Working).successful_response();
    let mut recorded = 0;
    assert!(!completed_success(&snapshot, &mut recorded));
    snapshot = snapshot.completed_turn();
    assert!(!completed_success(&snapshot, &mut recorded));
    assert_eq!(recorded, 0);
    snapshot.status = AgentStatus::Waiting;
    assert!(completed_success(&snapshot, &mut recorded));
    assert!(!completed_success(&snapshot, &mut recorded));
}

/// Whether an agent whose turn just ended has something waiting for it: a
/// queued turn, or a compaction it asked for mid-turn, which is ready now.
fn something_waits_for_the_turn(app: &mut AppState, owner: &str, agent_id: &str) -> bool {
    assert_agent(agent_id);
    let compaction_ready = app.compactions.turn_ended(owner, agent_id);
    compaction_ready || has_queued_delivery(app, owner, agent_id)
}

fn has_queued_delivery(app: &AppState, owner: &str, agent_id: &str) -> bool {
    app.delivery_queue
        .queued()
        .any(|turn| turn.owner == owner && turn.agent_id == agent_id)
}

/// Record the turn context `snapshot` carries unless this pump already has.
///
/// Keyed on what the pump recorded rather than on the record, because the
/// record is cleared when a compaction is asked for (see
/// [`compact_before_turn`](super::delivery::compaction::compact_before_turn)):
/// the snapshots that follow still carry the reading from before it until the
/// harness reports a new one, and writing that back would ask again.
fn record_new_turn_context(
    app: &mut AgentWrite<'_>,
    instance: &SessionInstance,
    snapshot: &crate::harness::SessionStatusSnapshot,
    recorded: &mut Option<crate::harness::TurnContext>,
) {
    let Some(context) = snapshot
        .context
        .filter(|context| *recorded != Some(*context))
    else {
        return;
    };
    app.record_agent_turn_context(
        &instance.entity_id,
        &instance.agent_id,
        context,
        Some(instance),
    );
    *recorded = Some(context);
}

/// What a byte pump paints and where: the tab's screen, the stream it reads,
/// and the runtime it runs on.
pub(in crate::app) struct BytePump {
    pub(in crate::app) screen: Option<ScreenHandle>,
    pub(in crate::app) rx: Option<broadcast::Receiver<Vec<u8>>>,
    pub(in crate::app) push_runtime: Option<tokio::runtime::Handle>,
}

/// Pump one tab's PTY into its screen model, coalescing at `TERM_FLUSH_MS` and
/// flushing one keyed frame to every attached client.
///
/// **It never takes the app mutex to paint.** The screen is its own lock, held
/// by this task for the microseconds a chunk takes to parse, so three agents
/// flooding at once contend with each other's readers and with nothing else in
/// the daemon. The app mutex is taken exactly twice, at EOF, to write down that
/// the session ended.
///
/// Start of session: the parser is reset to a blank screen of the current grid
/// and `term.reset` is pushed (clients wipe; a replacement process starts
/// clean) — the cursor is NEVER reset, because client dedupe rides it. On EOF a
/// Shell tab is removed, reaped, and pushed `term.closed{exited}`; an Agent tab
/// is RETAINED with `live = false` and pushed `term.closed{agent_session_ended}`,
/// because the tab must still show the last screen.
///
/// One pump per tab for the tab's whole life, and it pumps the session it was
/// started for: a kill is asynchronous now, so a replaced session's EOF can
/// arrive after its replacement is already in the registry. The tab is only
/// ended by the pump that holds that tab's own session.
///
/// A closed screen ends the pump without the registry: a retired tab's child
/// may keep producing until its kill lands, and nobody is watching.
pub(in crate::app) fn spawn_tab_pump(
    state: &Arc<AppMutex>,
    key: TabKey,
    session: Arc<dyn AgentSession>,
    instance: Option<SessionInstance>,
    pump: BytePump,
) {
    // No terminal, no bytes: the pump exists to paint a stream into a grid, and
    // a session that offers none has nothing for it to do.
    let BytePump {
        screen: Some(screen),
        rx: Some(mut rx),
        push_runtime,
    } = pump
    else {
        return;
    };
    // The daemon's push runtime, where the paint competes with nothing that
    // answers a request; with none set, the runtime starting the pump.
    let Some(runtime) = push_runtime.or_else(|| tokio::runtime::Handle::try_current().ok()) else {
        // Sync unit tests drive the registry without a runtime; there is
        // nothing to spawn the pump onto and nothing attached to feed.
        return;
    };
    let state = Arc::clone(state);
    runtime.spawn(async move {
        screen.restart();
        let (mut legacy_work, mut deliveries) =
            LegacyTerminalWork::new(&state, &key, instance.as_ref(), session.as_ref());
        let mut flush = tokio::time::interval(Duration::from_millis(TERM_FLUSH_MS));
        flush.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let still_open = tokio::select! {
                recv = rx.recv() => match recv {
                    Ok(chunk) => {
                        legacy_work.painted(&state, &key);
                        screen.feed(&chunk)
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => {
                        off_the_workers(move || {
                            end_of_session(&state, &key, &session, instance.as_ref(), &screen)
                        })
                        .await;
                        return;
                    }
                },
                delivered = terminal_delivered(&mut deliveries) => {
                    legacy_work.delivered(delivered);
                    continue;
                }
                _ = legacy_work.deadline() => {
                    legacy_work.expire(&state, &key);
                    continue;
                }
                _ = flush.tick() => screen.flush(),
            };
            if !still_open {
                return;
            }
        }
    });
}

/// Plain PTYs use the same last-paint window as their existing work estimate.
/// Extend it from bytes the pump already receives and wake once when it quiets.
struct LegacyTerminalWork<'a> {
    instance: Option<&'a SessionInstance>,
    until: Option<tokio::time::Instant>,
}

type TerminalDeliveries = watch::Receiver<Option<tokio::time::Instant>>;

impl<'a> LegacyTerminalWork<'a> {
    fn new(
        state: &AppMutex,
        key: &TabKey,
        instance: Option<&'a SessionInstance>,
        session: &dyn AgentSession,
    ) -> (Self, Option<TerminalDeliveries>) {
        let instance = instance.filter(|_| !session.reports_turn_ends());
        let mut deliveries = instance.and_then(|instance| {
            state
                .tabs()
                .working_turns()
                .terminal_deliveries(key, &instance.id)
        });
        let mut work = Self {
            instance,
            until: None,
        };
        if let Some(deliveries) = &mut deliveries {
            work.delivered(*deliveries.borrow_and_update());
        }
        (work, deliveries)
    }

    fn delivered(&mut self, at: Option<tokio::time::Instant>) {
        if let Some(at) = at {
            let until = at + crate::pty::AGENT_WORKING_WINDOW;
            self.until = Some(self.until.map_or(until, |old| old.max(until)));
        }
    }

    fn painted(&mut self, state: &AppMutex, key: &TabKey) {
        let Some(instance) = self.instance else {
            return;
        };
        if self.until.is_some()
            || state
                .tabs()
                .working_turns()
                .terminal_painted(key, &instance.id)
        {
            self.delivered(Some(tokio::time::Instant::now()));
        }
    }

    async fn deadline(&self) {
        match self.until {
            Some(until) => tokio::time::sleep_until(until).await,
            None => std::future::pending().await,
        }
    }

    fn expire(&mut self, state: &AppMutex, key: &TabKey) {
        if let Some((instance, until)) = self.instance.zip(self.until.take()) {
            state
                .tabs()
                .working_turns()
                .terminal_quiet(key, &instance.id, until);
        }
    }
}

async fn terminal_delivered(
    deliveries: &mut Option<TerminalDeliveries>,
) -> Option<tokio::time::Instant> {
    let Some(watch) = deliveries else {
        return std::future::pending().await;
    };
    if watch.changed().await.is_err() {
        *deliveries = None;
        return None;
    }
    *watch.borrow_and_update()
}

/// Whether the tab at `key` is still the one `session` was pumped for.
///
/// A retirement kills and reaps on a thread of its own, so a replaced session's
/// stream can end after its replacement is already in the registry — and a
/// pump's death rites take the app mutex more than once, with a filesystem read
/// between, so the tab can turn over mid-rite. Every acquisition asks, not just
/// the first: writing a dead session's findings onto a live one closes the
/// replacement's turn and records the wrong conversation against it.
pub(in crate::app) fn still_pumping(
    s: &AppState,
    key: &TabKey,
    session: &Arc<dyn AgentSession>,
) -> bool {
    s.session_registry.shell_pump_matches(key, session)
}

/// Stronger guard for an agent callback: the tab still holds both the process
/// and the exact lineage instance captured when its pumps were spawned.
pub(in crate::app) fn still_pumping_instance(
    s: &AppState,
    key: &TabKey,
    session: &Arc<dyn AgentSession>,
    instance: &SessionInstance,
) -> bool {
    s.session_registry
        .agent_pump_matches(key, session, instance)
}

fn observed_session_end(state: &AppMutex, provider_exit: bool) -> SessionEndReason {
    if state.signals().is_shutting_down() {
        SessionEndReason::BridgeShutdown
    } else if provider_exit {
        SessionEndReason::ProviderExit
    } else {
        SessionEndReason::Unknown
    }
}

/// What a turn still in flight lost its session to. Build stopping takes every
/// agent's process with it, and none of them crashed.
fn observed_session_loss(state: &AppMutex) -> SessionLoss {
    if state.signals().is_shutting_down() {
        SessionLoss::BuildStopped
    } else {
        SessionLoss::Died
    }
}

/// The death rites of the session a byte pump was watching.
///
/// The app mutex is taken twice, with the reading a dying session owes between
/// them: what the tab becomes and what its clients are told are one bounded
/// step and are taken together, while the reading is a filesystem walk that
/// belongs under no lock at all. Both acquisitions are guarded by
/// [`still_pumping`], because that walk is the gap between them.
pub(in crate::app) fn end_of_session(
    state: &Arc<AppMutex>,
    key: &TabKey,
    session: &Arc<dyn AgentSession>,
    instance: Option<&SessionInstance>,
    screen: &ScreenHandle,
) {
    let provider_exit = instance.is_some()
        && !state.signals().is_shutting_down()
        && session.confirmed_provider_exit();
    let ended_agent = {
        let mut s = LoggedAppLock::lock(state, "agent.session_end.capture");
        if !still_pumping(&s, key, session) {
            return;
        }
        let role = s
            .session_registry
            .agent_snapshot(key)
            .map(|tab| tab.role)
            .unwrap_or(TabRole::Shell);
        let provider_thread_id = role
            .agent()
            .and_then(|(owner_id, agent_id)| s.recorded_resume_id(owner_id, agent_id));
        match role.agent() {
            Some(_) => {
                let Some(instance) = instance else {
                    return;
                };
                if !still_pumping_instance(&s, key, session, instance) {
                    return;
                }
                let ended = instance.clone();
                if !s.session_registry.mark_agent_ended_if_current(
                    key,
                    session,
                    instance,
                    observed_session_end(state, provider_exit),
                    LifecycleDiagnostic {
                        event: "session_ended_observed",
                        origin: "session_output_closed",
                        reason: Some("agent_session_ended"),
                        operation_id: None,
                        provider_thread_id: provider_thread_id.as_deref(),
                        caller: None,
                    },
                ) {
                    return;
                }
                // Order EOF with publication of the replaceable tab. A paused
                // viewer registers a final reset and close under the screen
                // lock. The writer can finish them without the app mutex,
                // and a replacement cancels both before its opening reset.
                screen.session_ended("agent_session_ended");
                s.publish_owner_snapshot_projection(&instance.entity_id);
                Some(ended)
            }
            None => {
                s.retire_tab(key, "exited");
                None
            }
        }
    };
    let Some(instance) = ended_agent else {
        return;
    };
    // One final reading, so a session shorter than a sweep tick is still named
    // — and the respawn that needs the name is the very next thing after a
    // close. It RECORDS; it never clears: a terminal resumed in place writes no
    // new transcript, so a locator finding nothing is its normal answer here,
    // and clearing on that would throw a good name away at every restart. A
    // name that no longer resolves is caught at the reservation instead. The
    // reading itself is a filesystem walk, so it happens here, between the two
    // acquisitions, and not inside either.
    let report = SelfReport::read(session);
    let mut s = LoggedAppLock::lock(state, "agent.session_end.persist");
    // A replacement can have taken the tab over while that walk ran. Its turn
    // is in flight and its conversation is its own; this session's findings
    // would close the one and overwrite the other.
    if !still_pumping_instance(&s, key, session, &instance) {
        return;
    }
    AgentWrite::inline(&mut s).note_self_report(&instance, report);
    let wake = finish_output_end(&mut s, key, &instance, observed_session_loss(state));
    drop(s);
    drain_after_output_end(state, wake);
}

fn finish_output_end(
    app: &mut AppState,
    key: &TabKey,
    instance: &SessionInstance,
    loss: SessionLoss,
) -> Option<Arc<crate::timing::FrameClock>> {
    app.record_agent_session_lost(instance, loss);
    app.publish_owner_snapshot_projection(&instance.entity_id);

    // After a redirect back, a turn can wait behind the older process even
    // though the last selected one has finished. The older process's status
    // watch cannot wake that turn, so EOF wakes work for this exact checkout.
    (!app.session_registry.has_execution(&instance.agent_id)
        && !app.session_registry.accepts_status_from(instance, true)
        && app.delivery_queue.queued().any(|turn| {
            turn.owner == instance.entity_id
                && turn.agent_id == instance.agent_id
                && turn.conversation_id == instance.conversation_id
                && turn.root == key.root
        }))
    .then(|| Arc::clone(&app.frame_clock))
}

fn drain_after_output_end(state: &Arc<AppMutex>, clock: Option<Arc<crate::timing::FrameClock>>) {
    if let Some(clock) = clock {
        let timer = clock.frame(AGENT_DELIVERY_METHOD);
        DeliveryRunner::drain(state, &timer);
    }
}

/// Pump one session's reported activity and surface revisions.
///
/// The mirror of [`spawn_tab_pump`] for a session protocol that has no bytes. Where the
/// byte pump paints a stream into a grid, this one posts what the agent
/// reported doing as the activity kinds — reasoning, tool calls, narration and
/// background work — which are conversation, classed `Status`: they move no
/// unread count, reach no Task conversation and pull nobody in.
/// Surface revisions independently invalidate the owning entity, including an
/// initial invalidation after subscription, so a carrier does not need an
/// activity stream merely to publish its cached surface snapshot.
///
/// It owes the same death rites, minus the screen's half: on close the tab goes
/// not live and the conversation's session lineage ends. There is no
/// `term.closed` to push because there is no screen — the step-3 refusals
/// already keep every client off one — and the tab is RETAINED for the same
/// reason the byte pump retains an agent's, so the rail still shows the agent
/// that was here.
///
/// It carries the session it pumps for the same reason the byte pump does, and
/// asks [`still_pumping`] at every acquisition: what it writes belongs to that
/// session, and a tab holding a different one is somebody else's. A surface
/// watch closing only retires that watch; only activity EOF performs the death
/// rites because the revision channel is not a session-lifetime signal.
pub(in crate::app) fn spawn_activity_pump(
    state: &Arc<AppMutex>,
    key: TabKey,
    session: Arc<dyn AgentSession>,
    instance: Option<SessionInstance>,
    mut rx: Option<broadcast::Receiver<crate::harness::ActivityReport>>,
    mut surfaces_changed: Option<tokio::sync::watch::Receiver<u64>>,
    frame_clock: Arc<crate::timing::FrameClock>,
) {
    if rx.is_none() && surfaces_changed.is_none() {
        return;
    }
    // Everything the pump writes belongs to the instance it was started for,
    // so without one there is nothing it could write.
    let Some(instance) = instance else {
        return;
    };
    if tokio::runtime::Handle::try_current().is_err() {
        // Sync unit tests drive the registry without a runtime; there is
        // nothing to spawn the pump onto.
        return;
    }
    let pump = Arc::new(ActivityPump {
        state: Arc::downgrade(state),
        key,
        session: Arc::downgrade(&session),
        instance,
        frame_clock,
        background_work: AtomicBool::new(false),
    });
    tokio::spawn(async move {
        if surfaces_changed.is_some() && !pump.step(ActivityPump::surfaces_moved).await {
            return;
        }
        loop {
            let Some(woke) = next_pump_wake(&mut rx, &mut surfaces_changed).await else {
                return;
            };
            let still_pumping = match woke {
                PumpWake::SurfacesMoved => pump.step(ActivityPump::surfaces_moved).await,
                PumpWake::SurfacesUnwatchable => {
                    surfaces_changed = None;
                    true
                }
                PumpWake::Reported(Ok(report)) => pump.observe_report(report).await,
                // A turn that called forty tools while the lock was busy is a
                // reader problem, not a reason to stop reading: what is lost is
                // lost, and the events after it still belong in the timeline.
                PumpWake::Reported(Err(broadcast::error::RecvError::Lagged(lost))) => {
                    pump.frame_clock.record_activity_lag(lost);
                    true
                }
                PumpWake::Reported(Err(broadcast::error::RecvError::Closed)) => {
                    pump.step(ActivityPump::closed).await;
                    false
                }
            };
            if !still_pumping {
                return;
            }
        }
    });
}

/// What the activity pump writes on behalf of: one session, as one instance,
/// in one tab. Shared with the blocking pool for each step, because every step
/// takes the app mutex — and most read the session's self-report, a
/// filesystem walk, first.
struct ActivityPump {
    frame_clock: Arc<crate::timing::FrameClock>,
    state: std::sync::Weak<AppMutex>,
    key: TabKey,
    session: std::sync::Weak<dyn AgentSession>,
    instance: SessionInstance,
    background_work: AtomicBool,
}

/// The state and the session an [`ActivityPump`] writes for, while both last.
type LivePump = (Arc<AppMutex>, Arc<dyn AgentSession>);

impl ActivityPump {
    /// Stamp observation before blocking-pool scheduling and retain it through
    /// the committed snapshot and its change notification.
    async fn observe_report(self: &Arc<Self>, report: crate::harness::ActivityReport) -> bool {
        let timer = self.frame_clock.frame("agent.activity");
        let waiting = crate::timing::WaitTimer::start();
        self.step(move |pump| {
            timer.record_pool_wait(waiting.elapsed());
            pump.consume_report(&report, timer)
        })
        .await
    }

    /// Run one step on the blocking pool.
    async fn step<T: Send + 'static>(
        self: &Arc<Self>,
        step: impl FnOnce(&ActivityPump) -> T + Send + 'static,
    ) -> T {
        let pump = Arc::clone(self);
        off_the_workers(move || step(&pump)).await
    }

    fn live(&self) -> Option<LivePump> {
        Some((self.state.upgrade()?, self.session.upgrade()?))
    }

    /// Tell the owning entity's watchers its surfaces moved. Whether the tab is
    /// still this session's.
    fn surfaces_moved(&self) -> bool {
        let Some((state, session)) = self.live() else {
            return false;
        };
        let timer = self.frame_clock.frame("agent.activity_surfaces");
        let owner = &self.instance.entity_id;
        let agent = &self.instance.agent_id;
        let mut app = state.lock_agent(&timer, owner, agent);
        if !still_pumping_instance(&app, &self.key, &session, &self.instance) {
            return false;
        }
        let running = super::stall_activity::session_has_background_work(session.as_ref());
        let observed_at = if self.background_work_changed(running) {
            crate::session_summary::message_millis(&crate::store::now_rfc3339())
        } else {
            None
        };

        loop {
            let stamp = observed_at.filter(|_| {
                app.session_registry.owns_execution(&self.instance)
                    && !app.session_registry.stall_nudge_only(owner, agent, None)
            });
            let mut write = AgentWrite::reserved_with_device_io(&state, &timer, app);
            if stamp
                .is_none_or(|at_ms| write.try_record_agent_stall_activity_ms(owner, agent, at_ms))
            {
                write.note_entity_changed(owner);
                return true;
            }
            // A queued Device request can block later scopes behind even a
            // narrow grant. Leave admission entirely before waiting to retry.
            drop(write);
            #[cfg(test)]
            crate::app::transactions::save_probe::at_save_boundary();
            state
                .store()
                .expect("a busy writer has a store")
                .wait_for_stall_activity_writer();

            app = state.lock_agent(&timer, owner, agent);
            if !still_pumping_instance(&app, &self.key, &session, &self.instance) {
                return false;
            }
        }
    }

    fn background_work_changed(&self, running: bool) -> bool {
        self.background_work.swap(running, Ordering::Relaxed) != running
    }

    fn consume_report(
        &self,
        report: &crate::harness::ActivityReport,
        timer: crate::timing::FrameTimer,
    ) -> bool {
        let live = self.reported(report, &timer);
        // The activity endpoint is snapshot publication. Required failure
        // delivery retains its own independently named frame after this one.
        drop(timer);
        if live
            && matches!(
                report.activity,
                crate::harness::AgentActivity::TurnFailed { .. }
            )
        {
            if let Some(state) = self.state.upgrade() {
                let timer = self.frame_clock.frame(AGENT_DELIVERY_METHOD);
                DeliveryRunner::drain(&state, &timer);
            }
        }
        live
    }

    /// Post one reported activity. Whether the tab is still this session's.
    fn reported(
        &self,
        report: &crate::harness::ActivityReport,
        timer: &crate::timing::FrameTimer,
    ) -> bool {
        let instance = &self.instance;
        let Some((state, session)) = self.live() else {
            return false;
        };
        let said = SelfReport::read(&session);
        let owner = &instance.entity_id;
        let agent = &instance.agent_id;
        // Failure reports reconcile receipts and may notify another agent
        // or task. They retain device-wide admission through publication.
        let turn_failed = matches!(
            report.activity,
            crate::harness::AgentActivity::TurnFailed { .. }
        );
        let guard = if turn_failed {
            timer.lock(&state)
        } else {
            lock_for_report(&state, timer, instance, |app| {
                matches!(
                    report.activity,
                    crate::harness::AgentActivity::Compaction { completed: true }
                ) && app.has_managed_compaction_failure(owner, agent)
            })
        };
        let mut s = AgentWrite::reserved(&state, timer, guard);
        if !still_pumping_instance(&s, &self.key, &session, instance) {
            return false;
        }
        // An older registered tab can still report its transcript activity.
        // Its compaction and failure observations cannot settle the current turn.
        if matches!(
            report.activity,
            crate::harness::AgentActivity::TurnFailed { .. }
                | crate::harness::AgentActivity::Compaction { .. }
        ) && !s.session_registry.owns_execution(instance)
        {
            return true;
        }
        // A newer turn can be consumed while this report waits for admission.
        // Reconcile its bounded receipt only after locking and session fencing.
        for operation in failure_receipt_operations(&session, report) {
            if let Err(error) = s.record_native_operation_seen(owner, agent, &operation) {
                eprintln!("provider failure receipt {operation}: {error}");
            }
        }
        s.note_self_report(instance, said);
        let published_owner = if turn_failed {
            record_activity(&mut s, &self.key, owner, agent, report)
        } else {
            record_activity_in(&mut s, &self.key, owner, agent, report)
        };
        if !published_owner {
            s.publish_owner_snapshot_projection(owner);
        }
        drop(s);
        true
    }

    /// The death rites, when the activity stream closes.
    fn closed(&self) {
        let timer = self.frame_clock.frame("agent.activity_closed");
        let instance = &self.instance;
        let Some((state, session)) = self.live() else {
            return;
        };
        let said = SelfReport::read(&session);
        let provider_exit =
            !state.signals().is_shutting_down() && session.confirmed_provider_exit();
        // Protocol sessions publish their final status before closing the
        // activity stream. Consume that exact boundary here as well as in the
        // watch pump: the two tasks race, and EOF must not call a completed
        // turn an interruption merely because it acquired the app lock first.
        let final_status = session
            .status_changed()
            .map(|status| status.borrow().clone());
        let mut s = timer.lock(&state);
        // The reading is a filesystem walk, and a replacement can have taken
        // the tab over while it ran: what follows ends a session, and ending the
        // live one would mark it dead, harvest its open tool calls and close its
        // turn.
        if !still_pumping_instance(&s, &self.key, &session, instance) {
            return;
        }
        if let Some(snapshot) = &final_status {
            state
                .tabs()
                .working_turns()
                .observe_native(&self.key, &instance.id, snapshot, true);
        }
        let Some(unanswered_call_sequences) = s.session_registry.end_agent_stream_if_current(
            &self.key,
            &session,
            instance,
            observed_session_end(&state, provider_exit),
        ) else {
            return;
        };
        match said.named {
            Some(_) => AgentWrite::inline(&mut s).note_self_report(instance, said),
            // A session that ended having never announced a conversation of its
            // own is the shape of one spawned with an id that no longer
            // resolves: the child exits without an init line. Clearing sends
            // the next spawn back to the transcript probe, so one dead id costs
            // one restart rather than every restart — and where the child died
            // at startup for an unrelated reason, the probe is what would have
            // answered anyway.
            None if s.session_registry.accepts_status_from(instance, true) => {
                s.record_agent_resume_id(&instance.entity_id, &instance.agent_id, None);
            }
            None => {}
        }
        // A call still open when the child's stream ended never got an answer
        // and never will: it is closed here, saying so, BEFORE the session ends
        // — so the timeline reads calls-closed-then-session-ended rather than a
        // session ending over work that still claims to run.
        for sequence in unanswered_call_sequences {
            s.resolve_agent_tool_call(
                &instance.entity_id,
                &instance.agent_id,
                sequence,
                crate::thread::ToolCallOutcome::Unanswered,
                NO_ANSWER_SESSION_ENDED,
            );
        }
        if let Some(snapshot) = final_status
            .as_ref()
            .filter(|_| s.session_registry.owns_execution(instance))
        {
            s.record_agent_status_snapshot(&instance.entity_id, &instance.agent_id, snapshot);
        }
        if self.background_work_changed(false) && s.session_registry.owns_execution(instance) {
            s.record_agent_stall_activity_at(
                &instance.entity_id,
                &instance.agent_id,
                &crate::store::now_rfc3339(),
            );
        }
        let wake = finish_output_end(&mut s, &self.key, instance, observed_session_loss(&state));
        drop(s);
        drop(timer);
        drain_after_output_end(&state, wake);
    }
}

fn failure_receipt_operations(
    session: &Arc<dyn AgentSession>,
    report: &crate::harness::ActivityReport,
) -> Vec<String> {
    let crate::harness::AgentActivity::TurnFailed { operation_id, .. } = &report.activity else {
        return Vec::new();
    };
    let Some(receipts) = session.turn_receipts() else {
        return Vec::new();
    };
    // The independent receipt pump may not have acquired the app lock yet.
    // Read only this failure and the newest receipt, which reveals a next turn
    // that already started. Older cumulative receipts need no replay here.
    let snapshot = receipts.borrow();
    let mut operations = operation_id
        .as_ref()
        .filter(|id| snapshot.seen_operation_ids.contains(id))
        .cloned()
        .into_iter()
        .collect::<Vec<_>>();
    if let Some(latest) = snapshot
        .seen_operation_ids
        .last()
        .filter(|id| !operations.contains(id))
    {
        operations.push(latest.clone());
    }
    operations
}

async fn next_pump_wake(
    activity: &mut Option<broadcast::Receiver<crate::harness::ActivityReport>>,
    surfaces: &mut Option<tokio::sync::watch::Receiver<u64>>,
) -> Option<PumpWake> {
    match (activity.as_mut(), surfaces.as_mut()) {
        (Some(activity), Some(surfaces)) => Some(tokio::select! {
            reported = activity.recv() => PumpWake::Reported(reported),
            noticed = surfaces.changed() => match noticed {
                Ok(()) => PumpWake::SurfacesMoved,
                Err(_) => PumpWake::SurfacesUnwatchable,
            },
        }),
        (Some(activity), None) => Some(PumpWake::Reported(activity.recv().await)),
        (None, Some(surfaces)) => Some(match surfaces.changed().await {
            Ok(()) => PumpWake::SurfacesMoved,
            Err(_) => PumpWake::SurfacesUnwatchable,
        }),
        (None, None) => None,
    }
}

/// The terminal's capture point: ask every live agent session for the
/// name its conversation has, and write down each answer that moved.
///
/// A terminal announces nothing, so no task wakes on its behalf the way the
/// activity pump wakes on a session protocol's events — which is why the sweep
/// is daemon-owned and fixed-cadence rather than hung off the status poll. The
/// poll is client-driven: with no browser open nothing would ever be captured,
/// and every attached client would multiply this filesystem read by its own
/// poll rate, on the RPC path that answers from under the state lock.
///
/// The lock is HELD only to collect the live agents and to write the answers.
/// The one call that may touch the filesystem — a locator listing the harness's
/// transcript tree — is made between the two, with the lock released, the way a
/// turn is handed over.
#[cfg(test)]
pub(in crate::app) fn capture_conversation_names(state: &Arc<AppMutex>) {
    capture_conversation_names_within(state, true);
}

/// As [`capture_conversation_names`]; unless `wait`, a guard that would
/// queue behind a waiting writer skips the rest of the capture
/// ([`super::busy_ticks`]). A skipped name is asked for again next tick.
/// `false` when either guard was skipped; a capture with nothing to
/// persist ran.
pub(in crate::app) fn capture_conversation_names_within(state: &Arc<AppMutex>, wait: bool) -> bool {
    /// A live session and its recorded values, captured before asking the
    /// provider off lock.
    struct LiveAgent {
        key: TabKey,
        instance: SessionInstance,
        session: Arc<dyn AgentSession>,
        selected: bool,
        recorded: SelfReport,
    }

    let live: Vec<LiveAgent> = {
        let Some(s) = super::busy_ticks::tick_lock(state, "agent.self_report.capture", wait) else {
            return false;
        };
        s.session_registry
            .live_agent_snapshots()
            .into_iter()
            .filter_map(|tab| {
                let instance = tab.instance?;
                let owner = &instance.entity_id;
                let agent = &instance.agent_id;
                let selected = s.session_registry.accepts_status_from(&instance, true);
                let recorded = if selected {
                    SelfReport {
                        named: s.recorded_resume_id(owner, agent),
                        model: s.recorded_active_model(owner, agent),
                        effort: s.recorded_active_effort(owner, agent),
                    }
                } else {
                    // An older tab can still name its own history. Its model
                    // and effort cannot change the agent's saved details.
                    let named = s
                        .agent_conversation(owner, Some(agent))
                        .ok()
                        .and_then(|thread| thread.session_instance_name(&instance))
                        .map(str::to_owned);
                    SelfReport {
                        named,
                        model: None,
                        effort: None,
                    }
                };
                Some(LiveAgent {
                    key: tab.key,
                    instance,
                    session: tab.session,
                    selected,
                    recorded,
                })
            })
            .collect()
    };
    let moved: Vec<(TabKey, SessionInstance, Arc<dyn AgentSession>, SelfReport)> = live
        .into_iter()
        .filter_map(|agent| {
            let said = SelfReport::read(&agent.session);
            let name_moved = said.named.is_some() && agent.recorded.named != said.named;
            let choice_moved = agent.selected
                && said.model.is_some()
                && (agent.recorded.model != said.model || agent.recorded.effort != said.effort);
            (name_moved || choice_moved).then_some((agent.key, agent.instance, agent.session, said))
        })
        .collect();
    if moved.is_empty() {
        return true;
    }
    let Some(mut s) = super::busy_ticks::tick_lock(state, "agent.self_report.persist", wait) else {
        return false;
    };
    for (key, instance, session, said) in moved {
        if still_pumping_instance(&s, &key, &session, &instance) {
            AgentWrite::inline(&mut s).note_self_report(&instance, said);
            s.publish_owner_snapshot_projection(&instance.entity_id);
        }
    }
    true
}
