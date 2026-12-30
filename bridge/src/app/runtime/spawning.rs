use super::agents::records::SessionOpening;
use super::agents::scoped::spawn;
use super::sessions::{SessionEnd, SpawnCompletion};
use crate::app::transactions::AgentWrite;
use crate::app::{
    spawn_tab_pumps, AgentSpawnRequest, AppMutex, AppState, McpTokenLease, SpawnAvailability,
    SpawnClaimToken, Tab, TabKey, NO_TERMINAL_LEFT, SPAWN_NEVER_OPENED,
};
use crate::delivery::{AgentSpawnPlan, ReadyToSpawn, StartFailure};
#[cfg(test)]
use crate::harness::Turn;
use crate::harness::{
    SessionIdentitySource, SessionOpenRequest, SessionOutput, TerminalOpenOptions,
};
use crate::models::ModelChoice;
use crate::orchestrator::{ActivePlan, PreparedAgentLaunch};
use crate::screen::{ScreenHandle, TerminalHandle};
use crate::store::now_rfc3339;
use crate::thread::{SessionInstance, SessionStart};
use crate::timing::{FrameTimer, LockedFor};
#[cfg(test)]
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

/// Whether [`ensure_agent_tab`] found the tab or created it — the ONE input to
/// the cold/warm decision. Coldness is never re-derived from a transcript
/// probe: a transcript can exist while the process is dead, and a context-free
/// nudge into a resumed session whose structured state has moved is exactly the
/// failure this replaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::app) enum Spawned {
    /// The tab already existed and its process is live: the agent is mid
    /// conversation and the thread messages are already durable.
    Warm,
    /// The tab was just created (or its dead process was replaced): the agent
    /// has no context to read messages into.
    Fresh,
}

#[derive(Debug)]
pub(in crate::app) struct EnsuredAgentTab {
    pub(in crate::app) wire_id: String,
    pub(in crate::app) end: SessionEnd,
}

/// What the lock-held half of a spawn decided.
pub(in crate::app) enum SpawnDecision {
    /// A live tab of this owner's — found on arrival, or waited out.
    Live(EnsuredAgentTab),
    /// The entity's session is over, so there is no agent to open.
    NoSession,
    /// Nobody else is opening this tab, so this caller is. Boxed because a
    /// whole spawn plan dwarfs a wire id, and every decision would pay for it.
    Reserved(Box<ReservedSpawn>),
}

/// What the lock-held half of a spawn hands to the lock-free half.
pub(in crate::app) struct ReservedSpawn {
    pub(in crate::app) plan: AgentSpawnPlan,
    pub(in crate::app) holding: SpawnHolding,
}

/// What a reservation is holding on the registry's behalf until the tab opens.
///
/// Three things the registry gave up when the reservation was taken, and all
/// three go back together if the spawn never opens.
pub(in crate::app) struct SpawnHolding {
    // Retain the address for cancellation even after the launch plan is consumed.
    owner: String,
    agent_id: String,
    pub(in crate::app) claim: SpawnClaim,
    /// The grid of the dead session this spawn replaces, kept for the session
    /// about to paint it.
    pub(in crate::app) carried: Option<ScreenHandle>,
    /// The exact MCP capability installed for this pending child.
    token_lease: McpTokenLease,
}

#[cfg(test)]
impl SpawnHolding {
    pub(in crate::app) fn test_session_token(&self) -> &str {
        self.token_lease.test_token()
    }
}

impl SpawnHolding {
    /// Give everything back, and hand the caller the reason the spawn never
    /// opened.
    ///
    /// The reservation took the dead session's tab out of the registry and kept
    /// its grid, telling the clients on it NOTHING, because they were about to
    /// be handed to the session replacing it. There is no such session now, and
    /// the grid is in no registry for a reaper or a close to reach: they are
    /// told here or they are told never.
    pub(in crate::app) fn abandon<E>(
        self,
        state: &Arc<AppMutex>,
        error: E,
        timer: &FrameTimer,
    ) -> E {
        if let Some(screen) = &self.carried {
            screen.close(SPAWN_NEVER_OPENED);
        }
        let mut s = state.lock_agent(timer, &self.owner, &self.agent_id);
        spawn::assert_agent(&self.agent_id);
        s.session_registry
            .revoke_mcp_token_if_current(&self.token_lease);
        self.claim.settle(&mut s);
        error
    }
}

/// The child a spawn opened, and the one thing publishing it has to write down.
pub(in crate::app) struct OpenedSession {
    pub(in crate::app) tab: Tab,
    pub(in crate::app) output: SessionOutput,
    /// The provider no longer holds the conversation name this agent's record
    /// carries, so the record has to forget it.
    pub(in crate::app) recorded_name_is_gone: bool,
    pub(in crate::app) claim: SpawnClaim,
    token_lease: McpTokenLease,
    /// Where the child stands, which its session lineage records.
    pub(in crate::app) cwd: std::path::PathBuf,
}

