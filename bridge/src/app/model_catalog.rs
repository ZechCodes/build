//! The `models.changed` push: an agent CLI on this machine changed what it
//! runs, so the model catalog a client holds is out of date (#203).
//!
//! The probing itself is a service of its own (`harness::installed`); this
//! only follows its change count for each greeted session, the way
//! `bridge.update_status` follows the update service.

use std::sync::Arc;

use super::AppState;
use crate::harness::dynamic_catalog::DynamicCatalog;
use crate::harness::harness_for;
use crate::harness::installed::{model_offer_from, Readings};
use crate::models::{
    self, AgentCapability, AgentProvider, AgentRole, ModelChoice, RoleModel, RoleModels,
};
use serde_json::{json, Value};

impl AppState {
    /// Serve catalogs, and announce their changes, from `readings` rather
    /// than the process's own.
    pub fn with_cli_readings(mut self, readings: Arc<Readings>) -> Self {
        self.cli_readings = readings;
        if self.snapshot_projection_initialized() {
            self.cli_readings.warm();
        }
        self
    }

    /// The model the user declared first for `role`, of those this machine
    /// runs.
    pub(in crate::app) fn role_model_here(
        &self,
        role: AgentRole,
        capability: Option<crate::models::AgentCapability>,
    ) -> Option<&RoleModel> {
        role_model_from(
            self.default_harness,
            &self.role_models,
            &self.cli_readings,
            &self.cli_readings.dynamic_catalog_snapshot(),
            role,
            capability,
        )
    }

    /// `choice`, less a model this machine's CLI cannot run: a default the
    /// user set is started on the harness's own model rather than refused.
    pub(in crate::app) fn runnable_default(&self, choice: ModelChoice) -> ModelChoice {
        runnable_default_from(&self.cli_readings, choice)
    }
}

pub(in crate::app) fn runnable_default_from(
    readings: &Arc<Readings>,
    mut choice: ModelChoice,
) -> ModelChoice {
    let harness = harness_for(choice.provider);
    // A dynamically discovered choice can become runnable again on refresh.
    if harness.dynamic_catalog_id().is_some() {
        return choice;
    }
    if choice.model.as_deref().is_some_and(|model| {
        model_offer_from(readings, choice.provider)
            .refusal(model, harness.cli_name())
            .is_some()
    }) {
        choice.model = None;
    }
    choice
}

/// Both settings snapshots and live catalog reads keep the legacy model rows
/// empty for a dynamic device fallback. Its offer travels in the extension.
pub(in crate::app) fn project_legacy_catalog(
    answer: &mut Value,
    catalogs: &[models::ProviderCatalog],
    default_harness: AgentProvider,
) {
    let selected = catalogs.iter().find(|row| row.id == default_harness);
    answer["models"] = json!(selected
        .map(|row| row.models.as_slice())
        .unwrap_or_default());
    answer["efforts"] = json!(selected.map(|row| row.efforts).unwrap_or_default());
    answer["providers"] = json!(catalogs);
}

/// Resolve the existing catalogue from captured, committed settings. This may
/// inspect executable identity and schedule normal CLI refreshes, so independent
/// readers call it only after releasing AppState.
pub(in crate::app) fn harness_table_from(
    default_harness: AgentProvider,
    role_models: &RoleModels,
    readings: &Arc<Readings>,
) -> Value {
    let default_harness = default_harness.for_new_agent();
    let catalog = readings.dynamic_catalog_snapshot();
    let by_role = crate::models::AgentRole::ALL
        .into_iter()
        .map(|role| {
            let filled =
                role_model_from(default_harness, role_models, readings, &catalog, role, None).map(
                    |entry| {
                        json!({
                            "provider": entry.provider.unwrap_or(default_harness).for_new_agent(),
                            "model": entry.model,
                            "capability": entry.capability,
                            "direction": entry.capability.describes(),
                        })
                    },
                );
            (role.wire_id().to_string(), json!(filled))
        })
        .collect::<serde_json::Map<_, _>>();
    let mut table = json!({
        "harnesses": models::creation_catalogs_from(readings),
        "default_harness": default_harness,
        "roles": crate::models::AgentRole::ALL
            .map(|role| json!({ "id": role.wire_id(), "describes": role.describes() })),
        "capabilities": crate::models::AgentCapability::ALL.map(|capability| json!({
            "id": capability.wire_id(),
            "direction": capability.describes(),
        })),
        // What this device has declared, in the user's own order.
        "role_models": role_models.for_new_agents(),
        // And which model answers each role right now.
        "roles_in_effect": by_role,
    });
    catalog.project(&mut table, false);
    table
}

fn role_model_from<'a>(
    default_harness: AgentProvider,
    role_models: &'a RoleModels,
    readings: &Arc<Readings>,
    catalog: &DynamicCatalog,
    role: AgentRole,
    capability: Option<AgentCapability>,
) -> Option<&'a RoleModel> {
    role_models.for_role_where(role, capability, |entry| {
        let provider = entry.provider.unwrap_or(default_harness).for_new_agent();
        let harness = harness_for(provider);
        if let Some(catalog_id) = harness.dynamic_catalog_id() {
            return catalog
                .validate_selection(catalog_id, &entry.model, None)
                .is_ok();
        }
        model_offer_from(readings, provider)
            .refusal(&entry.model, harness.cli_name())
            .is_none()
    })
}
