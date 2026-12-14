//! Inbox outcomes in the hosted service's words (the outcome code table of
//! `planning/v2/Webhook Socket Protocol.md`).

use crate::store::webhook_inbox::{WebhookCallState, WebhookFailureCode, WebhookOutcome};

/// The hosted `status` of a settled call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostedStatus {
    Delivered,
    ScriptFailed,
    Refused,
}

impl HostedStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Delivered => "delivered",
            Self::ScriptFailed => "script_failed",
            Self::Refused => "refused",
        }
    }
}

/// What an `outcome` frame says about one call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostedOutcome {
    pub status: HostedStatus,
    pub code: Option<&'static str>,
}

/// The hosted status and code for a failure. The code alone decides the
/// status, so a handler code is always `script_failed` whatever state the
/// inbox settled it in.
pub fn hosted_failure(code: WebhookFailureCode) -> (HostedStatus, &'static str) {
    use HostedStatus::{Refused, ScriptFailed};
    use WebhookFailureCode as Code;
    match code {
        Code::HandlerExitFailed => (ScriptFailed, "script_exit_nonzero"),
        Code::HandlerTimedOut => (ScriptFailed, "script_timeout"),
        Code::HandlerOutputTooLarge | Code::HandlerOutputInvalid | Code::HandlerOutputEmpty => {
            (ScriptFailed, "script_output_invalid")
        }
        Code::HandlerRevisionUnavailable
        | Code::HandlerSetupFailed
        | Code::HandlerRunnerUnsupported => (ScriptFailed, "script_setup_failed"),
        Code::HandlerInterrupted => (ScriptFailed, "script_interrupted"),
        Code::DecryptFailed
        | Code::TargetMissing
        | Code::TargetClosed
        | Code::HookRevoked
        | Code::TargetMismatch
        | Code::DeliveryFailed => (Refused, code.as_str()),
    }
}

/// The hosted form of a settled outcome, or `None` for one the inbox should
/// never return: unsettled, or failed without a code.
pub fn hosted_outcome(outcome: &WebhookOutcome) -> Option<HostedOutcome> {
    match (outcome.state, outcome.failure_code) {
        (WebhookCallState::Delivered, _) => Some(HostedOutcome {
            status: HostedStatus::Delivered,
            code: None,
        }),
        (WebhookCallState::ScriptFailed | WebhookCallState::Refused, Some(code)) => {
            let (status, code) = hosted_failure(code);
            Some(HostedOutcome {
                status,
                code: Some(code),
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::webhook_inbox::WebhookCallId;
    use HostedStatus::{Refused, ScriptFailed};
    use WebhookFailureCode as Code;

    /// Every inbox code, listed through a match with no wildcard: a new
    /// variant fails to compile here until the table names it.
    fn every_code() -> Vec<Code> {
        let all = [
            Code::HandlerRevisionUnavailable,
            Code::HandlerSetupFailed,
            Code::HandlerTimedOut,
            Code::HandlerExitFailed,
            Code::HandlerOutputTooLarge,
            Code::HandlerOutputInvalid,
            Code::HandlerOutputEmpty,
            Code::HandlerRunnerUnsupported,
            Code::HandlerInterrupted,
            Code::DecryptFailed,
            Code::TargetMissing,
            Code::TargetClosed,
            Code::HookRevoked,
            Code::TargetMismatch,
            Code::DeliveryFailed,
        ];
        for code in all {
            match code {
                Code::HandlerRevisionUnavailable
                | Code::HandlerSetupFailed
                | Code::HandlerTimedOut
                | Code::HandlerExitFailed
                | Code::HandlerOutputTooLarge
                | Code::HandlerOutputInvalid
                | Code::HandlerOutputEmpty
                | Code::HandlerRunnerUnsupported
                | Code::HandlerInterrupted
                | Code::DecryptFailed
                | Code::TargetMissing
                | Code::TargetClosed
                | Code::HookRevoked
                | Code::TargetMismatch
                | Code::DeliveryFailed => {}
            }
        }
        all.to_vec()
    }

    /// The spec's table, written out row by row.
    fn expected(code: Code) -> (HostedStatus, &'static str) {
        match code {
            Code::HandlerExitFailed => (ScriptFailed, "script_exit_nonzero"),
            Code::HandlerTimedOut => (ScriptFailed, "script_timeout"),
            Code::HandlerOutputTooLarge => (ScriptFailed, "script_output_invalid"),
            Code::HandlerOutputInvalid => (ScriptFailed, "script_output_invalid"),
            Code::HandlerOutputEmpty => (ScriptFailed, "script_output_invalid"),
            Code::HandlerRevisionUnavailable => (ScriptFailed, "script_setup_failed"),
            Code::HandlerSetupFailed => (ScriptFailed, "script_setup_failed"),
            Code::HandlerRunnerUnsupported => (ScriptFailed, "script_setup_failed"),
            Code::HandlerInterrupted => (ScriptFailed, "script_interrupted"),
            Code::DecryptFailed => (Refused, "decrypt_failed"),
            Code::TargetMissing => (Refused, "target_missing"),
            Code::TargetClosed => (Refused, "target_closed"),
            Code::HookRevoked => (Refused, "hook_revoked"),
            Code::TargetMismatch => (Refused, "target_mismatch"),
            Code::DeliveryFailed => (Refused, "delivery_failed"),
        }
    }

    #[test]
    fn every_inbox_code_translates_by_the_spec_table() {
        let codes = every_code();
        assert_eq!(codes.len(), 15);
        for code in codes {
            assert_eq!(hosted_failure(code), expected(code), "{code}");
        }
    }

    fn outcome(state: WebhookCallState, failure_code: Option<Code>) -> WebhookOutcome {
        WebhookOutcome {
            id: WebhookCallId {
                device_id: "d".into(),
                device_epoch: 1,
                delivery_id: "x".into(),
            },
            hook_id: "h".into(),
            handler_revision: "r".into(),
            state,
            failure_code,
            settled_at_ms: 1,
            operation_id: None,
        }
    }

    #[test]
    fn delivered_has_no_code_and_failures_carry_theirs() {
        assert_eq!(
            hosted_outcome(&outcome(WebhookCallState::Delivered, None)),
            Some(HostedOutcome {
                status: HostedStatus::Delivered,
                code: None
            })
        );
        assert_eq!(
            hosted_outcome(&outcome(
                WebhookCallState::ScriptFailed,
                Some(Code::HandlerInterrupted)
            )),
            Some(HostedOutcome {
                status: ScriptFailed,
                code: Some("script_interrupted")
            })
        );
        assert_eq!(
            hosted_outcome(&outcome(
                WebhookCallState::Refused,
                Some(Code::DeliveryFailed)
            )),
            Some(HostedOutcome {
                status: Refused,
                code: Some("delivery_failed")
            })
        );
        assert_eq!(
            hosted_outcome(&outcome(WebhookCallState::Refused, None)),
            None
        );
        assert_eq!(
            hosted_outcome(&outcome(WebhookCallState::Pending, None)),
            None
        );
    }
}
