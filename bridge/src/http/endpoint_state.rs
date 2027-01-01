//! Persist endpoint intent separately from hosted acknowledgment. No credentials.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EndpointPolicy {
    pub device_id: String,
    pub issuer: String,
    pub origin: String,
    pub allowed_origins: Vec<String>,
    pub certificate_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignment_generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub direct_termination: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EndpointRecord {
    pub policy: EndpointPolicy,
    pub endpoint_epoch: String,
    pub enabled: bool,
    pub registered_epoch: Option<String>,
    #[serde(default)]
    pub hosted_ready_once: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unacknowledged_epochs: Vec<String>,
}

const MAX_UNACKNOWLEDGED_EPOCHS: usize = 6;

impl EndpointRecord {
    pub fn prepare(path: &Path, desired: Option<EndpointPolicy>) -> Result<Option<Self>, String> {
        let enabled = desired.is_some();
        Self::prepare_enabled(path, desired, enabled)
    }

    pub fn prepare_enabled(
        path: &Path,
        desired: Option<EndpointPolicy>,
        enabled: bool,
    ) -> Result<Option<Self>, String> {
        Self::prepare_before_persist(path, desired, enabled, || {})
    }

    pub(super) fn current(path: &Path) -> Result<Option<Self>, String> {
        let transaction = StateTransaction::begin(path)?;
        read(&transaction.path)
    }

    fn prepare_before_persist(
        path: &Path,
        desired: Option<EndpointPolicy>,
        enabled: bool,
        before_persist: impl FnOnce(),
    ) -> Result<Option<Self>, String> {
        let transaction = StateTransaction::begin(path)?;
        let path = transaction.path.as_path();
        let old = read(path)?;
        let Some(policy) = desired.or_else(|| old.as_ref().map(|value| value.policy.clone()))
        else {
            return Ok(None);
        };
        if let Some(old) = &old {
            if old.policy == policy && old.enabled == enabled {
                return Ok(Some(old.clone()));
            }
        }
        let same_authority = old.as_ref().is_some_and(|value| {
            value.policy.device_id == policy.device_id
                && value.policy.issuer == policy.issuer
                && value.policy.option_id == policy.option_id
        });
        let registered_epoch = old
            .as_ref()
            .filter(|_| same_authority)
            .and_then(|value| value.registered_epoch.clone());
        let mut unacknowledged_epochs = old
            .as_ref()
            .filter(|_| same_authority)
            .map(|value| value.unacknowledged_epochs.clone())
            .unwrap_or_default();
        if let Some(old) = old.as_ref().filter(|_| same_authority) {
            let pending = old.registered_epoch.as_deref() != Some(&old.endpoint_epoch);
            if pending && !unacknowledged_epochs.contains(&old.endpoint_epoch) {
                if unacknowledged_epochs.len() >= MAX_UNACKNOWLEDGED_EPOCHS {
                    return Err(
                        "HTTP endpoint has too many unresolved registration generations".into(),
                    );
                }
                unacknowledged_epochs.push(old.endpoint_epoch.clone());
            }
        }
        let record = Self {
            policy,
            endpoint_epoch: uuid::Uuid::new_v4().to_string(),
            enabled,
            registered_epoch,
            hosted_ready_once: old
                .as_ref()
                .is_some_and(|old| same_authority && old.hosted_ready_once),
            unacknowledged_epochs,
        };
        before_persist();
        persist(path, &record)?;
        Ok(Some(record))
    }

    pub fn acknowledge(&self, path: &Path) -> Result<(), String> {
        self.acknowledge_before_persist(path, || {})
    }

    fn acknowledge_before_persist(
        &self,
        path: &Path,
        before_persist: impl FnOnce(),
    ) -> Result<(), String> {
        let transaction = StateTransaction::begin(path)?;
        let path = transaction.path.as_path();
        let mut current = read(path)?.ok_or("HTTP endpoint state disappeared")?;
        if current.endpoint_epoch != self.endpoint_epoch {
            return Err("HTTP endpoint registration was superseded".into());
        }
        current.registered_epoch = Some(self.endpoint_epoch.clone());
        current.unacknowledged_epochs.clear();
        current.hosted_ready_once |=
            current.enabled && current.policy.assignment_generation.is_some();
        before_persist();
        persist(path, &current)
    }

