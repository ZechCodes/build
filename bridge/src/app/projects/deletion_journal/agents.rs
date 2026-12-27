//! Session ownership must match retirement, even when projects share a checkout.
use super::*;
use crate::agent::Agent;
use crate::app::runtime::delivery::queue::DeliveryCompletion;
use crate::project_roster::ProjectRole;

pub(super) fn roster<'a>(
    app: &'a AppState,
    plan: &'a ProjectDeletionPlan,
) -> impl Iterator<Item = &'a Agent> {
    plan.run_ids
        .iter()
        .chain(&plan.plan_ids)
        .filter_map(|id| app.entity_agents(id).ok())
        .flat_map(|roster| roster.iter())
}

fn label(agent: &Agent) -> String {
    agent
        .name
        .clone()
        .unwrap_or_else(|| match agent.project_role {
            Some(ProjectRole::Coordinator) => "Project coordinator".into(),
            _ => format!("Agent {}", agent.ordinal),
        })
}

/// A launch outside the app lock has no registered handle to stop yet. Once
/// admission installs the project fence no new launch can acquire a claim.
pub(super) fn blocker(app: &AppState, plan: &ProjectDeletionPlan) -> Option<String> {
    let launching: std::collections::HashSet<_> =
        app.session_registry.starting_agent_tabs().collect();
    if launching.is_empty() {
        return None;
    }
    let starting = roster(app, plan)
        .any(|agent| launching.contains(&crate::app::agent_tab_id(&agent.id)))
        || plan
            .roots
            .iter()
            .any(|root| app.session_registry.pending_agent_within(root));
    starting.then(|| "Wait for the agent to finish starting, then check again.".into())
}

/// Read live registrations, never a saved lifecycle flag or a checkout match.
/// A retained screen after EOF belongs to history, not a running process.
pub(super) fn running(app: &AppState, plan: &ProjectDeletionPlan) -> Vec<Value> {
    let mut agents = app
        .session_registry
        .project_deletion_keys(plan)
        .into_iter()
        .filter_map(|key| app.session_registry.agent_snapshot(&key))
        .filter(|tab| tab.live && tab.end.reason().is_none())
        .filter_map(|tab| {
            let (owner, id) = tab.role.agent()?;
            let agent = app
                .entity_agents(owner)
                .ok()
                .and_then(|agents| agents.by_id(id));
            Some(json!({
                "id": id,
                "name": agent.map(label).unwrap_or_else(|| id.to_owned()),
                "session_id": tab.instance.map(|instance| instance.id),
                "turn_started": agent.and_then(|agent| agent.working_since.as_deref()),
            }))
        })
        .collect::<Vec<_>>();
    agents.sort_by(|a, b| {
        (a["id"].as_str(), a["session_id"].as_str())
            .cmp(&(b["id"].as_str(), b["session_id"].as_str()))
    });
    agents
}

/// An accepted send may still be returning its final callback when the agent
/// exits. Include old checkout addresses, as conversation reset does.
pub(super) fn deliveries(app: &AppState, plan: &ProjectDeletionPlan) -> Vec<DeliveryCompletion> {
    roster(app, plan)
        .flat_map(|agent| app.delivery_queue.execution_keys_for(&agent.id))
        .filter_map(|key| app.delivery_queue.execution_completion(key))
        .collect()
}
