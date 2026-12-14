//! What a run answers: agent input, or a payload-free failure code.

use super::{DeliveryId, ScriptRevision};

/// Why a run produced no agent input. Each variant has one stable code and
/// carries nothing a script wrote, so it is safe in errors, logs and history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum HandlerFailure {
    /// This platform cannot enforce the runner's limits; nothing was started.
    #[error("handler_runner_unsupported")]
    RunnerUnsupported,
    /// The pinned copy is missing or no longer matches its digest.
    #[error("handler_revision_unavailable")]
    RevisionUnavailable,
    /// The script could not be started (scratch, spawn or exec failed).
    #[error("handler_setup_failed")]
    SetupFailed,
    #[error("handler_timed_out")]
    TimedOut,
    #[error("handler_exit_failed")]
    ExitFailed(ExitFailure),
    #[error("handler_output_too_large")]
    OutputTooLarge,
    /// Stdout was not UTF-8 text free of control characters.
    #[error("handler_output_invalid")]
    OutputInvalid,
    /// Stdout was empty or only whitespace.
    #[error("handler_output_empty")]
    OutputEmpty,
}

/// How a script that ran to its end failed. Exit numbers are safe to show.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitFailure {
    Code(i32),
    Signal(i32),
}

impl HandlerFailure {
    pub fn code(&self) -> &'static str {
        match self {
            Self::RunnerUnsupported => "handler_runner_unsupported",
            Self::RevisionUnavailable => "handler_revision_unavailable",
            Self::SetupFailed => "handler_setup_failed",
            Self::TimedOut => "handler_timed_out",
            Self::ExitFailed(_) => "handler_exit_failed",
            Self::OutputTooLarge => "handler_output_too_large",
            Self::OutputInvalid => "handler_output_invalid",
            Self::OutputEmpty => "handler_output_empty",
        }
    }
}

/// The text a successful run hands the agent, as untrusted external data,
/// with the delivery and revision it came from. Only the runner makes one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentInput {
    delivery_id: DeliveryId,
    revision: ScriptRevision,
    text: String,
}

impl AgentInput {
    pub(super) fn from_stdout(
        delivery_id: DeliveryId,
        revision: ScriptRevision,
        stdout: Vec<u8>,
    ) -> Result<Self, HandlerFailure> {
        let text = String::from_utf8(stdout).map_err(|_| HandlerFailure::OutputInvalid)?;
        if text.chars().any(forbidden) {
            return Err(HandlerFailure::OutputInvalid);
        }
        if text.trim().is_empty() {
            return Err(HandlerFailure::OutputEmpty);
        }
        Ok(Self {
            delivery_id,
            revision,
            text,
        })
    }

    pub fn delivery_id(&self) -> &DeliveryId {
        &self.delivery_id
    }

    pub fn revision(&self) -> &ScriptRevision {
        &self.revision
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn into_text(self) -> String {
        self.text
    }
}

/// C0, DEL and C1 controls other than tab, newline and carriage return: what
/// could move a terminal or a renderer.
fn forbidden(character: char) -> bool {
    character.is_control() && !matches!(character, '\t' | '\n' | '\r')
}
