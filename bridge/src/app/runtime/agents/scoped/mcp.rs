//! MCP uses the saved identities for admission. The socket still checks the
//! token, generation, project and tool surface against the admitted state.
use crate::app::mcp::McpConversationGeneration;
use crate::app::read_context::ReadContext;
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::{AppMutex, AppState};
use crate::mcp::BridgeAction;
use crate::timing::{FrameTimer, LockedFor};
use serde_json::Value;

fn owners(context: &ReadContext, agent: &str) -> Option<Vec<OwnerChain>> {
    let addressed = context.resolve_scope_owner(None, Some(agent)).ok()?;
    let ScopeKey::Run(owner) = addressed.record? else {
        return None;
    };
    context.delivery_owners(&owner, Some(agent))
}

/// Discovery and authentication inspect the live session and its current
/// binding. They release these shared keys before dispatching the action.
pub(in crate::app) fn preflight(context: &ReadContext, agent: &str) -> Option<ScopeSet> {
    let members = owners(context, agent)?;
    let mut builder = ScopeSet::builder();
    for member in &members {
        if !matches!(member.record, Some(ScopeKey::Run(_))) {
            return None;
        }
        builder = builder.shared(member, ScopeLevel::Agent);
    }
    (!members.is_empty()).then(|| builder.build())
}

/// Router messages share the tool name with coding posts. Check the wire
/// action too, and leave file intake and mixed tools on the device path.
pub(in crate::app) fn conversation_write(verb: &str, params: &Value) -> bool {
    matches!(
        verb,
        "set_topic" | "set_name" | "post_thread_message" | "message_agent"
    ) && params["action"] == verb
        && params
            .get("attachments")
            .is_none_or(|files| files.as_array().is_some_and(Vec::is_empty))
}

pub(in crate::app) fn lock_action<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    action: &BridgeAction,
    params: &Value,
    caller: &McpConversationGeneration,
) -> Result<LockedFor<'a, AppState>, &'static str> {
    let app = state.dispatch_lock(timer, action.tool_name(), params, Some(caller))?;
    if let Some(write) = crate::app::tracker::scoped::mutation::Mutation::for_mcp(action, caller) {
        return Ok(write
            .claim(state, timer, app)
            .unwrap_or_else(|| timer.lock(state)));
    }
    // A pending registry reconciliation also needs the full dispatcher.
    if app.device_lifecycle_dirty.get() && !super::spawn::device(&app) {
        drop(app);
        return Ok(timer.lock(state));
    }
    if matches!(
        action,
        BridgeAction::PostThreadMessage {
            still_working: true,
            ..
        }
    ) {
        return Ok(super::completion::lock_promotion(
            state,
            timer,
            app,
            &caller.entity_id,
            &caller.agent_id,
        ));
    }
    Ok(app)
}

pub(in crate::app) fn lock_action_with_filing<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    action: &BridgeAction,
    params: &Value,
    caller: &McpConversationGeneration,
) -> Result<(LockedFor<'a, AppState>, Option<String>), &'static str> {
    if let Some(filing) = crate::app::tracker::scoped::filing::Filing::for_action(action) {
        let guard = filing
            .claim(state, timer, caller)
            .unwrap_or_else(|| timer.lock(state));
        return Ok((guard, Some(filing.task_id)));
    }
    lock_action(state, timer, action, params, caller).map(|guard| (guard, None))
}

pub(super) fn scope(
    context: &ReadContext,
    verb: &str,
    params: &Value,
    caller: &McpConversationGeneration,
) -> Option<ScopeSet> {
    if !conversation_write(verb, params) {
        return None;
    }
    let mut members = context.delivery_owners(&caller.entity_id, Some(&caller.agent_id))?;
    if verb == "message_agent" {
        // The recipient gets a turn and the sender gets a sent-message entry.
        // Reserve both groups before the first write, even across a save.
        members.extend(owners(context, params["agent_id"].as_str()?)?);
    }
    super::agent_set(&members)
}
