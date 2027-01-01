//! Private Linux transport for Pi's native RPC and MCP.

mod catalog;
mod dialogs;
mod events;
mod identity;
mod mcp;
pub(super) mod picker;
mod session;
mod supervisor;
#[cfg(feature = "testing")]
#[doc(hidden)]
pub mod testing;
mod wire;
mod worker;

use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::Duration;

use futures_util::{stream, StreamExt};
use serde_json::{json, Value};
use tokio::io::AsyncReadExt;
use tokio::net::UnixListener;
use tokio::process::{Child, Command};

use crate::provider_recovery::RecoveryScope;

use super::dynamic_catalog::{Auth, DynamicModelId};
use super::installation::Program;
use super::{HarnessContext, SpawnOptions};

pub use catalog::Catalog;
#[doc(hidden)]
pub fn run_internal_command(command: &str) -> Option<std::io::Result<()>> {
    match command {
        supervisor::COMMAND => Some(supervisor::run()),
        mcp::PROXY_COMMAND => Some(mcp::proxy()),
        mcp::SERVER_COMMAND => Some(mcp::server()),
        _ => None,
    }
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const EXIT_TIMEOUT: Duration = Duration::from_secs(3);
const PROBE_OUTPUT: u64 = 64 * 1024;
const AUTH_PARALLELISM: usize = 4;
const LAUNCH_EXTENSION: &str = include_str!("launch.ts");

pub(super) fn open_session(
    request: super::SessionOpenRequest,
) -> Result<super::OpenedSession, super::HarnessError> {
    session::PiRpcSession::open(request)
}

const MODEL_SELECTION_UNAVAILABLE: &str =
    "Pi could not select this model. Sign in to the provider in Pi on this device or choose an available model, then try again.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error(
        "Install Pi or check its executable and Node.js version (22.19.0 or newer for npm Pi)."
    )]
    Unavailable,
    #[error("Pi 1.4.0 or a compatible newer 1.x release is required.")]
    Unsupported,
    #[error("Pi RPC could not start.")]
    Startup,
    #[error("Pi RPC exited.")]
    Exited,
    #[error("Pi RPC timed out.")]
    TimedOut,
    #[error("Pi RPC sent an invalid record.")]
    Protocol,
    #[error("A Pi RPC record exceeded the size limit.")]
    TooLarge,
    #[error("Pi RPC event processing fell behind.")]
    EventBacklog,
    #[error("Too many Pi RPC requests are outstanding.")]
    Busy,
    #[error("Pi RPC rejected the request.")]
    Rejected,
    #[error("Pi's native MCP command is disabled or replaced.")]
    McpDisabled,
    #[error("Pi configuration overrides the Build MCP server.")]
    McpOverride,
    #[error("Pi did not connect to the scoped Build MCP server with direct exposure.")]
    Mcp,
    #[error("Pi did not confirm the requested model or thinking level.")]
    Selection,
    #[error("{}", MODEL_SELECTION_UNAVAILABLE)]
    ModelUnavailable,
    #[error("Pi's exact private session could not be verified.")]
    SessionIdentity,
    #[error("Pi's exact private session is already running.")]
    SessionBusy,
    #[error("Pi delivery state could not be saved. Check the conversation before trying again.")]
    DeliveryJournal,
}

pub struct PiBinary {
    program: Program,
    version: semver::Version,
}

impl PiBinary {
    pub async fn probe(path: &Path) -> Result<Self, Error> {
        Self::probe_program(&Program::Native(native_executable(path)?)).await
    }

    pub(super) async fn probe_program(program: &Program) -> Result<Self, Error> {
        validate(program)?;
        let home = tempfile::tempdir().map_err(|_| Error::Startup)?;
        let mut command = Command::from(crate::core_dump::command(program.path()));
        command
            .env_clear()
            .env("HOME", home.path())
            .env("PI_OFFLINE", "1")
            .current_dir(home.path())
            .args(program.entry())
            .arg("--version")
            .kill_on_drop(true);
        let (text, status) = probe_output(command, false).await?;
        let version = std::str::from_utf8(&text)
            .ok()
            .and_then(|value| semver::Version::parse(value.trim()).ok())
            .filter(|v| supports_version(v) && program.matches_version(v))
            .filter(|_| status.success())
            .ok_or(Error::Unsupported)?;
        Ok(Self {
            program: program.clone(),
            version,
        })
    }

