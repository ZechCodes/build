//! Private OpenCode v2 transport. No harness or catalog is advertised here.

mod catalog;
mod chat;
mod children;
mod client;
mod events;
mod installation;
mod mcp;
mod observations;
pub(crate) mod picker;
mod session;
#[doc(hidden)]
pub mod supervisor;
mod worker;

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use super::child_process::strip_bridge_authority;
use crate::priority::{ChildKind, ChildPlacement, Gate};
use client::Client;
use mcp::{Binding, Mcp};

pub use catalog::Catalog;
pub use mcp::Binding as McpBinding;

pub(super) fn open_session(
    request: super::SessionOpenRequest,
) -> Result<super::OpenedSession, super::HarnessError> {
    session::OpenCodeSession::open(request)
}

const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);
const PASSWORD_ENV: &str = "OPENCODE_PASSWORD";

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("An installed OpenCode executable is required.")]
    Unavailable,
    #[error("No native OpenCode executable was found. Install OpenCode or set its absolute binary path in opencode.toml.")]
    NoNativeInstallation,
    #[error("Set binary in opencode.toml to an executable native Linux OpenCode file.")]
    InvalidNativeSelection,
    #[error("Configure an absolute HOME for OpenCode.")]
    HomeRequired,
    #[error("OpenCode 2.6.7 or a compatible newer 2.x release is required.")]
    Unsupported,
    #[error("Use an OpenCode config file in place of inline environment configuration.")]
    InlineConfig,
    #[error("OpenCode did not start an authenticated private server.")]
    Startup,
    #[error("The private OpenCode request timed out.")]
    TimedOut,
    #[error("The private OpenCode request failed.")]
    Request,
    #[error("The private OpenCode response exceeded its size limit.")]
    TooLarge,
    #[error("The project or user configuration already uses Build's OpenCode MCP namespace.")]
    McpOverride,
    #[error("OpenCode did not connect to the scoped Build MCP server.")]
    Mcp,
    #[error("OpenCode requested a form that Build cannot answer. The turn was stopped.")]
    FormPending,
    #[error("The OpenCode session is not owned by this transport.")]
    Session,
    #[error("Choose an exact OpenCode provider/model ID.")]
    ModelRequired,
    #[error("OpenCode has not confirmed its default model. Check its configuration and retry.")]
    DefaultModelUnavailable,
    #[error("OpenCode could not confirm that model and variant. Check the model and retry.")]
    ModelRejected,
    #[error(
        "OpenCode has not discovered this model. Check the exact provider/model ID and retry."
    )]
    ModelUnavailable,
    #[error("The OpenCode model does not offer this variant.")]
    Variant,
    #[error("Sign in to the selected OpenCode provider on this device and retry.")]
    Auth,
    #[error("The OpenCode session is still running. Stop it or wait before changing its model.")]
    SessionBusy,
    #[error("The OpenCode event stream could not reconnect. Start the agent again to resume its session.")]
    Stream,
    #[error("OpenCode did not confirm consumption of this message. Check the conversation before retrying.")]
    InputUnconfirmed,
    #[error("OpenCode refused this input. Check the model and session, then retry.")]
    InputRejected,
}

pub struct OpenCode {
    client: Arc<Client>,
    version: String,
    // The child owns a lease to the entire server tree. Dropping the bridge
    // end works on future cancellation, normal shutdown and bridge SIGKILL.
    child: supervisor::Lease,
    owned: Arc<RwLock<HashSet<String>>>,
    mcp: Option<Mcp>,
    permissions: HashMap<String, PermissionMonitor>,
}

impl OpenCode {
    /// Start the selected installation. A native executable is
    /// required because launch wrappers may install or update tools.
    pub async fn start(binary: &Path, directory: &Path, bridge_exe: &Path) -> Result<Self, Error> {
        Self::start_with_environment(binary, directory, bridge_exe, |_| {}).await
    }

    /// Open a server for a Build agent with its exact stdio MCP binding.
    /// Setup errors retire the server lease before returning to the caller.
    pub async fn start_owned(
        binary: &Path,
        context: &super::HarnessContext,
        options: &super::SpawnOptions,
    ) -> Result<Self, Error> {
        let binding = Binding::for_spawn(context, options)?;
        let mut server = Self::start(binary, &options.cwd, &context.bridge_exe).await?;
        if let Err(error) = server.attach_build_mcp(binding).await {
            let _ = server.shutdown().await;
            return Err(error);
        }
        Ok(server)
    }

