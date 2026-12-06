//! Open browser secret envelopes with the device key.
//! Values and keys have no Debug or Serialize implementation.
use super::model::validate_uuid;
use super::{
    GrantScope, Result, SecretContext, SecretError, SecretStage, SecretValue, StageContext,
};
use base64::{engine::general_purpose::STANDARD_NO_PAD as BASE64, Engine};
use dryoc::classic::crypto_box::crypto_box_seal_open;
use dryoc::classic::crypto_core::crypto_scalarmult_base;
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

mod edit;
pub use edit::{
    EditContext, EditDestination, EditExpiry, EditSelector, EditValueMode, MAX_EDIT_REQUEST_BYTES,
};

#[cfg(test)]
pub(crate) use edit::validate_edit_integer;

pub const PADDED_BYTES: usize = 32 * 1024;
pub const MAX_CREATE_REQUEST_BYTES: usize = 64 * 1024;
const SEAL_BYTES: usize = 48;
const ENCODED_BYTES: usize = (PADDED_BYTES + SEAL_BYTES).div_ceil(3) * 4 - 1;
const DOMAIN: &str = "build.secrets.upload";
const VERSION: u32 = 1;

/// Metadata authenticated inside the seal and compared with authorized input.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UploadContext<S = StageContext> {
    pub device_id: String,
    pub creator: String,
    pub request_id: String,
    pub name: String,
    pub ttl_seconds: Option<i64>,
    pub grant: GrantScope,
    pub stage: S,
}

impl<S: SecretStage> UploadContext<S> {
    pub fn validate(&self) -> Result<()> {
        validate_uuid(&self.request_id)?;
        if !valid_name(&self.name) {
            return Err(SecretError::Invalid);
        }
        if let Some(ttl) = self.ttl_seconds {
            validate_upload_ttl(ttl)?;
        }
        self.secret_context(format!("sec_{}", uuid::Uuid::nil()))
            .validate()
    }

    pub fn secret_context(&self, id: String) -> SecretContext<S> {
        SecretContext {
            id,
            device_id: self.device_id.clone(),
            creator: self.creator.clone(),
            name: self.name.clone(),
            ttl_seconds: self.ttl_seconds,
            grant: self.grant.clone(),
            stage: self.stage.clone(),
        }
    }
}

pub(crate) fn validate_upload_ttl(seconds: i64) -> Result<()> {
    if (60..=2_592_000).contains(&seconds) {
        Ok(())
    } else {
        Err(SecretError::Invalid)
    }
}

fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(byte))
}

/// Injected at startup; application state never receives raw transport keys.
pub trait UploadOpener<S = StageContext>: Send + Sync {
    fn open(&self, sealed_payload: &str, expected: &UploadContext<S>) -> Result<SecretValue>;
}

pub struct SealedUploadOpener {
    private: Zeroizing<[u8; 32]>,
    public: [u8; 32],
}

impl SealedUploadOpener {
    pub fn new(private_key_b64: &str) -> Result<Self> {
        let decoded = Zeroizing::new(
            BASE64
                .decode(private_key_b64)
                .map_err(|_| SecretError::Invalid)?,
        );
        let mut private = Zeroizing::new([0; 32]);
        if decoded.len() != private.len() {
            return Err(SecretError::Invalid);
        }
        private.copy_from_slice(&decoded);
        let mut public = [0; 32];
        crypto_scalarmult_base(&mut public, &private);
        Ok(Self { private, public })
    }

    fn open_frame(&self, sealed_payload: &str) -> Result<Zeroizing<Vec<u8>>> {
        if sealed_payload.len() != ENCODED_BYTES {
            return Err(SecretError::Invalid);
        }
        let ciphertext = BASE64
            .decode(sealed_payload)
            .map_err(|_| SecretError::Invalid)?;
        if ciphertext.len() != PADDED_BYTES + SEAL_BYTES {
            return Err(SecretError::Invalid);
        }
        let mut plaintext = Zeroizing::new(vec![0; PADDED_BYTES]);
        crypto_box_seal_open(&mut plaintext, &ciphertext, &self.public, &self.private)
            .map_err(|_| SecretError::Invalid)?;
        Ok(plaintext)
    }
}

impl<S: SecretStage> UploadOpener<S> for SealedUploadOpener {
    fn open(&self, sealed_payload: &str, expected: &UploadContext<S>) -> Result<SecretValue> {
        expected.validate()?;
        let plaintext = self.open_frame(sealed_payload)?;
        let envelope: UploadEnvelope<S> =
            serde_json::from_slice(frame_json(&plaintext)?).map_err(|_| SecretError::Invalid)?;
        if envelope.domain != DOMAIN || envelope.version != VERSION || &envelope.context != expected
        {
            return Err(SecretError::Invalid);
        }
        decode_value(&envelope.value_b64.0)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UploadEnvelope<S> {
    domain: String,
    version: u32,
    context: UploadContext<S>,
    value_b64: UploadValue,
}

#[derive(Deserialize)]
#[serde(transparent)]
struct UploadValue(String);

impl Drop for UploadValue {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

fn frame_json(plaintext: &[u8]) -> Result<&[u8]> {
    let encoded_len = u32::from_be_bytes(plaintext[..4].try_into().unwrap()) as usize;
    if encoded_len == 0 || encoded_len > PADDED_BYTES - 4 {
        return Err(SecretError::Invalid);
    }
    let end = 4 + encoded_len;
    if plaintext[end..].iter().any(|byte| *byte != 0) {
        return Err(SecretError::Invalid);
    }
    Ok(&plaintext[4..end])
}

fn decode_value(value_b64: &str) -> Result<SecretValue> {
    if value_b64.len() > (super::MAX_VALUE_BYTES * 4).div_ceil(3) {
        return Err(SecretError::Invalid);
    }
    let mut decoded = Zeroizing::new(Vec::new());
    BASE64
        .decode_vec(value_b64, &mut decoded)
        .map_err(|_| SecretError::Invalid)?;
    if decoded.is_empty() || std::str::from_utf8(&decoded).is_err() {
        return Err(SecretError::Invalid);
    }
    SecretValue::new(std::mem::take(&mut *decoded))
}

#[cfg(test)]
#[path = "upload_tests.rs"]
mod tests;
