//! Admission for operations that stay inside a roster and its conversation.
use crate::app::mcp::McpConversationGeneration;
use crate::app::read_context::ReadContext;
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::{AppMutex, AppState};
use crate::timing::{FrameTimer, LockedFor};
use serde_json::{json, Value};

pub(in crate::app) mod completion;
pub(in crate::app) mod drain;
pub(in crate::app) mod mcp;
pub(in crate::app) mod spawn;

const PUMP: &str = "internal.agent_record";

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
        // Settlement reserves again from what the claim carried.
        "conversation.reset" => {
            let owner = params.get("entity_id")?.as_str()?;
            let agent = params.get("agent_id")?.as_str()?;
            agent_set(&context.delivery_owners(owner, Some(agent))?)
        }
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

fn roster_set(chains: &[OwnerChain]) -> Option<ScopeSet> {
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
    fn unlinked_agent_rosters(&self, owner: &str, agent: &str) -> bool {
        let published = self.read_context.load();
        published
            .as_ref()
            .and_then(|ctx| ctx.delivery_owners(owner, Some(agent)))
            .is_some_and(|chains| self.unlinked_rosters(&chains))
    }
    fn unlinked_rosters(&self, chains: &[OwnerChain]) -> bool {
        chains.iter().all(|chain| match &chain.record {
            Some(ScopeKey::Plan(id)) => self.current_task_implementation(id).is_none(),
            Some(ScopeKey::Run(_)) => true,
            _ => false,
        })
    }
}

pub(in crate::app) fn route(method: &str) -> Option<crate::app::rpc::ReservedRoute> {
    (method == crate::operation::THREAD_POST_METHOD).then_some(post)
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
    if spawn::device(&app) || app.store.is_none() {
        return app.dispatch_deferring_with_context(method, params, Some(context));
    }
    let mut writer = crate::app::transactions::AgentWrite::reserved(state, timer, app);
    (writer.post_reserved(params), None)
}
