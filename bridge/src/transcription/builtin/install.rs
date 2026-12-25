//! Puts the engine in Build's own state folder, whole or not at all.

use super::archive;
use super::download::Downloader;
use super::engine::EngineTranscriber;
use super::error::InstallError;
use super::release::Release;
use crate::staged_install::{remove_abandoned_staging, InstallLock, LockError, Staging};
use crate::transcription::scratch::ScratchRoot;
use crate::transcription::{Exit, TranscribeError, Transcriber, WavAudio};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// "His nature must have been kindly.", from the public domain LJ Speech
/// dataset (LJ016-0230).
const TEST_CLIP: &[u8] = include_bytes!("test-clip.wav");
const TEST_WORDS: [&str; 2] = ["nature", "kindly"];
const TEST_LIMIT: Duration = Duration::from_secs(60);
/// What `nice` answers when it cannot run a program. For a moment after the
/// engine is written, another thread's fork can hold it open and cause that. On
/// a busy machine that moment can last over a second.
const CANNOT_RUN: Exit = Exit::Code(126);
const TEST_ATTEMPTS: u32 = 60;

/// What an install is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Step {
    Downloading { received: u64 },
    Unpacking,
    Checking,
}

type Progress<'a> = dyn Fn(Step) + Send + Sync + 'a;

pub(super) struct Installer {
    folder: PathBuf,
    release: Release,
    downloader: Downloader,
    scratch: ScratchRoot,
}

impl Installer {
    pub(super) fn new(
        folder: PathBuf,
        release: Release,
        downloader: Downloader,
        scratch: ScratchRoot,
    ) -> Self {
        Self {
            folder,
            release,
            downloader,
            scratch,
        }
    }

    pub(super) fn release(&self) -> &Release {
        &self.release
    }

    /// The installed engine, when every file of it is there.
    pub(super) fn installed(&self) -> Option<EngineTranscriber> {
        let folder = self.destination();
        let whole = self.release.installed_files().iter().all(|(name, bytes)| {
            fs::symlink_metadata(folder.join(name))
                .is_ok_and(|found| found.is_file() && found.len() == *bytes)
        });
        whole.then(|| EngineTranscriber::new(folder, self.scratch.clone()))
    }

    /// Download, check, unpack, try and place the engine. Dropping the future
    /// abandons it and removes what it staged.
    pub(super) async fn run(&self, progress: &Progress<'_>) -> Result<(), InstallError> {
        crate::private_dir::create_all(&self.folder)?;
        let _lock = self.lock()?;
        remove_abandoned_staging(&self.folder)?;
        let staging = Staging::create(&self.folder)?;
        let engine = staging.path().join("engine");
        crate::private_dir::create_all(&engine)?;
        let archive = staging.path().join("archive");

        self.download(&archive, &engine, progress).await?;
        progress(Step::Unpacking);
        tokio::task::block_in_place(|| self.unpack(&archive, &engine))?;
        progress(Step::Checking);
        self.try_out(&engine).await?;
        self.place(&engine, &staging)
    }

    async fn download(
        &self,
        archive: &Path,
        engine: &Path,
        progress: &Progress<'_>,
    ) -> Result<(), InstallError> {
        let total = AtomicU64::new(0);
        let received = |bytes| {
            let received = total.fetch_add(bytes, Ordering::Relaxed) + bytes;
            progress(Step::Downloading { received });
        };
        let release = &self.release;
        self.downloader
            .fetch(release.engine_url, &release.archive, archive, &received)
            .await?;
        for pin in &release.model {
            let path = engine.join(pin.name);
            self.downloader
                .fetch(release.model_url, pin, &path, &received)
                .await?;
        }
        Ok(())
    }

    fn unpack(&self, archive: &Path, engine: &Path) -> std::io::Result<()> {
        let members = [self.release.program, self.release.library];
        archive::unpack(archive, &members, engine)?;
        fs::remove_file(archive)
    }

    /// Transcribe a short clip with the staged files. This is the only check
    /// that the prebuilt engine runs on this machine's system.
    async fn try_out(&self, engine: &Path) -> Result<(), InstallError> {
        let unusable = |reason: String| InstallError::Unusable(reason);
        let clip = WavAudio::parse(TEST_CLIP.to_vec()).map_err(|it| unusable(it.to_string()))?;
        let engine = EngineTranscriber::new(engine.to_path_buf(), self.scratch.clone());
        let heard = tokio::time::timeout(TEST_LIMIT, transcribe_once_runnable(&engine, &clip))
            .await
            .map_err(|_| unusable("it took too long".into()))?
            .map_err(|error| unusable(reason(error)))?
            .to_lowercase();
        if TEST_WORDS.iter().all(|word| heard.contains(word)) {
            Ok(())
        } else {
            Err(unusable("it misheard a test recording".into()))
        }
    }

    /// Move the finished engine into place, and older ones out.
    fn place(&self, engine: &Path, staging: &Staging) -> Result<(), InstallError> {
        for entry in fs::read_dir(&self.folder)? {
            let entry = entry?;
            let ours = entry.file_name().to_string_lossy().starts_with('.');
            if !ours && entry.file_type()?.is_dir() {
                fs::rename(entry.path(), staging.path().join(entry.file_name()))?;
            }
        }
        fs::rename(engine, self.destination())?;
        Ok(())
    }

    /// Take the engine out of use at once. Dropping the answer deletes it.
    pub(super) fn remove(&self) -> Result<Option<Staging>, InstallError> {
        if !self.destination().exists() {
            return Ok(None);
        }
        let _lock = self.lock()?;
        let staging = Staging::create(&self.folder)?;
        fs::rename(self.destination(), staging.path().join("engine"))?;
        Ok(Some(staging))
    }

    /// Delete what a bridge that was killed mid-install left behind.
    pub(super) fn tidy(&self) {
        if self.folder.is_dir() {
            if let Ok(_lock) = self.lock() {
                let _ = remove_abandoned_staging(&self.folder);
            }
        }
    }

    fn destination(&self) -> PathBuf {
        self.folder.join(self.release.id)
    }

    fn lock(&self) -> Result<InstallLock, InstallError> {
        InstallLock::take(&self.folder).map_err(|error| match error {
            LockError::Busy => InstallError::Busy,
            LockError::Storage(error) => error.into(),
        })
    }
}

async fn transcribe_once_runnable(
    engine: &EngineTranscriber,
    clip: &WavAudio,
) -> Result<String, TranscribeError> {
    for _ in 1..TEST_ATTEMPTS {
        match engine.transcribe(clip).await {
            Err(TranscribeError::EngineFailed(CANNOT_RUN)) => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            result => return result,
        }
    }
    engine.transcribe(clip).await
}

fn reason(error: TranscribeError) -> String {
    match error {
        TranscribeError::EngineFailed(exit) => exit.to_string(),
        _ => "it did not transcribe a test recording".into(),
    }
}

#[cfg(test)]
#[path = "install_tests.rs"]
mod tests;