/// The daemon itself, held the way a background job has to hold it.
///
/// Weakly, because a job that outlives the daemon has nothing to give back to,
/// and through a poisoned mutex deliberately, because a job that ended by
/// panicking still has to settle and a destructor that panics during an unwind
/// aborts the process. Every background job that took something out of the
/// registry before it left gives it back through one of these.
#[derive(Clone)]
pub(in crate::app) struct SettlingHandle(Option<std::sync::Weak<AppMutex>>);

impl SettlingHandle {
    /// Run `settle` under the app mutex, or not at all if the daemon is gone.
    pub(in crate::app) fn settle(&self, settle: impl FnOnce(&mut AppState)) {
        let Some(state) = self.0.as_ref().and_then(std::sync::Weak::upgrade) else {
            return;
        };
        settle(
            &mut state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
    }
}

/// The addressed agent owns the launch through publication or retirement.
/// The token releases that ownership even when the launch unwinds off-lock.
pub(in crate::app) struct SpawnClaim(SpawnClaimToken);

impl SpawnClaim {
    pub(in crate::app) fn take(s: &mut AppState, key: &TabKey) -> SpawnClaim {
        SpawnClaim(s.session_registry.take_spawn_claim(key.clone()))
    }

    pub(in crate::app) fn settle(self, s: &mut AppState) {
        s.session_registry.settle_spawn_claim(self.0);
    }
}

/// How long a caller that lost the spawn race waits for the winner's tab before
/// giving up. Comfortably past a harness's own readiness grace, because the
/// winner holds the registry claim across it.
pub(in crate::app) const AGENT_SPAWN_WAIT: Duration = Duration::from_secs(30);

/// Find-or-create the one agent tab rooted at `root`.
///
/// Three phases, one call each. **Reserve** decides under the lock: hand back a
/// live tab, wait out the spawn somebody else is already making, or take the
/// reservation. **Open** does the disk work and starts the child with the lock
/// released. **Publish** puts the tab in the registry.
///
/// Idempotent per root: the final identity check and claim insertion share
/// one lock acquisition, so two concurrent callers produce one
/// harness — two agents in one worktree would both report `done` for the same
/// owner, and the second report is an illegal transition that lands on the
/// thread as a bogus failure. A tab whose process has died is replaced (a dead
/// agent is not an agent), and that replacement reports `Fresh` while carrying
/// the retained screen — and its monotonic cursor — forward.
///
/// The create half needs an owner for the MCP `--task` argv, so it requires a
/// bound plan/run: `owner` resolves the project whose orchestrator builds the
/// spec (the MCP socket lives inside that closure and is unreachable from here).
pub(in crate::app) fn ensure_agent_tab(
    state: &Arc<AppMutex>,
    root: &std::path::Path,
    request: AgentSpawnRequest<'_>,
    timer: &FrameTimer,
) -> Result<Option<(EnsuredAgentTab, Spawned)>, StartFailure> {
    // The turn already captured a physical destination. Resolving it
    // again could follow a replacement symlink to a different checkout.
    let key = TabKey::agent(root, request.agent_id);
    let reserved = match claim_agent_spawn(state, &key, &request, timer)? {
        SpawnDecision::Live(tab) => return Ok(Some((tab, Spawned::Warm))),
        SpawnDecision::NoSession => return Ok(None),
        SpawnDecision::Reserved(reserved) => *reserved,
    };
    let Some(opened) = open_agent_session(state, reserved, &key, request.conversation_id, timer)?
    else {
        return Ok(None);
    };
    Ok(publish_agent_tab(
        state,
        &key,
        opened,
        request.conversation_id,
        request.model_choice,
        request.phase,
        timer,
    )?
    .map(|tab| (tab, Spawned::Fresh)))
}

/// Decide, under the lock, what this caller is to do about the tab.
///
/// The wait gives the mutex back for its whole duration and wakes on the
/// winner's claim being released, so a caller that lost the race costs the
/// daemon nothing while it waits.
pub(in crate::app) fn claim_agent_spawn(
    state: &Arc<AppMutex>,
    key: &TabKey,
    request: &AgentSpawnRequest<'_>,
    timer: &FrameTimer,
) -> Result<SpawnDecision, StartFailure> {
    let deadline = std::time::Instant::now() + AGENT_SPAWN_WAIT;
    let app = state.lock_spawn(timer, key, request.owner, request.agent_id, |_| true);
    match claim_available_spawn(state, app, key, request, timer)? {
        SpawnAdmission::Ready(decision) => Ok(decision),
        SpawnAdmission::Waiting(claim) => {
            wait_for_spawn_claim(state, claim, key, request, deadline, timer)
        }
    }
}

enum SpawnAdmission {
    Ready(SpawnDecision),
    Waiting(Arc<SpawnCompletion>),
}

fn claim_available_spawn<'a>(
    state: &'a AppMutex,
    mut app: LockedFor<'a, AppState>,
    key: &TabKey,
    request: &AgentSpawnRequest<'_>,
    timer: &'a FrameTimer,
) -> Result<SpawnAdmission, StartFailure> {
    let mut checked = None;
    loop {
        if app.checkout_removal_blocks_writers(&key.root) {
            return Err(StartFailure::Deferred(crate::reclaim::BUSY.into()));
        }
        app.refuse_archived_entity(request.owner)
            .map_err(StartFailure::Deferred)?;
        app.refuse_run_recovery(request.owner)
            .map_err(StartFailure::Deferred)?;
        let scoped = !spawn::device(&app);
        if !spawn_target_exists(
            &app,
            scoped,
            key,
            request.owner,
            request.agent_id,
            request.conversation_id,
        ) {
            return Ok(SpawnAdmission::Ready(SpawnDecision::NoSession));
        }
        let claimed = match app.session_registry.spawn_availability(
            key,
            request.owner,
            request.agent_id,
            request.force_fresh,
        ) {
            SpawnAvailability::Live(wire_id) => {
                let tab = app
                    .session_registry
                    .agent_snapshot(key)
                    .expect("live agent tab");
                let end = tab.end.clone();
                let (current, process) = tab.spawn_probe();
                let Some((_, live)) = checked.take().filter(|(previous, _)| *previous == current)
                else {
                    // Reading a PTY's exit code can wait for the reaper. Drop
                    // both locks, then revalidate the target and the process.
                    drop(app);
                    let live =
                        !matches!(process.status(), crate::harness::AgentStatus::Ended { .. });
                    drop(process);
                    checked = Some((current, live));
                    app = if live {
                        state.lock_spawn(timer, key, request.owner, request.agent_id, |_| true)
                    } else {
                        timer.lock(state)
                    };
                    continue;
                };
                if live {
                    return Ok(SpawnAdmission::Ready(SpawnDecision::Live(
                        EnsuredAgentTab { wire_id, end },
                    )));
                }
                app.session_registry.spawn_claim_completion(key)
            }
            SpawnAvailability::Claimed(claim) => Some(claim),
            SpawnAvailability::Available => None,
        };
        if let Some(claim) = claimed {
            return Ok(SpawnAdmission::Waiting(claim));
        }
        if !scoped
            || !app
                .session_registry
                .spawn_may_retire_tabs(key, request.owner)
        {
            let mut app = AgentWrite::reserved(state, timer, app);
            let reserved = reserve_agent_spawn_in(&mut app, key, request, scoped)?;
            return Ok(SpawnAdmission::Ready(SpawnDecision::Reserved(Box::new(
                reserved,
            ))));
        }
        // Retiring an old tab can cross owners. Recheck under Device before
        // opening or replacing a session in that case.
        drop(app);
        app = timer.lock(state);
    }
}

