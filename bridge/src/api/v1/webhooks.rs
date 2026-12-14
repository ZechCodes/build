//! Device-user webhook settings (#1519): hooks and their calls, read from the
//! hosted side with this bridge's progress overlaid, and the two changes a
//! user makes to one: delete it, or rotate its credential.
//!
//! Every verb defers: each is a signed hosted request, run off the app lock.
//! `webhooks.rotate` is the one reply that may carry a credential, once; it
//! is a direct session call and never an acknowledged write, so no durable
//! service keeps its result. The verbs and `webhooks.v1` stay unadvertised and
//! refuse as unsupported until calls reach agents (#1520).

use super::{Answer, Handler};
use crate::api::ApiError;
use crate::app::AppState;
use crate::execution::CallContext;
use crate::http::hosted::webhook_device::RotationMode;
use crate::webhook_controls::ControlError;
use crate::webhook_settings::{CallView, HookView};
use crate::{v1_context_method, v1_methods};
use serde::{Deserialize, Serialize};

/// The feature a client checks before it shows webhook settings.
pub const WEBHOOKS_CAPABILITY: &str = "webhooks.v1";

/// The verbs, withheld with the capability while [`WEBHOOKS_ENABLED`] is off.
pub const WEBHOOKS_LIST: &str = "webhooks.list";
pub const WEBHOOKS_CALLS: &str = "webhooks.calls";
pub const WEBHOOKS_DELETE: &str = "webhooks.delete";
pub const WEBHOOKS_ROTATE: &str = "webhooks.rotate";
pub const WEBHOOK_METHODS: [&str; 4] = [
    WEBHOOKS_LIST,
    WEBHOOKS_CALLS,
    WEBHOOKS_DELETE,
    WEBHOOKS_ROTATE,
];

/// One switch for dispatch and the advertised capability. On since 3.55.0,
/// once verified calls reach agents (#1520).
pub(crate) const WEBHOOKS_ENABLED: bool = true;

const DEFAULT_LIMIT: u32 = 50;
const MAX_LIMIT: u32 = 100;

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_context_method!("webhooks.list", list, ListParams, ListResult),
        v1_context_method!("webhooks.calls", calls, CallsParams, CallsResult),
        v1_context_method!("webhooks.delete", delete, DeleteParams, DeleteResult),
        v1_context_method!("webhooks.rotate", rotate, RotateParams, RotateResult),
    ]
}

#[derive(Clone, Copy, Default)]
pub(crate) struct WebhookRollout {
    #[cfg(test)]
    override_for_test: Option<bool>,
}

impl WebhookRollout {
    #[cfg(test)]
    pub(crate) fn override_for_test(enabled: bool) -> Self {
        Self {
            override_for_test: Some(enabled),
        }
    }

    fn is_enabled(self) -> bool {
        #[cfg(test)]
        if let Some(enabled) = self.override_for_test {
            return enabled;
        }
        WEBHOOKS_ENABLED
    }

