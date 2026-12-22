//! The device's one Rift install: what it may offer, and how an attempt goes.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::{InstallPhase, Installer, RIFT_VERSION};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallState {
    #[default]
    Idle,
    Downloading,
    Verifying,
    Installing,
    /// Rift is in place and Build is reading what it can do.
    Checking,
    Installed,
    /// Nothing was installed.
    Failed,
    /// Rift is in place, but its CLI could not be verified.
    CheckFailed,
    /// Rift is in place and verified, but availability was not republished.
    RefreshFailed,
}

impl InstallState {
    fn is_running(self) -> bool {
        matches!(
            self,
            Self::Downloading | Self::Verifying | Self::Installing | Self::Checking
        )
    }

    /// The attempt ended with Rift in Build's folder.
    fn means_placed(self) -> bool {
        matches!(
            self,
            Self::Installed | Self::CheckFailed | Self::RefreshFailed
        )
    }
}

impl From<InstallPhase> for InstallState {
    fn from(phase: InstallPhase) -> Self {
        match phase {
            InstallPhase::Downloading => Self::Downloading,
            InstallPhase::Verifying => Self::Verifying,
            InstallPhase::Installing => Self::Installing,
        }
    }
}

/// What a request would do now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallAction {
    Install,
    /// Rift is already in place: check it again, downloading nothing.
    Check,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RiftInstallStatus {
    /// The release this bridge installs, and the only one it can.
    pub version: String,
    /// What may be requested now, if anything.
    pub action: Option<InstallAction>,
    /// Why nothing may be, when no attempt is running.
    pub reason: Option<String>,
    pub state: InstallState,
    /// Why the last attempt failed.
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RequestError {
    #[error("{0}")]
    NotOffered(String),
    #[error("This device now installs Rift {RIFT_VERSION}. Review the install again")]
    VersionChanged,
    #[error("The install was confirmed for another device. Nothing was changed")]
    OtherDevice,
    /// A check never becomes a download, nor an install a check.
    #[error(
        "Rift on this device has changed since you asked. Nothing was changed. Review it again"
    )]
    StepChanged,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Attempt {
    state: InstallState,
    error: Option<String>,
}

/// Which half of a recheck failed. Rift stays installed either way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecheckError {
    /// The CLI did not pass its capability check.
    Check(String),
    /// The CLI passed; the settings were not refreshed.
    Refresh(String),
}

type Recheck =
    dyn Fn() -> Pin<Box<dyn Future<Output = Result<(), RecheckError>> + Send>> + Send + Sync;
type FindExisting = dyn Fn() -> Option<PathBuf> + Send + Sync;
type FindBlocker = dyn Fn() -> Option<String> + Send + Sync;

pub struct RiftInstallService {
    /// The device a confirmation must name.
    device_id: String,
    /// `Err` is why this machine cannot run the pinned release.
    installer: Result<Arc<Installer>, String>,
    find_existing: Box<FindExisting>,
    storage_blocker: Box<FindBlocker>,
    attempt: watch::Sender<Attempt>,
    recheck: OnceLock<Box<Recheck>>,
}

impl RiftInstallService {
    pub fn new(
        device_id: String,
        installer: Result<Installer, String>,
        find_existing: Box<FindExisting>,
        storage_blocker: Box<FindBlocker>,
    ) -> Self {
        Self {
            device_id,
            installer: installer.map(Arc::new),
            find_existing,
            storage_blocker,
            attempt: watch::Sender::new(Attempt::default()),
            recheck: OnceLock::new(),
        }
    }