// A narrow lock_spawn already probed this checkout and confirmed its raw
// and canonical path under the current guard. Device includes router sessions.
fn spawn_target_exists(
    app: &AppState,
    scoped: bool,
    key: &TabKey,
    owner: &str,
    agent_id: &str,
    conversation_id: &str,
) -> bool {
    if scoped {
        app.agent_binding_exists(owner, agent_id, conversation_id)
    } else {
        app.agent_target_exists(owner, agent_id, conversation_id, &key.root)
    }
}

/// Wait off-lock for this claimant. The completion is latched, so a
/// settlement between releasing admission and starting the wait is visible.
#[cold]
#[inline(never)]
fn wait_for_spawn_claim(
    state: &AppMutex,
    mut claim: Arc<SpawnCompletion>,
    key: &TabKey,
    request: &AgentSpawnRequest<'_>,
    deadline: std::time::Instant,
    timer: &FrameTimer,
) -> Result<SpawnDecision, StartFailure> {
    loop {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err(format!(
                "timed out waiting for the agent starting in {}",
                key.root.display()
            )
            .into());
        }
        timer.measure_spawn_wait(|| claim.wait(left));
        let app = state.lock_spawn(timer, key, request.owner, request.agent_id, |_| true);
        match claim_available_spawn(state, app, key, request, timer)? {
            SpawnAdmission::Ready(decision) => return Ok(decision),
            SpawnAdmission::Waiting(waiting) => claim = waiting,
        }
    }
}

#[cfg(test)]
pub(in crate::app) fn reserve_agent_spawn(
    s: &mut AppState,
    key: &TabKey,
    request: &AgentSpawnRequest<'_>,
) -> Result<ReservedSpawn, String> {
    reserve_agent_spawn_in(&mut AgentWrite::inline(s), key, request, false)
        .map_err(|error| error.to_string())
}

