//! One bounded install attempt: download, verify, stage, check, place.

use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::{archive, PinnedArchive, RIFT_VERSION};

const MAX_ARCHIVE: usize = 32 * 1024 * 1024;
const CONNECT_DEADLINE: Duration = Duration::from_secs(10);
const DOWNLOAD_DEADLINE: Duration = Duration::from_secs(120);
const BUSY_RETRIES: u32 = 10;
const BUSY_PAUSE: Duration = Duration::from_millis(20);
const STAGING_PREFIX: &str = ".staging-";

/// What an attempt is doing, for the progress line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallPhase {
    Downloading,
    Verifying,
    Installing,
}

/// Why an attempt stopped. Nothing was installed unless the message says so.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum InstallError {
    #[error("Rift could not be downloaded from GitHub ({0}). Check this device's connection, then try again")]
    Download(String),
    #[error(
        "The download did not match the Rift release Build expects, so it was discarded. Try again"
    )]
    Integrity,
    #[error("The Rift archive could not be read ({0}). Nothing was installed")]
    Archive(String),
    #[error("The downloaded Rift does not work on this device: {0}. Nothing was installed")]
    Unusable(String),
    #[error("There is already a file at {0}. Build did not replace it. Remove it, then try again")]
    Occupied(String),
    #[error("Another Rift install is running on this device. Wait for it to finish")]
    Busy,
    #[error("Rift could not be saved on this device ({0})")]
    Storage(String),
}

/// Checks that a Rift executable has what Build needs.
pub type CapabilityCheck = dyn Fn(&Path) -> Result<(), String> + Send + Sync;

pub struct Installer {
    bin_dir: PathBuf,
    archive: PinnedArchive,
    base_url: String,
    client: reqwest::Client,
    check: Box<CapabilityCheck>,
}

impl Installer {
    /// An installer for the pinned upstream release, over HTTPS only.
    pub fn new(
        bin_dir: PathBuf,
        archive: PinnedArchive,
        check: Box<CapabilityCheck>,
    ) -> Result<Self, InstallError> {
        let client = reqwest::Client::builder()
            .https_only(true)
            .connect_timeout(CONNECT_DEADLINE)
            .timeout(DOWNLOAD_DEADLINE)
            .build()
            .map_err(|error| InstallError::Download(error.to_string()))?;
        let base_url =
            format!("https://github.com/anomalyco/rift/releases/download/v{RIFT_VERSION}");
        Ok(Self {
            bin_dir,
            archive,
            base_url,
            client,
            check,
        })
    }

    #[cfg(test)]
    pub(super) fn from_fixture(
        bin_dir: PathBuf,
        archive: PinnedArchive,
        base_url: String,
        check: Box<CapabilityCheck>,
    ) -> Self {
        Self {
            bin_dir,
            archive,
            base_url,
            client: reqwest::Client::new(),
            check,
        }
    }

    /// Whether an earlier install, or anything else, is at the destination.
    pub(super) fn is_placed(&self) -> bool {
        fs::symlink_metadata(self.bin_dir.join("rift")).is_ok()
    }

    /// Install Rift and answer where it is. Dropping the future abandons the
    /// attempt and removes what it staged.
    pub async fn run(
        &self,
        progress: impl Fn(InstallPhase) + Send,
    ) -> Result<PathBuf, InstallError> {
        let destination = self.bin_dir.join("rift");
        refuse_occupied(&destination)?;
        progress(InstallPhase::Downloading);
        let bytes = self.download().await?;
        progress(InstallPhase::Verifying);
        if !archive::matches_digest(&bytes, self.archive.sha256) {
            return Err(InstallError::Integrity);
        }
        let binary = archive::sole_binary(&bytes).map_err(InstallError::Archive)?;
        progress(InstallPhase::Installing);
        tokio::task::block_in_place(|| self.place(&binary, &destination))?;
        Ok(destination)
    }

