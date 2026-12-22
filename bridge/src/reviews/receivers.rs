//! Durable, Build-owned local Git repositories for published review commits.

use super::model::ReviewBranchBinding;
use crate::git_process::{git_failure, run_git_unattended};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub(crate) mod admission;
mod initialization;
pub(crate) mod locks;
pub(crate) mod refs;
pub(crate) mod storage;

const OWNERSHIP_FILE: &str = ".build-review-receiver.json";

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct ReceiverOwnership {
    format: u32,
    repository_id: String,
    source_common_git_dir: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewReceiver {
    pub repository_id: String,
    pub path: PathBuf,
    pub source_common_git_dir: PathBuf,
}

pub fn canonical_common_git_dir(source_repository: &Path) -> Result<PathBuf, String> {
    let repository =
        git2::Repository::open(source_repository).map_err(|error| error.to_string())?;
    repository
        .commondir()
        .canonicalize()
        .map_err(|error| error.to_string())
}

pub fn repository_id(source_repository: &Path) -> Result<String, String> {
    Ok(identity(&canonical_common_git_dir(source_repository)?))
}

pub fn plan_receiver(
    source_repository: &Path,
    receiver_root: &Path,
) -> Result<ReviewReceiver, String> {
    if !receiver_root.is_absolute() {
        return Err("review receiver root must be an absolute path".into());
    }
    let source_common_git_dir = canonical_common_git_dir(source_repository)?;
    let repository_id = identity(&source_common_git_dir);
    let receiver_root = canonical_future_path(receiver_root)?;
    Ok(ReviewReceiver {
        path: receiver_root.join(format!("{repository_id}.git")),
        repository_id,
        source_common_git_dir,
    })
}

pub fn ensure_receiver(receiver: &ReviewReceiver) -> Result<(), String> {
    initialization::ensure_with(receiver, initialization::initialize_receiver)?;
    admission::reopen(&receiver.path)
}

pub fn validate_binding_receiver(binding: &ReviewBranchBinding) -> Result<(), String> {
    let parent = binding
        .receiving_repository
        .parent()
        .ok_or("invalid review receiver path")?;
    let receiver = plan_receiver(&binding.source_repository, parent)?;
    if receiver.repository_id != binding.repository_id
        || receiver.path != binding.receiving_repository
    {
        return Err("review receiver repository identity changed".into());
    }
    validate_receiver(&receiver)
}

/// Validate the registered receiver even after a source checkout is removed.
pub fn validate_registered_receiver(binding: &ReviewBranchBinding) -> Result<(), String> {
    validate_registered_receiver_with_recovery_wait(binding, locks::RecoveryWait::Wait)
}

pub(crate) fn validate_registered_receiver_with_recovery_wait(
    binding: &ReviewBranchBinding,
    wait: locks::RecoveryWait,
) -> Result<(), String> {
    let saved = read_ownership(&binding.receiving_repository.join(OWNERSHIP_FILE))?;
    if saved.repository_id != binding.repository_id {
        return Err("review receiver repository identity changed".into());
    }
    validate_receiver_with_recovery_wait(
        &ReviewReceiver {
            repository_id: saved.repository_id,
            path: binding.receiving_repository.clone(),
            source_common_git_dir: saved.source_common_git_dir,
        },
        wait,
    )
}

fn identity(common_git_dir: &Path) -> String {
    format!(
        "{:x}",
        Sha256::digest(common_git_dir.as_os_str().as_encoded_bytes())
    )
}

/// Historical snapshots may outlive both the source and its workspace.
pub fn validate_recorded_receiver(path: &Path) -> Result<(), String> {
    validate_recorded_receiver_with_recovery_wait(path, locks::RecoveryWait::Wait)
}

pub(crate) fn validate_recorded_receiver_with_recovery_wait(
    path: &Path,
    wait: locks::RecoveryWait,
) -> Result<(), String> {
    let saved = read_ownership(&path.join(OWNERSHIP_FILE))?;
    validate_receiver_with_recovery_wait(
        &ReviewReceiver {
            repository_id: saved.repository_id,
            path: path.into(),
            source_common_git_dir: saved.source_common_git_dir,
        },
        wait,
    )
}

fn canonical_future_path(path: &Path) -> Result<PathBuf, String> {
    match path.canonicalize() {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path.parent().ok_or_else(|| error.to_string())?;
            let name = path.file_name().ok_or("invalid review receiver root")?;
            Ok(canonical_future_path(parent)?.join(name))
        }
        Err(error) => Err(error.to_string()),
    }
}