    /// Every hosted generation this exact device/issuer may currently hold,
    /// plus the desired generation for idempotent response-loss confirmation.
    /// Unknown external generations are deliberately absent.
    pub fn registration_predecessors(&self) -> Vec<Option<String>> {
        let mut candidates = Vec::with_capacity(self.unacknowledged_epochs.len() + 2);
        for epoch in self.unacknowledged_epochs.iter().rev() {
            let candidate = Some(epoch.clone());
            if !candidates.contains(&candidate) {
                candidates.push(candidate);
            }
        }
        if !candidates.contains(&self.registered_epoch) {
            candidates.push(self.registered_epoch.clone());
        }
        let desired = Some(self.endpoint_epoch.clone());
        if !candidates.contains(&desired) {
            candidates.push(desired);
        }
        candidates
    }

    #[cfg(test)]
    pub fn test_prepare_before_persist(
        path: &Path,
        desired: Option<EndpointPolicy>,
        hook: impl FnOnce(),
    ) -> Result<Option<Self>, String> {
        let enabled = desired.is_some();
        Self::prepare_before_persist(path, desired, enabled, hook)
    }

    #[cfg(test)]
    pub fn test_acknowledge_before_persist(
        &self,
        path: &Path,
        hook: impl FnOnce(),
    ) -> Result<(), String> {
        self.acknowledge_before_persist(path, hook)
    }

    #[cfg(test)]
    pub fn test_released_lock_clone(path: &Path) -> Result<File, String> {
        let transaction = StateTransaction::begin(path)?;
        transaction
            ._lock
            .try_clone()
            .map_err(|_| "cannot duplicate test lock".into())
    }
}

/// One nonblocking OS transaction across independent processes and parent aliases.
/// The sibling lock file is permanent: replacing the record never replaces the
/// lock inode. Callers must run filesystem work off the async executor and bound
/// any retry of Busy; this layer never waits or retries a contended lock.
pub(super) struct StateTransaction {
    path: PathBuf,
    _lock: File,
}

impl StateTransaction {
    #[cfg(unix)]
    pub(super) fn begin(path: &Path) -> Result<Self, String> {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

        let name = path
            .file_name()
            .ok_or("HTTP endpoint state requires filename")?;
        let parent = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        fs::create_dir_all(parent).map_err(|_| "cannot create HTTP endpoint state directory")?;
        let parent = parent
            .canonicalize()
            .map_err(|_| "cannot resolve HTTP endpoint state directory")?;
        let path = parent.join(name);
        let mut lock_name = name.to_os_string();
        lock_name.push(".lock");
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(parent.join(lock_name))
            .map_err(|_| "cannot open HTTP endpoint state lock")?;
        let metadata = lock
            .metadata()
            .map_err(|_| "cannot inspect HTTP endpoint state lock")?;
        if !metadata.is_file() || metadata.nlink() != 1 {
            return Err("HTTP endpoint state lock requires an unaliased regular file".into());
        }
        rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive).map_err(
            |error| {
                if error == rustix::io::Errno::WOULDBLOCK {
                    "HTTP endpoint state is busy"
                } else {
                    "cannot lock HTTP endpoint state"
                }
            },
        )?;
        let transaction = Self { path, _lock: lock };
        validate_record_path(&transaction.path)?;
        Ok(transaction)
    }

    #[cfg(not(unix))]
    pub(super) fn begin(_path: &Path) -> Result<Self, String> {
        Err("HTTP endpoint state requires OS file locking support".into())
    }
}

#[cfg(unix)]
impl Drop for StateTransaction {
    fn drop(&mut self) {
        // Explicit unlock also ends ownership if a concurrent fork temporarily
        // inherited the open file description before its close-on-exec step.
        let _ = rustix::fs::flock(&self._lock, rustix::fs::FlockOperation::Unlock);
    }
}

