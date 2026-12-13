//! The device's recipient keys: generation, registration proof, rotation,
//! retention and revocation. Storage-agnostic: #1520 persists
//! [`StoredRecipientKeyring`] and supplies the versions its local receipts
//! still need.

use std::collections::{BTreeMap, BTreeSet};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hpke::aead::ChaCha20Poly1305;
use hpke::kdf::HkdfSha256;
use hpke::kem::X25519HkdfSha256;
use hpke::{Deserializable, Kem, OpModeR, Serializable};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::wire::{decode_plaintext, is_identifier, split_envelope};
use super::{
    EnvelopeHeader, KeyringError, OpenError, OpenedDelivery, INFO_LABEL, REGISTRATION_LABEL,
    RETIRED_KEY_RETENTION_MS,
};

type PrivateKey = <X25519HkdfSha256 as Kem>::PrivateKey;
type EncappedKey = <X25519HkdfSha256 as Kem>::EncappedKey;

const KEY_BYTES: usize = 32;
const ENC_BYTES: usize = 32;
const TAG_BYTES: usize = 16;

/// What the bridge sends to the hosted side to publish a new recipient key,
/// with [`RecipientKeyRegistration::sign`]'s identity signature over
/// [`RecipientKeyRegistration::challenge`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecipientKeyRegistration {
    pub device_id: String,
    pub device_epoch: u64,
    pub key_version: u64,
    /// Raw 32-byte X25519 public key, base64url without padding.
    pub public_key_b64url: String,
    pub created_at_ms: u64,
}

impl RecipientKeyRegistration {
    /// `webhook-recipient-key.v1.{device}.{epoch}.{version}.{public key}.{created ms}`
    pub fn challenge(&self) -> String {
        format!(
            "{REGISTRATION_LABEL}.{}.{}.{}.{}.{}",
            self.device_id,
            self.device_epoch,
            self.key_version,
            self.public_key_b64url,
            self.created_at_ms
        )
    }

    /// The device identity's Ed25519 signature over [`Self::challenge`],
    /// padded standard base64.
    pub fn sign(
        &self,
        identity_private_key_b64: &str,
    ) -> Result<String, crate::transport::TransportError> {
        crate::transport::sign_message_b64(identity_private_key_b64, self.challenge().as_bytes())
    }
}

/// The persisted keyring. It holds private keys: store it only where the
/// bridge keeps its other device secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredRecipientKeyring {
    pub device_id: String,
    /// The next version to issue; never reused, even after a revocation.
    pub next_version: u64,
    pub keys: Vec<StoredRecipientKey>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredRecipientKey {
    pub version: u64,
    pub device_epoch: u64,
    /// Raw 32-byte X25519 private key, base64url without padding.
    pub private_key: String,
    pub created_at_ms: u64,
    pub published_at_ms: Option<u64>,
    pub retired_at_ms: Option<u64>,
}

impl std::fmt::Debug for StoredRecipientKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredRecipientKey")
            .field("version", &self.version)
            .field("device_epoch", &self.device_epoch)
            .field("private_key", &"[redacted]")
            .field("created_at_ms", &self.created_at_ms)
            .field("published_at_ms", &self.published_at_ms)
            .field("retired_at_ms", &self.retired_at_ms)
            .finish()
    }
}

struct RecipientKey {
    device_epoch: u64,
    private_key: Zeroizing<[u8; KEY_BYTES]>,
    created_at_ms: u64,
    published_at_ms: Option<u64>,
    retired_at_ms: Option<u64>,
}

impl RecipientKey {
    fn hpke_private_key(&self) -> PrivateKey {
        PrivateKey::from_bytes(self.private_key.as_slice()).expect("32-byte X25519 key")
    }

    fn public_key(&self) -> Vec<u8> {
        X25519HkdfSha256::sk_to_pk(&self.hpke_private_key())
            .to_bytes()
            .to_vec()
    }

    fn prunable(&self, now_ms: u64) -> bool {
        self.retired_at_ms
            .is_some_and(|retired| now_ms >= retired.saturating_add(RETIRED_KEY_RETENTION_MS))
    }
}