/// Take the spawn reservation and read everything the disk work will need.
///
/// Every field of the plan is owned — the project's agent launch is cloned, the
/// probes are `Arc`s — so nothing it does afterwards can reach back into the
/// registry this read it out of.
///
/// Every read that can fail runs FIRST, with the registry untouched. Retiring
/// the dead tab and registering the MCP token are the reservation giving
/// things up on the registry's behalf, and [`SpawnHolding::abandon`] is the one
/// primitive that gives them back — a failure between the take and the holding
/// would bypass it, leaving browsers on a grid no registry can reach and a
/// token no child holds. So the only failure arm here fails before anything is
/// taken.
fn reserve_agent_spawn_in(
    s: &mut AgentWrite<'_>,
    key: &TabKey,
    request: &AgentSpawnRequest<'_>,
    scoped: bool,
) -> Result<ReservedSpawn, StartFailure> {
    let owner = request.owner;
    let agent_id = request.agent_id;
    let conversation_id = request.conversation_id;
    let model_choice = request.model_choice;
    let force_fresh = request.force_fresh;
    if !spawn_target_exists(s, scoped, key, owner, agent_id, conversation_id) {
        return Err(StartFailure::Failed(format!(
            "agent {agent_id} is no longer attached to {owner}"
        )));
    }
    // A project whose folder was away is loaded again the moment it is back.
    s.revive_parked_projects();
    s.refuse_archived_entity(owner)?;
    s.refuse_run_recovery(owner)?;
    if !scoped {
        // Project scratch owners also depend on a live source folder.
        s.refuse_worker_without_sources(owner, agent_id)?;
    }
    s.refuse_worker_during_source_move(owner, agent_id)?;
    // A router session belongs to no project — deciding which one
    // the capture belongs to is its job. Any project's
    // orchestrator builds the same harness spec for it, since the
    // spec is made from the cwd and the owner id alone.
    let project_id = match s.project_of(owner) {
        Ok(project_id) => project_id,
        Err(unknown) if crate::router::is_router_agent(agent_id) => {
            s.default_project().map_err(|_| unknown)?
        }
        Err(unknown) => return Err(unknown.into()),
    };
    let mut launch = s.agent_launch_for(&project_id)?;
    let harness = crate::harness::harness_for(model_choice.provider);
    launch.compaction_policy = if crate::router::is_router_agent(agent_id) {
        // Capture routers have no canonical conversation or session policy.
        None
    } else {
        Some(
            harness
                .prepare_compaction_policy(
                    s.resolve_compaction_policy_for_provider(
                        owner,
                        agent_id,
                        model_choice.provider,
                    )?,
                    model_choice.clone(),
                    s.cli_readings.compaction_version(harness.binary()),
                    crate::harness::compaction::CompactionLaunchIdentity::new(
                        s.agent_conversation(owner, Some(agent_id))?.id.clone(),
                    ),
                )
                .map_err(|error| error.to_string())?,
        )
    };
    let issuer = s.live_mcp_issuer(owner, agent_id)?;
    spawn::assert_agent(agent_id);
    let root = key.root.clone();
    let cwd = if scoped {
        key.root.clone()
    } else {
        s.agent_process_cwd(owner, &key.root)
    };
    let carried = if scoped {
        None
    } else {
        retire_spawn_predecessors(s, key, owner)
    };
    let recorded_resume_id = (!force_fresh)
        .then(|| {
            if scoped {
                s.resumable_session_id_in(owner, agent_id, &key.root, model_choice.provider, || {
                    key.root.clone()
                })
            } else {
                s.resumable_session_id(owner, agent_id, &key.root, model_choice.provider)
            }
        })
        .flatten();
    if (force_fresh || recorded_resume_id.is_none())
        && s.recorded_resume_id(owner, agent_id).is_some()
    {
        s.record_agent_resume_id(owner, agent_id, None);
    }
    let secret_launch = s.mint_secret_launch(&issuer, &project_id);
    let session_token = uuid::Uuid::new_v4().to_string();
    // Before the child exists, because the child dials the done socket as soon
    // as it is up and an unregistered token is an unauthorized report.
    let session_token_lease =
        s.session_registry
            .install_mcp_token(agent_id.to_string(), session_token.clone(), issuer);
    Ok(ReservedSpawn {
        plan: AgentSpawnPlan {
            launch,
            root,
            cwd,
            agent_id: agent_id.to_string(),
            model_choice: model_choice.clone(),
            recorded_resume_id,
            probes: s.session_probes(),
            session_token: session_token.clone(),
            secret_launch,
            mcp_surface: s.agent_mcp_surface(owner, agent_id),
            cli_readings: Arc::clone(&s.cli_readings),
        },
        holding: SpawnHolding {
            owner: owner.to_string(),
            agent_id: agent_id.to_string(),
            claim: SpawnClaim::take(s, key),
            carried,
            token_lease: session_token_lease,
        },
    })
}

/// A replacement can also retire an agent of a previous checkout owner.
/// This operation and its session-end saves require Device.
fn retire_spawn_predecessors(s: &mut AppState, key: &TabKey, owner: &str) -> Option<ScreenHandle> {
    let replaced = s
        .session_registry
        .agent_snapshot(key)
        .and_then(|tab| tab.instance);
    let carried = s
        .retire_tab_keeping_screen(key)
        .and_then(|(_reaping, screen)| screen);
    if let Some(instance) = replaced {
        s.record_agent_session_closed(&instance);
    }
    // A checkout outlives the entity that owned it — a planning
    // worktree is torn down and a run cuts a new one at the same
    // path, an adopted worktree is released and re-adopted. Agents
    // of the entity that USED to own this directory are stale: they
    // would keep working in it and report `done` for an owner that
    // no longer holds it. Several agents of the CURRENT owner are
    // exactly what a branch is allowed to have, so only the others
    // go.
    let stale: Vec<TabKey> = s
        .session_registry
        .agent_tabs_at(&key.root)
        .into_iter()
        .filter(|tab| {
            tab.owner != owner
                && tab.instance.as_ref().is_none_or(|instance| {
                    !s.agent_target_exists(
                        &tab.owner,
                        &tab.agent_id,
                        &instance.conversation_id,
                        &tab.key.root,
                    )
                })
        })
        .map(|tab| tab.key)
        .collect();
    for other in stale {
        let instance = s
            .session_registry
            .agent_snapshot(&other)
            .and_then(|tab| tab.instance);
        s.retire_tab(&other, "closed");
        if let Some(instance) = instance {
            s.record_agent_session_closed(&instance);
        }
    }
    carried
}

