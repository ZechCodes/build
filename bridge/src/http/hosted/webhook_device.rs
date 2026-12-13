//! The device's signed webhook-management requests to its paired issuer
//! (#1519, contract `skriftapp/WEBHOOK_DEVICE_CONTRACT.md` and #1546's reads).
//!
//! Every request carries `Authorization: Build-Device <JWS>`, purpose
//! `webhook-device`, bound to the method, the exact path and the SHA-256 of
//! the exact body. The signer is fixed to that one purpose and audience and to
//! paths under this device's webhook routes; #1518's socket nonce proof is a
//! separate type. A secret in a reply is a [`OneTimeSecret`]: no Debug, no
//! Serialize, zeroized on drop.

use std::future::Future;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::Digest;

use crate::http::discovery::{unix_now, PairedDeviceProof, ProofError};
use crate::identity::StoredIdentity;

const PURPOSE: &str = "build-http-webhook-device+jwt";
const MAX_REPLY_BYTES: usize = 512 * 1024;
const MAX_ERROR_BYTES: usize = 4 * 1024;

/// Signs `webhook-device` proofs for one paired device and nothing else.
pub(crate) struct WebhookDeviceSigner {
    paired: PairedDeviceProof,
}

impl WebhookDeviceSigner {
    pub(crate) fn new(identity: &StoredIdentity, issuer: &str) -> Result<Self, ProofError> {
        PairedDeviceProof::new(identity, issuer).map(|paired| Self { paired })
    }

    fn routes(&self) -> String {
        format!("/api/devices/{}/webhooks", self.paired.device_id())
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.paired.issuer())
    }

    /// A proof for one request. `epoch`, when known, pins the pairing the
    /// request was meant for.
    pub(crate) fn sign(
        &self,
        method: &str,
        path: &str,
        body: &[u8],
        epoch: Option<u64>,
        now: u64,
    ) -> Result<String, ProofError> {
        let routes = self.routes();
        let inside = path
            .strip_prefix(&routes)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        if !inside {
            return Err(ProofError::InvalidInput);
        }
        let mut fields = json!({
            "htm": method,
            "htu": path,
            "body_sha256": URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(body)),
        });
        if let Some(epoch) = epoch {
            fields["epoch"] = json!(epoch);
        }
        self.paired.sign(
            PURPOSE,
            format!("{}{routes}", self.paired.issuer()),
            now,
            fields,
        )
    }
}

/// A hosted refusal or outage, by kind only: never a body or a secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub(crate) enum DeviceFailure {
    #[error("webhook service unavailable")]
    Unavailable,
    #[error("webhook request refused")]
    Refused,
    #[error("hook not found")]
    NotFound,
    #[error("webhook request conflicts with an earlier one")]
    Conflict,
    #[error("pending calls changed")]
    PendingChanged(u64),
}

#[derive(Deserialize)]
struct ErrorReply {
    error: String,
    #[serde(default)]
    pending: Option<u64>,
}

pub(crate) fn failure_from(status: StatusCode, body: &[u8]) -> DeviceFailure {
    if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS {
        return DeviceFailure::Unavailable;
    }
    let Ok(reply) = serde_json::from_slice::<ErrorReply>(body) else {
        return DeviceFailure::Refused;
    };
    match (reply.error.as_str(), reply.pending) {
        ("hook_not_found", _) => DeviceFailure::NotFound,
        ("pending_changed", Some(pending)) => DeviceFailure::PendingChanged(pending),
        (
            "registration_conflict"
            | "operation_conflict"
            | "recipient_key_conflict"
            | "cursor_conflict",
            _,
        ) => DeviceFailure::Conflict,
        _ => DeviceFailure::Refused,
    }
}

/// A credential shown once. It never reaches Debug output, serialization,
/// logs or a cache; [`expose`](Self::expose) is for the one private reply.
pub(crate) struct OneTimeSecret(zeroize::Zeroizing<String>);

impl<'de> Deserialize<'de> for OneTimeSecret {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(|value| Self(zeroize::Zeroizing::new(value)))
    }
}