/// One device's recipient keys, by version.
///
/// Lifecycle: [`generate_next`](Self::generate_next) → the hosted side
/// verifies and stores the registration → [`confirm_published`](Self::confirm_published)
/// retires every older key. A retired key keeps opening for
/// [`RETIRED_KEY_RETENTION_MS`] (the hosted seven-day retention plus an hour)
/// and for as long as a local receipt still needs it; [`prune`](Self::prune)
/// then drops it. [`revoke`](Self::revoke) drops a key at once, whatever still
/// needs it. Dropped key bytes are zeroized.
pub struct RecipientKeyring {
    device_id: String,
    next_version: u64,
    keys: BTreeMap<u64, RecipientKey>,
}

impl RecipientKeyring {
    pub fn new(device_id: &str) -> Self {
        Self {
            device_id: device_id.to_owned(),
            next_version: 1,
            keys: BTreeMap::new(),
        }
    }

    /// Generates the next key for the device's current pairing epoch. It can
    /// open at once (the hosted side may store it before the confirmation
    /// arrives); it retires nothing until confirmed.
    pub fn generate_next(
        &mut self,
        device_epoch: u64,
        now_ms: u64,
    ) -> Result<RecipientKeyRegistration, KeyringError> {
        let version = self.next_version;
        self.next_version = version.checked_add(1).ok_or(KeyringError::Exhausted)?;
        let mut private_key = Zeroizing::new([0u8; KEY_BYTES]);
        private_key.copy_from_slice(&Zeroizing::new(crate::transport::random_bytes(KEY_BYTES)));
        let key = RecipientKey {
            device_epoch,
            private_key,
            created_at_ms: now_ms,
            published_at_ms: None,
            retired_at_ms: None,
        };
        let registration = RecipientKeyRegistration {
            device_id: self.device_id.clone(),
            device_epoch,
            key_version: version,
            public_key_b64url: URL_SAFE_NO_PAD.encode(key.public_key()),
            created_at_ms: now_ms,
        };
        self.keys.insert(version, key);
        Ok(registration)
    }

    /// The registration of `device_epoch`'s newest key while it is still
    /// unpublished and unretired, rebuilt from the kept private key so a
    /// lost publication reply re-sends exactly the same key and version.
    pub fn pending_registration(&self, device_epoch: u64) -> Option<RecipientKeyRegistration> {
        let (version, key) = self.newest_for(device_epoch)?;
        let pending = key.published_at_ms.is_none() && key.retired_at_ms.is_none();
        pending.then(|| RecipientKeyRegistration {
            device_id: self.device_id.clone(),
            device_epoch,
            key_version: version,
            public_key_b64url: URL_SAFE_NO_PAD.encode(key.public_key()),
            created_at_ms: key.created_at_ms,
        })
    }

    /// `device_epoch`'s newest key when the hosted side already seals to it.
    pub fn published_version(&self, device_epoch: u64) -> Option<u64> {
        let (version, key) = self.newest_for(device_epoch)?;
        let current = key.published_at_ms.is_some() && key.retired_at_ms.is_none();
        current.then_some(version)
    }

    fn newest_for(&self, device_epoch: u64) -> Option<(u64, &RecipientKey)> {
        self.keys
            .iter()
            .rev()
            .find(|(_, key)| key.device_epoch == device_epoch)
            .map(|(version, key)| (*version, key))
    }

    /// Records that the hosted side now seals to `version`, and retires every
    /// older key that is not retired already.
    pub fn confirm_published(&mut self, version: u64, now_ms: u64) -> Result<(), KeyringError> {
        let key = self
            .keys
            .get_mut(&version)
            .ok_or(KeyringError::UnknownVersion)?;
        key.published_at_ms.get_or_insert(now_ms);
        for (_, older) in self.keys.range_mut(..version) {
            older.retired_at_ms.get_or_insert(now_ms);
        }
        Ok(())
    }

    /// Drops `version` now, even if a local receipt still needs it. Returns
    /// whether a key was dropped.
    pub fn revoke(&mut self, version: u64) -> bool {
        self.keys.remove(&version).is_some()
    }

