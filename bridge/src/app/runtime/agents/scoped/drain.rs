//! The caller of a drain need not own any of the work it finds. Discover
//! recipients under the app mutex, then admit the batch independently.

use super::roster_set;
use crate::app::read_context::ReadContext;
use crate::app::scopes::{OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet};
use crate::app::{AppMutex, AppState, DeliveryOutcome, PendingAgentTurn};
use crate::timing::{FrameTimer, LockedFor};

pub(in crate::app) fn discover<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
) -> LockedFor<'a, AppState> {
    let grant = state
        .scopes()
        .reserve(timer.family(), discovery_set(), None)
        .expect("unbounded reservation");
    timer.lock_reserved(state, grant)
}

pub(in crate::app) fn discovery_set() -> ScopeSet {
    ScopeSet::builder()
        .shared(&OwnerChain::default(), ScopeLevel::Device)
        .build()
}

/// Recheck both ownership and global work on every acquisition. The returned
/// guard stays locked through queue removal and creation of every ticket.
pub(in crate::app) fn claim<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
) -> Result<LockedFor<'a, AppState>, &'static str> {
    let mut claims = 0;
    while let Some(set) = missing_batch_scope(&app) {
        if set == ScopeSet::legacy_exclusive() {
            drop(app);
            return Ok(timer.lock(state));
        }
        // The first recipient claim can be replaced up to three times.
        if claims > 3 {
            return Err("scope ownership changed during delivery admission");
        }
        claims += 1;
        let grant = Reservation::from(app)
            .recompute(state.scopes(), set, None)
            .expect("unbounded reservation");
        app = timer.lock_reserved(state, grant);
    }
    Ok(app)
}

/// Discover the extra coverage a drain needs, or confirm its current grant.
/// A fresh check after admission keeps changed owners in the queue.
pub(in crate::app) fn missing_batch_scope(app: &LockedFor<'_, AppState>) -> Option<ScopeSet> {
    let grant = app.reservation();
    if grant.covers(&ScopeKey::Device, ScopeMode::Exclusive) {
        return None;
    }
    let Some(owners) = batch_owners(app) else {
        return Some(ScopeSet::legacy_exclusive());
    };
    if owners.iter().all(|owner| covers_owner(grant, owner)) {
        return None;
    }
    Some(roster_set(&owners).unwrap_or_else(ScopeSet::legacy_exclusive))
}

/// An empty list needs only discovery. Unresolved addresses, compactions
/// and usage retries can reach recipients outside the current queue.
fn batch_owners(app: &AppState) -> Option<Vec<OwnerChain>> {
    if app.usage_limits.needs_drain()
        || !app.compactions.ready_agents().is_empty()
        || !app.compactions.waiting_for_turn().is_empty()
    {
        return None;
    }
    let mut owners = Vec::new();
    let context = app.read_context.load();
    for turn in app.delivery_queue.drain_candidates() {
        if app.delivery_turn_held(turn) {
            continue;
        }
        owners.extend(turn_owners(app, context.as_deref()?, turn)?);
    }
    Some(owners)
}

fn turn_owners(
    app: &AppState,
    context: &ReadContext,
    turn: &PendingAgentTurn,
) -> Option<Vec<OwnerChain>> {
    if !app.snapshot_projection_initialized()
        || app.entity_agent_snapshot_root(&turn.owner).as_ref() != Some(&turn.root)
    {
        return None;
    }
    // The live resolver also checks registry and observation changes
    // which have not yet reached the published owner index.
    let current = app.resolve_scope_owner(None, Some(&turn.agent_id)).ok()?;
    let agent = app.entity_agents(&turn.owner).ok()?.by_id(&turn.agent_id)?;
    // Clearing an earlier start error still uses the full mutation path,
    // which refreshes checkout observations during queue preparation.
    if current.conversation.as_ref() != Some(&turn.conversation_id)
        || agent.conversation_id() != turn.conversation_id
        || agent.start_error.is_some()
    {
        return None;
    }
    let owners = context.delivery_owners(&turn.owner, Some(&turn.agent_id))?;
    // A plan may need an implementing run's checkout. Recheck the live
    // relationship at discovery and again before a turn leaves the queue.
    app.unlinked_rosters(&owners).then_some(owners)
}

/// A caller may hold a subset of the queue. Check every alias in all builds
/// before allowing its turn or its settling reminder to leave the queue.
pub(in crate::app) fn covers_turn(
    app: &LockedFor<'_, AppState>,
    context: Option<&ReadContext>,
    turn: &PendingAgentTurn,
) -> bool {
    let grant = app.reservation();
    grant.covers(&ScopeKey::Device, ScopeMode::Exclusive)
        || context
            .and_then(|context| turn_owners(app, context, turn))
            .is_some_and(|owners| owners.iter().all(|owner| covers_owner(grant, owner)))
}

pub(in crate::app) fn covers_owner(grant: &Reservation, owner: &OwnerChain) -> bool {
    use ScopeMode::{Exclusive, Shared};
    let (Some(record), Some(project), Some(conversation), Some(agent)) = (
        &owner.record,
        &owner.project,
        &owner.conversation,
        &owner.agent,
    ) else {
        return false;
    };
    grant.covers(record, Exclusive)
        && grant.covers(&ScopeKey::Conversation(conversation.clone()), Exclusive)
        && grant.covers(&ScopeKey::Agent(agent.clone()), Exclusive)
        && grant.covers(&ScopeKey::Project(project.clone()), Shared)
        && owner
            .workspaces
            .iter()
            .all(|key| grant.covers(&ScopeKey::Workspace(key.clone()), Shared))
        && owner
            .task
            .as_ref()
            .is_none_or(|key| grant.covers(&ScopeKey::Task(key.clone()), Shared))
}

/// A drained turn can outlive its original binding. Its existing ticket and
/// any requeue still belong to the frozen conversation.
pub(in crate::app) fn lock_turn<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    turn: &PendingAgentTurn,
) -> LockedFor<'a, AppState> {
    let app = state.lock_agent(timer, &turn.owner, &turn.agent_id);
    if app.reservation().covers(
        &ScopeKey::Conversation(turn.conversation_id.clone()),
        ScopeMode::Exclusive,
    ) {
        return app;
    }
    drop(app);
    timer.lock(state)
}

/// A failed or declined start can also retire an orphaned clock, update
/// the whole entity and refresh its checkout. Keep that work exclusive.
pub(in crate::app) fn lock_settlement<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    turn: &PendingAgentTurn,
    outcome: &Result<DeliveryOutcome, String>,
) -> LockedFor<'a, AppState> {
    match outcome {
        Ok(
            DeliveryOutcome::Delivered(Some(_))
            | DeliveryOutcome::Deferred
            | DeliveryOutcome::RetryBeforeHandoff { .. }
            | DeliveryOutcome::WaitingForTurnEnd,
        ) => lock_turn(state, timer, turn),
        Ok(
            DeliveryOutcome::Delivered(None)
            | DeliveryOutcome::Refused(_)
            | DeliveryOutcome::Unheard(_),
        )
        | Err(_) => timer.lock(state),
    }
}
