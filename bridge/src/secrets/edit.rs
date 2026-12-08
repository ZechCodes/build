//! Typed edit request and terminal reply shapes shared by both carriers.
use crate::api::ApiError;
use crate::secrets::upload::{
    EditContext, EditDestination, EditExpiry, EditSelector, EditValueMode, MAX_EDIT_REQUEST_BYTES,
};
use crate::secrets::{validate_id, validate_uuid, Result, SecretError};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(crate) const DEVICE_USER: &str = "device_user";

#[derive(Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum EditRequest {
    Apply(Box<ApplyRequest>),
    EditReceipt(ReceiptRequest),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ApplyRequest {
    device_id: String,
    actor: String,
    source: EditSelector,
    secret_id: String,
    expected_revision: i64,
    operation_id: String,
    value_mode: EditValueMode,
    expiry: EditExpiry,
    destination: EditDestination,
    #[serde(
        default,
        deserialize_with = "present_payload",
        skip_serializing_if = "Option::is_none"
    )]
    sealed_payload: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReceiptRequest {
    source: EditSelector,
    secret_id: String,
    expected_revision: i64,
    operation_id: String,
}

fn present_payload<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

pub(crate) enum EditIntent {
    Apply(Box<EditContext>, EditMaterial),
    Recover(ReceiptIntent),
}

pub(crate) enum EditMaterial {
    Keep,
    Replace {
        sealed_payload: String,
        sealed_digest: [u8; 32],
    },
}

impl EditMaterial {
    pub(super) fn digest(&self) -> Option<[u8; 32]> {
        match self {
            Self::Keep => None,
            Self::Replace { sealed_digest, .. } => Some(*sealed_digest),
        }
    }
}

pub(crate) struct ReceiptIntent {
    pub(crate) device_id: String,
    pub(crate) actor: &'static str,
    pub(crate) source: EditSelector,
    pub(crate) secret_id: String,
    pub(crate) expected_revision: i64,
    pub(crate) operation_id: String,
}

/// The writer can expose only a terminal outcome and authorized metadata.
#[derive(Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum EditReply {
    Accepted {
        revision: i64,
        expires_at: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        successor: Option<EditSuccessor>,
    },
    Abandoned {
        revision: i64,
    },
    OutcomeUnavailable {
        revision: i64,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EditSuccessor {
    pub(crate) secret_id: String,
    pub(crate) revision: i64,
    pub(crate) expires_at: Option<i64>,
}

impl EditRequest {
    pub fn decode(params: &Value) -> std::result::Result<Self, ApiError> {
        let invalid = || ApiError::invalid_params("secret_invalid");
        let size = serde_json::to_vec(params).map_err(|_| invalid())?.len();
        if size > MAX_EDIT_REQUEST_BYTES {
            return Err(invalid());
        }
        Self::deserialize(params).map_err(|_| invalid())
    }

    pub(crate) fn bind(self, device: &str) -> Result<EditIntent> {
        match self {
            Self::Apply(request) => request.bind(device),
            Self::EditReceipt(request) => request.bind(device),
        }
    }
}

impl ApplyRequest {
    fn bind(self, device: &str) -> Result<EditIntent> {
        if self.device_id != device || self.actor != DEVICE_USER {
            return Err(SecretError::Unauthorized);
        }
        let context = EditContext {
            device_id: self.device_id,
            actor: self.actor,
            source: self.source,
            secret_id: self.secret_id,
            expected_revision: self.expected_revision,
            operation_id: self.operation_id,
            value_mode: self.value_mode,
            expiry: self.expiry,
            destination: self.destination,
        };
        context.validate()?;
        let material = match (self.value_mode, self.sealed_payload) {
            (EditValueMode::Keep, None) => EditMaterial::Keep,
            (EditValueMode::Replace, Some(sealed_payload)) => EditMaterial::Replace {
                sealed_digest: Sha256::digest(sealed_payload.as_bytes()).into(),
                sealed_payload,
            },
            _ => return Err(SecretError::Invalid),
        };
        if self.value_mode == EditValueMode::Keep
            && matches!(self.expiry, EditExpiry::Keep {})
            && matches!(context.destination, EditDestination::Keep {})
        {
            return Err(SecretError::Invalid);
        }
        Ok(EditIntent::Apply(Box::new(context), material))
    }
}

impl ReceiptRequest {
    fn bind(self, device: &str) -> Result<EditIntent> {
        self.source.validate()?;
        validate_id(&self.secret_id)?;
        validate_uuid(&self.operation_id)?;
        crate::secrets::upload::validate_edit_integer(self.expected_revision)?;
        Ok(EditIntent::Recover(ReceiptIntent {
            device_id: device.into(),
            actor: DEVICE_USER,
            source: self.source,
            secret_id: self.secret_id,
            expected_revision: self.expected_revision,
            operation_id: self.operation_id,
        }))
    }
}

pub(crate) fn next_revision(revision: i64) -> Result<i64> {
    let next = revision.checked_add(1).ok_or(SecretError::Invalid)?;
    crate::secrets::upload::validate_edit_integer(next)?;
    Ok(next)
}
