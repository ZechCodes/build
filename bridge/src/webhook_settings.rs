//! Settings views of hooks and calls (#1519): hosted pages (#1546) are the
//! history; the bridge's own progress overlays them by delivery id.
//!
//! A call's outcome follows its *current* status: only `expired` and
//! `cancelled` report their `closed_code`, so a call delivered after a
//! historical `retention_elapsed` close reads as delivered. Local progress
//! fills in calls the hosted side still shows as `pending` or `stored`; it
//! never replaces a hosted terminal outcome.

use serde::{Deserialize, Serialize};

use crate::http::hosted::webhook_device::{HostedCall, HostedHook};
use crate::store::webhook_hooks::{WebhookCredentialMeta, MAX_LABEL_BYTES};

/// What settings shows for a hosted state, status or code token it does not
/// know. The SPA labels it generically and never renders the raw token.
const UNKNOWN: &str = "unknown";
const HOOK_STATES: [&str; 4] = ["active", "revoked", "target_missing", "pairing_replaced"];
const CALL_STATES: [&str; 8] = [
    "pending",
    "stored",
    "running",
    "delivered",
    "script_failed",
    "expired",
    "cancelled",
    "refused",
];
const MAX_CODE_BYTES: usize = 64;

const TERMINAL: [&str; 5] = [
    "delivered",
    "script_failed",
    "refused",
    "expired",
    "cancelled",
];

/// The bridge's progress on one call it holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalProgress {
    pub state: LocalState,
    pub attempts: u32,
    pub failure_code: Option<String>,
    pub settled_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LocalState {
    Stored,
    Running,
    Delivered,
    ScriptFailed,
    Refused,
}

impl LocalState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Stored => "stored",
            Self::Running => "running",
            Self::Delivered => "delivered",
            Self::ScriptFailed => "script_failed",
            Self::Refused => "refused",
        }
    }

    fn is_terminal(self) -> bool {
        matches!(self, Self::Delivered | Self::ScriptFailed | Self::Refused)
    }
}

impl LocalProgress {
    /// From an inbox row's state, attempt, failure code and settlement time.
    /// `delivering` (handler done, message in the outbox) is still stored.
    pub fn from_inbox(
        state: &str,
        attempts: u32,
        failure_code: Option<&str>,
        settled_at_ms: Option<u64>,
    ) -> Option<Self> {
        let state = match state {
            "pending" | "delivering" => LocalState::Stored,
            "running" => LocalState::Running,
            "delivered" => LocalState::Delivered,
            "script_failed" => LocalState::ScriptFailed,
            "refused" => LocalState::Refused,
            _ => return None,
        };
        Some(Self {
            state,
            attempts,
            failure_code: failure_code.map(settings_failure_code),
            settled_at_ms,
        })
    }
}

/// A hosted token settings knows, or [`UNKNOWN`].
fn known(token: &str, allowed: &[&str]) -> String {
    allowed
        .iter()
        .find(|&&known| known == token)
        .map_or(UNKNOWN, |known| known)
        .to_owned()
}

/// A hosted failure code shaped like one (`[a-z0-9_]`, bounded), or
/// [`UNKNOWN`]. Settings never relays free text from the hosted side.
fn code_token(code: &str) -> String {
    let shaped = (1..=MAX_CODE_BYTES).contains(&code.len())
        && code
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_');
    if shaped {
        code.to_owned()
    } else {
        UNKNOWN.to_owned()
    }
}

/// A hosted label that keeps the rules a hook was registered under, or empty
/// (settings then names the hook generically).
fn shown_label(label: &str) -> String {
    let valid = !label.trim().is_empty()
        && label.len() <= MAX_LABEL_BYTES
        && !label.chars().any(char::is_control);
    if valid {
        label.to_owned()
    } else {
        String::new()
    }
}

/// #1515's `handler_code_mapping`: runner codes never reach settings.
fn settings_failure_code(code: &str) -> String {
    match code {
        "handler_revision_unavailable" | "handler_setup_failed" | "handler_runner_unsupported" => {
            "script_setup_failed"
        }
        "handler_timed_out" => "script_timeout",
        "handler_exit_failed" => "script_exit_nonzero",
        "handler_output_too_large" | "handler_output_invalid" | "handler_output_empty" => {
            "script_output_invalid"
        }
        "handler_interrupted" => "script_interrupted",
        other => other,
    }
    .to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallView {
    pub delivery_id: String,
    pub state: String,
    pub failure_code: Option<String>,
    pub received_at_ms: u64,
    pub settled_at_ms: Option<u64>,
    pub expires_at_ms: u64,
    pub body_bytes: u64,
    pub attempts: u32,
}

/// A hook row's summary of its latest call: the outcome and when, without
/// the size and retention details the call list shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LastCallView {
    pub delivery_id: String,
    pub state: String,
    pub failure_code: Option<String>,
    pub received_at_ms: u64,
    pub settled_at_ms: Option<u64>,
}

impl From<CallView> for LastCallView {
    fn from(call: CallView) -> Self {
        Self {
            delivery_id: call.delivery_id,
            state: call.state,
            failure_code: call.failure_code,
            received_at_ms: call.received_at_ms,
            settled_at_ms: call.settled_at_ms,
        }
    }
}

