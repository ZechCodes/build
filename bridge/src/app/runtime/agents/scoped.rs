//! Admission for operations that stay inside a roster and its conversation.
use crate::api::v1::{
    self,
    thread::{refine, AgentChoice, AgentChooseParams},
    V1Reply,
};
use crate::api::ApiError;
use crate::app::mcp::McpConversationGeneration;
use crate::app::read_context::{IssuedCodingAddress, ReadContext};
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::session_summaries::{now_ms, UserActivityWrite};
use crate::app::transactions::AgentWrite;
use crate::app::{AppMutex, AppState};
use crate::timing::{FrameTimer, LockedFor};
use serde_json::{json, Value};

pub(in crate::app) mod completion;
pub(in crate::app) mod drain;
pub(in crate::app) mod mcp;
pub(in crate::app) mod spawn;

const PUMP: &str = "internal.agent_record";
const RESET: &str = "conversation.reset";
const CHOOSE: &str = "agent.choose";
pub(in crate::app) const SEEN: &str = "entity.seen";

fn reset_owners(context: &ReadContext, params: &Value) -> Option<Vec<OwnerChain>> {
    let owner = params.get("entity_id")?.as_str()?;
    let agent = params.get("agent_id")?.as_str()?;
    context.delivery_owners(owner, Some(agent))
}

pub(in crate::app) fn scope(
    context: &ReadContext,
    verb: &str,
    params: &Value,
    caller: Option<&McpConversationGeneration>,
) -> Option<ScopeSet> {
    if let Some(caller) = caller {
        return mcp::scope(context, verb, params, caller);
    }
    match verb {
        PUMP => {
            let owner = params.get("owner")?.as_str()?;
            let agent = params.get("agent")?.as_str()?;
            let chains = context.delivery_owners(owner, Some(agent))?;
            roster_set(&chains)
        }
        "thread.post" => {
            // Attachment decoding and secret binding have their own owners.
            if params.get("attachments").is_some() || params.get("secret_ids").is_some() {
                return None;
            }
            let owner = params.get("entity_id")?.as_str()?;
            let agent = params.get("agent_id").and_then(Value::as_str);
            agent_set(&context.delivery_owners(owner, agent)?)
        }
        CHOOSE => {
            let owner = params.get("entity_id")?.as_str()?;
            let agent = params.get("agent_id").and_then(Value::as_str);
            agent_set(&context.delivery_owners(owner, agent)?)
        }
        // A plan member reserves its roster; `reset` checks under the guard
        // that no plan is linked. Settlement reserves again from what the
        // claim carried.
        RESET => roster_set(&reset_owners(context, params)?),
        _ => None,
    }
}

/// A plan can derive its location from a linked implementation. Only the
/// internal admission below checks for that dependency under the mutex.
pub(in crate::app) fn agent_set(chains: &[OwnerChain]) -> Option<ScopeSet> {
    if chains
        .iter()
        .any(|c| matches!(c.record, Some(ScopeKey::Plan(_))))
    {
        return None;
    }
    roster_set(chains)
}

pub(in crate::app) fn roster_set(chains: &[OwnerChain]) -> Option<ScopeSet> {
    let mut builder = ScopeSet::builder();
    for chain in chains {
        chain.record.as_ref()?;
        chain.agent.as_ref()?;
        chain.conversation.as_ref()?;
        builder = builder
            .exclusive(chain, ScopeLevel::Record)
            .exclusive(chain, ScopeLevel::Conversation)
            .exclusive(chain, ScopeLevel::Agent);
    }
    (!chains.is_empty()).then(|| builder.build())
}

impl AppMutex {
    pub(in crate::app) fn lock_seen<'a>(
        &'a self,
        timer: &'a FrameTimer,
        params: &Value,
    ) -> Result<LockedFor<'a, AppState>, &'static str> {
        let Some(target) = self.read_context().and_then(|context| {
            let owner = params.get("entity_id")?.as_str()?;
            let agent = params.get("agent_id")?.as_str()?;
            context.conversation_target(owner, agent)
        }) else {
            return Ok(timer.lock(self));
        };
        // reserve_published checks the full alias set again under the guard.
        let mut app = self.reserve_published(timer, |context| {
            agent_set(&context.delivery_owners(&target.owner, Some(&target.agent))?)
        })?;
        // Pin the target across the registry fallback as well as the queue wait.
        if app.device_lifecycle_dirty.get() && !spawn::device(&app) {
            drop(app);
            app = timer.lock(self);
        }
        if !app.seen_target_is_current(&target) {
            return Err("read target changed during admission");
        }
        Ok(app)
    }

    /// Revalidate against the committed index on entry. No record is touched
    /// before we know whether a linked plan requires a Device reservation.
    pub(in crate::app) fn lock_agent<'a>(
        &'a self,
        timer: &'a FrameTimer,
        owner: &str,
        agent: &str,
    ) -> LockedFor<'a, AppState> {
        let params = json!({"owner":owner,"agent":agent});
        let Ok(app) = self.dispatch_lock(timer, PUMP, &params, None) else {
            return timer.lock(self);
        };
        if spawn::device(&app) || app.unlinked_agent_rosters(owner, agent) {
            return app;
        }
        drop(app);
        timer.lock(self)
    }
}

