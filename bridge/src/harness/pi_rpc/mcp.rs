//! Pi owns the stdio proxy. Build owns the scoped MCP server process on the
//! other side of a private, per-launch Unix socket.

use std::io::{self, BufReader, Write};
use std::os::fd::OwnedFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream as BlockingStream;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::harness::{HarnessContext, SpawnOptions};
use crate::mcp::DoneServer;

use super::{Error, PiRpc};

pub const PROXY_COMMAND: &str = "internal-pi-rpc-mcp-proxy";
pub const SERVER_COMMAND: &str = "internal-pi-rpc-mcp-server";
const PARENT_ENV: &str = "BRIDGE_PI_RPC_MCP_PARENT";
const SOCKET_ENV: &str = "BRIDGE_MCP_SOCKET";
const TOKEN_ENV: &str = "BRIDGE_MCP_TOKEN";
const NATIVE_READY_GRACE: Duration = Duration::from_secs(3);

pub(super) struct Binding {
    owner: String,
    token: String,
    socket: String,
    surface: Option<&'static str>,
}

impl Binding {
    pub(super) fn for_spawn(
        context: &HarnessContext,
        options: &SpawnOptions,
    ) -> Result<Self, Error> {
        let socket = context.mcp_socket.to_str().ok_or(Error::Mcp)?;
        if !context.mcp_socket.is_absolute()
            || options.owner_id.is_empty()
            || options.mcp_session_token.is_empty()
        {
            return Err(Error::Mcp);
        }
        Ok(Self {
            owner: options.owner_id.clone(),
            token: options.mcp_session_token.clone(),
            socket: socket.to_owned(),
            surface: options
                .declared_mcp_surface()
                .map(|surface| surface.as_str()),
        })
    }

    fn spawn_server(&self, executable: &Path, stream: BlockingStream) -> io::Result<Child> {
        let input = OwnedFd::from(stream.try_clone()?);
        let output = OwnedFd::from(stream);
        let mut command = crate::core_dump::command(executable);
        command
            .env_clear()
            .arg(SERVER_COMMAND)
            .arg(&self.owner)
            .env(SOCKET_ENV, &self.socket)
            .env(TOKEN_ENV, &self.token)
            .env(PARENT_ENV, std::process::id().to_string())
            .stdin(Stdio::from(input))
            .stdout(Stdio::from(output))
            .stderr(Stdio::null());
        if let Some(surface) = self.surface {
            command.env(crate::mcp::MCP_SURFACE_ENV, surface);
        }
        Command::from(command).kill_on_drop(true).spawn()
    }
}

pub fn server() -> io::Result<()> {
    super::super::child_process::bind_parent(PARENT_ENV)?;
    let owner = std::env::args().nth(2).ok_or(io::ErrorKind::InvalidInput)?;
    let socket = required_env(SOCKET_ENV)?;
    let token = required_env(TOKEN_ENV)?;
    let surface = std::env::var(crate::mcp::MCP_SURFACE_ENV).ok();
    let input = BufReader::new(io::stdin().lock());
    DoneServer::launched(&owner, surface.as_deref()).run_stdio_with_daemon(
        input,
        io::stdout().lock(),
        |report| {
            let request = json!({"task_id":owner,"session_token":token,"report":report});
            if let Ok(mut daemon) = BlockingStream::connect(&socket) {
                let _ = writeln!(daemon, "{request}");
            }
        },
        Some(&socket),
        Some(&token),
    )
}

fn required_env(name: &str) -> io::Result<String> {
    std::env::var(name).map_err(|_| io::ErrorKind::InvalidInput.into())
}

pub(super) struct Link {
    worker: Option<JoinHandle<()>>,
    stop: Option<oneshot::Sender<()>>,
    connected: Arc<AtomicBool>,
}

impl Link {
    pub(super) fn start(
        listener: UnixListener,
        binding: Binding,
        supervisor: u32,
        executable: PathBuf,
    ) -> Self {
        let (stop, closing) = oneshot::channel();
        let connected = Arc::new(AtomicBool::new(false));
        let ready = connected.clone();
        let worker = tokio::spawn(async move {
            let _ = serve(listener, binding, supervisor, executable, &ready, closing).await;
            ready.store(false, Ordering::Release);
        });
        Self {
            worker: Some(worker),
            stop: Some(stop),
            connected,
        }
    }

    fn connected(&self) -> bool {
        self.connected.load(Ordering::Acquire)
    }

    fn close(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }

    pub(super) async fn shutdown(mut self) {
        self.close();
        if let Some(worker) = self.worker.take() {
            let _ = worker.await;
        }
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.close();
    }
}

