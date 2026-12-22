//! Scoped wire observations and invalidations; no session mutation belongs here.
use crate::app::AppState;
use crate::compaction::{
    CompactionScope, CompactionSource, CompactionThresholds, ResolvedCompactionPolicy,
};
use crate::harness::compaction::{AppliedCompactionPolicy, CompactionEnforcement};
use crate::models::AgentProvider;
use serde_json::{json, Value};

type ProviderPolicies = [(
    AgentProvider,
    ResolvedCompactionPolicy,
    ResolvedCompactionPolicy,
); AgentProvider::ALL.len()];

struct ScopePolicies {
    providers: ProviderPolicies,
    #[cfg(test)]
    workspace: bool,
}

impl ScopePolicies {
    fn render(self) -> Value {
        #[cfg(test)]
        if self.workspace {
            crate::app::snapshot_projection::work_counts::policy_observations::workspace_render();
        }
        let mut inherited = serde_json::Map::new();
        let mut effective = serde_json::Map::new();
        for (provider, parent, policy) in self.providers {
            inherited.insert(provider.wire_id().into(), parent.observation());
            effective.insert(provider.wire_id().into(), policy.observation());
        }
        json!({"inherited": inherited, "effective": effective})
    }
}

pub(in crate::app) struct ScopeCompaction {
    thresholds: CompactionThresholds,
    policies: ScopePolicies,
}

impl ScopeCompaction {
    pub(in crate::app) fn write_to(self, record: &mut Value) {
        record["compaction_thresholds"] = self.thresholds.read_value();
        record["compaction"] = self.policies.render();
    }
}

impl AppState {
    fn scope_parent(&self, scope: &CompactionScope) -> Option<CompactionScope> {
        match scope {
            CompactionScope::Device => None,
            CompactionScope::Project(_) => Some(CompactionScope::Device),
            CompactionScope::Workspace(id) => self
                .workspaces
                .get(id)
                .map(|workspace| CompactionScope::Project(workspace.project_id.clone())),
        }
    }

    fn scope_policy(
        &self,
        scope: Option<&CompactionScope>,
        provider: AgentProvider,
    ) -> ResolvedCompactionPolicy {
        if let Some(scope) = scope {
            if let Some(threshold) = self
                .compaction_thresholds(scope)
                .ok()
                .and_then(|map| map.get(provider))
            {
                return ResolvedCompactionPolicy {
                    threshold,
                    source: scope.source(),
                };
            }
            return self.scope_policy(self.scope_parent(scope).as_ref(), provider);
        }
        ResolvedCompactionPolicy {
            threshold: crate::compaction::CompactionThreshold::HarnessDefault,
            source: CompactionSource::Default,
        }
    }

    fn capture_scope_policies(&self, scope: &CompactionScope) -> ScopePolicies {
        let parent = self.scope_parent(scope);
        ScopePolicies {
            providers: AgentProvider::ALL.map(|provider| {
                (
                    provider,
                    self.scope_policy(parent.as_ref(), provider),
                    self.scope_policy(Some(scope), provider),
                )
            }),
            #[cfg(test)]
            workspace: matches!(scope, CompactionScope::Workspace(_)),
        }
    }

    pub(in crate::app) fn scope_compaction_observation(&self, scope: &CompactionScope) -> Value {
        self.capture_scope_policies(scope).render()
    }

    pub(in crate::app) fn capture_scope_compaction(
        &self,
        scope: &CompactionScope,
    ) -> ScopeCompaction {
        ScopeCompaction {
            thresholds: self.compaction_thresholds(scope).unwrap_or_default(),
            policies: self.capture_scope_policies(scope),
        }
    }

    pub(in crate::app) fn add_scope_compaction(&self, record: &mut Value, scope: &CompactionScope) {
        self.capture_scope_compaction(scope).write_to(record);
    }

    pub(crate) fn set_project_compaction(
        &mut self,
        project: &str,
        patch: &Value,
    ) -> Result<Value, String> {
        // Require a live project record before committing: the response must be authoritative.
        if self.projects.get(project).is_none() {
            return Err("unknown compaction policy owner".into());
        }
        self.patch_compaction_thresholds(CompactionScope::Project(project.into()), patch)?;
        Ok(self.project_json(self.projects.get(project).expect("validated project")))
    }

