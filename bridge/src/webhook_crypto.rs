//! Opening webhook envelopes sealed to this device (#1512).
//!
//! The hosted ingress seals (`skriftapp/buildapp/webhook_crypto.py`); only
//! this bridge opens. Both are held to `fixtures/webhook/envelope-v1.json`.
//!
//! Scheme: RFC 9180 HPKE, base mode, single shot, DHKEM(X25519, HKDF-SHA256),
//! HKDF-SHA256, ChaCha20-Poly1305, to a dedicated per-device X25519 recipient
//! key that is separate from the identity and session-transport keys.
//!
//! ```text
//! u8 version = 1
//! u8 len ‖ device_id ; u8 len ‖ hook_id ; u8 len ‖ delivery_id ;
//! u8 len ‖ handler_revision                   (ASCII [A-Za-z0-9._:-], 1..=128)
//! u64be device_epoch ; u64be key_version (≥ 1) ; u64be received_at_ms
//! enc (32 bytes) ‖ ciphertext ‖ tag
//! info = INFO_LABEL ‖ header                  (header = every byte before enc)
//!
//! plaintext = u16be count ‖ count × (u8 len ‖ name ‖ u32be len ‖ value) ‖ body
//! ```
//!
//! **Trust split.** The clear header holds what the ingress asserts (device,
//! pairing epoch, hook, delivery, handler revision, key version, receipt
//! time). It is the HPKE `info`, so a changed field fails the open. Base mode
//! does not authenticate the sealer, so the bridge opens only envelopes the
//! device-authenticated delivery channel handed over, and only against the
//! binding that channel carried ([`RecipientKeyring::open`]'s `expected`).
//! Everything inside the ciphertext — the body and the signature-header
//! values — is what an arbitrary HTTP sender supplied: exact bytes, untrusted.
//!
//! Errors name the kind of failure and nothing else: never a key, a header
//! value or a byte of the body.

mod key_store;
mod keyring;
mod wire;

pub use key_store::{KeyStoreError, Publication, RecipientKeyStore};
pub use keyring::{
    RecipientKeyRegistration, RecipientKeyring, StoredRecipientKey, StoredRecipientKeyring,
};
pub use wire::{encode_header, peek_binding};

pub const ENVELOPE_VERSION: u8 = 1;
pub const INFO_LABEL: &[u8] = b"build-webhook-envelope-v1\0";
pub const REGISTRATION_LABEL: &str = "webhook-recipient-key.v1";
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
pub const MAX_ENVELOPE_BYTES: usize = MAX_BODY_BYTES + 64 * 1024;
pub const MAX_HEADERS: usize = 16;
pub const MAX_HEADER_VALUE_BYTES: usize = 1024;
/// The hosted seven-day retention of sealed deliveries, plus an hour of slack.
pub const RETIRED_KEY_RETENTION_MS: u64 = (7 * 24 + 1) * 60 * 60 * 1000;

/// The one clock key retirement and pruning read: the wall clock, in ms
/// since the epoch. Retirement and its retention cutoff must share it.
pub fn key_clock_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

/// Signature headers the ingress may carry, lowercase. Credentials
/// (`authorization`, `cookie`, `x-gitlab-token`, Build's own) are never here.
pub const SIGNATURE_HEADER_ALLOWLIST: [&str; MAX_HEADERS] = [
    "content-type",
    "x-hub-signature-256",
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

/// The clear binding of an envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnvelopeHeader {
    pub device_id: String,
    pub hook_id: String,
    pub delivery_id: String,
    pub handler_revision: String,
    /// The device's pairing authorization epoch.
    pub device_epoch: u64,
    pub key_version: u64,
    /// When the hosted ingress received the call, Unix milliseconds.
    pub received_at_ms: u64,
}

/// One allowlisted signature header: lowercase name, value of 1 to 1,024
/// printable ASCII bytes exactly as the sender sent it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignatureHeader {
    pub name: String,
    pub value: String,
}

/// An opened envelope. `header` is authenticated; `signature_headers` and
/// `body` are the sender's untrusted bytes, unchanged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenedDelivery {
    pub header: EnvelopeHeader,
    pub signature_headers: Vec<SignatureHeader>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum OpenError {
    #[error("unsupported webhook envelope version")]
    UnsupportedVersion,
    #[error("malformed webhook envelope")]
    Malformed,
    #[error("webhook envelope is for another device")]
    WrongDevice,
    #[error("webhook envelope binding does not match its delivery")]
    BindingMismatch,
    #[error("no recipient key for this webhook envelope")]
    UnknownKey,
    #[error("webhook envelope did not decrypt")]
    Decrypt,
    #[error("webhook envelope carries a disallowed header")]
    DisallowedHeader,
    #[error("webhook envelope is too large")]
    TooLarge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum KeyringError {
    #[error("no recipient key with that version")]
    UnknownVersion,
    #[error("recipient key versions are exhausted")]
    Exhausted,
    #[error("stored recipient keyring is invalid")]
    InvalidStored,
}

#[cfg(test)]
pub(crate) mod test_seal;
#[cfg(test)]
mod tests;
