//! The `webhooks.*` settings verbs (#1519): admission under the app lock,
//! the signed hosted work deferred off it. Only the verified paired device's
//! user may manage this device's hooks.
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;

use super::{AppState, DeferredWork, VerbReply};
use crate::api::v1::webhooks::{
    refusal_message, CallsParams, CallsResult, CredentialState, DeleteParams, DeleteResult,
    ListParams, ListResult, ListScope, RevokedState, RotateParams, RotateResult,
};
use crate::api::v1::{answer, Answer};
use crate::api::ApiError;
use crate::execution::CallContext;
use crate::store::webhook_inbox::WebhookTarget;
use crate::webhook_controls::{ControlError, IssuedCredential, WebhookSettings, CREDENTIAL_HEADER};

mod agent_hooks;
mod device;
#[cfg(test)]
pub(in crate::app) use device::{DeviceWebhooks, ServiceTuning};
mod retirement;
pub(in crate::app) use retirement::HookRetirement;
#[cfg(test)]
mod tests;

type Work = Box<dyn FnOnce(&dyn WebhookSettings) -> Result<Value, String> + Send>;

impl AppState {
    /// Wire this device's hook controls, and settle their registry against
    /// the agents this boot recovered.
    pub(crate) fn with_webhook_settings(mut self, settings: Arc<dyn WebhookSettings>) -> Self {
        self.webhook_retirement = HookRetirement::start(settings.clone(), self.live_targets());
        self.webhook_settings = Some(settings);
        self
    }

    /// Wait for queued hook retirements, for tests that assert on them.
    #[cfg(test)]
    pub(crate) fn settle_webhook_retirement(&self) {
        if let Some(retirement) = &self.webhook_retirement {
            retirement.settle();
        }
    }

    #[cfg(test)]
    pub(crate) fn set_webhooks_for_test(&mut self, enabled: bool) {
        self.webhooks = crate::api::v1::webhooks::WebhookRollout::override_for_test(enabled);
    }

    pub(crate) fn webhooks_list(
        &mut self,
        caller: &CallContext,
        params: ListParams,
    ) -> Result<Answer<ListResult>, ApiError> {
        let limit = params.limit()?;
        let names = self.agent_names();
        self.defer_webhook_work(
            caller,
            Box::new(move |settings| {
                let ListParams {
                    project_id, cursor, ..
                } = params;
                let page = settings
                    .list(project_id.as_deref(), cursor.as_deref(), limit, &names)
                    .map_err(refusal_message)?;
                reply(&ListResult {
                    scope: ListScope { project_id },
                    hooks: page.hooks,
                    next_cursor: page.next_cursor,
                    server_now_ms: now_ms(),
                })
            }),
        )
    }

    pub(crate) fn webhooks_calls(
        &mut self,
        caller: &CallContext,
        params: CallsParams,
    ) -> Result<Answer<CallsResult>, ApiError> {
        let limit = params.limit()?;
        self.defer_webhook_work(
            caller,
            Box::new(move |settings| {
                let page = settings
                    .calls(&params.hook_id, params.cursor.as_deref(), limit)
                    .map_err(refusal_message)?;
                reply(&CallsResult {
                    hook_id: params.hook_id,
                    calls: page.calls,
                    next_cursor: page.next_cursor,
                    server_now_ms: now_ms(),
                })
            }),
        )
    }

    pub(crate) fn webhooks_delete(
        &mut self,
        caller: &CallContext,
        params: DeleteParams,
    ) -> Result<Answer<DeleteResult>, ApiError> {
        self.defer_webhook_work(
            caller,
            Box::new(move |settings| {
                let deleted = settings
                    .delete(
                        &params.hook_id,
                        params.expected_pending,
                        &params.operation_id,
                    )
                    .map_err(refusal_message)?;
                reply(&DeleteResult {
                    hook_id: deleted.hook_id,
                    state: RevokedState::Revoked,
                    cancelled_pending: deleted.cancelled_pending,
                    revoked_at_ms: deleted.revoked_at_ms,
                    revision: deleted.revision,
                })
            }),
        )
    }