    pub(crate) fn set_workspace_compaction(
        &mut self,
        workspace: &str,
        patch: &Value,
    ) -> Result<Value, String> {
        self.patch_compaction_thresholds(CompactionScope::Workspace(workspace.into()), patch)?;
        self.workspace_get(&json!({"workspace_id": workspace}))
    }

    #[cfg(test)]
    pub(in crate::app) fn agent_compaction_observation(
        &self,
        owner: &str,
        agent: &str,
        applied: Option<&AppliedCompactionPolicy>,
        admitted_between_turn: Option<&AppliedCompactionPolicy>,
    ) -> Value {
        let configured = self
            .resolve_snapshot_compaction_policy(owner, agent, true)
            .ok();
        self.capture_agent_compaction(
            owner,
            agent,
            configured,
            applied.cloned(),
            admitted_between_turn,
        )()
    }

    pub(in crate::app) fn capture_agent_compaction(
        &self,
        owner: &str,
        agent: &str,
        configured: Option<ResolvedCompactionPolicy>,
        applied: Option<AppliedCompactionPolicy>,
        admitted_between_turn: Option<&AppliedCompactionPolicy>,
    ) -> impl FnOnce() -> Value + Send + 'static {
        let inherited = self
            .resolve_snapshot_compaction_policy(owner, agent, false)
            .ok();
        // A pre-init Build gate is known, but it cannot establish an active
        // provider policy or a pending-change comparison. Never infer native.
        let enforcement_policy = applied.as_ref().or_else(|| {
            admitted_between_turn
                .filter(|policy| policy.enforcement == CompactionEnforcement::BetweenTurn)
        });
        let (enforcement, reason) = match enforcement_policy {
            None => ("unsupported", Some("active_policy_unknown")),
            Some(policy) => (
                match policy.enforcement {
                    CompactionEnforcement::Native => "native",
                    CompactionEnforcement::BetweenTurn => "between_turn",
                    CompactionEnforcement::Unsupported => "unsupported",
                },
                policy.reason.as_deref(),
            ),
        };
        let reason = reason.map(str::to_owned);
        let pending = applied
            .as_ref()
            .zip(configured.as_ref())
            .map(|(applied, configured)| {
                applied.requested != *configured
                    || self
                        .entity_agents(owner)
                        .ok()
                        .and_then(|agents| agents.resolve(Some(agent)).ok())
                        .is_some_and(|agent| agent.choice.provider != applied.choice.provider)
            });
        let active_model = self
            .entity_agents(owner)
            .ok()
            .and_then(|agents| agents.resolve(Some(agent)).ok())
            .and_then(|agent| agent.active_model.clone());
        move || {
            let active = applied.map(|policy| {
            let mut observation = policy.requested.observation();
            observation["evidence"] = json!("applied_at_start");
            observation["provider"] = json!(policy.choice.provider);
            observation["qualification"] = json!({"version": policy.capabilities.qualification.version, "evidence": policy.capabilities.qualification.evidence});
            observation["translated_trigger"] = json!(policy.translated_trigger);
            if let Some(crate::harness::compaction::NativeCompactionSettings::ClaudeWindow(window)) = policy.native_settings {
                observation["native_window"] = window.map_or(json!("auto"), |window| json!(window));
                let model_window = active_model.as_deref()
                    .or(policy.choice.model.as_deref())
                    .and_then(|model| crate::models::context_window_of(policy.choice.provider, model));
                let estimated_window = window.zip(model_window).map(|(window, model)| window.min(model));
                observation["native_trigger"] = json!({
                    "exact": false,
                    "formula": "min(native_window, model_window) - min(maxOutput, 20000) - 13000",
                    "catalog_window_estimate": estimated_window.map(|window| json!({
                        "min_tokens": window.saturating_sub(33_000),
                        "max_tokens": window.saturating_sub(13_000)
                    })),
                    "reason": "effective model window, output reserve and managed policy are provider-owned; no live native readback"
                });
            }
            observation
        });
            json!({"configured": configured.map(|policy| policy.observation()),
            "inherited": inherited.map(|policy| policy.observation()), "active": active,
            "enforcement": enforcement, "reason": reason, "pending_change": pending})
        }
    }

    pub(in crate::app) fn note_compaction_changed(&self, scope: &str, owner: Option<&str>) {
        self.changes().note_compaction(scope, owner);
    }
}
