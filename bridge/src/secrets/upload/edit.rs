//! Replacement envelopes bind the exact edit authorized by the caller.
use super::{decode_value, frame_json, Result, SealedUploadOpener, SecretError, SecretValue};
use crate::secrets::model::{validate_id, validate_text, validate_uuid};
use serde::{Deserialize, Serialize};

/// The cap applies to the full outer request at carrier admission.
pub const MAX_EDIT_REQUEST_BYTES: usize = 64 * 1024;
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
const DOMAIN: &str = "build.secrets.edit";
const VERSION: u32 = 1;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditContext {
    pub device_id: String,
    pub actor: String,
    pub operation_id: String,
    pub secret_id: String,
    pub source: EditSelector,
    pub expected_revision: i64,
    pub destination: EditDestination,
    pub value_mode: EditValueMode,
    pub expiry: EditExpiry,
}

/// A management selector includes the canonical owner tuple for an agent.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "scope", rename_all = "snake_case", deny_unknown_fields)]
pub enum EditSelector {
    Project {
        project_id: String,
    },
    TaskAttachments {
        project_id: String,
    },
    Environment {
        environment_id: String,
    },
    Agent {
        project_id: String,
        owner_id: String,
        agent_id: String,
        conversation_id: String,
        generation: String,
    },
}

impl EditSelector {
    pub(crate) fn validate(&self) -> Result<()> {
        match self {
            Self::Project { project_id } | Self::TaskAttachments { project_id } => {
                validate_text(project_id)
            }
            Self::Environment { environment_id } => validate_text(environment_id),
            Self::Agent {
                project_id,
                owner_id,
                agent_id,
                conversation_id,
                generation,
            } => {
                for id in [project_id, owner_id, agent_id, conversation_id, generation] {
                    validate_text(id)?;
                }
                Ok(())
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum EditDestination {
    Keep {},
    Set { grant: EditSelector },
}

impl EditDestination {
    fn validate(&self) -> Result<()> {
        match self {
            Self::Keep {} => Ok(()),
            Self::Set {
                grant: EditSelector::TaskAttachments { .. },
            } => Err(SecretError::Invalid),
            Self::Set { grant } => grant.validate(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", try_from = "String")]
pub enum EditValueMode {
    Keep,
    Replace,
}

impl TryFrom<String> for EditValueMode {
    type Error = SecretError;

    fn try_from(mode: String) -> Result<Self> {
        match mode.as_str() {
            "keep" => Ok(Self::Keep),
            "replace" => Ok(Self::Replace),
            _ => Err(SecretError::Invalid),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum EditExpiry {
    Keep {},
    None {},
    Set { expires_at: i64 },
}

impl EditExpiry {
    pub(crate) fn resolve(self, current: Option<i64>) -> Option<i64> {
        match self {
            Self::Keep {} => current,
            Self::None {} => None,
            Self::Set { expires_at } => Some(expires_at),
        }
    }
}

impl EditContext {
    /// Checks representation bounds. Admission checks the deadline against trusted time.
    pub fn validate(&self) -> Result<()> {
        validate_text(&self.device_id)?;
        validate_text(&self.actor)?;
        validate_uuid(&self.operation_id)?;
        validate_id(&self.secret_id)?;
        self.source.validate()?;
        self.destination.validate()?;
        validate_edit_integer(self.expected_revision)?;
        if let EditExpiry::Set { expires_at } = self.expiry {
            validate_edit_integer(expires_at)?;
        }
        Ok(())
    }
}

pub(crate) fn validate_edit_integer(value: i64) -> Result<()> {
    if !(1..=MAX_SAFE_INTEGER).contains(&value) {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EditEnvelope<'a> {
    domain: &'a str,
    version: u32,
    kind: &'a str,
    context: EditContext,
    value_b64: &'a str,
}

impl SealedUploadOpener {
    /// Open only a replacement and compare with the authorized outer context.
    pub fn open_edit(&self, sealed_payload: &str, expected: &EditContext) -> Result<SecretValue> {
        expected.validate()?;
        if expected.value_mode != EditValueMode::Replace {
            return Err(SecretError::Invalid);
        }
        let plaintext = self.open_frame(sealed_payload)?;
        let envelope: EditEnvelope<'_> =
            serde_json::from_slice(frame_json(&plaintext)?).map_err(|_| SecretError::Invalid)?;
        if envelope.domain != DOMAIN
            || envelope.version != VERSION
            || envelope.kind != "replace"
            || &envelope.context != expected
        {
            return Err(SecretError::Invalid);
        }
        decode_value(envelope.value_b64)
    }
}