impl OneTimeSecret {
    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for OneTimeSecret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OneTimeSecret([redacted])")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct HostedKey {
    pub key_version: u64,
    pub device_epoch: u64,
    pub state: String,
    pub registered_at_ms: u64,
    pub retired_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct RecipientKeys {
    pub device_epoch: u64,
    pub keys: Vec<HostedKey>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct KeyPublication {
    pub device_epoch: u64,
    pub key_version: u64,
    pub public_key: String,
    pub created_at_ms: u64,
    pub signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct HostedCall {
    pub delivery_id: String,
    pub status: String,
    pub received_at_ms: u64,
    pub expires_at_ms: u64,
    pub stored_at_ms: Option<u64>,
    pub closed_at_ms: Option<u64>,
    pub closed_code: Option<String>,
    pub settled_at_ms: Option<u64>,
    pub failure_code: Option<String>,
    pub body_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct HostedHook {
    pub hook_id: String,
    pub label: String,
    pub state: String,
    pub project_id: String,
    pub target_agent_id: String,
    pub handler_revision: String,
    pub created_at_ms: u64,
    pub pending_count: u64,
    pub oldest_pending_received_at_ms: Option<u64>,
    pub stored_count: u64,
    pub oldest_stored_received_at_ms: Option<u64>,
    pub credential_version: u64,
    pub rotated_at_ms: Option<u64>,
    pub previous_valid_until_ms: Option<u64>,
    #[serde(default)]
    pub last_call: Option<HostedCall>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct HookPage {
    pub hooks: Vec<HostedHook>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct CallPage {
    pub calls: Vec<HostedCall>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct NewHostedHook {
    pub registration_key: String,
    pub project_id: String,
    pub target_agent_id: String,
    pub handler_revision: String,
    pub label: String,
}

/// The hosted reply to a registration. Its one-time secret is never read:
/// no agent may see it, and the user gets a credential from settings.
#[derive(Debug, Deserialize)]
pub(crate) struct Registration {
    pub hook_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RotationMode {
    Immediate,
    Overlap,
}

#[derive(Debug, Deserialize)]
pub(crate) struct Rotation {
    pub hook_id: String,
    pub key_version: u64,
    pub rotated_at_ms: u64,
    pub previous_valid_until_ms: Option<u64>,
    pub secret: Option<OneTimeSecret>,
    pub replayed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct Deletion {
    pub hook_id: String,
    pub cancelled: u64,
    pub deleted_at_ms: u64,
    pub replayed: bool,
}

/// The hosted device routes, as the registration and settings services see
/// them. [`WebhookDeviceClient`] is the HTTPS implementation; tests use a
/// double.
pub(crate) trait WebhookDeviceApi: Send + Sync {
    fn recipient_keys(&self) -> impl Future<Output = Result<RecipientKeys, DeviceFailure>> + Send;
    fn publish_key(
        &self,
        key: &KeyPublication,
    ) -> impl Future<Output = Result<HostedKey, DeviceFailure>> + Send;
    fn register(
        &self,
        hook: &NewHostedHook,
    ) -> impl Future<Output = Result<Registration, DeviceFailure>> + Send;
    fn rotate(
        &self,
        hook_id: &str,
        mode: RotationMode,
        operation_id: &str,
    ) -> impl Future<Output = Result<Rotation, DeviceFailure>> + Send;
    fn delete(
        &self,
        hook_id: &str,
        expected_pending: u64,
        operation_id: &str,
    ) -> impl Future<Output = Result<Deletion, DeviceFailure>> + Send;
    fn list_hooks(
        &self,
        project_id: Option<&str>,
        cursor: Option<&str>,
        limit: u32,
    ) -> impl Future<Output = Result<HookPage, DeviceFailure>> + Send;
    fn list_calls(
        &self,
        hook_id: &str,
        cursor: Option<&str>,
        limit: u32,
    ) -> impl Future<Output = Result<CallPage, DeviceFailure>> + Send;
}

pub(crate) struct WebhookDeviceClient {
    http: reqwest::Client,
    signer: WebhookDeviceSigner,
}

impl WebhookDeviceClient {
    pub(crate) fn new(identity: &StoredIdentity, issuer: &str) -> Result<Self, ProofError> {
        let signer = WebhookDeviceSigner::new(identity, issuer)?;
        let http = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| ProofError::Unavailable)?;
        Ok(Self { http, signer })
    }

    async fn get<T: serde::de::DeserializeOwned>(&self, route: &str) -> Result<T, DeviceFailure> {
        self.send(reqwest::Method::GET, route, Vec::new()).await
    }

    async fn post<T: serde::de::DeserializeOwned>(
        &self,
        route: &str,
        body: serde_json::Value,
    ) -> Result<T, DeviceFailure> {
        let bytes = serde_json::to_vec(&body).map_err(|_| DeviceFailure::Refused)?;
        self.send(reqwest::Method::POST, route, bytes).await
    }

    async fn send<T: serde::de::DeserializeOwned>(
        &self,
        method: reqwest::Method,
        route: &str,
        body: Vec<u8>,
    ) -> Result<T, DeviceFailure> {
        let path = format!("{}{route}", self.signer.routes());
        let now = unix_now().map_err(|_| DeviceFailure::Unavailable)?;
        let proof = self
            .signer
            .sign(method.as_str(), &path, &body, None, now)
            .map_err(|_| DeviceFailure::Refused)?;
        let mut request = self.http.request(method, self.signer.url(&path)).header(
            reqwest::header::AUTHORIZATION,
            format!("Build-Device {proof}"),
        );
        if !body.is_empty() {
            request = request
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body);
        }
        let response = request
            .send()
            .await
            .map_err(|_| DeviceFailure::Unavailable)?;
        read_reply(response).await
    }
}

async fn read_reply<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
) -> Result<T, DeviceFailure> {
    let status = response.status();
    let limit = if status.is_success() {
        MAX_REPLY_BYTES
    } else {
        MAX_ERROR_BYTES
    };
    let mut bytes = zeroize::Zeroizing::new(Vec::new());
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| DeviceFailure::Unavailable)?
    {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(DeviceFailure::Refused);
        }
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        return Err(failure_from(status, &bytes));
    }
    serde_json::from_slice(&bytes).map_err(|_| DeviceFailure::Refused)
}

impl WebhookDeviceApi for WebhookDeviceClient {
    async fn recipient_keys(&self) -> Result<RecipientKeys, DeviceFailure> {
        self.get("/recipient-keys").await
    }

    async fn publish_key(&self, key: &KeyPublication) -> Result<HostedKey, DeviceFailure> {
        self.post("/recipient-keys", json!(key)).await
    }

    async fn register(&self, hook: &NewHostedHook) -> Result<Registration, DeviceFailure> {
        self.post("/hooks", json!(hook)).await
    }

    async fn rotate(
        &self,
        hook_id: &str,
        mode: RotationMode,
        operation_id: &str,
    ) -> Result<Rotation, DeviceFailure> {
        let route = format!("/hooks/{}/rotate", path_segment(hook_id)?);
        self.post(&route, json!({"mode": mode, "operation_id": operation_id}))
            .await
    }

    async fn delete(
        &self,
        hook_id: &str,
        expected_pending: u64,
        operation_id: &str,
    ) -> Result<Deletion, DeviceFailure> {
        let route = format!("/hooks/{}/delete", path_segment(hook_id)?);
        let body = json!({"expected_pending": expected_pending, "operation_id": operation_id});
        self.post(&route, body).await
    }

    async fn list_hooks(
        &self,
        project_id: Option<&str>,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<HookPage, DeviceFailure> {
        let body = json!({"project_id": project_id, "cursor": cursor, "limit": limit});
        self.post("/hooks/list", body).await
    }

    async fn list_calls(
        &self,
        hook_id: &str,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<CallPage, DeviceFailure> {
        let route = format!("/hooks/{}/calls", path_segment(hook_id)?);
        self.post(&route, json!({"cursor": cursor, "limit": limit}))
            .await
    }
}

/// A hook id as one path segment: opaque, but never able to leave its route.
fn path_segment(hook_id: &str) -> Result<&str, DeviceFailure> {
    let plain = !hook_id.is_empty()
        && hook_id.len() <= 128
        && hook_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    plain.then_some(hook_id).ok_or(DeviceFailure::Refused)
}

#[cfg(test)]
#[path = "webhook_device_tests.rs"]
mod tests;