    // Fixtures use a clean synthetic environment. The production caller uses
    // its existing OpenCode home, config and provider environment.
    async fn start_with_environment(
        binary: &Path,
        directory: &Path,
        bridge_exe: &Path,
        environment: impl FnOnce(&mut std::process::Command) + Send + 'static,
    ) -> Result<Self, Error> {
        if inline_configured() {
            return Err(Error::InlineConfig);
        }
        let binary = binary.to_owned();
        let directory = directory.to_owned();
        let bridge_exe = bridge_exe.to_owned();
        let deadline = Instant::now() + STARTUP_TIMEOUT;
        let password = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let child_password = password.clone();
        // Placement can wait for a local service manager. The blocking job
        // owns its child and lease until the async caller takes them.
        let startup = tokio::task::spawn_blocking(move || {
            let binary = native_executable(&binary)?;
            let directory = directory.canonicalize().map_err(|_| Error::Unavailable)?;
            let location = directory.to_str().ok_or(Error::Unavailable)?.to_owned();
            if Instant::now() >= deadline {
                return Err(Error::TimedOut);
            }
            let gate = Gate::open().map_err(|_| Error::Startup)?;
            let mut command = crate::core_dump::command(&bridge_exe);
            environment(&mut command);
            strip_bridge_authority(&mut command);
            command
                .arg(supervisor::COMMAND)
                .env(supervisor::GATE_ENV, gate.path())
                .env(supervisor::BINARY_ENV, binary)
                .env_remove("OPENCODE_SERVER_PASSWORD")
                .env_remove("OPENCODE_CONFIG_CONTENT")
                .env_remove("OPENCODE_PTY_HANDOFF")
                .env(PASSWORD_ENV, child_password)
                .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
                .current_dir(directory)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null());
            let mut child = spawn_supervisor(&mut command, deadline)?;
            let placed =
                ChildPlacement::current().place(gate, ChildKind::Agent, child.id(), &mut || {
                    matches!(child.try_wait(), Ok(None))
                });
            if placed.released.is_err() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(Error::Startup);
            }
            let (child, address) = supervisor::Lease::read_startup(child, deadline)?;
            Ok((child, address, location))
        });
        let (child, address, location) =
            tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), startup)
                .await
                .map_err(|_| Error::TimedOut)?
                .map_err(|_| Error::Startup)??;
        let client = Client::new(address, location, &password)?;
        let version = client.verify().await?;
        Ok(Self {
            client: Arc::new(client),
            version,
            child,
            owned: Arc::default(),
            mcp: None,
            permissions: HashMap::new(),
        })
    }

    async fn attach_build_mcp(&mut self, binding: Binding) -> Result<(), Error> {
        if self.mcp.is_some() {
            return Err(Error::McpOverride);
        }
        self.client.reject_mcp_override().await?;
        let mcp = Mcp::attach(&self.client, binding, Arc::clone(&self.owned)).await?;
        self.client.reject_mcp_override().await?;
        self.mcp = Some(mcp);
        Ok(())
    }

    pub async fn discover_catalog(&self) -> Result<Catalog, Error> {
        tokio::time::timeout(DISCOVERY_TIMEOUT, self.client.discover())
            .await
            .map_err(|_| Error::TimedOut)?
    }

    pub async fn create_session(&mut self) -> Result<String, Error> {
        self.check_running()?;
        if self.mcp.is_some() {
            self.client.reject_mcp_override().await?;
        }
        let session = self.client.create_session().await?;
        self.owned.write().unwrap().insert(session.clone());
        self.monitor_permissions(&session)?;
        Ok(session)
    }

    /// Start (or resume after Stop) the automatic permission reconciliation
    /// for a Build-owned session. Tool requests pass through OpenCode's
    /// existing policies before they are eligible for a one-time reply.
    pub fn monitor_permissions(
        &mut self,
        session: &str,
    ) -> Result<watch::Receiver<Option<Error>>, Error> {
        self.check_running()?;
        self.require_owned(session)?;
        let monitor = self
            .permissions
            .entry(session.to_owned())
            .or_insert_with(|| {
                PermissionMonitor::start(Arc::clone(&self.client), session.to_owned())
            });
        Ok(monitor.failure.clone())
    }

    pub async fn interrupt(&mut self, session: &str) -> Result<(), Error> {
        self.require_owned(session)?;
        if let Some(monitor) = self.permissions.remove(session) {
            monitor.stop().await;
        }
        // A failed MCP attachment cannot prevent an otherwise live session
        // from being interrupted.
        self.client.post_owned(session, "interrupt").await
    }

    pub async fn shutdown(mut self) -> Result<(), Error> {
        for (_, monitor) in self.permissions.drain() {
            monitor.stop().await;
        }
        if let Some(mcp) = self.mcp.take() {
            mcp.shutdown().await;
        }
        self.child.shutdown().await
    }

    fn check_running(&self) -> Result<(), Error> {
        if !self.child.is_running() {
            return Err(Error::Startup);
        }
        if self.mcp.as_ref().is_some_and(|mcp| !mcp.is_running()) {
            return Err(Error::Mcp);
        }
        Ok(())
    }

    fn require_owned(&self, session: &str) -> Result<(), Error> {
        if self.owned.read().unwrap().contains(session) {
            Ok(())
        } else {
            Err(Error::Session)
        }
    }
}