    pub fn version(&self) -> &semver::Version {
        &self.version
    }

    /// Open a private, ephemeral RPC carrier. Persisted sessions and resume
    /// admission are owned by the session adapter.
    pub async fn start(
        &self,
        context: &HarnessContext,
        options: &SpawnOptions,
    ) -> Result<PiRpc, Error> {
        self.start_carrier(context, options, None).await
    }

    pub(crate) async fn start_session(
        &self,
        context: &HarnessContext,
        options: &SpawnOptions,
        scope: &RecoveryScope,
        saved_id: Option<&str>,
    ) -> Result<(PiRpc, String), Error> {
        let session = identity::Session::prepare(
            &context.state_root,
            &options.cwd,
            &options.owner_id,
            scope,
            saved_id,
        )?;
        let id = session.id().to_owned();
        let rpc = self.start_carrier(context, options, Some(session)).await?;
        Ok((rpc, id))
    }

    async fn start_carrier(
        &self,
        context: &HarnessContext,
        options: &SpawnOptions,
        session: Option<identity::Session>,
    ) -> Result<PiRpc, Error> {
        let offer_private_pi_rpc = session.is_some()
            && super::pi_rpc_harness::PiRpcHarness::fixture_configured(context).is_some();
        let binding = mcp::Binding::for_spawn(context, options, offer_private_pi_rpc)?;
        let (root, listener) = launch_socket()?;
        #[cfg(target_os = "macos")]
        let peer_files = mcp::PeerFiles::pin(&listener, &context.bridge_exe, self.program.path())
            .ok_or(Error::Mcp)?;
        let extension = root.path().join("launch.ts");
        std::fs::write(&extension, LAUNCH_EXTENSION).map_err(|_| Error::Startup)?;

        let notice = format!("Build MCP ready {}", uuid::Uuid::new_v4());
        let (notices, mut signals) = mcp::StartupNotices::new(notice.clone());
        let bridge = context.bridge_exe.clone();
        let cwd = options.cwd.clone();
        let binary = self.program.clone();
        let launch_root = root.path().to_owned();
        let mut rpc = tokio::task::spawn_blocking(move || {
            spawn_placed(
                &bridge,
                &binary,
                &cwd,
                &launch_root,
                &notice,
                notices,
                session,
            )
        })
        .await
        .map_err(|_| Error::Startup)??;
        let pid = rpc.child.id().ok_or(Error::Startup)?;
        rpc.link = Some(mcp::Link::start(
            listener,
            binding,
            pid,
            context.bridge_exe.clone(),
            #[cfg(target_os = "macos")]
            peer_files,
        ));
        rpc.root = Some(root);
        let probe = tokio::time::timeout(STARTUP_TIMEOUT, rpc.probe(&mut signals))
            .await
            .unwrap_or(Err(Error::TimedOut));
        if let Err(error) = probe {
            let cleanup = rpc.shutdown().await;
            return Err(if cleanup == Err(Error::TimedOut) {
                Error::TimedOut
            } else {
                error
            });
        }
        Ok(rpc)
    }

    /// Read a private snapshot. Discovery cannot see any Build MCP authority
    /// and auth probes neither refresh credentials nor return them.
    pub async fn discover(&self, bridge: &Path, cwd: &Path) -> Result<Catalog, Error> {
        let mut command = self.rpc_command(bridge, cwd)?;
        command.arg("--no-mcp");
        let rpc = PiRpc::spawn(command, None)?;
        let observed = rpc.request("get_available_models", json!({})).await;
        let shutdown = rpc.shutdown().await;
        let models = observed?;
        shutdown?;
        let auth = stream::iter(catalog::providers(&models)?)
            .map(|provider| async move {
                let auth = self.auth(bridge, cwd, &provider).await;
                (provider, auth)
            })
            .buffer_unordered(AUTH_PARALLELISM)
            .collect::<Vec<_>>()
            .await;
        Catalog::from_native(models, auth)
    }

