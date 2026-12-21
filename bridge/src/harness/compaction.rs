//! A launch-qualified policy, owned by the session that actually opened.
//! Settings edits cannot replace this snapshot. Native adapters may qualify
//! particular versions, values and model budgets; none are qualified yet.

use super::{Harness, HarnessError};
use crate::compaction::{ResolvedCompactionPolicy, MAX_SAFE_TOKENS};
use crate::models::ModelChoice;

mod session;
pub(crate) use session::PolicySession;
#[cfg(test)]
mod tests;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactionQualification {
    /// Last successful launch-time CLI observation, not a live readback.
    pub version: Option<String>,
    pub evidence: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactionCapabilities {
    pub native_threshold: bool,
    pub between_turn_compact: bool,
    pub native_unit: Option<String>,
    pub native_range: Option<std::ops::RangeInclusive<u64>>,
    pub qualification: CompactionQualification,
    pub unsupported_reason: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompactionEnforcement {
    Native,
    BetweenTurn,
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactionLaunchIdentity {
    pub id: String,
    pub thread_id: String,
}

impl CompactionLaunchIdentity {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            thread_id: thread_id.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NativeCompactionSettings {
    Claude(super::claude_compaction::Translation),
    /// Requested native context window; None leaves Claude on auto.
    ClaudeWindow(Option<u64>),
    Codex(super::codex_compaction::Translation),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppliedCompactionPolicy {
    pub requested: ResolvedCompactionPolicy,
    /// A qualified native trigger, when the adapter can establish one.
    pub translated_trigger: Option<u64>,
    /// Captured adapter settings; never re-resolved during spec construction.
    pub native_settings: Option<NativeCompactionSettings>,
    pub enforcement: CompactionEnforcement,
    pub reason: Option<String>,
    pub capabilities: CompactionCapabilities,
    pub choice: ModelChoice,
    pub launch_identity: CompactionLaunchIdentity,
}

impl AppliedCompactionPolicy {
    pub fn automatic_due(&self, context_tokens: Option<u64>) -> bool {
        self.enforcement == CompactionEnforcement::BetweenTurn
            && context_tokens
                .zip(self.requested.tokens())
                .is_some_and(|(tokens, threshold)| tokens >= threshold)
    }

    /// Build sets nothing: the harness's own configuration owns compaction.
    pub fn defers_to_harness(&self) -> bool {
        self.requested.is_harness_default()
    }
}

pub(super) fn fallback_policy<H: Harness + ?Sized>(
    harness: &H,
    requested: ResolvedCompactionPolicy,
    choice: ModelChoice,
    version: Option<String>,
    launch_identity: CompactionLaunchIdentity,
) -> Result<AppliedCompactionPolicy, HarnessError> {
    let Some(tokens) = requested.tokens() else {
        return Ok(harness_default_policy(
            harness.compacts_on_command(),
            requested,
            choice,
            version,
            launch_identity,
        ));
    };
    if tokens == 0 {
        return Err(HarnessError::Setup(
            "compaction threshold must be positive".into(),
        ));
    }
    let capabilities = CompactionCapabilities {
        native_threshold: false,
        between_turn_compact: harness.compacts_on_command(),
        native_unit: None,
        native_range: None,
        qualification: CompactionQualification {
            version,
            evidence: "Build wrapper command contract; native threshold adapter is not qualified"
                .into(),
        },
        unsupported_reason: Some("native_threshold_unqualified".into()),
    };
    let (enforcement, reason) = if tokens > MAX_SAFE_TOKENS {
        (
            CompactionEnforcement::Unsupported,
            "unsupported_representation",
        )
    } else if capabilities.between_turn_compact {
        (
            CompactionEnforcement::BetweenTurn,
            "native_threshold_unqualified",
        )
    } else {
        (
            CompactionEnforcement::Unsupported,
            "between_turn_compact_unavailable",
        )
    };
    Ok(AppliedCompactionPolicy {
        requested,
        translated_trigger: None,
        native_settings: None,
        enforcement,
        reason: Some(reason.into()),
        capabilities,
        choice,
        launch_identity,
    })
}

/// No Build threshold, window, environment or between-turn scheduler: the
/// harness compacts exactly as its own (user, project or managed) settings say.
/// Compacting by hand stays available wherever the harness has the command.
/// Native here names the owner, not an observed trigger.
fn harness_default_policy(
    compacts_on_command: bool,
    requested: ResolvedCompactionPolicy,
    choice: ModelChoice,
    version: Option<String>,
    launch_identity: CompactionLaunchIdentity,
) -> AppliedCompactionPolicy {
    AppliedCompactionPolicy {
        requested,
        translated_trigger: None,
        native_settings: None,
        enforcement: CompactionEnforcement::Native,
        reason: Some(HARNESS_DEFAULT_REASON.into()),
        capabilities: CompactionCapabilities {
            native_threshold: false,
            between_turn_compact: compacts_on_command,
            native_unit: None,
            native_range: None,
            qualification: CompactionQualification {
                version,
                evidence: "Harness default: Build injects no compaction threshold; the harness's own configuration decides when to compact".into(),
            },
            unsupported_reason: None,
        },
        choice,
        launch_identity,
    }
}

pub const HARNESS_DEFAULT_REASON: &str = "harness_default";
