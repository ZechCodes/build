//! Hook registration, rotation and deletion against the hosted device routes
//! (#1519). A service, not RPC: the MCP tools and the settings verbs call it.
//!
//! **Registration** is refused before anything else where scripts cannot be
//! confined. Otherwise it pins the script, makes sure the device's recipient
//! key for the current pairing epoch is published (persisted first, so a lost
//! reply re-sends the same key), reserves the hook locally and registers it
//! under the reservation's key, so a lost reply recovers the same hook. The
//! creation secret is dropped unread: the user gets a usable credential once,
//! in settings, by an immediate rotation.
//!
//! **Rotation and deletion** carry the caller's operation id. A repeat returns
//! the first result with no secret; a lost rotation reply needs a new
//! operation. Operation records hold metadata only, never a credential.

use std::path::PathBuf;

use serde::Serialize;

use crate::http::hosted::webhook_device::{
    DeviceFailure, KeyPublication, NewHostedHook, OneTimeSecret, RotationMode, WebhookDeviceApi,
};
use crate::store::webhook_hooks::{
    NewWebhookHook, WebhookCredentialMeta, WebhookHookError, WebhookHookOperation,
    WebhookHookRecord, WebhookHookState, WebhookOperationKind,
};
use crate::store::webhook_inbox::WebhookTarget;
use crate::store::{Store, StoreError};
use crate::webhook_crypto::{Publication, RecipientKeyRegistration, RecipientKeyStore};
use crate::webhook_handler::{PinError, ScriptStore};

/// The header a sender puts the hook credential in (#1517).
pub const CREDENTIAL_HEADER: &str = "X-Build-Webhook-Token";

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ControlError {
    #[error("webhook handler scripts cannot run on this machine")]
    Unsupported,
    #[error("the handler script can't be used")]
    Script,
    #[error("the request is invalid")]
    Invalid,
    #[error("a different hook already uses that label")]
    Conflict,
    #[error("no such hook")]
    NotFound,
    #[error("the hook's pending calls changed")]
    PendingChanged(u64),
    #[error("Build couldn't reach the webhook service")]
    Unavailable,
    #[error("the webhook service refused the request")]
    Refused,
    #[error("the local hook registry failed")]
    Store,
}

impl From<DeviceFailure> for ControlError {
    fn from(failure: DeviceFailure) -> Self {
        match failure {
            DeviceFailure::Unavailable => Self::Unavailable,
            DeviceFailure::Refused => Self::Refused,
            DeviceFailure::NotFound => Self::NotFound,
            DeviceFailure::Conflict => Self::Conflict,
            DeviceFailure::PendingChanged(pending) => Self::PendingChanged(pending),
        }
    }
}

impl From<StoreError> for ControlError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::WebhookHooks(WebhookHookError::Conflict) => Self::Conflict,
            StoreError::WebhookHooks(WebhookHookError::NotFound) => Self::NotFound,
            StoreError::WebhookHooks(WebhookHookError::Invalid) => Self::Invalid,
            _ => Self::Store,
        }
    }
}

impl From<PinError> for ControlError {
    fn from(error: PinError) -> Self {
        match error {
            PinError::RunnerUnsupported => Self::Unsupported,
            _ => Self::Script,
        }
    }
}

pub struct HookControlsConfig<A> {
    pub store: Store,
    pub api: A,
    pub keys: RecipientKeyStore,
    pub scripts: ScriptStore,
    pub identity_private_key_b64: String,
    pub issuer: String,
}

pub struct HookControls<A> {
    store: Store,
    api: A,
    keys: RecipientKeyStore,
    scripts: ScriptStore,
    identity_private_key_b64: zeroize::Zeroizing<String>,
    issuer: String,
    registration: tokio::sync::Mutex<()>,
    changes: WebhookChangeFeed,
}

/// A hook an agent asked for.
#[derive(Debug, Clone)]
pub struct HookRequest {
    pub project_id: String,
    pub target: WebhookTarget,
    pub script: PathBuf,
    pub label: String,
}