    async fn auth(&self, bridge: &Path, cwd: &Path, provider: &str) -> Auth {
        let Ok(mut command) = self.supervised(bridge, cwd) else {
            return Auth::Unknown;
        };
        command.args([
            "auth",
            "check",
            "--provider",
            provider,
            "--json",
            "--no-refresh",
        ]);
        match probe_output(command, true).await {
            Ok((data, status)) => catalog::auth(&data, status.success(), provider),
            Err(_) => Auth::Unknown,
        }
    }

    fn rpc_command(&self, bridge: &Path, cwd: &Path) -> Result<Command, Error> {
        let mut command = self.supervised(bridge, cwd)?;
        command.args(["--mode", "rpc", "--no-session"]);
        Ok(command)
    }

    fn supervised(&self, bridge: &Path, cwd: &Path) -> Result<Command, Error> {
        validate(&self.program)?;
        if !bridge.is_absolute() || !cwd.is_absolute() {
            return Err(Error::Startup);
        }
        let mut command = crate::core_dump::command(bridge);
        configure_supervisor(&mut command, cwd);
        command
            .arg(supervisor::COMMAND)
            .arg(self.program.path())
            .args(self.program.entry());
        Ok(Command::from(command))
    }
}

fn launch_socket() -> Result<(tempfile::TempDir, UnixListener), Error> {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::Builder::new()
        .prefix("build-pi-rpc-")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .map_err(|_| Error::Startup)?;
    let path = root.path().join("mcp");
    let listener = UnixListener::bind(&path).map_err(|_| Error::Mcp)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|_| Error::Mcp)?;
    Ok((root, listener))
}

#[tokio::test]
async fn launch_socket_is_private_and_unique_to_each_session() {
    use std::os::unix::fs::PermissionsExt;
    let (root, _listener) = launch_socket().unwrap();
    let (other, _other_listener) = launch_socket().unwrap();
    assert_ne!(root.path(), other.path());
    let mode = |path: &Path| path.metadata().unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(root.path()), 0o700);
    assert_eq!(mode(&root.path().join("mcp")), 0o600);
}

fn spawn_placed(
    bridge: &Path,
    binary: &Program,
    cwd: &Path,
    root: &Path,
    notice: &str,
    notices: mcp::StartupNotices,
    mut session: Option<identity::Session>,
) -> Result<PiRpc, Error> {
    use crate::priority::{ChildKind, ChildPlacement, Launch};

    validate(binary)?;
    let command_path = |path: &Path| path.to_str().map(str::to_owned).ok_or(Error::Startup);
    let mut arguments = vec![supervisor::COMMAND.to_owned(), command_path(binary.path())?];
    if let Some(entry) = binary.entry() {
        arguments.push(command_path(entry)?);
    }
    arguments.extend([
        "--mode".to_owned(),
        "rpc".to_owned(),
        "--extension".to_owned(),
        command_path(&root.join("launch.ts"))?,
    ]);
    if let Some(session) = &session {
        let file = session.file();
        let directory = file.parent().ok_or(Error::SessionIdentity)?;
        arguments.extend([
            "--session-dir".to_owned(),
            command_path(directory)?,
            "--session".to_owned(),
            command_path(file)?,
        ]);
    } else {
        arguments.push("--no-session".into());
    }
    let launch = Launch::gated(bridge, &arguments).map_err(|_| Error::Startup)?;
    let mut command = crate::core_dump::command(&launch.program);
    configure_supervisor(&mut command, cwd);
    command
        .args(launch.args)
        .env("BUILD_PI_RPC_PROXY", bridge)
        .env("BUILD_PI_RPC_SOCKET", root.join("mcp"))
        .env("BUILD_PI_RPC_READY", notice)
        .env(supervisor::LAUNCH_DIR_ENV, root);
    if let Some(session) = &mut session {
        let directory = session.file().parent().ok_or(Error::SessionIdentity)?;
        command.env(supervisor::SESSION_DIR_ENV, directory);
        // The supervisor reacquires the lease before starting Pi and keeps it
        // through reaping, even if the Bridge process has already exited.
        session.release_preparation();
    }
    let mut rpc = PiRpc::spawn(Command::from(command), Some(notices))?;
    let pid = rpc.child.id().ok_or(Error::Startup)?;
    let placed = ChildPlacement::current().place(launch.gate, ChildKind::Agent, pid, &mut || {
        matches!(rpc.child.try_wait(), Ok(None))
    });
    if placed.released.is_err() {
        // The gate never released, so the supervisor has no Pi child.
        let _ = rpc.child.start_kill();
        return Err(Error::Startup);
    }
    rpc.session = session;
    Ok(rpc)
}