struct PermissionMonitor {
    failure: watch::Receiver<Option<Error>>,
    task: JoinHandle<()>,
}

impl PermissionMonitor {
    fn start(client: Arc<Client>, session: String) -> Self {
        let (report, failure) = watch::channel(None);
        let task = tokio::spawn(async move {
            loop {
                if let Err(error) = client.reconcile_permissions(&session).await {
                    let _ = report.send(Some(error));
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        });
        Self { failure, task }
    }

    async fn stop(mut self) {
        self.task.abort();
        let _ = (&mut self.task).await;
    }
}

impl Drop for PermissionMonitor {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn spawn_supervisor(
    command: &mut std::process::Command,
    deadline: Instant,
) -> Result<std::process::Child, Error> {
    if Instant::now() >= deadline {
        return Err(Error::TimedOut);
    }
    command.spawn().map_err(|_| Error::Startup)
}

fn native_executable(binary: &Path) -> Result<String, Error> {
    super::child_process::check_native_binary(binary).map_err(|error| match error {
        super::child_process::NativeBinaryError::Unavailable => Error::Unavailable,
        super::child_process::NativeBinaryError::NotNative => Error::Unsupported,
    })?;
    binary.to_str().map(str::to_owned).ok_or(Error::Unavailable)
}

pub(super) fn inline_configured() -> bool {
    std::env::var_os("OPENCODE_CONFIG_CONTENT").is_some_and(|content| !content.is_empty())
}

pub(super) fn resolve_native(binary: &Path) -> Result<PathBuf, Error> {
    resolve_native_on_path(binary, &installation::search_path())
}

fn resolve_native_on_path(candidate: &Path, path: &OsStr) -> Result<PathBuf, Error> {
    // A hard-linked shim can keep the name of the managed executable.
    let in_shims = |path: &Path| path.parent().is_some_and(|dir| dir.ends_with("shims"));
    if !candidate.is_absolute() || in_shims(candidate) {
        return Err(Error::Unavailable);
    }
    let binary = candidate.canonicalize().map_err(|_| Error::Unavailable)?;
    // A manager shim may be a symlink to the manager's own native binary.
    if in_shims(&binary)
        || binary
            .file_name()
            .and_then(OsStr::to_str)
            .is_some_and(|name| installation::MANAGER_PROGRAMS.contains(&name))
    {
        return Err(Error::Unavailable);
    }
    native_executable(&binary)?;
    if installation::aliases_manager(candidate, &binary, path).map_err(|_| Error::Unavailable)? {
        return Err(Error::Unavailable);
    }
    Ok(binary)
}

pub(super) fn qualify_native(
    setting: &OsStr,
    home: &Path,
    state_root: &Path,
) -> Result<PathBuf, Error> {
    let binary = if setting == "auto" {
        installation::discover(home).ok_or(Error::NoNativeInstallation)?
    } else {
        resolve_native(Path::new(setting)).map_err(|_| Error::InvalidNativeSelection)?
    };
    let executable = binary.to_str().ok_or(Error::Unavailable)?;
    // OpenCode initializes a log directory even for --version. Keep this
    // inspection separate from the user's provider and configuration files.
    let home = state_root.join(format!("opencode-version-{}", uuid::Uuid::new_v4()));
    crate::private_dir::create_all(&home).map_err(|_| Error::Startup)?;
    let version = super::installed::probe::opencode_version(executable, &home);
    let _ = std::fs::remove_dir_all(home);
    let version = version.ok_or(Error::Unsupported)?;
    supports_version(&version)
        .then_some(binary)
        .ok_or(Error::Unsupported)
}

fn supports_version(version: &semver::Version) -> bool {
    version.major == 2 && *version >= semver::Version::new(2, 6, 7) && version.pre.is_empty()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Startup {
    url: String,
}

fn startup_address(line: &[u8]) -> Result<SocketAddrV4, Error> {
    let Startup { url } = serde_json::from_slice(line).map_err(|_| Error::Startup)?;
    let port = url
        .strip_prefix("http://127.0.0.1:")
        .filter(|text| text.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|text| text.parse::<u16>().ok())
        .filter(|&port| port > 0)
        .ok_or(Error::Startup)?;
    Ok(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port))
}

#[cfg(test)]
mod tests;
