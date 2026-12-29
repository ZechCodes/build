//! Retain only allowlisted plain text fields that pass the credential and
//! payload checks.

use serde_json::{Map, Value};

use crate::credential_redaction::credential_spans;

const FIELD_BYTES: usize = 4000;
const LONG_TOKEN: usize = 32;

pub(super) fn accepts(text: &str) -> bool {
    !text.trim().is_empty() && !credential_or_payload(text)
}

pub(super) fn arguments(name: &str, given: &Map<String, Value>) -> Map<String, Value> {
    // Answering a request can quote private approval options. Targets,
    // lookups, IDs, filesystem fields and raw result objects are also excluded.
    let fields: &[&str] = match name {
        "create_task" => &["title", "body"],
        "send_instruction" => &["text"],
        "submit_verdict" => &["summary"],
        _ => &[],
    };
    let mut safe = Map::new();
    let mut truncated = Vec::new();
    for &key in fields {
        let Some(text) = given
            .get(key)
            .and_then(Value::as_str)
            .filter(|text| accepts(text))
        else {
            continue;
        };
        let end = text.floor_char_boundary(FIELD_BYTES.min(text.len()));
        safe.insert(key.into(), Value::String(text[..end].into()));
        if end < text.len() {
            truncated.push(Value::String(key.into()));
        }
    }
    if !truncated.is_empty() {
        safe.insert("truncated".into(), Value::Array(truncated));
    }
    safe
}

fn credential_or_payload(text: &str) -> bool {
    if text.chars().any(|ch| (ch.is_control() && !matches!(ch, '\n' | '\t')) || matches!(ch, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    [
        "secret",
        "credential",
        "private key",
        "private-key",
        "private_key",
        "{\"",
        "```",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
        || !credential_spans(text).is_empty()
        || text.split_whitespace().any(has_url_userinfo)
        || text
            .as_bytes()
            .split(|byte| !byte.is_ascii_graphic())
            .any(looks_like_key)
}

fn has_url_userinfo(word: &str) -> bool {
    word.split_once("://")
        .is_some_and(|(_, url)| url.split('/').next().is_some_and(|host| host.contains('@')))
}

fn looks_like_key(run: &[u8]) -> bool {
    run.len() >= LONG_TOKEN
        && run.iter().any(u8::is_ascii_digit)
        && run.iter().any(u8::is_ascii_alphabetic)
}

#[cfg(test)]
mod tests;
