//! Types of the hook registry. Nothing here holds a credential: the hosted
//! creation secret is discarded on receipt and a rotated one is shown once
//! and never stored.

use crate::store::webhook_inbox::WebhookTarget;
use std::fmt;
use std::str::FromStr;

/// Longest label a hook may carry, in bytes.
pub const MAX_LABEL_BYTES: usize = 120;
/// Largest page of hooks one read returns.
pub const MAX_PAGE_LIMIT: u32 = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WebhookHookError {
    #[error("invalid hook registration")]
    Invalid,
    #[error("the hook registry holds a conflicting record")]
    Conflict,
    #[error("no such hook")]
    NotFound,
    #[error("the hook's target agent no longer exists")]
    TargetGone,
}

/// Lifecycle of a registry row. `Registering` rows are reservations made
/// before the hosted call, so a lost reply can be retried with the same
/// registration key; they never appear in listings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookHookState {
    Registering,
    Active,
    Revoked,
    TargetMissing,
    PairingReplaced,
}

impl WebhookHookState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Registering => "registering",
            Self::Active => "active",
            Self::Revoked => "revoked",
            Self::TargetMissing => "target_missing",
            Self::PairingReplaced => "pairing_replaced",
        }
    }

    /// Revoked and replaced hooks never come back.
    pub fn is_final(self) -> bool {
        matches!(self, Self::Revoked | Self::PairingReplaced)
    }

    /// Whether `next` may follow this state through an explicit change.
    pub(super) fn may_become(self, next: Self) -> bool {
        match (self, next) {
            (current, next) if current == next => true,
            (Self::Registering, _) | (_, Self::Registering) => false,
            (current, _) if current.is_final() => false,
            (Self::TargetMissing, Self::Active) => false,
            _ => true,
        }
    }
}

impl FromStr for WebhookHookState {
    type Err = WebhookHookError;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        [
            Self::Registering,
            Self::Active,
            Self::Revoked,
            Self::TargetMissing,
            Self::PairingReplaced,
        ]
        .into_iter()
        .find(|state| state.as_str() == value)
        .ok_or(WebhookHookError::Invalid)
    }
}

impl fmt::Display for WebhookHookState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A reservation for one hook, written before the hosted registration so a
/// retried registration resends the same key and recovers the same hook.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewWebhookHook {
    pub registration_key: String,
    pub device_id: String,
    pub device_epoch: u64,
    pub project_id: String,
    pub target: WebhookTarget,
    pub handler_revision: String,
    pub label: String,
    pub reserved_at_ms: u64,
}

/// Non-secret facts about the hook's current credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookCredentialMeta {
    pub key_version: u64,
    pub rotated_at_ms: u64,
    pub previous_valid_until_ms: Option<u64>,
}

/// A hook as the delivery path reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryHook {
    /// No row has this hook id.
    Absent,
    /// The row was read but holds values this version cannot use (an
    /// unknown state, a negative count or time). Retrying cannot change
    /// that, so delivery treats it as having no usable registration.
    Unreadable,
    Found(Box<WebhookHookRecord>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookHookRecord {
    pub registration_key: String,
    pub hook_id: Option<String>,
    pub device_id: String,
    pub device_epoch: u64,
    pub project_id: String,
    pub target: WebhookTarget,
    pub handler_revision: String,
    pub label: String,
    pub state: WebhookHookState,
    pub created_at_ms: u64,
    pub credential: WebhookCredentialMeta,
    /// False until a rotation has shown the user a usable credential: the
    /// creation secret is discarded, so a new hook starts without one.
    pub credential_issued: bool,
    /// The registry revision of this row's last change.
    pub revision: u64,
}

impl WebhookHookRecord {
    /// A reservation the hosted reply has not been recorded for: still
    /// registering, or retired while its registration was in flight.
    pub fn awaits_hook_id(&self) -> bool {
        self.hook_id.is_none()
            && matches!(
                self.state,
                WebhookHookState::Registering | WebhookHookState::TargetMissing
            )
    }
}

/// Position after the last row of a page, in listing order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookHookCursor {
    pub created_at_ms: u64,
    pub hook_id: String,
}

impl WebhookHookCursor {
    /// The cursor continuing after `hook`. A reservation has no position.
    pub fn after(hook: &WebhookHookRecord) -> Self {
        Self {
            created_at_ms: hook.created_at_ms,
            hook_id: hook.hook_id.clone().unwrap_or_default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookHookPage {
    pub project_id: Option<String>,
    pub after: Option<WebhookHookCursor>,
    pub limit: u32,
}

impl WebhookHookPage {
    pub fn first(project_id: Option<String>, limit: u32) -> Self {
        Self {
            project_id,
            after: None,
            limit,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebhookOperationKind {
    Delete,
    Rotate,
}

impl WebhookOperationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Delete => "delete",
            Self::Rotate => "rotate",
        }
    }
}

impl FromStr for WebhookOperationKind {
    type Err = WebhookHookError;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        [Self::Delete, Self::Rotate]
            .into_iter()
            .find(|kind| kind.as_str() == value)
            .ok_or(WebhookHookError::Invalid)
    }
}

/// The outcome of a finished user operation, kept so a retried operation id
/// replays it. `result` must never hold a credential: a replayed rotation
/// reports the credential as already shown.
#[derive(Debug, Clone, PartialEq)]
pub struct WebhookHookOperation {
    pub operation_id: String,
    pub kind: WebhookOperationKind,
    pub hook_id: String,
    pub result: serde_json::Value,
}

/// The inbox's progress on one call, as the settings views overlay it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookCallProgress {
    pub state: String,
    pub attempt: u32,
    pub failure_code: Option<String>,
    pub settled_at_ms: Option<u64>,
}