/// What registration returns. It never carries a credential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CreatedHook {
    pub hook_id: String,
    pub endpoint: String,
    pub header_name: &'static str,
    pub created: bool,
}

/// A rotation's result. `secret` is present only on the first reply, and
/// never once a newer rotation has superseded it: `credential` is then the
/// current one the settings row shows.
#[derive(Debug)]
pub struct IssuedCredential {
    pub hook_id: String,
    pub credential: WebhookCredentialMeta,
    pub secret: Option<OneTimeSecret>,
    pub replayed: bool,
    pub superseded: bool,
    /// The registry revision the rotation left the hook at.
    pub revision: u64,
}

/// What a committed deletion reports; a retry with its operation id returns
/// the same.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookDeletion {
    pub hook_id: String,
    pub cancelled_pending: u64,
    pub revoked_at_ms: u64,
    pub revision: u64,
}

impl<A: WebhookDeviceApi> HookControls<A> {
    pub fn new(config: HookControlsConfig<A>) -> Self {
        Self {
            store: config.store,
            api: config.api,
            keys: config.keys,
            scripts: config.scripts,
            identity_private_key_b64: zeroize::Zeroizing::new(config.identity_private_key_b64),
            issuer: config.issuer,
            registration: tokio::sync::Mutex::new(()),
            changes: WebhookChangeFeed::default(),
        }
    }

    /// Every committed hook change, for `webhooks.changed`.
    pub fn changes(&self) -> &WebhookChangeFeed {
        &self.changes
    }

    fn publish_change(&self, record: &WebhookHookRecord) {
        let hook_ids = record.hook_id.iter().cloned().collect();
        self.changes
            .publish(&record.project_id, hook_ids, record.revision);
    }

    pub fn supported(&self) -> bool {
        self.scripts.supported()
    }

    pub fn endpoint(&self) -> String {
        format!("{}/api/webhooks/calls", self.issuer.trim_end_matches('/'))
    }

    pub async fn register(
        &self,
        request: HookRequest,
        now_ms: u64,
    ) -> Result<CreatedHook, ControlError> {
        if !self.supported() {
            return Err(ControlError::Unsupported);
        }
        let revision = self.scripts.pin(&request.script)?.to_string();
        let _serialized = self.registration.lock().await;
        let device_epoch = self.ensure_key_published(now_ms).await?;
        let reservation = self.store.webhook_hook_reserve(&NewWebhookHook {
            registration_key: uuid::Uuid::new_v4().to_string(),
            device_id: self.keys.device_id().to_owned(),
            device_epoch,
            project_id: request.project_id,
            target: request.target,
            handler_revision: revision,
            label: request.label,
            reserved_at_ms: now_ms,
        })?;
        if let Some(hook_id) = reservation.hook_id.clone() {
            return Ok(self.created(hook_id, false));
        }
        self.register_reserved(&reservation, now_ms).await
    }

    async fn register_reserved(
        &self,
        reservation: &WebhookHookRecord,
        now_ms: u64,
    ) -> Result<CreatedHook, ControlError> {
        let reply = self
            .api
            .register(&NewHostedHook {
                registration_key: reservation.registration_key.clone(),
                project_id: reservation.project_id.clone(),
                target_agent_id: reservation.target.agent_id.clone(),
                handler_revision: reservation.handler_revision.clone(),
                label: reservation.label.clone(),
            })
            .await;
        let registration = match reply {
            Ok(registration) => registration,
            Err(DeviceFailure::Unavailable) => return Err(ControlError::Unavailable),
            Err(failure) => {
                self.store
                    .webhook_hook_abandon(&reservation.registration_key)?;
                return Err(failure.into());
            }
        };
        let hook_id = registration.hook_id.clone();
        drop(registration);
        self.store
            .webhook_hook_activate(&reservation.registration_key, &hook_id, now_ms)?;
        self.publish_change(&self.recorded(&hook_id)?);
        Ok(self.created(hook_id, true))
    }

