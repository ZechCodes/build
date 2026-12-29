//! Keep retry diagnostics small and preserve the recovery classification separately.
use crate::api::writes::WriteError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub(crate) const STALE_PROJECT_IDENTITY: &str =
    "saved creation project identity is no longer available";
const MAX_ERROR_BYTES: usize = 1024;
const REDACTED: &str = "[REDACTED]";

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RecoveryError {
    Ordinary,
    OutcomeUnknown,
    StaleProject,
    WorkspaceOwnershipUnproven,
}

#[derive(Serialize)]
pub(crate) struct CreationFailure {
    pub(crate) error: String,
    pub(crate) recovery: RecoveryError,
}

impl CreationFailure {
    pub(crate) fn new(error: &str) -> Self {
        let recovery = if error == STALE_PROJECT_IDENTITY {
            RecoveryError::StaleProject
        } else if error.contains("outcome unknown") {
            RecoveryError::OutcomeUnknown
        } else if ["ownership proof", "another owner", "symlink"]
            .iter()
            .any(|hint| error.contains(hint))
        {
            RecoveryError::WorkspaceOwnershipUnproven
        } else {
            RecoveryError::Ordinary
        };
        Self {
            error: error_text(error),
            recovery,
        }
    }

    pub(crate) fn from_checkpoint(value: &Value) -> Option<Self> {
        let mut failure = Self::new(value.get("error")?.as_str()?);
        // Older checkpoints classified failures from the diagnostic itself.
        if let Ok(recovery) = serde_json::from_value(value["recovery"].clone()) {
            failure.recovery = recovery;
        }
        Some(failure)
    }
}

/// Keep the first diagnostic line and omit a sensitive or structured tail.
pub(crate) fn error_text(text: &str) -> String {
    let line = text
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>();
    let credential = crate::credential_redaction::credential_spans(&line)
        .into_iter()
        .map(|span| span.start)
        .min();
    let url = line.find("://").map(|colon| {
        line[..colon]
            .trim_end_matches(|c: char| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
            .len()
    });
    let redact_at = [
        credential,
        token_offset(&line),
        url,
        line.find(['{', '[', '<']),
    ]
    .into_iter()
    .flatten()
    .min();
    let prefix = &line[..redact_at.unwrap_or(line.len())];
    let budget = MAX_ERROR_BYTES - redact_at.map_or(0, |_| REDACTED.len() + 1);
    let mut end = prefix.len().min(budget);
    while !prefix.is_char_boundary(end) {
        end -= 1;
    }
    let mut text = prefix[..end].trim_end().to_owned();
    if redact_at.is_some() {
        if !text.is_empty() {
            text.push(' ');
        }
        text.push_str(REDACTED);
    }
    text
}

pub(crate) fn token_offset(text: &str) -> Option<usize> {
    const PREFIXES: &[&str] = &[
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
    ];
    let text = text.to_ascii_lowercase();
    PREFIXES
        .iter()
        .filter_map(|&prefix| {
            text.match_indices(prefix).find_map(|(offset, _)| {
                text.as_bytes()
                    .get(offset + prefix.len())
                    .is_some_and(u8::is_ascii_alphanumeric)
                    .then_some(offset)
            })
        })
        .min()
}

pub(super) fn sanitize_write_error(error: &mut WriteError) {
    error.message = error_text(&error.message);
    let Some(details) = error.details.as_mut().and_then(Value::as_object_mut) else {
        error.details = None;
        return;
    };
    details.retain(|key, value| match key.as_str() {
        "creation" => value.is_object(),
        "environment" | "project" | "workspace" | "conversation" => {
            value.is_object() || value.is_null()
        }
        _ => false,
    });
    if let Some(creation) = details.get_mut("creation").and_then(Value::as_object_mut) {
        creation.retain(|key, value| match key.as_str() {
            "step" => matches!(
                value.as_str(),
                Some("sources" | "environment" | "project" | "agent" | "workspace")
            ),
            "source_scope" => matches!(value.as_str(), Some("environment" | "project")),
            _ => false,
        });
    }
}

fn sanitize_text(value: &mut Value) {
    if let Some(text) = value.as_str() {
        *value = json!(error_text(text));
    }
}

pub(super) fn sanitize_execution(evidence: &mut Value) {
    for slot in ["failure_intent", "residue"] {
        let Some(value) = evidence.get_mut(slot) else {
            continue;
        };
        if let Some(failure) = CreationFailure::from_checkpoint(value) {
            value["error"] = json!(failure.error);
            value["recovery"] = json!(failure.recovery);
        }
    }
    if let Some(error) = evidence.get_mut("source_failure") {
        sanitize_text(error);
    }
    if let Some(steps) = evidence.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            if let Some(detail) = step.get_mut("detail") {
                sanitize_text(detail);
            }
        }
    }
}