/// Open the child, with the app mutex RELEASED.
///
/// The three transcript reads, the `.build/` scaffold and the harness spawn
/// itself: between them they walk a tree the daemon does not own and wait on a
/// harness's readiness, and every terminal pump needs the app mutex while they
/// do. Either step failing gives the whole reservation back before it answers.
/// Everything a provider needs to open the agent `prepared` describes.
///
/// A terminal names its conversation from the launch contract when the spec
/// fixes it, and otherwise from the provider's pre-spawn transcript watcher;
/// a protocol carrier ignores the terminal mechanics and announces its own id.
pub(in crate::app) fn agent_open_request(
    prepared: PreparedAgentLaunch,
    root: std::path::PathBuf,
    model_choice: &ModelChoice,
    resume_session_id: Option<String>,
    locator: Option<Box<dyn crate::harness::SessionLocator>>,
    spawn_root: std::path::PathBuf,
    directory_pins: Vec<crate::delivery::PinnedDirectory>,
) -> SessionOpenRequest {
    let known = prepared
        .spec
        .known_session_id
        .clone()
        .or_else(|| resume_session_id.clone());
    let identity = known.clone().map(SessionIdentitySource::Known);
    SessionOpenRequest {
        compaction_policy: prepared.compaction_policy,
        spec: prepared.spec,
        root,
        spawn_root: Some(spawn_root),
        choice: model_choice.clone(),
        terminal: TerminalOpenOptions {
            size: prepared.pty_size,
            turn_ready_grace: Some(crate::orchestrator::HARNESS_READY_GRACE),
            identity,
            activity_locator: locator.map(|locator| (locator, known)),
        },
        resume_session_id,
        directory_pins,
        recovery_context: None,
    }
}

/// `Ok(None)`: the owner's session ended while the spawn was reserved (a merge
/// pruned the checkout, a task was approved). The reservation is released
/// and nothing is written to disk, so the pruned directory is not resurrected
/// by the scaffold a spawn would otherwise lay down.
pub(in crate::app) fn open_agent_session(
    state: &Arc<AppMutex>,
    reserved: ReservedSpawn,
    key: &TabKey,
    conversation_id: &str,
    timer: &FrameTimer,
) -> Result<Option<OpenedSession>, StartFailure> {
    let ReservedSpawn { plan, holding } = reserved;
    let owner = &holding.owner;
    let agent_id = &holding.agent_id;
    let (context, storage, directory_pins) = {
        let (app, directory_pins) = state.lock_spawn_pinned(timer, key, owner, agent_id);
        if !spawn_target_exists(
            &app,
            !spawn::device(&app),
            key,
            owner,
            agent_id,
            conversation_id,
        ) {
            drop(app);
            holding.abandon(state, (), timer);
            return Ok(None);
        }
        let context = if crate::router::is_router_agent(agent_id) {
            Ok(None)
        } else {
            agent_recovery_context(&app, owner, agent_id).map(Some)
        };
        (
            context,
            app.workspaces.storage_anchor_for(&key.root),
            directory_pins,
        )
    };
    #[cfg(test)]
    after_spawn_admission::run();
    let choice = plan.model_choice.clone();
    let recovery_context = match context {
        Ok(context) => context,
        Err(error) => return Err(holding.abandon(state, StartFailure::Failed(error), timer)),
    };
    if !crate::router::is_router_agent(agent_id)
        && !matches!(storage.checkout_cleanup_started(&key.root), Ok(false))
    {
        // Filesystem removal can finish even when the owner's durable delete
        // fails. Keep its turn available for recovery without recreating files.
        let deferred = StartFailure::Deferred("Agent checkout is unavailable".into());
        return Err(holding.abandon(state, deferred, timer));
    }
    let directory_pins = match directory_pins {
        Ok(pins) => pins,
        Err(unpinned) => return Err(holding.abandon(state, unpinned, timer)),
    };
    let cwd = plan.cwd.clone();
    let stands_in = cwd.clone();
    let opened = plan
        .probe_and_scaffold_pinned(directory_pins)
        .and_then(|ready| {
            let ReadyToSpawn {
                compaction_policy,
                spec,
                size,
                locator,
                spawn_cwd,
                directory_pins,
                resume_session_id,
                recorded_name_is_gone,
            } = ready;
            let mut request = agent_open_request(
                PreparedAgentLaunch {
                    compaction_policy,
                    spec,
                    pty_size: size,
                },
                cwd.clone(),
                &choice,
                resume_session_id,
                locator,
                spawn_cwd,
                directory_pins,
            );
            request.recovery_context = recovery_context;
            Tab::spawn_agent_keyed(owner.clone(), agent_id.clone(), key.root.clone(), request)
                .map(|(tab, output)| (tab, output, recorded_name_is_gone))
                .map_err(StartFailure::from)
        });
    match opened {
        Ok((mut tab, output, recorded_name_is_gone)) => {
            if let Some(screen) = holding.carried {
                tab.adopt_screen(screen);
            }
            Ok(Some(OpenedSession {
                tab,
                output,
                recorded_name_is_gone,
                claim: holding.claim,
                token_lease: holding.token_lease,
                cwd: stands_in,
            }))
        }
        Err(error) => Err(holding.abandon(state, error, timer)),
    }
}

