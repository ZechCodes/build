//! The names of the user's devices, environments and projects, for the model to
//! know before anyone speaks. The app decides what voice may see. This decides
//! that a map holds nothing but names, and no more than a few of them.

use serde::{Deserialize, Serialize};

use super::{plain_json::plain_json, wire::Protocol};

/// As the model reads it.
const MAP_BYTES: usize = 2048;
const NAME_BYTES: usize = 64;

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StartingMap {
    devices: Vec<Device>,
    /// Whether these are all the user has.
    complete: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Device {
    name: Name,
    environments: Vec<Environment>,
    /// Projects whose environment is not known.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    projects: Vec<Name>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Environment {
    name: Name,
    projects: Vec<Name>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(try_from = "String")]
struct Name(String);

impl TryFrom<String> for Name {
    type Error = &'static str;

    fn try_from(name: String) -> Result<Self, Self::Error> {
        if name.len() > NAME_BYTES || name.chars().any(char::is_control) {
            return Err("not a short, single line name");
        }
        Ok(Self(name))
    }
}

impl StartingMap {
    pub(super) fn validate(self) -> Result<Self, Protocol> {
        if self.json()?.len() > MAP_BYTES {
            return Err(Protocol);
        }
        Ok(self)
    }

    pub(super) fn is_complete(&self) -> bool {
        self.complete
    }

    /// The names as the model reads them.
    pub(super) fn json(&self) -> Result<String, Protocol> {
        let json = serde_json::to_string(self).map_err(|_| Protocol)?;
        Ok(plain_json(&json))
    }
}
