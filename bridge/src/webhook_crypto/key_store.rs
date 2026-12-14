//! The device-private recipient keyring file (#1519).
//!
//! One file per device (`recipient-keys-<device_id>.json`), beside the identity, owner-only (`0600` in a `0700`
//! directory) and replaced atomically. A key is persisted *before* it is
//! published, so a lost publication reply re-sends the same version and
//! public key instead of minting another; confirmation is persisted after the
//! hosted side has it. Every read-modify-write runs under one lock, so racing
//! registrations share one pending key. #1520's runner holds a clone of the
//! same store for opening and retention pruning.
//!
//! Explicit revocation is not wired: [`RecipientKeyring::revoke`] has no
//! production caller, and the hosted withdrawal it must pair with is not
//! called either. #1600 adds both, with a persisted, retried operation.
//!
//! A file that is unreadable, corrupt or another device's is refused and left
//! in place: replacing it would destroy keys sealed deliveries still need.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use super::{KeyringError, RecipientKeyRegistration, RecipientKeyring, StoredRecipientKeyring};

/// Where publication of the current pairing epoch's key stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Publication {
    /// The hosted side already seals to this version.
    Current(u64),
    /// Publish this registration (again, after a lost reply), then confirm it.
    Pending(RecipientKeyRegistration),
}

#[derive(Debug, thiserror::Error)]
pub enum KeyStoreError {
    #[error("recipient keyring file could not be read or written")]
    Io(#[from] std::io::Error),
    #[error("recipient keyring file is corrupt")]
    Corrupt,
    #[error("recipient keyring file belongs to another device")]
    DeviceMismatch,
    #[error(transparent)]
    Keyring(#[from] KeyringError),
}

/// Clones share one lock: hook registration and the webhook runner hold
/// clones of the one store the daemon opens, so their read-modify-writes of
/// the file never interleave. Two stores opened separately on the same file
/// would not share it.
#[derive(Clone)]
pub struct RecipientKeyStore {
    path: PathBuf,
    device_id: String,
    lock: Arc<Mutex<()>>,
}

impl std::fmt::Debug for RecipientKeyStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RecipientKeyStore")
            .field("path", &self.path)
            .field("device_id", &self.device_id)
            .finish_non_exhaustive()
    }
}

impl RecipientKeyStore {
    pub fn new(path: PathBuf, device_id: &str) -> Self {
        Self {
            path,
            device_id: device_id.to_owned(),
            lock: Arc::new(Mutex::new(())),
        }
    }

    /// The keyring of `device_id` in `dir`, one file per pairing: a re-paired
    /// device starts its own and the old one stays for opening deliveries
    /// sealed to it. `None` unless `device_id` is a plain UUID, so it can
    /// only ever name a file inside `dir`.
    pub fn in_dir(dir: &Path, device_id: &str) -> Option<Self> {
        crate::identity::is_plain_uuid(device_id).then(|| {
            Self::new(
                dir.join(format!("recipient-keys-{device_id}.json")),
                device_id,
            )
        })
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    /// The keyring as stored, or `None` before the first key.
    pub fn load(&self) -> Result<Option<RecipientKeyring>, KeyStoreError> {
        let _guard = self.lock();
        self.read()
    }

    /// Runs `change` on the stored keyring (a new one if none) and persists
    /// the result before returning, all under the store's lock.
    pub fn update<T>(
        &self,
        change: impl FnOnce(&mut RecipientKeyring) -> Result<T, KeyringError>,
    ) -> Result<T, KeyStoreError> {
        let _guard = self.lock();
        let mut keyring = self
            .read()?
            .unwrap_or_else(|| RecipientKeyring::new(&self.device_id));
        let result = change(&mut keyring)?;
        self.write(&keyring.to_stored())?;
        Ok(result)
    }

    /// The key to publish for `device_epoch`: a pending one is returned again
    /// (a lost reply re-sends it); a published one is current; otherwise a
    /// new key is generated and persisted before it is returned.
    pub fn begin_publication(
        &self,
        device_epoch: u64,
        now_ms: u64,
    ) -> Result<Publication, KeyStoreError> {
        self.update(|keyring| {
            if let Some(registration) = keyring.pending_registration(device_epoch) {
                return Ok(Publication::Pending(registration));
            }
            if let Some(version) = keyring.published_version(device_epoch) {
                return Ok(Publication::Current(version));
            }
            keyring
                .generate_next(device_epoch, now_ms)
                .map(Publication::Pending)
        })
    }

    /// Records that the hosted side holds `version`. Repeats are harmless.
    pub fn confirm_publication(&self, version: u64, now_ms: u64) -> Result<(), KeyStoreError> {
        self.update(|keyring| keyring.confirm_published(version, now_ms))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn read(&self) -> Result<Option<RecipientKeyring>, KeyStoreError> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let stored: StoredRecipientKeyring =
            serde_json::from_slice(&bytes).map_err(|_| KeyStoreError::Corrupt)?;
        if stored.device_id != self.device_id {
            return Err(KeyStoreError::DeviceMismatch);
        }
        RecipientKeyring::from_stored(stored)
            .map(Some)
            .map_err(|_| KeyStoreError::Corrupt)
    }

    fn write(&self, stored: &StoredRecipientKeyring) -> Result<(), KeyStoreError> {
        if let Some(parent) = self.path.parent() {
            crate::private_dir::create_all(parent)?;
        }
        let json = zeroize::Zeroizing::new(
            serde_json::to_vec(stored).map_err(|_| KeyStoreError::Corrupt)?,
        );
        write_atomically(&self.path, &json)?;
        Ok(())
    }
}

fn write_atomically(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    crate::identity::write_owner_only(&tmp, bytes)?;
    std::fs::rename(&tmp, path)?;
    // The rename is durable only once its directory entry is.
    match path.parent() {
        Some(parent) => std::fs::File::open(parent)?.sync_all(),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests;