    /// Drops retired keys past retention unless `still_needed` (versions a
    /// nonterminal local receipt references) names them. Returns the dropped
    /// versions, ascending.
    pub fn prune(&mut self, now_ms: u64, still_needed: &BTreeSet<u64>) -> Vec<u64> {
        let dropped: Vec<u64> = self
            .keys
            .iter()
            .filter(|(version, key)| key.prunable(now_ms) && !still_needed.contains(version))
            .map(|(version, _)| *version)
            .collect();
        for version in &dropped {
            self.keys.remove(version);
        }
        dropped
    }

    /// Opens an envelope the device-authenticated delivery channel handed
    /// over with `expected`, the binding that channel asserts. The clear
    /// header must equal it exactly; the HPKE open then proves the header was
    /// what the ingress sealed. Fails closed on every other path.
    pub fn open(
        &self,
        envelope: &[u8],
        expected: &EnvelopeHeader,
    ) -> Result<OpenedDelivery, OpenError> {
        let (header, clear, sealed) = split_envelope(envelope)?;
        if header.device_id != self.device_id {
            return Err(OpenError::WrongDevice);
        }
        if header != *expected {
            return Err(OpenError::BindingMismatch);
        }
        let key = self
            .keys
            .get(&header.key_version)
            .filter(|key| key.device_epoch == header.device_epoch)
            .ok_or(OpenError::UnknownKey)?;
        let plaintext = Zeroizing::new(hpke_open(key, clear, sealed)?);
        let (signature_headers, body) = decode_plaintext(&plaintext)?;
        Ok(OpenedDelivery {
            header,
            signature_headers,
            body,
        })
    }

    pub fn to_stored(&self) -> StoredRecipientKeyring {
        StoredRecipientKeyring {
            device_id: self.device_id.clone(),
            next_version: self.next_version,
            keys: self
                .keys
                .iter()
                .map(|(version, key)| StoredRecipientKey {
                    version: *version,
                    device_epoch: key.device_epoch,
                    private_key: URL_SAFE_NO_PAD.encode(key.private_key.as_slice()),
                    created_at_ms: key.created_at_ms,
                    published_at_ms: key.published_at_ms,
                    retired_at_ms: key.retired_at_ms,
                })
                .collect(),
        }
    }

    pub fn from_stored(stored: StoredRecipientKeyring) -> Result<Self, KeyringError> {
        if !is_identifier(stored.device_id.as_bytes()) {
            return Err(KeyringError::InvalidStored);
        }
        let mut keys = BTreeMap::new();
        for entry in stored.keys {
            let valid_version = entry.version >= 1 && entry.version < stored.next_version;
            if !valid_version || keys.contains_key(&entry.version) {
                return Err(KeyringError::InvalidStored);
            }
            keys.insert(entry.version, stored_key(&entry)?);
        }
        Ok(Self {
            device_id: stored.device_id,
            next_version: stored.next_version,
            keys,
        })
    }
}

fn stored_key(entry: &StoredRecipientKey) -> Result<RecipientKey, KeyringError> {
    let raw = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(&entry.private_key)
            .map_err(|_| KeyringError::InvalidStored)?,
    );
    let mut private_key = Zeroizing::new([0u8; KEY_BYTES]);
    if raw.len() != KEY_BYTES {
        return Err(KeyringError::InvalidStored);
    }
    private_key.copy_from_slice(&raw);
    Ok(RecipientKey {
        device_epoch: entry.device_epoch,
        private_key,
        created_at_ms: entry.created_at_ms,
        published_at_ms: entry.published_at_ms,
        retired_at_ms: entry.retired_at_ms,
    })
}

fn hpke_open(key: &RecipientKey, clear: &[u8], sealed: &[u8]) -> Result<Vec<u8>, OpenError> {
    if sealed.len() < ENC_BYTES + TAG_BYTES {
        return Err(OpenError::Malformed);
    }
    let (enc, ciphertext) = sealed.split_at(ENC_BYTES);
    let enc = EncappedKey::from_bytes(enc).map_err(|_| OpenError::Decrypt)?;
    let info = [INFO_LABEL, clear].concat();
    hpke::single_shot_open::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeR::Base,
        &key.hpke_private_key(),
        &enc,
        &info,
        ciphertext,
        b"",
    )
    .map_err(|_| OpenError::Decrypt)
}