#[cfg(unix)]
fn validate_record_path(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && metadata.nlink() == 1 => Ok(()),
        Ok(_) => Err("HTTP endpoint state requires an unaliased regular file".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("cannot inspect HTTP endpoint state".into()),
    }
}

fn read(path: &Path) -> Result<Option<EndpointRecord>, String> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("cannot open HTTP endpoint state".into()),
    };
    let mut buffer = Vec::new();
    file.take(65_537)
        .read_to_end(&mut buffer)
        .map_err(|_| "cannot read HTTP endpoint state")?;
    if buffer.len() > 65_536 {
        return Err("HTTP endpoint state exceeds 64KiB".into());
    }
    let record = serde_json::from_slice(&buffer).map_err(|_| "invalid HTTP endpoint state")?;
    Ok(Some(record))
}

fn persist(path: &Path, record: &EndpointRecord) -> Result<(), String> {
    let bytes = serde_json::to_vec(record).map_err(|_| "cannot encode HTTP endpoint state")?;
    persist_bytes(path, &bytes)
}

pub(super) fn persist_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or("HTTP endpoint state requires parent directory")?;
    fs::create_dir_all(parent).map_err(|_| "cannot create HTTP endpoint state directory")?;
    let temporary = parent.join(format!(".http-endpoint-{}.tmp", uuid::Uuid::new_v4()));
    let result = persist_to(path, &temporary, bytes);
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn persist_to(path: &Path, temporary: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(temporary)
        .map_err(|_| "cannot create HTTP endpoint state")?;
    file.write_all(bytes)
        .map_err(|_| "cannot write HTTP endpoint state")?;
    file.sync_all()
        .map_err(|_| "cannot sync HTTP endpoint state")?;
    fs::rename(temporary, path).map_err(|_| "cannot replace HTTP endpoint state")?;
    if let Some(parent) = path.parent() {
        File::open(parent)
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "cannot sync HTTP endpoint state directory")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const OLD_RECORD: &str = r#"{
        "policy": {
            "device_id": "device",
            "issuer": "https://issuer.example",
            "origin": "https://personal.example",
            "allowed_origins": ["https://issuer.example"],
            "certificate_fingerprint": "sha256:old-leaf"
        },
        "endpoint_epoch": "personal-epoch",
        "enabled": true,
        "registered_epoch": "personal-epoch"
    }"#;

    #[test]
    fn hosted_endpoint_preserves_old_tcp_records_and_latches_only_on_enabled_ack() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("endpoint.json");
        fs::write(&path, OLD_RECORD).unwrap();
        let old = EndpointRecord::current(&path).unwrap().unwrap();
        assert_eq!(old.policy.certificate_fingerprint, "sha256:old-leaf");
        assert_eq!(old.policy.assignment_generation, None);
        assert!(!old.hosted_ready_once);

        let mut policy = old.policy;
        policy.origin = "https://hosted.example".into();
        policy.assignment_generation = Some(2251799813685265);
        let disabled = EndpointRecord::prepare_enabled(&path, Some(policy.clone()), false)
            .unwrap()
            .unwrap();
        assert_eq!(disabled.registered_epoch.as_deref(), Some("personal-epoch"));
        disabled.acknowledge(&path).unwrap();
        assert!(
            !EndpointRecord::current(&path)
                .unwrap()
                .unwrap()
                .hosted_ready_once
        );
        let enabled = EndpointRecord::prepare(&path, Some(policy))
            .unwrap()
            .unwrap();
        assert_eq!(
            enabled.registered_epoch.as_deref(),
            Some(disabled.endpoint_epoch.as_str())
        );
        assert!(!enabled.hosted_ready_once);
        enabled.acknowledge(&path).unwrap();
        assert!(
            EndpointRecord::prepare(&path, None)
                .unwrap()
                .unwrap()
                .hosted_ready_once
        );
    }
}
