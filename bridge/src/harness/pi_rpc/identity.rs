//! Exact session files for Build's private Pi RPC conversations.

use std::fs::{self, DirBuilder, File, OpenOptions, TryLockError};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use uuid::Uuid;

use crate::provider_recovery::RecoveryScope;

use super::Error;

const RECORD_LIMIT: u64 = 32 * 1024;
const SESSION_FILE: &str = "session.jsonl";
const IDENTITY_FILE: &str = "identity.json";

pub(super) struct Session {
    record: Identity,
    preparing: Option<Lease>,
}

// A concurrent fork can inherit the descriptor until exec. Release the lock
// at the handoff, even if that process has yet to close its copy.
pub(super) struct Lease(File);

impl Drop for Lease {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
struct Identity {
    id: String,
    file: PathBuf,
    cwd: PathBuf,
    scope: RecoveryScope,
}

impl Session {
    pub(super) fn prepare(
        state_root: &Path,
        cwd: &Path,
        owner: &str,
        scope: &RecoveryScope,
        saved_id: Option<&str>,
    ) -> Result<Self, Error> {
        if scope.agent_id != owner || !crate::harness::is_a_filename(owner) {
            return Err(Error::SessionIdentity);
        }
        let root = fs::canonicalize(state_root).map_err(|_| Error::SessionIdentity)?;
        let cwd = fs::canonicalize(cwd).map_err(|_| Error::SessionIdentity)?;
        if root.to_str().is_none() || cwd.to_str().is_none() {
            return Err(Error::SessionIdentity);
        }
        let harnesses = root.join("harness");
        let private = harnesses.join("pi-rpc");
        if private.starts_with(&cwd) || cwd.starts_with(&private) {
            return Err(Error::SessionIdentity);
        }
        let id = match saved_id {
            Some(saved) => exact_uuid(saved)?,
            None => Uuid::new_v4().to_string(),
        };
        let sessions = private.join("sessions");
        let owned = sessions.join(owner);
        let directory = owned.join(&id);
        let fresh = saved_id.is_none();
        require_directory(&harnesses, fresh, 0o022)?;
        for path in [&private, &sessions, &owned] {
            require_directory(path, fresh, 0o077)?;
        }
        if fresh {
            create_directory(&directory).map_err(|_| Error::SessionIdentity)?;
        }
        let lease = lock(&directory)?;
        let record = Identity {
            id,
            file: directory.join(SESSION_FILE),
            cwd,
            scope: scope.clone(),
        };
        let identity_file = directory.join(IDENTITY_FILE);
        if fresh {
            record.initialize(&identity_file, &lease.0)?;
        } else {
            record.check_record(&identity_file)?;
        }
        record.check_header()?;
        Ok(Self {
            record,
            preparing: Some(lease),
        })
    }

    pub(super) fn id(&self) -> &str {
        &self.record.id
    }

    pub(super) fn file(&self) -> &Path {
        &self.record.file
    }

    pub(super) fn release_preparation(&mut self) {
        drop(self.preparing.take());
    }

    pub(super) fn verify(&self, state: &Value) -> Result<(), Error> {
        verify_native(state, self.id(), self.file())?;
        self.record.check_header()
    }
}

pub(super) fn verify_native(state: &Value, id: &str, file: &Path) -> Result<(), Error> {
    let path_matches = file
        .to_str()
        .is_some_and(|exact| state["sessionFile"].as_str() == Some(exact));
    if state["sessionId"] != id || !path_matches {
        return Err(Error::SessionIdentity);
    }
    Ok(())
}

impl Identity {
    fn initialize(&self, identity_file: &Path, directory: &File) -> Result<(), Error> {
        // Pi normally writes the header lazily, after the first provider turn.
        // Seed its documented v3 header so an idle restart can reopen the same
        // file even when no model has answered yet.
        let timestamp = OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .map_err(|_| Error::SessionIdentity)?;
        let header = json!({
            "type": "session",
            "version": 3,
            "id": self.id,
            "timestamp": timestamp,
            "cwd": self.cwd,
        });
        write_new(&self.file, &header)?;
        write_new(identity_file, self)?;
        directory.sync_all().map_err(|_| Error::SessionIdentity)
    }