    pub(crate) fn webhooks_rotate(
        &mut self,
        caller: &CallContext,
        params: RotateParams,
    ) -> Result<Answer<RotateResult>, ApiError> {
        self.defer_webhook_work(
            caller,
            Box::new(move |settings| {
                let issued = settings
                    .rotate(&params.hook_id, params.mode, &params.operation_id)
                    .map_err(refusal_message)?;
                reply(&rotation(issued))
            }),
        )
    }

    /// The settings whose registry feed a greeted session hears, while
    /// webhooks are offered on a device that has settings to manage.
    pub(in crate::app) fn offered_webhook_settings(&self) -> Option<Arc<dyn WebhookSettings>> {
        self.webhooks.require().ok()?;
        self.webhook_settings.clone()
    }

    /// Admits a settings call and leaves its hosted work for the drain.
    fn defer_webhook_work<R: serde::de::DeserializeOwned>(
        &mut self,
        caller: &CallContext,
        work: Work,
    ) -> Result<Answer<R>, ApiError> {
        self.webhooks.require()?;
        let unavailable = || ApiError::unavailable(refusal_message(ControlError::Unavailable));
        let settings = self.webhook_settings.clone().ok_or_else(unavailable)?;
        if !caller.is_verified_device(settings.device_id()) {
            return Err(ApiError::unavailable("unauthorized"));
        }
        let caller = caller.clone();
        let work = DeferredWork::External(Box::new(move || {
            if !caller.execution_is_live() {
                return Err("unauthorized".into());
            }
            work(settings.as_ref())
        }));
        answer(Ok(VerbReply::deferred(work)))
    }

    /// Every agent a hook may target now.
    fn live_targets(&self) -> HashSet<WebhookTarget> {
        let plans = self.plans.iter().map(|(id, plan)| (id, &plan.agents));
        let runs = self.runs.iter().map(|(id, run)| (id, &run.agents));
        plans
            .chain(runs)
            .flat_map(|(entity_id, roster)| {
                roster.iter().map(move |agent| WebhookTarget {
                    entity_id: entity_id.clone(),
                    agent_id: agent.id.clone(),
                })
            })
            .collect()
    }

    /// Every agent's display name by id, for the target column.
    fn agent_names(&self) -> HashMap<String, String> {
        let rosters = self
            .plans
            .values()
            .map(|plan| &plan.agents)
            .chain(self.runs.values().map(|run| &run.agents));
        rosters
            .flat_map(|roster| roster.iter())
            .filter_map(|agent| Some((agent.id.clone(), self.displayed_agent_name(agent)?)))
            .collect()
    }
}

/// The wire form of a rotation. The secret leaves only here, into the one
/// reply value, and only when it is still the current credential.
fn rotation(issued: IssuedCredential) -> RotateResult {
    let credential_state = match (issued.superseded, issued.replayed) {
        (true, _) => CredentialState::Superseded,
        (false, true) => CredentialState::AlreadyShown,
        (false, false) => CredentialState::Shown,
    };
    let credential = (credential_state == CredentialState::Shown)
        .then_some(issued.secret)
        .flatten()
        .map(|secret| secret.expose().to_owned());
    RotateResult {
        hook_id: issued.hook_id,
        key_version: issued.credential.key_version,
        rotated_at_ms: issued.credential.rotated_at_ms,
        previous_valid_until_ms: issued.credential.previous_valid_until_ms,
        header_name: CREDENTIAL_HEADER.to_owned(),
        credential_state,
        credential,
        revision: issued.revision,
    }
}

fn reply(result: &impl Serialize) -> Result<Value, String> {
    serde_json::to_value(result).map_err(|_| refusal_message(ControlError::Store))
}

fn now_ms() -> u64 {
    u64::try_from(crate::agent::now_ms()).unwrap_or(u64::MAX)
}
