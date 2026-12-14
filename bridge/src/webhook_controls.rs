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
//! operation. A deletion is recorded before it is sent, so a retry repeats the
//! request the hosted side may already have committed. Operation records hold
//! metadata only, never a credential.
//!
//! **Retirement.** When a target agent goes, its hooks become
//! `target_missing` here; a registration racing the removal finds the target
//! retired, or revokes the hosted hook it got. Refusing calls for revoked or
//! missing targets at delivery time is #1520's, not this module's.

use std::collections::HashSet;
use std::path::PathBuf;

use serde::Serialize;

use crate::http::hosted::webhook_device::{
    Deletion, DeviceFailure, KeyPublication, NewHostedHook, OneTimeSecret, RotationMode,
    WebhookDeviceApi,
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
    #[error("the hook's target agent no longer exists")]
    TargetMissing,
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
            StoreError::WebhookHooks(WebhookHookError::TargetGone) => Self::TargetMissing,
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
    key_clock: KeyClock,
}

/// The clock key retirement reads, in ms since the epoch. Production uses
/// [`crate::webhook_crypto::key_clock_ms`], the same clock the runner prunes
/// with, so a retirement and its cutoff are in one clock domain.
pub type KeyClock = std::sync::Arc<dyn Fn() -> u64 + Send + Sync>;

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
            key_clock: std::sync::Arc::new(crate::webhook_crypto::key_clock_ms),
        }
    }

    /// Read key retirement times from `clock` instead of the wall clock.
    #[cfg(test)]
    pub fn with_key_clock(mut self, clock: KeyClock) -> Self {
        self.key_clock = clock;
        self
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
        self.revoke_unconfirmed(now_ms).await;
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
        let reply = self.api.register(&hosted_request(reservation)).await;
        let registration = match reply {
            Ok(registration) => registration,
            // Only a conflict says the hosted side holds no hook for this
            // key; any other failure may be retried under the reservation.
            Err(DeviceFailure::Conflict) => {
                self.store
                    .webhook_hook_abandon(&reservation.registration_key)?;
                return Err(ControlError::Conflict);
            }
            Err(failure) => return Err(failure.into()),
        };
        let hook_id = registration.hook_id;
        let record =
            self.store
                .webhook_hook_activate(&reservation.registration_key, &hook_id, now_ms)?;
        if record.state == WebhookHookState::TargetMissing {
            self.revoke_retired(&record).await?;
            return Err(ControlError::TargetMissing);
        }
        self.publish_change(&record);
        Ok(self.created(hook_id, true))
    }

    /// Revoke this device's retired hosted hooks now, serialized with
    /// registration. One that fails stays for the next boot or registration.
    pub async fn retire_upstream(&self, now_ms: u64) {
        let _serialized = self.registration.lock().await;
        self.revoke_unconfirmed(now_ms).await;
    }

    /// Revoke every retired hook of this device whose hosted revocation is
    /// unconfirmed: a recorded hook is deleted, a reservation is first
    /// recovered. One that fails stays for the next attempt.
    async fn revoke_unconfirmed(&self, now_ms: u64) {
        let device_id = self.keys.device_id();
        let retired = match self
            .store
            .webhook_hooks_awaiting_revocation(device_id)
            .await
        {
            Ok(retired) => retired,
            Err(error) => return eprintln!("webhook retirement lookup failed: {error}"),
        };
        for record in retired {
            let revoked = match record.hook_id {
                Some(_) => self.revoke_retired(&record).await.map(drop),
                None => self.revoke_orphan(&record, now_ms).await,
            };
            if let Err(error) = revoked {
                eprintln!("webhook hosted revocation failed: {error}");
            }
        }
    }

    /// Re-send the orphan's registration: the same key returns the hook it
    /// may have created, which is then revoked; a conflict means the hosted
    /// side holds none for it.
    async fn revoke_orphan(
        &self,
        orphan: &WebhookHookRecord,
        now_ms: u64,
    ) -> Result<(), ControlError> {
        match self.api.register(&hosted_request(orphan)).await {
            Ok(registration) => {
                let record = self.store.webhook_hook_activate(
                    &orphan.registration_key,
                    &registration.hook_id,
                    now_ms,
                )?;
                self.revoke_retired(&record).await.map(drop)
            }
            Err(DeviceFailure::Conflict) => {
                Ok(self.store.webhook_hook_abandon(&orphan.registration_key)?)
            }
            Err(failure) => Err(failure.into()),
        }
    }

    /// Delete a retired target's hosted hook with whatever calls it holds.
    async fn revoke_retired(
        &self,
        record: &WebhookHookRecord,
    ) -> Result<HookDeletion, ControlError> {
        let hook_id = record.hook_id.as_deref().ok_or(ControlError::NotFound)?;
        let operation_id = format!("retire:{}", record.registration_key);
        self.delete_all_pending(hook_id, &operation_id).await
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
        // Older keys retire now, after the hosted side answered: the
        // registration's `now_ms` was sampled before it waited on the lock,
        // cleanup and hosted calls, and retention must not count that wait.
        self.keys
            .confirm_publication(registration.key_version, (self.key_clock)())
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
        let hook = self.live_hook(hook_id).await?;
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
        let committed =
            self.store
                .webhook_hook_finish_operation(&operation, None, Some(&credential))?;
        let record = self.recorded(hook_id).await?;
        // A replayed reply may still be the first this registry records.
        if committed {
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
        if let Some(done) = self.finished_deletion(hook_id, operation_id).await? {
            return Ok(done);
        }
        let hook = self.live_hook(hook_id).await?;
        let expected =
            self.store
                .webhook_hook_delete_request(operation_id, hook_id, expected_pending)?;
        let deletion = match self.api.delete(hook_id, expected, operation_id).await {
            Ok(deletion) => deletion,
            Err(DeviceFailure::PendingChanged(pending)) => {
                self.store
                    .webhook_hook_forget_delete_request(operation_id)?;
                return Err(ControlError::PendingChanged(pending));
            }
            Err(failure @ (DeviceFailure::NotFound | DeviceFailure::Conflict)) => self
                .revoked_upstream(&hook)
                .await?
                .ok_or(ControlError::from(failure))?,
            Err(failure) => return Err(failure.into()),
        };
        self.commit_deletion(hook_id, operation_id, &deletion).await
    }

    async fn commit_deletion(
        &self,
        hook_id: &str,
        operation_id: &str,
        deletion: &Deletion,
    ) -> Result<HookDeletion, ControlError> {
        let operation = WebhookHookOperation {
            operation_id: operation_id.to_owned(),
            kind: WebhookOperationKind::Delete,
            hook_id: hook_id.to_owned(),
            result: serde_json::json!({
                "cancelled": deletion.cancelled,
                "deleted_at_ms": deletion.deleted_at_ms,
            }),
        };
        let committed = self.store.webhook_hook_finish_operation(
            &operation,
            Some(WebhookHookState::Revoked),
            None,
        )?;
        let record = self.recorded(hook_id).await?;
        if committed {
            self.publish_change(&record);
        }
        Ok(HookDeletion {
            hook_id: hook_id.to_owned(),
            cancelled_pending: deletion.cancelled,
            revoked_at_ms: deletion.deleted_at_ms,
            revision: record.revision,
        })
    }

    /// A refused deletion alone does not say the hook is gone: the hosted
    /// hook list does. A hook it no longer lists as active was revoked, by an
    /// earlier attempt or elsewhere, and its pending calls with it.
    async fn revoked_upstream(
        &self,
        hook: &WebhookHookRecord,
    ) -> Result<Option<Deletion>, ControlError> {
        let hook_id = hook.hook_id.as_deref().ok_or(ControlError::NotFound)?;
        let mut cursor: Option<String> = None;
        loop {
            let page = self
                .api
                .list_hooks(Some(&hook.project_id), cursor.as_deref(), RECONCILE_PAGE)
                .await?;
            if let Some(listed) = page.hooks.iter().find(|h| h.hook_id == hook_id) {
                return Ok((listed.state != HOSTED_ACTIVE).then(|| revoked_now(hook_id)));
            }
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => return Ok(Some(revoked_now(hook_id))),
            }
        }
    }

    /// The first result of a deletion this bridge already committed under
    /// `operation_id`, so a retried reply never meets the revoked hook.
    async fn finished_deletion(
        &self,
        hook_id: &str,
        operation_id: &str,
    ) -> Result<Option<HookDeletion>, ControlError> {
        let Some(done) = self.store.webhook_hook_operation(operation_id).await? else {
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
            revision: self.recorded(hook_id).await?.revision,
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
        let hook = self.recorded(hook_id).await?;
        if hook.target != *owner {
            return Err(ControlError::NotFound);
        }
        self.delete_all_pending(hook_id, operation_id).await
    }

    /// A deletion with whatever calls are pending: a changed count is taken
    /// once, then reported.
    async fn delete_all_pending(
        &self,
        hook_id: &str,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError> {
        match self.delete(hook_id, 0, operation_id).await {
            Err(ControlError::PendingChanged(pending)) => {
                self.delete(hook_id, pending, operation_id).await
            }
            other => other,
        }
    }

    /// Settle the registry at boot against the agents that exist: hooks of
    /// a replaced pairing and of agents removed while the bridge was down
    /// change state, then hosted hooks of retired reservations are revoked.
    pub async fn reconcile(&self, live: &HashSet<WebhookTarget>, now_ms: u64) {
        let _serialized = self.registration.lock().await;
        match self
            .store
            .webhook_hooks_reconcile_boot(self.keys.device_id(), live)
        {
            Ok(changed) => drop(self.announce(changed)),
            Err(error) => eprintln!("webhook registry reconcile failed: {error}"),
        }
        self.revoke_unconfirmed(now_ms).await;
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

    /// A hook that can still change: an unknown one is not found; a revoked
    /// or replaced one, or one another pairing registered, is a conflict.
    async fn live_hook(&self, hook_id: &str) -> Result<WebhookHookRecord, ControlError> {
        let hook = self.recorded(hook_id).await?;
        if hook.state.is_final() || hook.device_id != self.keys.device_id() {
            return Err(ControlError::Conflict);
        }
        Ok(hook)
    }

    async fn recorded(&self, hook_id: &str) -> Result<WebhookHookRecord, ControlError> {
        self.store
            .webhook_hook(hook_id)
            .await?
            .ok_or(ControlError::NotFound)
    }
}

/// The hosted list's state for a hook that still receives calls.
const HOSTED_ACTIVE: &str = "active";
const RECONCILE_PAGE: u32 = 100;

fn hosted_request(reservation: &WebhookHookRecord) -> NewHostedHook {
    NewHostedHook {
        registration_key: reservation.registration_key.clone(),
        project_id: reservation.project_id.clone(),
        target_agent_id: reservation.target.agent_id.clone(),
        handler_revision: reservation.handler_revision.clone(),
        label: reservation.label.clone(),
    }
}

/// A revocation learned from the hosted list rather than a delete reply:
/// its cancelled count is unknown and reported as none.
fn revoked_now(hook_id: &str) -> Deletion {
    Deletion {
        hook_id: hook_id.to_owned(),
        cancelled: 0,
        deleted_at_ms: crate::agent::now_ms().try_into().unwrap_or(u64::MAX),
        replayed: false,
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