#[cfg(test)]
pub(in crate::app) mod after_spawn_admission {
    use std::cell::RefCell;

    thread_local! {
        static NEXT: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
    }

    pub(in crate::app) fn on_next(hook: impl FnOnce() + 'static) {
        NEXT.with(|next| assert!(next.replace(Some(Box::new(hook))).is_none()));
    }

    pub(super) fn run() {
        if let Some(hook) = NEXT.with(RefCell::take) {
            hook();
        }
    }
}

fn agent_recovery_context(
    app: &AppState,
    owner: &str,
    agent_id: &str,
) -> Result<crate::provider_recovery::RecoveryContext, String> {
    let address = app.resolve_conversation_address(owner, Some(agent_id))?;
    let thread = app.conversation_at(&address)?;
    Ok(crate::provider_recovery::RecoveryContext {
        root: app.state_root.clone(),
        scope: crate::provider_recovery::RecoveryScope {
            entity_id: owner.to_string(),
            agent_id: agent_id.to_string(),
            conversation_id: address.conversation_id.clone(),
            thread_id: thread.id.clone(),
        },
    })
}

/// Put the opened tab in the registry and start its pumps.
///
/// `None` means the tab was stranded: the entity lost its session while this
/// harness was starting — a task approved under its own planning agent. The
/// insert is the instant the agent becomes addressable, so it is the instant
/// the gate that closed has to reach it, and no earlier check is atomic with
/// it.
pub(in crate::app) fn publish_agent_tab(
    state: &Arc<AppMutex>,
    key: &TabKey,
    opened: OpenedSession,
    conversation_id: &str,
    model_choice: &ModelChoice,
    phase: &str,
    timer: &FrameTimer,
) -> Result<Option<EnsuredAgentTab>, StartFailure> {
    let OpenedSession {
        tab,
        output,
        recorded_name_is_gone,
        claim,
        token_lease,
        cwd,
    } = opened;
    let (owner, agent_id) = tab
        .role
        .agent()
        .map(|(owner, agent_id)| (owner.to_string(), agent_id.to_string()))
        .expect("an agent spawn opens an agent tab");
    let ensured = EnsuredAgentTab {
        wire_id: tab.wire_id(),
        end: tab.end.clone(),
    };
    let pumps;
    let inherited;
    {
        let verified_id = tab.session.verified_opening_id().map(str::to_owned);
        let (reported_model, reported_effort) = tab.session.active_choice();
        let has_reported_model = reported_model.is_some();
        let running = reported_model.or_else(|| model_choice.model.clone());
        let running_effort = if has_reported_model {
            reported_effort
        } else {
            reported_effort.or_else(|| model_choice.effort.clone())
        };
        // A checkout-wide client handoff can touch another owner's tab.
        // The normal open keeps its own tab private through the roster saves.
        let guard = state.lock_spawn(timer, key, &owner, &agent_id, |app| {
            !app.session_registry.has_other_waiting_screen(key)
        });
        let scoped = !spawn::device(&guard);
        let mut s = AgentWrite::reserved(state, timer, guard);
        spawn::assert_agent(&agent_id);
        let policy_current = tab
            .session
            .compaction_launch_identity()
            .is_none_or(|identity| {
                s.agent_conversation(&owner, Some(&agent_id))
                    .is_ok_and(|thread| thread.id == identity.thread_id)
            });
        if !policy_current
            || !spawn_target_exists(&s, scoped, key, &owner, &agent_id, conversation_id)
        {
            close_unpublished_agent(s, &tab, claim, &token_lease);
            return Ok(None);
        }
        // The probe read the recorded name and the provider no longer holds it.
        // Forgetting it is a state write, so it happens here rather than in the
        // probe that found out.
        if recorded_name_is_gone {
            s.record_agent_resume_id(&owner, &agent_id, None);
            s.forget_agent_context(&owner, &agent_id);
        }
        if scoped && verified_id.is_none() {
            s.record_agent_runtime_choice(
                &owner,
                &agent_id,
                running.clone(),
                running_effort.clone(),
            );
        }
        // Scoped opens can save lineage off the mutex while the tab is still
        // private. The unchanged legacy path can do this for verified IDs.
        let early_instance = match (scoped || verified_id.is_some())
            .then(|| {
                s.record_agent_session_start_in(
                    &owner,
                    &agent_id,
                    &key.root,
                    &cwd,
                    SessionOpening {
                        choice: model_choice,
                        phase,
                        verified_id: verified_id.as_deref(),
                    },
                )
            })
            .transpose()
        {
            Ok(instance) => instance,
            Err(error) => {
                close_unpublished_agent(s, &tab, claim, &token_lease);
                return Err(StartFailure::Failed(error));
            }
        };
        if scoped && verified_id.is_some() {
            s.record_agent_runtime_choice(
                &owner,
                &agent_id,
                running.clone(),
                running_effort.clone(),
            );
        }
        inherited = inherit_waiting_clients(&mut s, key, &tab);
        let project = s.project_of(&owner).ok();
        s.session_registry.insert_opened(key.clone(), tab, project);
        claim.settle(&mut s);
        if !scoped && verified_id.is_none() {
            s.record_agent_runtime_choice(
                &owner,
                &agent_id,
                running.clone(),
                running_effort.clone(),
            );
        }
        if !spawn_target_exists(&s, scoped, key, &owner, &agent_id, conversation_id) {
            s.retire_tab(key, "closed");
            return Ok(None);
        }
        let opened_instance = early_instance.map_or_else(
            || {
                s.record_agent_session_start_in(
                    &owner,
                    &agent_id,
                    &key.root,
                    &cwd,
                    SessionOpening {
                        choice: model_choice,
                        phase,
                        verified_id: None,
                    },
                )
            },
            Ok,
        );
        let instance = match opened_instance {
            Ok(instance) => instance,
            Err(error) => {
                // The claim is settled under this same guard. Retire the
                // child before a waiter can reuse an uncommitted session.
                s.session_registry.revoke_mcp_token_if_current(&token_lease);
                s.retire_tab(key, SPAWN_NEVER_OPENED);
                return Err(StartFailure::Failed(error));
            }
        };
        pumps = s
            .session_registry
            .set_instance_and_take_pumps(key, instance, output);
        if !scoped && verified_id.is_some() {
            s.record_agent_runtime_choice(&owner, &agent_id, running, running_effort);
        }
        if scoped {
            // The detached lineage save published before this private tab
            // became live. A textless start has no later delivery to refresh it.
            s.note_owner_board_changed(&owner);
            s.changes.note_entity(&owner);
        }
    }
    if let Some(inherited) = inherited {
        inherited.fit_child_to_screen();
    }
    spawn_tab_pumps(state, key.clone(), pumps, Arc::clone(timer.clock()));
    Ok(Some(ensured))
}