fn validate_placement(receiver: &ReviewReceiver) -> Result<(), String> {
    if identity(&receiver.source_common_git_dir) != receiver.repository_id
        || receiver.path.file_name() != Some(OsStr::new(&format!("{}.git", receiver.repository_id)))
    {
        return Err("review receiver repository identity changed".into());
    }
    let parent = receiver
        .path
        .parent()
        .ok_or("invalid review receiver path")?;
    if canonical_future_path(parent)? != parent {
        return Err("review receiver parent path changed through a symlink".into());
    }
    if fs::symlink_metadata(&receiver.path).is_ok_and(|metadata| metadata.file_type().is_symlink())
    {
        return Err("review receiver path is a symlink".into());
    }
    Ok(())
}

fn ownership(receiver: &ReviewReceiver) -> ReceiverOwnership {
    ReceiverOwnership {
        format: 1,
        repository_id: receiver.repository_id.clone(),
        source_common_git_dir: receiver.source_common_git_dir.clone(),
    }
}

fn validate_receiver(receiver: &ReviewReceiver) -> Result<(), String> {
    validate_receiver_with_recovery_wait(receiver, locks::RecoveryWait::Wait)
}

fn validate_receiver_with_recovery_wait(
    receiver: &ReviewReceiver,
    wait: locks::RecoveryWait,
) -> Result<(), String> {
    validate_placement(receiver)?;
    validate_receiver_contents_with_recovery_wait(receiver, wait)
}

fn validate_receiver_contents(receiver: &ReviewReceiver) -> Result<(), String> {
    validate_receiver_contents_with_recovery_wait(receiver, locks::RecoveryWait::Wait)
}

fn validate_receiver_contents_with_recovery_wait(
    receiver: &ReviewReceiver,
    wait: locks::RecoveryWait,
) -> Result<(), String> {
    let saved = read_ownership(&receiver.path.join(OWNERSHIP_FILE))?;
    if saved != ownership(receiver) {
        return Err("review receiver ownership marker changed".into());
    }
    let repository = git2::Repository::open_bare(&receiver.path)
        .map_err(|error| format!("review receiver is not a bare repository: {error}"))?;
    if !repository.is_bare()
        || repository.commondir().canonicalize().ok().as_ref() != Some(&receiver.path)
    {
        return Err("review receiver is not the expected bare repository".into());
    }
    for alternate in ["objects/info/alternates", "objects/info/http-alternates"] {
        if fs::symlink_metadata(receiver.path.join(alternate)).is_ok() {
            return Err("review receiver must not use object alternates".into());
        }
    }
    locks::recover_git_locks_with_wait(&receiver.path, wait)
}

fn read_ownership(path: &Path) -> Result<ReceiverOwnership, String> {
    let metadata =
        fs::symlink_metadata(path).map_err(|_| "review receiver ownership marker is missing")?;
    if !metadata.file_type().is_file() {
        return Err("review receiver ownership marker is not a regular file".into());
    }
    serde_json::from_slice(&fs::read(path).map_err(|error| error.to_string())?)
        .map_err(|_| "review receiver ownership marker is invalid".into())
}