    fn created(&self, hook_id: String, created: bool) -> CreatedHook {
        CreatedHook {
            hook_id,
            endpoint: self.endpoint(),
            header_name: CREDENTIAL_HEADER,
            created,
        }
    }

    /// The current pairing epoch, once its recipient key is published.
    async fn ensure_key_published(&self, now_ms: u64) -> Result<u64, ControlError> {
        let hosted = self.api.recipient_keys().await?;
        let epoch = hosted.device_epoch;
        let registration = match self.keys.begin_publication(epoch, now_ms) {
            Ok(Publication::Current(_)) => return Ok(epoch),
            Ok(Publication::Pending(registration)) => registration,
            Err(_) => return Err(ControlError::Store),
        };
        let known = hosted
            .keys
            .iter()
            .any(|key| key.key_version == registration.key_version && key.device_epoch == epoch);
        if !known {
            self.publish(&registration).await?;
        }
        self.keys
            .confirm_publication(registration.key_version, now_ms)
            .map_err(|_| ControlError::Store)?;
        Ok(epoch)
    }

    async fn publish(&self, registration: &RecipientKeyRegistration) -> Result<(), ControlError> {
        let signature = registration
            .sign(&self.identity_private_key_b64)
            .map_err(|_| ControlError::Refused)?;
        let publication = KeyPublication {
            device_epoch: registration.device_epoch,
            key_version: registration.key_version,
            public_key: registration.public_key_b64url.clone(),
            created_at_ms: registration.created_at_ms,
            signature,
        };
        match self.api.publish_key(&publication).await {
            Ok(_) => Ok(()),
            Err(DeviceFailure::Conflict) => self.published_after_conflict(registration).await,
            Err(failure) => Err(failure.into()),
        }
    }

    /// A conflict on a re-sent key means its first reply was lost only if the
    /// hosted side now lists this version for this epoch.
    async fn published_after_conflict(
        &self,
        registration: &RecipientKeyRegistration,
    ) -> Result<(), ControlError> {
        let hosted = self.api.recipient_keys().await?;
        let listed = hosted.keys.iter().any(|key| {
            key.key_version == registration.key_version
                && key.device_epoch == registration.device_epoch
        });
        listed.then_some(()).ok_or(ControlError::Conflict)
    }

    pub async fn rotate(
        &self,
        hook_id: &str,
        mode: RotationMode,
        operation_id: &str,
    ) -> Result<IssuedCredential, ControlError> {
        let hook = self.live_hook(hook_id)?;
        let rotation = self.api.rotate(hook_id, mode, operation_id).await?;
        let credential = WebhookCredentialMeta {
            key_version: rotation.key_version,
            rotated_at_ms: rotation.rotated_at_ms,
            previous_valid_until_ms: rotation.previous_valid_until_ms,
        };
        let operation = WebhookHookOperation {
            operation_id: operation_id.to_owned(),
            kind: WebhookOperationKind::Rotate,
            hook_id: hook.hook_id.clone().unwrap_or_default(),
            result: serde_json::json!({
                "key_version": credential.key_version,
                "rotated_at_ms": credential.rotated_at_ms,
                "previous_valid_until_ms": credential.previous_valid_until_ms,
            }),
        };
        self.store
            .webhook_hook_finish_operation(&operation, None, Some(&credential))?;
        let record = self.recorded(hook_id)?;
        if !rotation.replayed {
            self.publish_change(&record);
        }
        let current = record.credential;
        let superseded = current.key_version > credential.key_version;
        Ok(IssuedCredential {
            revision: record.revision,
            hook_id: rotation.hook_id.clone(),
            credential: if superseded { current } else { credential },
            secret: rotation.secret.filter(|_| !superseded),
            replayed: rotation.replayed,
            superseded,
        })
    }