async fn serve(
    listener: UnixListener,
    binding: Binding,
    supervisor: u32,
    executable: PathBuf,
    connected: &AtomicBool,
    mut closing: oneshot::Receiver<()>,
) -> io::Result<()> {
    let expected = std::fs::metadata(&executable)?;
    let accept = || accept(&listener, supervisor, &expected);
    let mut peer = tokio::select! {
        _ = &mut closing => return Ok(()),
        peer = accept() => peer?,
    };
    loop {
        let mut server = binding.spawn_server(&executable, peer)?;
        connected.store(true, Ordering::Release);
        peer = tokio::select! {
            _ = &mut closing => {
                let _ = server.kill().await;
                return Ok(());
            }
            peer = accept() => {
                let _ = server.kill().await;
                peer?
            }
            _ = server.wait() => {
                connected.store(false, Ordering::Release);
                tokio::select! {
                    _ = &mut closing => return Ok(()),
                    peer = accept() => peer?,
                }
            }
        };
    }
}

async fn accept(
    listener: &UnixListener,
    supervisor: u32,
    expected: &std::fs::Metadata,
) -> io::Result<BlockingStream> {
    loop {
        let (peer, _) = listener.accept().await?;
        if belongs_to_pi(&peer, supervisor, expected) {
            let stream = peer.into_std()?;
            stream.set_nonblocking(false)?;
            return Ok(stream);
        }
    }
}

fn belongs_to_pi(peer: &UnixStream, supervisor: u32, expected: &std::fs::Metadata) -> bool {
    let Some(proxy) = peer.peer_cred().ok().and_then(|cred| cred.pid()) else {
        return false;
    };
    let matching_executable = std::fs::metadata(format!("/proc/{proxy}/exe"))
        .is_ok_and(|found| (found.dev(), found.ino()) == (expected.dev(), expected.ino()));
    matching_executable && parent(proxy).and_then(parent) == i32::try_from(supervisor).ok()
}

fn parent(pid: i32) -> Option<i32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?
        .1
        .split_ascii_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

pub fn proxy() -> io::Result<()> {
    let socket = std::env::args_os()
        .nth(2)
        .ok_or(io::ErrorKind::InvalidInput)?;
    let mut stream = BlockingStream::connect(socket)?;
    let mut outbound = stream.try_clone()?;
    std::thread::spawn(move || {
        let _ = io::copy(&mut io::stdin().lock(), &mut outbound);
        let _ = outbound.shutdown(std::net::Shutdown::Write);
    });
    io::copy(&mut stream, &mut io::stdout().lock())?;
    Ok(())
}

pub(super) async fn verify(rpc: &mut PiRpc, ready_notice: &str) -> Result<(), Error> {
    let commands = rpc.request("get_commands", json!({})).await?;
    if !native_command(&commands) {
        return Err(Error::McpDisabled);
    }

    // Native /mcp waits for every configured server, including unrelated
    // ones. Use the scoped server and actual direct tools for the fast path.
    if tokio::time::timeout(NATIVE_READY_GRACE, wait_for_direct(rpc, ready_notice))
        .await
        .is_ok_and(|result| result.is_ok())
    {
        return Ok(());
    }
    diagnose(rpc).await
}

async fn wait_for_direct(rpc: &mut PiRpc, notice: &str) -> Result<(), Error> {
    loop {
        let event = rpc.next_event().await?;
        if notification(&event) == Some(notice) && connected(rpc) {
            return Ok(());
        }
    }
}

async fn diagnose(rpc: &mut PiRpc) -> Result<(), Error> {
    // verify checked the built-in source before sending this slash command.
    let data = rpc.request("prompt", json!({"message": "/mcp"})).await?;
    if data["disposition"] != "handled" {
        return Err(Error::Mcp);
    }
    let mut status = McpStatus::default();
    while let Some(event) = rpc.try_event() {
        status.observe(event);
    }
    if status.overridden {
        return Err(Error::McpOverride);
    }
    if !status.direct || !connected(rpc) {
        return Err(Error::Mcp);
    }
    Ok(())
}

fn connected(rpc: &PiRpc) -> bool {
    rpc.link.as_ref().is_some_and(Link::connected)
}

fn native_command(data: &Value) -> bool {
    let Some(commands) = data["commands"].as_array() else {
        return false;
    };
    let mut matching = commands.iter().filter(|item| item["name"] == "mcp");
    matching.next().is_some_and(|item| {
        item["source"] == "extension"
            && item["sourceInfo"]["source"] == "builtin"
            && item["sourceInfo"]["path"] == "builtin:mcp"
    }) && matching.next().is_none()
}

fn notification(event: &Value) -> Option<&str> {
    if event["type"] != "extension_ui_request" || event["method"] != "notify" {
        return None;
    }
    event["message"].as_str()
}

#[derive(Default)]
struct McpStatus {
    direct: bool,
    overridden: bool,
}

impl McpStatus {
    fn observe(&mut self, event: Value) {
        let Some(message) = notification(&event) else {
            return;
        };
        for line in message.lines() {
            self.overridden |= line.starts_with("overridden: \"build\" registered by ");
            self.direct |= direct(line);
        }
    }
}

fn direct(line: &str) -> bool {
    let count = line
        .strip_prefix("build: connected, ")
        .and_then(|line| line.strip_suffix(" tools (direct)"))
        .and_then(|count| count.parse::<u32>().ok());
    count.is_some_and(|count| count > 0)
}