impl AppState {
    fn seen_target_is_current(&self, target: &IssuedCodingAddress) -> bool {
        let Ok(address) = self.resolve_conversation_address(&target.owner, Some(&target.agent))
        else {
            return false;
        };
        address.conversation_id == target.conversation
            && address.conversation_entity_id == target.canonical_owner
            && self.conversation_at(&address).is_ok_and(|thread| {
                thread.id == target.thread_id && thread.generation_revision == target.generation
            })
    }

    fn unlinked_agent_rosters(&self, owner: &str, agent: &str) -> bool {
        let published = self.read_context.load();
        published
            .as_ref()
            .and_then(|ctx| ctx.delivery_owners(owner, Some(agent)))
            .is_some_and(|chains| self.unlinked_rosters(&chains))
    }
    fn unlinked_reset_rosters(&self, params: &Value) -> bool {
        let published = self.read_context.load();
        published
            .as_ref()
            .and_then(|ctx| reset_owners(ctx, params))
            .is_some_and(|chains| self.unlinked_rosters(&chains))
    }

    /// A linked plan derives its location from its implementation, so only a
    /// roster of runs and unlinked plans may stay off the device.
    pub(in crate::app) fn unlinked_rosters(&self, chains: &[OwnerChain]) -> bool {
        chains.iter().all(|chain| match &chain.record {
            Some(ScopeKey::Plan(id)) => self.current_task_implementation(id).is_none(),
            Some(ScopeKey::Run(_)) => true,
            _ => false,
        })
    }
}

pub(in crate::app) fn route(method: &str) -> Option<crate::app::rpc::ReservedRoute> {
    match method {
        crate::operation::THREAD_POST_METHOD => Some(post),
        "run.message" => Some(legacy_post),
        RESET => Some(reset),
        CHOOSE => Some(choose),
        _ => None,
    }
}

/// Keep the accepted roster and conversation stable through the choice save.
/// A cold or unresolved owner still uses the ordinary typed dispatch.
fn choose<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &crate::execution::CallContext,
) -> (Result<Value, ApiError>, Option<crate::app::DeferredJob>) {
    if spawn::device(&app) || app.store.is_none() {
        return app.dispatch_deferring_with_context(method, params, Some(context));
    }
    let params = match v1::normalize_as::<AgentChooseParams>(params) {
        Ok(params) => params,
        Err(error) => return (Err(error), None),
    };
    let mut writer = AgentWrite::reserved(state, timer, app);
    let result = v1::answer::<AgentChoice>(writer.agent_choose(&params))
        .map_err(refine)
        .and_then(V1Reply::into_reply)
        .map(|reply| reply.into_parts().0);
    let activity = if result.is_ok() {
        let updated = writer.observe_user_activity(now_ms());
        UserActivityWrite::capture(writer.store.as_ref(), updated)
    } else {
        None
    };
    drop(writer);
    UserActivityWrite::persist(activity);
    (result, None)
}

/// A reset admitted on its roster keeps that grant only while every plan in
/// it is unlinked. Otherwise it takes the device and is admitted again.
fn reset<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &crate::execution::CallContext,
) -> (
    Result<Value, crate::api::ApiError>,
    Option<crate::app::DeferredJob>,
) {
    let mut app = if spawn::device(&app) || app.unlinked_reset_rosters(params) {
        app
    } else {
        drop(app);
        let app = timer.lock(state);
        if let Err(refusal) = app.admit_routed(method, params, context) {
            return (Err(refusal), None);
        }
        app
    };
    app.dispatch_deferring_with_context(method, params, Some(context))
}

fn post<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &crate::execution::CallContext,
) -> (
    Result<Value, crate::api::ApiError>,
    Option<crate::app::DeferredJob>,
) {
    let suspended = params["entity_id"]
        .as_str()
        .and_then(|owner| app.runs.get(owner))
        .is_some_and(|run| app.suspended_workspace_at(&run.worktree.path).is_some());
    if !suspended && (spawn::device(&app) || app.store.is_none()) {
        return app.dispatch_deferring_with_context(method, params, Some(context));
    }
    let mut writer = crate::app::transactions::AgentWrite::reserved(state, timer, app);
    (writer.post_reserved(params, context), None)
}

fn legacy_post<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    mut app: LockedFor<'a, AppState>,
    method: &str,
    params: &Value,
    context: &crate::execution::CallContext,
) -> (Result<Value, ApiError>, Option<crate::app::DeferredJob>) {
    use crate::api::v1::lifecycle::{RunMessageParams, RunView};
    let suspended = params["run_id"]
        .as_str()
        .and_then(|owner| app.runs.get(owner))
        .is_some_and(|run| app.suspended_workspace_at(&run.worktree.path).is_some());
    if !suspended {
        return app.dispatch_deferring_with_context(method, params, Some(context));
    }
    let wire = match v1::normalize_as::<RunMessageParams>(params) {
        Ok(wire) => wire,
        Err(error) => return (Err(error), None),
    };
    let mut writer = AgentWrite::reserved(state, timer, app);
    let owner = wire["run_id"].as_str().expect("typed run id");
    let result = writer
        .resume_workspace_for(owner)
        .and_then(|_| writer.run_message(&wire));
    let result = v1::answer::<RunView>(result)
        .and_then(V1Reply::into_reply)
        .map(|reply| reply.into_parts().0);
    if result.is_ok() {
        writer.stamp_interaction_for(method, params);
    }
    (result, None)
}