fn configure_supervisor(command: &mut std::process::Command, cwd: &Path) {
    super::child_process::strip_bridge_authority(command);
    command
        .current_dir(cwd)
        .env("PI_SKIP_VERSION_CHECK", "1")
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove(supervisor::LAUNCH_DIR_ENV)
        .env_remove(supervisor::SESSION_DIR_ENV)
        .env_remove("BUILD_PI_RPC_PROXY")
        .env_remove("BUILD_PI_RPC_SOCKET")
        .env_remove("BUILD_PI_RPC_READY");
}

pub(super) fn native_executable(path: &Path) -> Result<PathBuf, Error> {
    if !path.is_absolute() {
        return Err(Error::Unavailable);
    }
    let path = path.canonicalize().map_err(|_| Error::Unavailable)?;
    super::child_process::check_native_binary(&path).map_err(|_| Error::Unavailable)?;
    Ok(path)
}

pub(super) fn supports_version(version: &semver::Version) -> bool {
    version.major == 1 && version.minor >= 4 && version.pre.is_empty()
}

fn validate(binary: &Program) -> Result<(), Error> {
    binary.valid().then_some(()).ok_or(Error::Unavailable)
}

pub(super) fn qualify(binary: Program) -> Result<Program, Error> {
    validate(&binary)?;
    let home = tempfile::tempdir().map_err(|_| Error::Startup)?;
    let version = super::installed::probe::pi_rpc_version(&binary, home.path());
    version
        .filter(|v| supports_version(v) && binary.matches_version(v))
        .ok_or(Error::Unsupported)?;
    Ok(binary)
}

async fn probe_output(
    mut command: Command,
    supervised: bool,
) -> Result<(Vec<u8>, ExitStatus), Error> {
    command
        .stdin(if supervised {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().map_err(|_| Error::Startup)?;
    let output = child.stdout.take().ok_or(Error::Startup)?;
    let read = tokio::time::timeout(PROBE_TIMEOUT, async {
        let mut bytes = Vec::new();
        output
            .take(PROBE_OUTPUT + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| Error::Exited)?;
        if bytes.len() as u64 > PROBE_OUTPUT {
            return Err(Error::TooLarge);
        }
        let status = child.wait().await.map_err(|_| Error::Exited)?;
        Ok((bytes, status))
    })
    .await;
    if supervised && !matches!(read, Ok(Ok(_))) {
        drop(child.stdin.take());
        let _ = finish(&mut child).await;
    }
    read.map_err(|_| Error::TimedOut)?
}

/// The carrier owns Pi's stdin lease and its supervisor. Raw native records
/// stay within the harness and may contain private provider metadata.
pub struct PiRpc {
    wire: wire::Wire,
    child: Child,
    link: Option<mcp::Link>,
    root: Option<tempfile::TempDir>,
    session: Option<identity::Session>,
}

impl PiRpc {
    fn spawn(mut command: Command, notices: Option<mcp::StartupNotices>) -> Result<Self, Error> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| Error::Startup)?;
        let stdin = child.stdin.take().ok_or(Error::Startup)?;
        let stdout = child.stdout.take().ok_or(Error::Startup)?;
        Ok(Self {
            wire: wire::Wire::new(stdin, stdout, notices),
            child,
            link: None,
            root: None,
            session: None,
        })
    }

    async fn probe(
        &self,
        signals: &mut tokio::sync::watch::Receiver<mcp::StartupSignals>,
    ) -> Result<(), Error> {
        let state = self.request("get_state", json!({})).await?;
        if state["sessionId"].as_str().is_none() {
            return Err(Error::Unsupported);
        }
        if let Some(session) = &self.session {
            session.verify(&state)?;
        }
        let models = self.request("get_available_models", json!({})).await?;
        catalog::model_rows(&models)?;
        let levels = self
            .request("get_available_thinking_levels", json!({}))
            .await?;
        if levels["levels"].as_array().is_none() {
            return Err(Error::Unsupported);
        }
        mcp::verify(self, signals).await?;
        if let Some(session) = &self.session {
            let state = self.request("get_state", json!({})).await?;
            session.verify(&state)?;
        }
        Ok(())
    }

    pub async fn request(&self, command: &str, fields: Value) -> Result<Value, Error> {
        self.wire.requests().request(command, fields).await
    }

    fn requests(&self) -> wire::Requests {
        self.wire.requests().clone()
    }

    pub async fn next_event(&mut self) -> Result<Value, Error> {
        self.wire.event().await
    }

    /// Apply an exact selection at an idle session boundary. Pi's RPC
    /// setters append session selections without updating global defaults.
    pub async fn select_model(&mut self, model: &str, thinking: Option<&str>) -> Result<(), Error> {
        self.wire.requests().select_model(model, thinking).await
    }

    fn session_identity(&self) -> Option<(&str, &Path)> {
        let session = self.session.as_ref()?;
        Some((session.id(), session.file()))
    }

    pub async fn shutdown(self) -> Result<(), Error> {
        let Self {
            wire,
            mut child,
            link,
            root,
            session,
        } = self;
        drop(wire);
        let result = finish(&mut child).await;
        if let Some(link) = link {
            link.shutdown().await;
        }
        drop(root);
        drop(session);
        result
    }
}