fn close_unpublished_agent(
    mut state: AgentWrite<'_>,
    tab: &Tab,
    claim: SpawnClaim,
    token: &McpTokenLease,
) {
    state.session_registry.revoke_mcp_token_if_current(token);
    drop(state);
    if let Some(screen) = &tab.screen {
        screen.close(SPAWN_NEVER_OPENED);
    }
    tab.session.end();
    drop(claim);
}

/// Move the clients that were waiting for `tab`'s agent onto the screen it will
/// paint, and hand back the child's half of the move.
///
/// Clients that mounted the Agent tab before this worktree had one are attached
/// to a screen with no PTY. They are carried — with the viewport they render
/// at, the same rule an attach to a live tab follows — onto the real screen.
/// The carry is what makes the waiting screen point at this one, so a client
/// attaching during the spawn is on one screen or the other and never between
/// them however the two acquisitions fall. The waiting screen's cursor is not
/// carried: it painted nothing, while a retained screen's cursor is the one
/// that must never rewind.
///
/// The screen half is bounded and belongs under the app mutex, beside the
/// insert that publishes the tab. The child half is an ioctl to a process that
/// may not answer, so what comes back is the terminal that inherited them, for
/// the caller to fit to its screen with the lock down.
pub(in crate::app) fn inherit_waiting_clients(
    s: &mut AppState,
    key: &TabKey,
    tab: &Tab,
) -> Option<TerminalHandle> {
    let fallback = TabKey::agent(&key.root, &crate::worktree::external_worktree_id(&key.root));
    s.session_registry
        .inherit_waiting_clients(key, tab, &fallback, NO_TERMINAL_LEFT)
}

