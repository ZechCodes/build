use serde::{Deserialize, Serialize};

/// The user's own name for something: one line, and at most `MAX` bytes.
#[derive(Debug, Deserialize, Serialize)]
#[serde(try_from = "String")]
pub(super) struct ShortText<const MAX: usize>(String);

impl<const MAX: usize> ShortText<MAX> {
    pub(super) fn as_str(&self) -> &str {
        &self.0
    }
}

impl<const MAX: usize> TryFrom<String> for ShortText<MAX> {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        if text.len() > MAX || text.chars().any(char::is_control) {
            return Err("not a short, single line text");
        }
        Ok(Self(text))
    }
}