    async fn download(&self) -> Result<Vec<u8>, InstallError> {
        let failed =
            |error: reqwest::Error| InstallError::Download(error.without_url().to_string());
        let mut response = self
            .client
            .get(format!("{}/{}", self.base_url, self.archive.asset))
            .header("User-Agent", "build-bridge")
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(failed)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(failed)? {
            if chunk.len() > MAX_ARCHIVE - bytes.len() {
                return Err(InstallError::Download("the file is too large".to_string()));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    fn place(&self, binary: &[u8], destination: &Path) -> Result<(), InstallError> {
        crate::private_dir::create_all(&self.bin_dir).map_err(storage)?;
        let _lock = InstallLock::take(&self.bin_dir)?;
        remove_abandoned_staging(&self.bin_dir).map_err(storage)?;
        let staging = Staging::create(&self.bin_dir).map_err(storage)?;
        let staged = staging.0.join("rift");
        write_executable(&staged, binary).map_err(storage)?;
        self.check_once_closed(&staged)?;
        publish(&staged, destination)
    }

    /// Another thread's fork can briefly keep the file just written open, and
    /// Linux will not run a file that is open for writing. Only that is retried.
    fn check_once_closed(&self, staged: &Path) -> Result<(), InstallError> {
        let busy = std::io::Error::from_raw_os_error(libc::ETXTBSY).to_string();
        let mut retries = 0;
        loop {
            match (self.check)(staged) {
                Err(reason) if reason.contains(&busy) && retries < BUSY_RETRIES => {
                    retries += 1;
                    std::thread::sleep(BUSY_PAUSE);
                }
                checked => return checked.map_err(InstallError::Unusable),
            }
        }
    }
}

fn storage(error: std::io::Error) -> InstallError {
    InstallError::Storage(error.to_string())
}

/// A dangling link is a file somebody put there too, so links are not followed.
fn refuse_occupied(destination: &Path) -> Result<(), InstallError> {
    match fs::symlink_metadata(destination) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(storage(error)),
        Ok(_) => Err(InstallError::Occupied(destination.display().to_string())),
    }
}

/// A hard link appears whole or not at all and, unlike a rename, refuses a
/// destination that exists.
fn publish(staged: &Path, destination: &Path) -> Result<(), InstallError> {
    fs::hard_link(staged, destination).map_err(|error| match error.kind() {
        std::io::ErrorKind::AlreadyExists => {
            InstallError::Occupied(destination.display().to_string())
        }
        _ => storage(error),
    })
}

fn write_executable(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Held for the whole placement, across bridges sharing this home.
struct InstallLock(fs::File);

impl InstallLock {
    fn take(bin_dir: &Path) -> Result<Self, InstallError> {
        let file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(bin_dir.join(".install.lock"))
            .map_err(storage)?;
        rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive)
            .map_err(|_| InstallError::Busy)?;
        Ok(Self(file))
    }
}

impl Drop for InstallLock {
    fn drop(&mut self) {
        // A forked child can retain the file description until it execs.
        // Explicitly release the flock when this attempt finishes placement.
        while rustix::fs::flock(&self.0, rustix::fs::FlockOperation::Unlock)
            == Err(rustix::io::Errno::INTR)
        {}
    }
}

#[cfg(test)]
mod lock_tests {
    use super::{InstallError, InstallLock};

    #[test]
    fn releasing_the_install_lock_allows_retry_with_a_retained_descriptor() {
        let bin = tempfile::tempdir().unwrap();
        let held = InstallLock::take(bin.path()).unwrap();
        // Like a child suspended before exec, the duplicate retains the open
        // file description even after the owning attempt closes its handle.
        let retained = held.0.try_clone().unwrap();
        assert!(matches!(
            InstallLock::take(bin.path()),
            Err(InstallError::Busy)
        ));
        drop(held);
        let next = InstallLock::take(bin.path());
        drop(retained);
        next.expect("the previous install has finished");
    }
}

/// A private folder beside the destination, removed however the attempt ends.
struct Staging(PathBuf);

impl Staging {
    fn create(bin_dir: &Path) -> std::io::Result<Self> {
        let path = bin_dir.join(format!("{STAGING_PREFIX}{}", uuid::Uuid::new_v4()));
        crate::private_dir::create_all(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// What a bridge that died mid-install left. Called under the install lock,
/// so no live attempt owns any of it.
fn remove_abandoned_staging(bin_dir: &Path) -> std::io::Result<()> {
    for entry in fs::read_dir(bin_dir)? {
        let entry = entry?;
        let staged = entry
            .file_name()
            .to_string_lossy()
            .starts_with(STAGING_PREFIX);
        if staged && entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}
