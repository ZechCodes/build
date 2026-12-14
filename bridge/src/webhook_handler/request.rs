//! One webhook call as a handler script receives it. Every field is checked
//! here, so the runner only ever hands a script values it can represent.

use std::fmt;

/// The largest raw body a call may carry (1 MiB).
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
/// The most signature headers one call may carry.
pub const MAX_SIGNATURE_HEADERS: usize = 16;
/// The longest signature header value, in printable ASCII bytes.
pub const MAX_SIGNATURE_VALUE_BYTES: usize = 1024;
const MAX_DELIVERY_ID_BYTES: usize = 128;

/// The headers a script may see: the envelope allowlist of #1512 without
/// `x-gitlab-token`, which is a shared secret rather than a signature. Never
/// `authorization`, cookies or any Build credential.
pub const SIGNATURE_HEADERS: [&str; 17] = [
    "content-type",
    "x-hub-signature-256",
    "x-hub-signature",
    "x-github-event",
    "x-github-delivery",
    "x-github-hook-id",
    "x-gitlab-event",
    "x-gitlab-event-uuid",
    "stripe-signature",
    "x-slack-signature",
    "x-slack-request-timestamp",
    "webhook-id",
    "webhook-timestamp",
    "webhook-signature",
    "svix-id",
    "svix-timestamp",
    "svix-signature",
];

/// Why a call cannot be handed to a script. Carries no request content.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum RequestError {
    #[error("delivery id must be 1-128 of [A-Za-z0-9_-]")]
    InvalidDeliveryId,
    #[error("signature header is not on the allowlist")]
    UnknownSignatureHeader,
    #[error("signature header value must be 1-1024 printable ASCII bytes")]
    InvalidSignatureValue,
    #[error("signature header appears more than once")]
    DuplicateSignatureHeader,
    #[error("more than 16 signature headers")]
    TooManySignatureHeaders,
    #[error("body is larger than 1 MiB")]
    BodyTooLarge,
}

/// The stable id of one delivery: what retries of the same call share.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DeliveryId(String);

impl DeliveryId {
    pub fn new(id: &str) -> Result<Self, RequestError> {
        let token = |byte: &u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-');
        let fits = (1..=MAX_DELIVERY_ID_BYTES).contains(&id.len());
        if fits && id.bytes().all(|byte| token(&byte)) {
            Ok(Self(id.to_owned()))
        } else {
            Err(RequestError::InvalidDeliveryId)
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// One allowlisted signature header. Its value is sender data: shown to the
/// script, never in `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct SignatureMetadata {
    name: &'static str,
    value: String,
}

impl SignatureMetadata {
    pub fn new(name: &str, value: &[u8]) -> Result<Self, RequestError> {
        let name = SIGNATURE_HEADERS
            .iter()
            .find(|allowed| allowed.eq_ignore_ascii_case(name))
            .ok_or(RequestError::UnknownSignatureHeader)?;
        let fits = (1..=MAX_SIGNATURE_VALUE_BYTES).contains(&value.len());
        let printable = value.iter().all(|byte| (b' '..=b'~').contains(byte));
        if !(fits && printable) {
            return Err(RequestError::InvalidSignatureValue);
        }
        let value =
            String::from_utf8(value.to_vec()).map_err(|_| RequestError::InvalidSignatureValue)?;
        Ok(Self { name, value })
    }

    /// The lowercase allowlisted name.
    pub fn name(&self) -> &'static str {
        self.name
    }

    pub fn value(&self) -> &str {
        &self.value
    }

    /// `BUILD_WEBHOOK_HEADER_` and the name in upper snake case.
    pub(super) fn variable(&self) -> String {
        let name: String = self
            .name
            .chars()
            .map(|character| match character {
                '-' => '_',
                other => other.to_ascii_uppercase(),
            })
            .collect();
        format!("BUILD_WEBHOOK_HEADER_{name}")
    }
}

impl fmt::Debug for SignatureMetadata {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SignatureMetadata")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// One call: the exact body bytes, the trusted receipt time, the stable
/// delivery id and the selected signature headers, each kept apart.
#[derive(Clone)]
pub struct WebhookRequest {
    delivery_id: DeliveryId,
    body: Vec<u8>,
    received_at: jiff::Timestamp,
    signatures: Vec<SignatureMetadata>,
}

impl WebhookRequest {
    pub fn new(
        delivery_id: DeliveryId,
        body: Vec<u8>,
        received_at: jiff::Timestamp,
        signatures: Vec<SignatureMetadata>,
    ) -> Result<Self, RequestError> {
        if body.len() > MAX_BODY_BYTES {
            return Err(RequestError::BodyTooLarge);
        }
        if signatures.len() > MAX_SIGNATURE_HEADERS {
            return Err(RequestError::TooManySignatureHeaders);
        }
        let mut names: Vec<&str> = signatures.iter().map(SignatureMetadata::name).collect();
        names.sort_unstable();
        if names.windows(2).any(|pair| pair[0] == pair[1]) {
            return Err(RequestError::DuplicateSignatureHeader);
        }
        Ok(Self {
            delivery_id,
            body,
            received_at,
            signatures,
        })
    }

    pub fn delivery_id(&self) -> &DeliveryId {
        &self.delivery_id
    }

    pub fn body(&self) -> &[u8] {
        &self.body
    }

    pub fn received_at(&self) -> jiff::Timestamp {
        self.received_at
    }

    pub fn signatures(&self) -> &[SignatureMetadata] {
        &self.signatures
    }
}

impl fmt::Debug for WebhookRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("WebhookRequest")
            .field("delivery_id", &self.delivery_id)
            .field("body_bytes", &self.body.len())
            .field("received_at", &self.received_at)
            .field("signatures", &self.signatures)
            .finish()
    }
}