/// Tell the worktree's agent, in place, that unread thread messages await.
///
/// [`deliver`]'s warm branch without the cold half: it notifies whatever agent
/// is ALIVE in that worktree, whatever its entity is parked as, and does
/// nothing at all for one that is not. Deciding between the two — and starting
/// the agent that is not running — belongs to
/// [`AppState::tell_the_agent_a_message_is_waiting`], the only caller.
///
/// This was once gated on `building`/`drafting`, from when the agent existed
/// only while working: any other state meant no process to talk to. A worktree's
/// agent now outlives every phase and is sitting in the Agent tab the human is
/// typing into, so gating on entity state meant a message could be typed into a
/// live conversation and silently not arrive. A `done` the run machine does not
/// accept from that state is recorded as out-of-phase and moves nothing, which
/// is a far smaller cost than a conversation that lies about itself.
///
/// No tab, or a tab whose process has ended, swallows the nudge, and a write
/// failure against an exiting harness is logged, never surfaced: the message is
/// durable either way.
///
/// Unlike [`deliver`], this speaks from under the app-wide state lock — it
/// reads the caller's own tab registry — which is why
/// [`AgentSession::send_turn`] must return promptly. A session that blocked
/// there would stall every RPC and every terminal pump behind one nudge.
#[cfg(test)]
pub(in crate::app) fn nudge_live_agent_tab(
    tabs: &HashMap<TabKey, Tab>,
    root: &std::path::Path,
    agent_id: &str,
    entity_id: &str,
    interrupt: bool,
) {
    let Some(tab) = tabs.get(&TabKey::agent(&AppState::canonical_root(root), agent_id)) else {
        return;
    };
    if !tab.session_is_live() {
        return;
    }
    // Stop first, then hand over — the order is the whole point of the flag
    // riding the message rather than arriving as a verb of its own, which would
    // leave a window in which the child starts a fresh turn or the agent calls
    // `done`. Both calls return promptly by contract, which is what lets them
    // speak from under the state lock.
    //
    // A refusal is not a failed post. Where the session cannot stop a turn —
    // a capability lost between the digest the client read and the post it sent
    // — the message is delivered as an ordinary queued turn, which reaches the
    // running turn at its next step boundary anyway. The alternative is an
    // error the human must read for a difference they cannot act on and did not
    // cause.
    if interrupt {
        if let Err(refused) = tab.session.interrupt() {
            eprintln!("thread.post {entity_id}: interrupt refused: {refused}");
        }
    }
    // As a turn, not a raw write with a hardcoded Enter: the nudge is one of
    // Build's turns, so it travels the way every other one does and the
    // session decides what that means. Hardcoding \r submits into a SubmitKey::None
    // harness that never asked for it, leaves the notification unframed — and
    // says nothing at all to a session with no keyboard. A test stand-in:
    // the tab does not know its harness, so the nudge is Claude-shaped.
    if let Err(error) =
        tab.session
            .send_turn(&Turn::new(crate::orchestrator::new_thread_messages_prompt(
                crate::models::AgentProvider::default(),
            )))
    {
        eprintln!("thread.post {entity_id}: agent notify failed: {error}");
    }
}

/// Where a task's one agent is running right now — its checkout and its
/// agent id — or `None` when the task has no session. Read BEFORE a verb that
/// ends the session, since ending it is what clears the workspace.
pub(in crate::app) fn task_session(active: &ActivePlan) -> Option<(std::path::PathBuf, String)> {
    let workspace = active.workspace.as_ref()?;
    Some((workspace.checkout.clone(), active.agents.sole().id.clone()))
}

/// Open a conversation's session lineage for a newly spawned agent process,
/// chaining it off the previous session so the thread still reads as a chain.
pub(in crate::app) fn open_session_lineage(
    thread: &mut crate::thread::Thread,
    entity_id: &str,
    agent_id: &str,
    checkout: &str,
    cwd: &str,
    model_choice: &ModelChoice,
    phase: &str,
) -> SessionInstance {
    let now = now_rfc3339();
    let instance = thread.start_agent_session(SessionStart {
        entity_id,
        agent_id,
        checkout,
        cwd,
        provider: crate::harness::harness_for(model_choice.provider).lineage_name(),
        model: model_choice.model.as_deref(),
        effort: model_choice.effort.as_deref(),
        phase,
        now: &now,
    });
    thread.push_event(
        crate::thread::ThreadEventKind::RunStarted,
        Some(format!("{phase} run started")),
        Some(instance.id.clone()),
        None,
        now_rfc3339(),
    );
    instance
}

impl AppState {
    /// This daemon, held the way a background job has to hold it — see
    /// [`SettlingHandle`].
    pub(in crate::app) fn settling_handle(&self) -> SettlingHandle {
        SettlingHandle(self.self_handle.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uncontended_spawn_claim_reserves_no_hold_samples() {
        let home = tempfile::tempdir().unwrap();
        let app = AppState::new_unrooted(home.path(), "main", true, "unused");
        let clock = Arc::clone(&app.frame_clock);
        let state = Arc::new(crate::app::AppMutex::new(app));
        let agent = crate::router::new_router_agent_id();
        let key = TabKey::agent(home.path(), &agent);
        let request = AgentSpawnRequest {
            owner: "missing-capture",
            agent_id: &agent,
            conversation_id: &agent,
            model_choice: &ModelChoice::default(),
            force_fresh: false,
            phase: "start",
        };
        let timer = clock.frame("agent.deliver");
        let (decision, allocations) =
            crate::timing::count_allocations(|| claim_agent_spawn(&state, &key, &request, &timer));
        assert!(matches!(decision, Ok(SpawnDecision::NoSession)));
        assert_eq!(allocations, 0);
    }
}

#[cfg(test)]
mod claim_tests;
