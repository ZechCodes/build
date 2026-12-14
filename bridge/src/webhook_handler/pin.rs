//! The private, content-addressed store of pinned script revisions.

use super::confinement::{self, Confinement};
use super::run::{self, Invocation, DEFAULT_SEARCH_PATH};
use super::{AgentInput, HandlerFailure, HandlerLimits, WebhookRequest};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::str::FromStr;

/// Largest script that can be pinned.
pub const MAX_SCRIPT_BYTES: u64 = 256 * 1024;

const REVISION_PREFIX: &str = "sha256:";
const PINNED_MODE: u32 = 0o500;

/// The SHA-256 of a pinned script's bytes, written `sha256:<64 lowercase hex>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ScriptRevision([u8; 32]);

impl ScriptRevision {
    fn of(bytes: &[u8]) -> Self {
        Self(Sha256::digest(bytes).into())
    }

    fn hex(&self) -> String {
        self.0.iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

impl fmt::Display for ScriptRevision {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{REVISION_PREFIX}{}", self.hex())
    }
}

/// A string that is not `sha256:` and 64 lowercase hex digits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("invalid script revision")]
pub struct InvalidRevision;

impl FromStr for ScriptRevision {
    type Err = InvalidRevision;

    fn from_str(text: &str) -> Result<Self, InvalidRevision> {
        let hex = text.strip_prefix(REVISION_PREFIX).ok_or(InvalidRevision)?;
        if hex.len() != 64 || !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(InvalidRevision);
        }
        let mut digest = [0; 32];
        for (byte, pair) in digest.iter_mut().zip(hex.as_bytes().chunks(2)) {
            let pair = std::str::from_utf8(pair).map_err(|_| InvalidRevision)?;
            *byte = u8::from_str_radix(pair, 16).map_err(|_| InvalidRevision)?;
        }
        Ok(Self(digest))
    }
}

/// Why a script could not be pinned. Messages never carry the script.
#[derive(Debug, thiserror::Error)]
pub enum PinError {
    #[error("handler scripts cannot run on this platform")]
    RunnerUnsupported,
    #[error("handler script is not a regular file")]
    NotRegularFile,
    #[error("handler script is larger than {MAX_SCRIPT_BYTES} bytes")]
    TooLarge,
    #[error("handler script does not start with an interpreter line (#!)")]
    NoInterpreterLine,
    #[error("handler script cannot be read: {0}")]
    Unreadable(io::Error),
    #[error("handler store cannot be written: {0}")]
    Store(io::Error),
}

/// Pinned revisions under an owner-only root:
/// `revisions/<hex>` (mode 0500) and `runs/<uuid>` scratch directories.
pub struct ScriptStore {
    root: PathBuf,
    search_path: OsString,
    confinement: &'static dyn Confinement,
}

impl ScriptStore {
    /// Open (creating) the store at `root`.
    pub fn open(root: &Path) -> io::Result<Self> {
        Self::open_with(root, confinement::native())
    }

    /// A store on a platform that cannot confine scripts.
    #[cfg(test)]
    pub(crate) fn open_unsupported_for_tests(root: &Path) -> io::Result<Self> {
        Self::open_with(root, &confinement::Unsupported)
    }

    fn open_with(root: &Path, confinement: &'static dyn Confinement) -> io::Result<Self> {
        crate::private_dir::create_all(&root.join("revisions"))?;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))?;
        Ok(Self {
            root: root.to_owned(),
            search_path: DEFAULT_SEARCH_PATH.into(),
            confinement,
        })
    }

    /// Whether this platform can confine scripts; registration checks it
    /// before any secret is issued.
    pub fn supported(&self) -> bool {
        self.confinement.supported()
    }

    /// Scripts see `search_path` as `PATH` instead of [`DEFAULT_SEARCH_PATH`].
    pub fn with_search_path(mut self, search_path: OsString) -> Self {
        self.search_path = search_path;
        self
    }

    /// Copy the script at `path` into the store and answer its revision.
    /// Later changes to `path` never change what that revision runs.
    pub fn pin(&self, path: &Path) -> Result<ScriptRevision, PinError> {
        if !self.confinement.supported() {
            return Err(PinError::RunnerUnsupported);
        }
        let bytes = read_script(path)?;
        let revision = ScriptRevision::of(&bytes);
        self.store(&revision, &bytes).map_err(PinError::Store)?;
        Ok(revision)
    }

    /// Run `revision` once for `request`. Blocks until the script and all it
    /// started have ended; call it from a blocking thread.
    pub fn run(
        &self,
        revision: &ScriptRevision,
        request: &WebhookRequest,
        limits: &HandlerLimits,
    ) -> Result<AgentInput, HandlerFailure> {
        if !self.confinement.supported() {
            return Err(HandlerFailure::RunnerUnsupported);
        }
        let script = self.verified(revision)?;
        let stdout = run::execute(&Invocation {
            script: &script,
            runs: &self.root.join("runs"),
            search_path: &self.search_path,
            revision,
            request,
            limits,
            confinement: self.confinement,
        })?;
        AgentInput::from_stdout(request.delivery_id().clone(), *revision, stdout)
    }

    fn pinned_path(&self, revision: &ScriptRevision) -> PathBuf {
        self.root.join("revisions").join(revision.hex())
    }

    /// The pinned copy, if it is present and still holds `revision`'s bytes.
    /// A same-user process could swap it between this check and exec; the
    /// store is owner-only, so that process already runs as the bridge.
    fn verified(&self, revision: &ScriptRevision) -> Result<PathBuf, HandlerFailure> {
        let path = self.pinned_path(revision);
        match read_script(&path) {
            Ok(bytes) if ScriptRevision::of(&bytes) == *revision => Ok(path),
            _ => Err(HandlerFailure::RevisionUnavailable),
        }
    }

    /// Write `bytes` beside their final name, then rename into place, so a
    /// pinned file is never seen half written.
    fn store(&self, revision: &ScriptRevision, bytes: &[u8]) -> io::Result<()> {
        let target = self.pinned_path(revision);
        let staging = target.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
        let written = write_pinned(&staging, bytes).and_then(|()| fs::rename(&staging, &target));
        if written.is_err() {
            let _ = fs::remove_file(&staging);
        }
        written?;
        File::open(self.root.join("revisions"))?.sync_all()
    }
}

fn write_pinned(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    file.set_permissions(fs::Permissions::from_mode(PINNED_MODE))
}

/// Read a bounded regular file without following a final symlink or
/// blocking on a fifo.
fn read_script(path: &Path) -> Result<Vec<u8>, PinError> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|error| match error.raw_os_error() {
            Some(libc::ELOOP) => PinError::NotRegularFile,
            _ => PinError::Unreadable(error),
        })?;
    if !file.metadata().map_err(PinError::Unreadable)?.is_file() {
        return Err(PinError::NotRegularFile);
    }
    let mut bytes = Vec::new();
    file.take(MAX_SCRIPT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(PinError::Unreadable)?;
    if bytes.len() as u64 > MAX_SCRIPT_BYTES {
        return Err(PinError::TooLarge);
    }
    if !bytes.starts_with(b"#!") {
        return Err(PinError::NoInterpreterLine);
    }
    Ok(bytes)
}