impl wire::Requests {
    pub(super) async fn select_model(
        &self,
        model: &str,
        thinking: Option<&str>,
    ) -> Result<(), Error> {
        let id = DynamicModelId::parse(model).ok_or(Error::Selection)?;
        self.check_idle().await?;
        if let Some(level) = thinking {
            let models = self.request("get_available_models", json!({})).await?;
            match catalog::allows_thinking(&models, &id, level)? {
                Some(true) => {}
                Some(false) => return Err(Error::Selection),
                None => return Err(Error::ModelUnavailable),
            }
        }
        let selected = self
            .request(
                "set_model",
                json!({
                    "provider": id.provider, "modelId": id.model
                }),
            )
            .await
            .map_err(|error| match error {
                // Pi uses the same refusal for a signed-out model and an
                // unknown one. The requested model cannot take this turn.
                Error::Rejected => Error::ModelUnavailable,
                error => error,
            })?;
        if selected["provider"] != id.provider || selected["id"] != id.model {
            return Err(Error::Selection);
        }
        if let Some(thinking) = thinking {
            self.select_thinking(thinking).await?;
        }
        let state = self.request("get_state", json!({})).await?;
        if state["model"]["provider"] != id.provider
            || state["model"]["id"] != id.model
            || thinking.is_some_and(|level| state["thinkingLevel"] != level)
        {
            return Err(Error::Selection);
        }
        Ok(())
    }

    pub(super) async fn check_idle(&self) -> Result<(), Error> {
        let state = self.request("get_state", json!({})).await?;
        if state["isStreaming"] != false
            || state["isCompacting"] != false
            || state["pendingMessageCount"].as_u64() != Some(0)
        {
            return Err(Error::Busy);
        }
        Ok(())
    }

    async fn select_thinking(&self, level: &str) -> Result<(), Error> {
        let data = self
            .request("get_available_thinking_levels", json!({}))
            .await?;
        if !data["levels"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row == level))
        {
            return Err(Error::Selection);
        }
        self.request("set_thinking_level", json!({"level": level}))
            .await?;
        Ok(())
    }
}

async fn finish(child: &mut Child) -> Result<(), Error> {
    let status = tokio::time::timeout(EXIT_TIMEOUT, child.wait())
        .await
        .map_err(|_| Error::TimedOut)?
        .map_err(|_| Error::Exited)?;
    if status.success() {
        Ok(())
    } else {
        Err(Error::Exited)
    }
}
