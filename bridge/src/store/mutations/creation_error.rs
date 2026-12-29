//! Keep retry diagnostics small and preserve the recovery classification separately.
use crate::api::writes::WriteError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::ops::Range;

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

/// Keep one actionable diagnostic line within the journal's UTF-8 budget.
pub(crate) fn error_text(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .min_by_key(|line| diagnostic_rank(line))
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>();
    let urls = url_ranges(&line);
    // Keep byte offsets stable while looking for credentials outside URLs.
    let mut masked = line.clone();
    for url in &urls {
        masked.replace_range(url.clone(), &"~".repeat(url.len()));
    }
    let credential = crate::credential_redaction::credential_spans(&masked)
        .into_iter()
        .map(|span| span.start)
        .filter(|&start| !git_reason_word(&masked, start))
        .min();
    let redact_at = [credential, token_offset(&masked), structured_tail(&masked)]
        .into_iter()
        .flatten()
        .min();
    let cutoff = redact_at.map_or(line.len(), |offset| {
        urls.iter()
            .find(|url| url.contains(&offset))
            .map_or(offset, |url| url.start)
    });
    let mut safe = String::new();
    let mut start = 0;
    for url in urls.into_iter().take_while(|url| url.end <= cutoff) {
        safe.push_str(&line[start..url.start]);
        safe.push_str(REDACTED);
        start = url.end;
    }
    safe.push_str(&line[start..cutoff]);
    let budget = MAX_ERROR_BYTES - redact_at.map_or(0, |_| REDACTED.len() + 1);
    let mut end = safe.len().min(budget);
    while !safe.is_char_boundary(end) {
        end -= 1;
    }
    let mut result = safe[..end].trim_end().to_owned();
    if redact_at.is_some() {
        if !result.is_empty() {
            result.push(' ');
        }
        result.push_str(REDACTED);
    }
    result
}

fn diagnostic_rank(line: &str) -> u8 {
    let line = line.strip_prefix("git clone failed: ").unwrap_or(line);
    if line.starts_with("ssh:")
        || line.starts_with("Host key verification failed")
        || line.contains(": Permission denied (")
    {
        return 0;
    }
    let remote = line.strip_prefix("remote: ").unwrap_or(line);
    if [
        "Cloning into ",
        "Enumerating objects:",
        "Counting objects:",
        "Compressing objects:",
    ]
    .iter()
    .any(|prefix| remote.starts_with(prefix))
    {
        return 4;
    }
    if line.starts_with("fatal: Could not read from remote repository") {
        return 2;
    }
    if ["fatal:", "error:", "remote:"]
        .iter()
        .any(|prefix| line.starts_with(prefix))
    {
        return 1;
    }
    3
}

fn url_ranges(line: &str) -> Vec<Range<usize>> {
    let mut covered = 0;
    line.match_indices("://")
        .filter_map(|(colon, _)| {
            if colon < covered {
                return None;
            }
            let start = line[..colon]
                .trim_end_matches(|c: char| {
                    c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')
                })
                .len();
            let rest = &line[colon + 3..];
            let size = rest
                .char_indices()
                .find_map(|(offset, c)| {
                    let suffix = &rest[offset + c.len_utf8()..];
                    let suffix = suffix.strip_prefix(':').unwrap_or(suffix);
                    (c.is_whitespace()
                        || (matches!(c, '\'' | '"')
                            && (suffix.is_empty() || suffix.starts_with(char::is_whitespace))))
                    .then_some(offset)
                })
                .unwrap_or(rest.len());
            covered = colon + 3 + size;
            Some(start..covered)
        })
        .collect()
}

fn git_reason_word(line: &str, start: usize) -> bool {
    let (before, after) = line.split_at(start);
    let before = before.trim_end();
    if before.ends_with("Host key")
        && matches!(after, "verification failed" | "verification failed.")
    {
        return true;
    }
    before.ends_with("could not read Password")
        && after
            .strip_prefix("for '")
            .and_then(|rest| rest.strip_suffix("': terminal prompts disabled"))
            .is_some_and(|url| url == REDACTED || url.bytes().all(|byte| byte == b'~'))
}

fn structured_tail(line: &str) -> Option<usize> {
    let has_closing_tag = line.contains("</");
    line.match_indices(['{', '[', '<'])
        .find_map(|(start, marker)| {
            let rest = line[start + marker.len()..].trim_start();
            let structured = match marker {
                "{" => rest.starts_with(['"', '\'', '}']),
                "[" => rest.starts_with(['{', '[', '"', ']']),
                "<" => has_closing_tag || rest.starts_with(['!', '?', '/']),
                _ => false,
            };
            structured.then_some(start)
        })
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