    fn check_record(&self, path: &Path) -> Result<(), Error> {
        let mut bytes = Vec::new();
        private_file(path)?
            .take(RECORD_LIMIT)
            .read_to_end(&mut bytes)
            .map_err(|_| Error::SessionIdentity)?;
        if bytes.len() as u64 >= RECORD_LIMIT
            || serde_json::from_slice::<Self>(&bytes).as_ref().ok() != Some(self)
        {
            return Err(Error::SessionIdentity);
        }
        Ok(())
    }

    fn check_header(&self) -> Result<(), Error> {
        let mut bytes = Vec::new();
        BufReader::new(private_file(&self.file)?.take(RECORD_LIMIT))
            .read_until(b'\n', &mut bytes)
            .map_err(|_| Error::SessionIdentity)?;
        if bytes.len() as u64 >= RECORD_LIMIT || !bytes.ends_with(b"\n") {
            return Err(Error::SessionIdentity);
        }
        let header: Value = serde_json::from_slice(&bytes).map_err(|_| Error::SessionIdentity)?;
        if header["type"] != "session"
            || header["id"] != self.id
            || header["cwd"].as_str() != self.cwd.to_str()
        {
            return Err(Error::SessionIdentity);
        }
        Ok(())
    }
}

pub(super) fn lock(directory: &Path) -> Result<Lease, Error> {
    let lease = require_directory(directory, false, 0o077)?;
    match lease.try_lock() {
        Ok(()) => Ok(Lease(lease)),
        Err(TryLockError::WouldBlock) => Err(Error::SessionBusy),
        Err(TryLockError::Error(_)) => Err(Error::SessionIdentity),
    }
}

fn exact_uuid(saved: &str) -> Result<String, Error> {
    let id = Uuid::parse_str(saved)
        .map_err(|_| Error::SessionIdentity)?
        .to_string();
    (id == saved).then_some(id).ok_or(Error::SessionIdentity)
}

fn create_directory(path: &Path) -> io::Result<()> {
    DirBuilder::new().mode(0o700).create(path)?;
    File::open(path.parent().expect("private directory has a parent"))?.sync_all()
}

fn require_directory(path: &Path, create: bool, prohibited_mode: u32) -> Result<File, Error> {
    if create {
        match create_directory(path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err(Error::SessionIdentity),
        }
    }
    let directory = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)
        .map_err(|_| Error::SessionIdentity)?;
    let metadata = directory.metadata().map_err(|_| Error::SessionIdentity)?;
    if !ours(&metadata, prohibited_mode)
        || fs::canonicalize(path).map_err(|_| Error::SessionIdentity)? != path
    {
        return Err(Error::SessionIdentity);
    }
    Ok(directory)
}

fn ours(metadata: &fs::Metadata, prohibited_mode: u32) -> bool {
    metadata.uid() == rustix::process::geteuid().as_raw() && metadata.mode() & prohibited_mode == 0
}

fn private_file(path: &Path) -> Result<File, Error> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| Error::SessionIdentity)?;
    let metadata = file.metadata().map_err(|_| Error::SessionIdentity)?;
    if !metadata.is_file() || metadata.nlink() != 1 || !ours(&metadata, 0o077) {
        return Err(Error::SessionIdentity);
    }
    Ok(file)
}

fn write_new(path: &Path, record: &impl Serialize) -> Result<(), Error> {
    let mut bytes = serde_json::to_vec(record).map_err(|_| Error::SessionIdentity)?;
    bytes.push(b'\n');
    if bytes.len() as u64 >= RECORD_LIMIT {
        return Err(Error::SessionIdentity);
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| Error::SessionIdentity)?;
    file.write_all(&bytes)
        .and_then(|()| file.sync_all())
        .map_err(|_| Error::SessionIdentity)
}

#[cfg(test)]
mod tests;