/// One call as settings show it, by its current status.
pub fn call_view(hosted: &HostedCall, local: Option<&LocalProgress>) -> CallView {
    let mut view = CallView {
        delivery_id: hosted.delivery_id.clone(),
        state: known(&hosted.status, &CALL_STATES),
        failure_code: None,
        received_at_ms: hosted.received_at_ms,
        settled_at_ms: None,
        expires_at_ms: hosted.expires_at_ms,
        body_bytes: hosted.body_bytes,
        attempts: 0,
    };
    match hosted.status.as_str() {
        "expired" | "cancelled" => {
            view.failure_code = hosted.closed_code.as_deref().map(code_token);
            view.settled_at_ms = hosted.closed_at_ms;
        }
        "delivered" => view.settled_at_ms = hosted.settled_at_ms,
        "script_failed" | "refused" => {
            view.failure_code = hosted.failure_code.as_deref().map(code_token);
            view.settled_at_ms = hosted.settled_at_ms;
        }
        _ => {}
    }
    if let Some(local) = local {
        overlay(&mut view, local);
    }
    view
}

fn overlay(view: &mut CallView, local: &LocalProgress) {
    view.attempts = local.attempts;
    if TERMINAL.contains(&view.state.as_str()) {
        return;
    }
    view.state = local.state.as_str().to_owned();
    if local.state.is_terminal() {
        view.failure_code = local.failure_code.clone();
        view.settled_at_ms = local.settled_at_ms;
    }
}

/// What the bridge knows of a hook beyond the hosted row.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HookContext {
    pub agent_name: Option<String>,
    /// The newest credential version this bridge recorded from a rotation
    /// reply, if any.
    pub recorded_credential: Option<WebhookCredentialMeta>,
    pub revision: u64,
    pub last_call_progress: Option<LocalProgress>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TargetView {
    pub agent_id: String,
    pub agent_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CredentialView {
    pub key_version: u64,
    pub rotated_at_ms: Option<u64>,
    pub previous_valid_until_ms: Option<u64>,
    /// Whether a rotation has committed. Version 1 is the registration
    /// secret, discarded unread; any later version means a rotation
    /// committed. Its reply may have been lost, so the user may never have
    /// seen that credential: this never means it can be shown again.
    pub issued: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingView {
    pub count: u64,
    pub oldest_received_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HookView {
    pub hook_id: String,
    pub project_id: String,
    pub label: String,
    pub state: String,
    pub target: TargetView,
    pub created_at_ms: u64,
    pub credential: CredentialView,
    pub pending: PendingView,
    pub last_call: Option<LastCallView>,
    pub revision: u64,
}

pub fn hook_view(hosted: &HostedHook, context: &HookContext) -> HookView {
    HookView {
        hook_id: hosted.hook_id.clone(),
        project_id: hosted.project_id.clone(),
        label: shown_label(&hosted.label),
        state: known(&hosted.state, &HOOK_STATES),
        target: TargetView {
            agent_id: hosted.target_agent_id.clone(),
            agent_name: context.agent_name.clone(),
        },
        created_at_ms: hosted.created_at_ms,
        credential: credential_view(hosted, context.recorded_credential.as_ref()),
        pending: pending_view(hosted),
        last_call: hosted
            .last_call
            .as_ref()
            .map(|call| call_view(call, context.last_call_progress.as_ref()).into()),
        revision: context.revision,
    }
}

/// The hosted version decides `issued` on every accepted refresh. A hosted
/// row older than a rotation this bridge already recorded is a stale read
/// racing that rotation: its credential fields are discarded for the
/// recorded ones, so the version and the label never disagree.
fn credential_view(
    hosted: &HostedHook,
    recorded: Option<&WebhookCredentialMeta>,
) -> CredentialView {
    match recorded {
        Some(recorded) if recorded.key_version > hosted.credential_version => CredentialView {
            key_version: recorded.key_version,
            rotated_at_ms: Some(recorded.rotated_at_ms),
            previous_valid_until_ms: recorded.previous_valid_until_ms,
            issued: rotation_committed(recorded.key_version),
        },
        _ => CredentialView {
            key_version: hosted.credential_version,
            rotated_at_ms: hosted.rotated_at_ms,
            previous_valid_until_ms: hosted.previous_valid_until_ms,
            issued: rotation_committed(hosted.credential_version),
        },
    }
}

fn rotation_committed(credential_version: u64) -> bool {
    credential_version > 1
}

/// Hosted `pending` calls still await device receipt and `stored` ones are
/// held by the bridge (running included), so each call counts once.
fn pending_view(hosted: &HostedHook) -> PendingView {
    let oldest = [
        hosted.oldest_pending_received_at_ms,
        hosted.oldest_stored_received_at_ms,
    ]
    .into_iter()
    .flatten()
    .min();
    PendingView {
        count: hosted.pending_count.saturating_add(hosted.stored_count),
        oldest_received_at_ms: oldest,
    }
}

#[cfg(test)]
mod tests;