    pub(crate) fn require(self) -> Result<(), ApiError> {
        if self.is_enabled() {
            Ok(())
        } else {
            Err(ApiError::UnsupportedFeature {
                message: "Webhooks are not supported",
            })
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ListParams {
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CallsParams {
    pub hook_id: String,
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeleteParams {
    pub hook_id: String,
    /// The pending count the user confirmed; a different count refuses.
    pub expected_pending: u64,
    pub operation_id: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RotateParams {
    pub hook_id: String,
    pub(crate) mode: RotationMode,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ListScope {
    pub project_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ListResult {
    /// The scope asked, echoed so a client drops a reply for another.
    pub scope: ListScope,
    pub hooks: Vec<HookView>,
    pub next_cursor: Option<String>,
    pub server_now_ms: u64,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct CallsResult {
    pub hook_id: String,
    pub calls: Vec<CallView>,
    pub next_cursor: Option<String>,
    pub server_now_ms: u64,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct DeleteResult {
    pub hook_id: String,
    pub state: RevokedState,
    pub cancelled_pending: u64,
    pub revoked_at_ms: u64,
    pub revision: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RevokedState {
    Revoked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialState {
    /// The first reply: `credential` is the value, shown this once.
    Shown,
    /// A retry of a rotation already answered: no value.
    AlreadyShown,
    /// A newer rotation replaced this one: no value, and the version fields
    /// are the newer credential's.
    Superseded,
}

#[derive(Deserialize, Serialize)]
pub struct RotateResult {
    pub hook_id: String,
    pub key_version: u64,
    pub rotated_at_ms: u64,
    pub previous_valid_until_ms: Option<u64>,
    pub header_name: String,
    pub credential_state: CredentialState,
    pub credential: Option<String>,
    pub revision: u64,
}

impl std::fmt::Debug for RotateResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RotateResult")
            .field("hook_id", &self.hook_id)
            .field("key_version", &self.key_version)
            .field("credential_state", &self.credential_state)
            .finish_non_exhaustive()
    }
}

impl ListParams {
    pub(crate) fn limit(&self) -> Result<u32, ApiError> {
        page_limit(self.limit)
    }
}

impl CallsParams {
    pub(crate) fn limit(&self) -> Result<u32, ApiError> {
        page_limit(self.limit)
    }
}

fn page_limit(limit: Option<u32>) -> Result<u32, ApiError> {
    match limit.unwrap_or(DEFAULT_LIMIT) {
        limit @ 1..=MAX_LIMIT => Ok(limit),
        _ => Err(ApiError::invalid_params(format!(
            "limit must be between 1 and {MAX_LIMIT}"
        ))),
    }
}

// What a refused webhook verb says. These cross the off-lock drain as
// strings, so [`refusal`] reads the code back from the exact sentence.
const NOT_FOUND: &str = "This webhook no longer exists.";
const CHANGED: &str = "This webhook changed. Refresh and try again.";
const PENDING_CHANGED: &str = "The number of waiting calls changed. Refresh and try again.";
const UNREACHABLE: &str = "Build couldn't reach the webhook service. Try again.";
const REFUSED: &str = "The webhook service refused this request.";
const INVALID: &str = "This webhook request is not valid.";
const FAILED: &str = "Build couldn't update its webhook records.";

/// The sentence a control failure crosses the drain as.
pub(crate) fn refusal_message(error: ControlError) -> String {
    match error {
        ControlError::NotFound | ControlError::TargetMissing => NOT_FOUND,
        ControlError::Conflict => CHANGED,
        ControlError::PendingChanged(_) => PENDING_CHANGED,
        ControlError::Unavailable => UNREACHABLE,
        ControlError::Refused => REFUSED,
        ControlError::Invalid => INVALID,
        ControlError::Unsupported | ControlError::Script | ControlError::Store => FAILED,
    }
    .to_owned()
}

/// The code behind one of this family's sentences.
pub(crate) fn refusal(message: &str) -> Option<ApiError> {
    Some(match message {
        NOT_FOUND => ApiError::not_found(message),
        CHANGED | PENDING_CHANGED => ApiError::conflict(message, None),
        UNREACHABLE | REFUSED => ApiError::unavailable(message),
        INVALID => ApiError::invalid_params(message),
        FAILED => ApiError::internal(message),
        _ => return None,
    })
}

fn list(
    app: &mut AppState,
    context: &CallContext,
    params: ListParams,
) -> Result<Answer<ListResult>, ApiError> {
    app.webhooks_list(context, params)
}

fn calls(
    app: &mut AppState,
    context: &CallContext,
    params: CallsParams,
) -> Result<Answer<CallsResult>, ApiError> {
    app.webhooks_calls(context, params)
}

fn delete(
    app: &mut AppState,
    context: &CallContext,
    params: DeleteParams,
) -> Result<Answer<DeleteResult>, ApiError> {
    app.webhooks_delete(context, params)
}

fn rotate(
    app: &mut AppState,
    context: &CallContext,
    params: RotateParams,
) -> Result<Answer<RotateResult>, ApiError> {
    app.webhooks_rotate(context, params)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_webhook_fixtures_round_trip() {
        for method in WEBHOOK_METHODS {
            crate::api::v1::testing::fixture_round_trips(methods(), method);
        }
    }

    #[test]
    fn every_refusal_sentence_reads_back_as_its_code() {
        let codes = [
            (ControlError::NotFound, "not_found"),
            (ControlError::TargetMissing, "not_found"),
            (ControlError::Conflict, "conflict"),
            (ControlError::PendingChanged(3), "conflict"),
            (ControlError::Unavailable, "unavailable"),
            (ControlError::Refused, "unavailable"),
            (ControlError::Invalid, "invalid_params"),
            (ControlError::Store, "internal"),
        ];
        for (error, code) in codes {
            let message = refusal_message(error);
            assert_eq!(
                ApiError::classify(message.clone()).code(),
                code,
                "{message}"
            );
        }
    }

    #[test]
    fn a_page_limit_defaults_to_fifty_and_stays_within_one_to_a_hundred() {
        assert_eq!(page_limit(None).unwrap(), 50);
        assert_eq!(page_limit(Some(100)).unwrap(), 100);
        for refused in [0, 101] {
            assert_eq!(
                page_limit(Some(refused)).unwrap_err().code(),
                "invalid_params"
            );
        }
    }

    #[test]
    fn the_verbs_and_capability_follow_the_rollout_switch() {
        let advertised = crate::api::capabilities(false);
        for name in WEBHOOK_METHODS.iter().chain([&WEBHOOKS_CAPABILITY]) {
            assert_eq!(advertised.contains(name), WEBHOOKS_ENABLED, "{name}");
        }
        const { assert!(WEBHOOKS_ENABLED, "on since delivery is wired (#1520)") };
        assert!(WebhookRollout::default().require().is_ok());
        let refused = WebhookRollout::override_for_test(false)
            .require()
            .unwrap_err();
        assert_eq!(refused.code(), "unsupported_feature");
    }
}
