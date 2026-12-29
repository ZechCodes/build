//! Plain dictated fields only. Private sources are tracked as in-memory word
//! fingerprints so a later proposal cannot copy them into the writer queue.

use serde_json::{Map, Value};
use std::{
    collections::HashSet,
    hash::{BuildHasher, RandomState},
};

const FIELD_BYTES: usize = 4000;
const EXCLUSION_WORDS: usize = 4096;
const EXCLUSION_BYTES: usize = 48 * 1024;
const LONG_TOKEN: usize = 32;

#[derive(Default)]
pub(super) struct Filter {
    hashes: HashSet<u64>,
    hash: RandomState,
    full: bool,
}

impl Filter {
    pub(super) fn exclude(&mut self, value: &Value) {
        let mut remaining = EXCLUSION_BYTES;
        self.exclude_value(value, &mut remaining);
    }

    pub(super) fn disable(&mut self) {
        self.full = true;
        self.hashes.clear();
    }

    fn exclude_value(&mut self, value: &Value, remaining: &mut usize) {
        if self.full {
            return;
        }
        match value {
            Value::String(text) => self.exclude_text(text, remaining),
            Value::Number(number) => self.exclude_text(&number.to_string(), remaining),
            Value::Array(values) => values
                .iter()
                .for_each(|value| self.exclude_value(value, remaining)),
            Value::Object(fields) => fields.iter().for_each(|(key, value)| {
                if !self.full {
                    self.exclude_text(key, remaining);
                }
                self.exclude_value(value, remaining);
            }),
            _ => {}
        }
    }

    fn exclude_text(&mut self, text: &str, remaining: &mut usize) {
        let Some(left) = remaining.checked_sub(text.len()) else {
            return self.disable();
        };
        *remaining = left;
        for word in words(text) {
            self.hashes.insert(self.fingerprint(word));
            if self.hashes.len() > EXCLUSION_WORDS {
                return self.disable();
            }
        }
    }

    fn fingerprint(&self, word: &str) -> u64 {
        self.hash.hash_one(word.to_lowercase())
    }

    pub(super) fn accepts(&self, text: &str) -> bool {
        !self.full
            && !text.trim().is_empty()
            && !credential_or_payload(text)
            && !words(text).any(|word| self.hashes.contains(&self.fingerprint(word)))
    }

    pub(super) fn arguments(&self, name: &str, given: &Map<String, Value>) -> Map<String, Value> {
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
                .filter(|text| self.accepts(text))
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
}

fn words(text: &str) -> impl Iterator<Item = &str> {
    text.split(|ch: char| !ch.is_alphanumeric()).filter(|word| {
        !word.is_empty() && (word.len() >= 3 || word.bytes().all(|byte| byte.is_ascii_digit()))
    })
}

fn credential_or_payload(text: &str) -> bool {
    if text.chars().any(|ch| (ch.is_control() && !matches!(ch, '\n' | '\t')) || matches!(ch, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')) {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    [
        "password",
        "passphrase",
        "secret",
        "credential",
        "bearer ",
        "bearer\t",
        "authorization",
        "api key",
        "api-key",
        "api_key",
        "private key",
        "private-key",
        "private_key",
        "auth token",
        "auth-token",
        "auth_token",
        "access token",
        "access-token",
        "access_token",
        "refresh token",
        "refresh-token",
        "refresh_token",
        "token=",
        "token:",
        "set-cookie",
        "cookie=",
        "cookie:",
        "ghp_",
        "github_pat_",
        "sk-",
        "xoxb-",
        "xoxp-",
        "akia",
        "eyj",
        "{\"",
        "```",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
        || text.split_whitespace().any(looks_like_key)
}

fn looks_like_key(word: &str) -> bool {
    let userinfo_url = word
        .split_once("://")
        .is_some_and(|(_, url)| url.split('/').next().is_some_and(|host| host.contains('@')));
    let opaque = word.len() >= LONG_TOKEN
        && word.is_ascii()
        && word.bytes().any(|byte| byte.is_ascii_digit())
        && word.bytes().any(|byte| byte.is_ascii_alphabetic());
    userinfo_url || opaque
}

#[cfg(test)]
mod tests;
