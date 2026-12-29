//! Find credential values before a caller formats or persists text.

use std::ops::Range;

pub(crate) fn credential_spans(text: &str) -> Vec<Range<usize>> {
    let mut secrets = Vec::new();
    for fragment in fragments(text) {
        let word = &text[fragment.clone()];
        if secret_shape(word) {
            secrets.push(fragment.clone());
        }
        if credential_label(word) {
            if let Some(value) = credential_value(text, fragment.end, word) {
                secrets.push(value);
            }
        }
    }
    secrets
}

fn label_value_start(text: &str, after: usize) -> usize {
    let after = after + usize::from(text[after..].starts_with(['\'', '"']));
    skip_value_separators(text, after)
}

fn boundary(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '\'' | '"' | ':' | '=' | ',' | ';' | '{' | '}' | '[' | ']' | '(' | ')' | '&' | '?'
        )
}

fn fragments(text: &str) -> Vec<Range<usize>> {
    let mut fragments = Vec::new();
    let mut start = None;
    for (offset, c) in text.char_indices() {
        if boundary(c) {
            if let Some(start) = start.take() {
                fragments.push(start..offset);
            }
        } else {
            start.get_or_insert(offset);
        }
    }
    if let Some(start) = start {
        fragments.push(start..text.len());
    }
    fragments
}

fn secret_shape(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    [
        "sk-",
        "ghp_",
        "github_pat_",
        "glpat-",
        "xoxb-",
        "xoxp-",
        "akia",
    ]
    .iter()
    .any(|prefix| lower.contains(prefix))
        || (lower.starts_with("eyj") && word.split('.').count() == 3)
}

fn credential_label(word: &str) -> bool {
    let lower = word.to_ascii_lowercase().replace('-', "_");
    matches!(
        lower.as_str(),
        "authorization"
            | "bearer"
            | "password"
            | "passphrase"
            | "passwd"
            | "secret"
            | "token"
            | "key"
            | "api_key"
            | "apikey"
            | "access_token"
            | "refresh_token"
            | "client_secret"
            | "cookie"
            | "set_cookie"
    ) || lower.ends_with("token")
        || lower.ends_with("_key")
}

fn credential_value(text: &str, after: usize, label: &str) -> Option<Range<usize>> {
    if cookie_label(label) && !text[after..].trim_start().starts_with([':', '=']) {
        return None;
    }
    let mut cursor = label_value_start(text, after);
    if label.eq_ignore_ascii_case("authorization") {
        let scheme_end = text[cursor..]
            .find(boundary)
            .map_or(text.len(), |end| cursor + end);
        let scheme = &text[cursor..scheme_end];
        if scheme.eq_ignore_ascii_case("bearer") || scheme.eq_ignore_ascii_case("basic") {
            cursor = skip_value_separators(text, scheme_end);
        }
    }
    value_range(text, cursor)
}

fn cookie_label(label: &str) -> bool {
    label.eq_ignore_ascii_case("cookie")
        || label.eq_ignore_ascii_case("set-cookie")
        || label.eq_ignore_ascii_case("set_cookie")
}

fn skip_value_separators(text: &str, start: usize) -> usize {
    text[start..]
        .char_indices()
        .find(|(_, c)| !c.is_whitespace() && !matches!(c, ':' | '='))
        .map_or(text.len(), |(offset, _)| start + offset)
}

fn value_range(text: &str, start: usize) -> Option<Range<usize>> {
    let first = text[start..].chars().next()?;
    if matches!(first, '\'' | '"') {
        let value_start = start + 1;
        let end = quoted_end(text, value_start, first);
        return Some(value_start..end);
    }
    let end = text[start..]
        .find(boundary)
        .map_or(text.len(), |end| start + end);
    (end > start).then_some(start..end)
}

fn quoted_end(text: &str, start: usize, quote: char) -> usize {
    let mut escaped = false;
    text[start..]
        .char_indices()
        .find_map(|(offset, c)| {
            if escaped {
                escaped = false;
                None
            } else if c == '\\' {
                escaped = true;
                None
            } else {
                (c == quote).then_some(start + offset)
            }
        })
        .unwrap_or(text.len())
}
