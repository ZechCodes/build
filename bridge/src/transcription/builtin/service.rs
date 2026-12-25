//! The device's one built-in engine: what is offered, and how an install goes.

use super::download::Downloader;
use super::engine::EngineTranscriber;
use super::error::InstallError;
use super::install::{Installer, Step};
use super::release::{notices, Notice, Release};
use crate::transcription::scratch::ScratchRoot;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::task::AbortHandle;

const FOLDER: &str = "transcription-engine";
const LANGUAGE: &str = "English";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineState {
    NotInstalled,
    Downloading,
    Unpacking,
    /// Transcribing a test recording.
    Checking,
    Installed,
}

/// What installing would put on this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineOffer {
    /// What an install must name, so nobody confirms one and gets another.
    pub release: String,
    /// The only language it understands.
    pub language: String,
    pub download_bytes: u64,
    pub installed_bytes: u64,
    /// Roughly the most memory a transcription uses on this machine.
    pub memory_bytes: u64,
    pub notices: Vec<Notice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineFailure {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineStatus {
    pub state: EngineState,
    /// Of `offer.download_bytes`, while downloading.
    pub downloaded_bytes: u64,
    /// Absent when Build has no engine for this machine.
    pub offer: Option<EngineOffer>,
    /// Why the last install stopped.
    pub error: Option<EngineFailure>,
}

#[derive(Default)]
struct Attempt {
    step: Option<Step>,
    task: Option<AbortHandle>,
    error: Option<InstallError>,
}

pub struct EngineService {
    /// `None` when Build has no engine for this machine.
    installer: Option<Installer>,
    attempt: Mutex<Attempt>,
}

impl EngineService {
    pub(in crate::transcription) fn open(state_root: &Path, scratch: ScratchRoot) -> Arc<Self> {
        let release = Release::built_for(std::env::consts::OS, std::env::consts::ARCH);
        let installer = release
            .zip(Downloader::new().ok())
            .map(|(release, downloader)| {
                Installer::new(state_root.join(FOLDER), release, downloader, scratch)
            });
        Self::with(installer)
    }

    fn with(installer: Option<Installer>) -> Arc<Self> {
        if let Some(installer) = &installer {
            installer.tidy();
        }
        Arc::new(Self {
            installer,
            attempt: Mutex::default(),
        })
    }

    /// The transcriber, when it is installed.
    pub(in crate::transcription) fn transcriber(&self) -> Option<EngineTranscriber> {
        self.installer.as_ref()?.installed()
    }

    pub fn is_installed(&self) -> bool {
        self.transcriber().is_some()
    }

    pub fn status(&self) -> EngineStatus {
        let attempt = self.attempt.lock().unwrap();
        let downloaded_bytes = match attempt.step {
            Some(Step::Downloading { received }) => received,
            _ => 0,
        };
        EngineStatus {
            state: attempt
                .step
                .map_or_else(|| self.resting(), EngineState::from),
            downloaded_bytes,
            offer: self.installer.as_ref().map(|it| offer(it.release())),
            error: attempt.error.as_ref().map(EngineFailure::from),
        }
    }

    fn resting(&self) -> EngineState {
        if self.is_installed() {
            EngineState::Installed
        } else {
            EngineState::NotInstalled
        }
    }

    /// Start installing the release the person confirmed. A repeated request
    /// joins the install already running, or finds it finished.
    pub fn install(self: &Arc<Self>, release: &str) -> Result<EngineStatus, InstallError> {
        let installer = self.installer.as_ref().ok_or(InstallError::Unsupported)?;
        if installer.release().id != release {
            return Err(InstallError::ReleaseChanged);
        }
        let mut attempt = self.attempt.lock().unwrap();
        if attempt.step.is_none() && installer.installed().is_none() {
            // The install cannot finish before it is recorded: that takes the
            // lock held here.
            let finish = Finish {
                service: Arc::clone(self),
                error: None,
            };
            *attempt = Attempt {
                step: Some(Step::Downloading { received: 0 }),
                task: Some(tokio::spawn(run(finish)).abort_handle()),
                error: None,
            };
        }
        drop(attempt);
        Ok(self.status())
    }

    /// Stop an install, if one runs. Unpacking finishes first.
    pub fn cancel(&self) -> EngineStatus {
        if let Some(task) = &self.attempt.lock().unwrap().task {
            task.abort();
        }
        self.status()
    }

    pub fn remove(&self) -> Result<EngineStatus, InstallError> {
        let installer = self.installer.as_ref().ok_or(InstallError::Unsupported)?;
        let mut attempt = self.attempt.lock().unwrap();
        if attempt.step.is_some() {
            return Err(InstallError::Busy);
        }
        let removed = installer.remove()?;
        attempt.error = None;
        drop(attempt);
        tokio::task::spawn_blocking(move || drop(removed));
        Ok(self.status())
    }

    fn reached(&self, step: Step) {
        self.attempt.lock().unwrap().step = Some(step);
    }
}

async fn run(mut finish: Finish) {
    let service = Arc::clone(&finish.service);
    if let Some(installer) = &service.installer {
        let installed = installer.run(&|step| service.reached(step)).await;
        finish.error = installed.err();
    }
}

/// Records how an install ended when dropped, so neither a cancelled one nor
/// a panic can leave it running.
struct Finish {
    service: Arc<EngineService>,
    error: Option<InstallError>,
}

impl Drop for Finish {
    fn drop(&mut self) {
        let interrupted = std::thread::panicking().then_some(InstallError::Interrupted);
        *self.service.attempt.lock().unwrap() = Attempt {
            error: self.error.take().or(interrupted),
            ..Attempt::default()
        };
    }
}

impl From<Step> for EngineState {
    fn from(step: Step) -> Self {
        match step {
            Step::Downloading { .. } => Self::Downloading,
            Step::Unpacking => Self::Unpacking,
            Step::Checking => Self::Checking,
        }
    }
}

impl From<&InstallError> for EngineFailure {
    fn from(error: &InstallError) -> Self {
        Self {
            code: error.code().to_owned(),
            message: error.to_string(),
        }
    }
}

fn offer(release: &Release) -> EngineOffer {
    EngineOffer {
        release: release.id.to_owned(),
        language: LANGUAGE.to_owned(),
        download_bytes: release.download_bytes(),
        installed_bytes: release.installed_bytes(),
        memory_bytes: release.memory_bytes,
        notices: notices(),
    }
}

#[cfg(test)]
#[path = "service_tests.rs"]
mod tests;