/// Publish complete immutable ownership metadata without replacing an existing
/// file. A crash leaves either the complete marker or an ignored temporary file.
pub(crate) fn write_owned_json(path: &Path, value: &impl Serialize) -> Result<bool, String> {
    let parent = path
        .parent()
        .ok_or("invalid review ownership marker path")?;
    let temporary = parent.join(format!(".build-review-write-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        file.write_all(&serde_json::to_vec(value).map_err(|error| error.to_string())?)
            .and_then(|()| file.sync_all())
            .map_err(|error| error.to_string())?;
        match fs::hard_link(&temporary, path) {
            Ok(()) => {
                File::open(parent)
                    .and_then(|directory| directory.sync_all())
                    .map_err(|error| error.to_string())?;
                Ok(true)
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
            Err(error) => Err(error.to_string()),
        }
    })();
    let _ = fs::remove_file(temporary);
    result
}

struct ConfigStagingFile(PathBuf);

impl Drop for ConfigStagingFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// git2 0.20 has no config transaction API. Honor Git's config.lock protocol
/// while validating the fresh config and atomically replacing its local file.
pub(crate) fn with_local_config_locked(
    path: &Path,
    mutate: impl FnOnce(&git2::Config, &mut git2::Config) -> Result<(), String>,
) -> Result<(), String> {
    with_local_config_locked_with_recovery_wait(path, locks::RecoveryWait::Wait, mutate)
}

pub(crate) fn with_local_config_locked_with_recovery_wait(
    path: &Path,
    recovery_wait: locks::RecoveryWait,
    mutate: impl FnOnce(&git2::Config, &mut git2::Config) -> Result<(), String>,
) -> Result<(), String> {
    let repository = git2::Repository::open(path).map_err(|error| error.to_string())?;
    with_repository_config_locked(&repository, recovery_wait, mutate)
}

pub(crate) fn with_repository_config_locked(
    repository: &git2::Repository,
    recovery_wait: locks::RecoveryWait,
    mutate: impl FnOnce(&git2::Config, &mut git2::Config) -> Result<(), String>,
) -> Result<(), String> {
    let parent = repository
        .commondir()
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let config_path = parent.join("config");
    let metadata = fs::symlink_metadata(&config_path).map_err(|error| error.to_string())?;
    if !metadata.file_type().is_file() {
        return Err("local review repository config is not a regular file".into());
    }
    let (guard, mut lock) =
        locks::acquire_git_lock_with_wait(&parent, Path::new("config.lock"), recovery_wait)?;
    lock.set_permissions(metadata.permissions())
        .map_err(|error| error.to_string())?;
    let temporary =
        ConfigStagingFile(parent.join(format!(".build-review-config-{}.tmp", guard.token())));
    let original = fs::read(&config_path).map_err(|error| error.to_string())?;
    let mut staged_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary.0)
        .map_err(|error| error.to_string())?;
    staged_file
        .set_permissions(metadata.permissions())
        .map_err(|error| error.to_string())?;
    staged_file
        .write_all(&original)
        .map_err(|error| error.to_string())?;
    let mut staged = git2::Config::open(&temporary.0).map_err(|error| error.to_string())?;
    let fresh = repository.config().map_err(|error| error.to_string())?;
    mutate(&fresh, &mut staged)?;
    drop(staged);
    let changed = fs::read(&temporary.0).map_err(|error| error.to_string())?;
    lock.write_all(&changed)
        .and_then(|()| lock.sync_all())
        .map_err(|error| error.to_string())?;
    guard.commit_to(&config_path)?;
    File::open(&parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| error.to_string())
}

pub(crate) fn git(repository: &Path, args: &[&str]) -> Result<String, String> {
    let arguments: Vec<&OsStr> = args.iter().map(OsStr::new).collect();
    let output = run_git_unattended(repository, &arguments, Duration::from_secs(30))
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(git_failure(&arguments, &output).to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(test)]
#[path = "receivers/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "receivers/refs_tests.rs"]
mod refs_tests;

#[cfg(test)]
#[path = "receivers/initialization_tests.rs"]
mod initialization_tests;

#[cfg(test)]
#[path = "receivers/storage_tests.rs"]
mod storage_tests;