    pub async fn delete(
        &self,
        hook_id: &str,
        expected_pending: u64,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError> {
        if let Some(done) = self.finished_deletion(hook_id, operation_id)? {
            return Ok(done);
        }
        self.live_hook(hook_id)?;
        let deletion = self
            .api
            .delete(hook_id, expected_pending, operation_id)
            .await?;
        let operation = WebhookHookOperation {
            operation_id: operation_id.to_owned(),
            kind: WebhookOperationKind::Delete,
            hook_id: hook_id.to_owned(),
            result: serde_json::json!({
                "cancelled": deletion.cancelled,
                "deleted_at_ms": deletion.deleted_at_ms,
            }),
        };
        self.store.webhook_hook_finish_operation(
            &operation,
            Some(WebhookHookState::Revoked),
            None,
        )?;
        let record = self.recorded(hook_id)?;
        self.publish_change(&record);
        Ok(HookDeletion {
            hook_id: hook_id.to_owned(),
            cancelled_pending: deletion.cancelled,
            revoked_at_ms: deletion.deleted_at_ms,
            revision: record.revision,
        })
    }

    /// The first result of a deletion this bridge already committed under
    /// `operation_id`, so a retried reply never meets the revoked hook.
    fn finished_deletion(
        &self,
        hook_id: &str,
        operation_id: &str,
    ) -> Result<Option<HookDeletion>, ControlError> {
        let Some(done) = self.store.webhook_hook_operation(operation_id)? else {
            return Ok(None);
        };
        if done.kind != WebhookOperationKind::Delete || done.hook_id != hook_id {
            return Err(ControlError::Conflict);
        }
        let number = |key: &str| done.result[key].as_u64().unwrap_or_default();
        Ok(Some(HookDeletion {
            hook_id: hook_id.to_owned(),
            cancelled_pending: number("cancelled"),
            revoked_at_ms: number("deleted_at_ms"),
            revision: self.recorded(hook_id)?.revision,
        }))
    }

    /// An agent's delete: only a hook that targets the agent itself, and
    /// whatever calls are pending. Another agent's hook is not found. Its own
    /// revoked hook still replays a deletion made under `operation_id`.
    pub async fn delete_own(
        &self,
        owner: &WebhookTarget,
        hook_id: &str,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError> {
        let hook = self.recorded(hook_id)?;
        if hook.target != *owner {
            return Err(ControlError::NotFound);
        }
        match self.delete(hook_id, 0, operation_id).await {
            Err(ControlError::PendingChanged(pending)) => {
                self.delete(hook_id, pending, operation_id).await
            }
            other => other,
        }
    }

    /// The target agent is gone. Returns the hooks that changed.
    pub fn target_removed(&self, target: &WebhookTarget) -> Result<Vec<String>, ControlError> {
        let changed = self.store.webhook_hooks_target_removed(target)?;
        Ok(self.announce(changed))
    }

    /// Every agent of `entity_id` is gone. Returns the hooks that changed.
    pub fn entity_removed(&self, entity_id: &str) -> Result<Vec<String>, ControlError> {
        let changed = self.store.webhook_hooks_entity_removed(entity_id)?;
        Ok(self.announce(changed))
    }

    fn announce(&self, changed: Vec<WebhookHookRecord>) -> Vec<String> {
        changed.iter().for_each(|hook| self.publish_change(hook));
        changed
            .into_iter()
            .filter_map(|hook| hook.hook_id)
            .collect()
    }

    /// A hook that can still change: an unknown one is not found, a revoked
    /// or replaced one is a conflict.
    fn live_hook(&self, hook_id: &str) -> Result<WebhookHookRecord, ControlError> {
        let hook = self.recorded(hook_id)?;
        if hook.state.is_final() {
            return Err(ControlError::Conflict);
        }
        Ok(hook)
    }

    fn recorded(&self, hook_id: &str) -> Result<WebhookHookRecord, ControlError> {
        self.store
            .webhook_hook(hook_id)?
            .ok_or(ControlError::NotFound)
    }
}

mod changes;
mod reads;
mod service;
#[cfg(test)]
pub(crate) use changes::WebhookChange;
pub use changes::{WebhookChangeFeed, WebhookChanges};
pub use reads::{CallList, HookList};
pub(crate) use service::WebhookSettings;

#[cfg(test)]
mod fake;
#[cfg(test)]
mod reads_tests;
#[cfg(test)]
mod tests;