    /// What reads the CLI's capabilities and republishes isolation
    /// availability. It completes before an attempt reads as installed, so no
    /// client sees success beside a stale "missing".
    pub fn set_recheck<F>(&self, recheck: impl Fn() -> F + Send + Sync + 'static)
    where
        F: Future<Output = Result<(), RecheckError>> + Send + 'static,
    {
        let _ = self.recheck.set(Box::new(move || Box::pin(recheck())));
    }

    pub fn status(&self) -> RiftInstallStatus {
        let attempt = self.current_attempt();
        let (action, reason) = match self.next_step(attempt.state) {
            _ if attempt.state.is_running() => (None, None),
            Ok(step) => (Some(step.action()), None),
            Err(reason) => (None, Some(reason)),
        };
        RiftInstallStatus {
            version: RIFT_VERSION.to_string(),
            action,
            reason,
            state: attempt.state,
            error: attempt.error,
        }
    }

    /// Start installing the release the person confirmed for this device. A repeated request
    /// joins the attempt already running.
    pub fn request(
        self: &Arc<Self>,
        device_id: &str,
        version: &str,
        confirmed: InstallAction,
    ) -> Result<RiftInstallStatus, RequestError> {
        if device_id != self.device_id {
            return Err(RequestError::OtherDevice);
        }
        if version != RIFT_VERSION {
            return Err(RequestError::VersionChanged);
        }
        let current = self.current_attempt().state;
        if current.is_running() {
            return Ok(self.status());
        }
        let step = self.confirmed_step(current, confirmed).inspect_err(|_| {
            // What clients hold still describes the file that has gone.
            if confirmed == InstallAction::Check && !self.is_placed() {
                self.start(Step::Check);
            }
        })?;
        self.start(step);
        Ok(self.status())
    }

    fn confirmed_step(
        &self,
        state: InstallState,
        confirmed: InstallAction,
    ) -> Result<Step, RequestError> {
        let step = self.next_step(state).map_err(RequestError::NotOffered)?;
        if step.action() == confirmed {
            Ok(step)
        } else {
            Err(RequestError::StepChanged)
        }
    }

    /// Run one step, unless an attempt is already running.
    fn start(self: &Arc<Self>, step: Step) {
        let started = self.attempt.send_if_modified(|attempt| {
            let idle = !attempt.state.is_running();
            if idle {
                *attempt = Attempt::reached(step.first_state());
            }
            idle
        });
        if started {
            let service = Arc::clone(self);
            tokio::spawn(async move { service.attempt(step).await });
        }
    }

    /// The last attempt, unless it placed a file that has since gone.
    fn current_attempt(&self) -> Attempt {
        let attempt = self.attempt.borrow().clone();
        if attempt.state.means_placed() && !self.is_placed() {
            return Attempt::default();
        }
        attempt
    }

    fn is_placed(&self) -> bool {
        self.installer
            .as_ref()
            .is_ok_and(|installer| installer.is_placed())
    }

    async fn attempt(&self, step: Step) {
        // A panic must not leave the device "installing" until a restart.
        let mut outcome = Outcome {
            service: self,
            attempt: Attempt::failed(InstallState::Failed, INTERRUPTED),
        };
        if let Step::Install(installer) = step {
            let placed = installer
                .run(|phase| self.settle(Attempt::reached(phase.into())))
                .await;
            if let Err(error) = placed {
                outcome.attempt = Attempt::failed(InstallState::Failed, error);
                return;
            }
        }
        outcome.attempt = Attempt::failed(InstallState::CheckFailed, INTERRUPTED);
        self.settle(Attempt::reached(InstallState::Checking));
        outcome.attempt = match self.recheck().await {
            Ok(()) => Attempt::reached(InstallState::Installed),
            Err(RecheckError::Check(error)) => Attempt::failed(InstallState::CheckFailed, error),
            Err(RecheckError::Refresh(error)) => {
                Attempt::failed(InstallState::RefreshFailed, error)
            }
        };
    }

    async fn recheck(&self) -> Result<(), RecheckError> {
        match self.recheck.get() {
            Some(recheck) => recheck().await,
            None => Err(RecheckError::Check(
                "this bridge is still starting. Try again".to_string(),
            )),
        }
    }

    fn settle(&self, attempt: Attempt) {
        self.attempt.send_replace(attempt);
    }

    /// A file already in Build's own folder is checked, never downloaded over.
    fn next_step(&self, state: InstallState) -> Result<Step, String> {
        if let Some(existing) = (self.find_existing)() {
            return Err(format!(
                "Rift is already installed at {}. Build does not change it, so update or remove that copy yourself",
                existing.display()
            ));
        }
        let installer = self.installer.as_ref().map_err(String::clone)?;
        match (installer.is_placed(), state) {
            (false, _) => match (self.storage_blocker)() {
                Some(reason) => Err(reason),
                None => Ok(Step::Install(Arc::clone(installer))),
            },
            (true, InstallState::Installed) => {
                Err("Build has installed Rift on this device".to_string())
            }
            (true, _) => Ok(Step::Check),
        }
    }
}

const INTERRUPTED: &str = "The attempt stopped unexpectedly. Try again";

enum Step {
    Install(Arc<Installer>),
    Check,
}

impl Step {
    fn action(&self) -> InstallAction {
        match self {
            Self::Install(_) => InstallAction::Install,
            Self::Check => InstallAction::Check,
        }
    }

    fn first_state(&self) -> InstallState {
        match self {
            Self::Install(_) => InstallState::Downloading,
            Self::Check => InstallState::Checking,
        }
    }
}

impl Attempt {
    fn reached(state: InstallState) -> Self {
        Self { state, error: None }
    }

    fn failed(state: InstallState, error: impl ToString) -> Self {
        Self {
            state,
            error: Some(error.to_string()),
        }
    }
}

/// Publishes how an attempt ended, however it ended.
struct Outcome<'a> {
    service: &'a RiftInstallService,
    attempt: Attempt,
}

impl Drop for Outcome<'_> {
    fn drop(&mut self) {
        self.service.settle(self.attempt.clone());
    }
}
