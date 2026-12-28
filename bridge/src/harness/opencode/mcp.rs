//! Attach Build's stdio MCP child through OpenCode's authenticated client
//! transport. Its scoped token stays on the Build side of the connection.

use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::{protocol::WebSocketConfig, Message};
use tokio_tungstenite::{connect_async_with_config, MaybeTlsStream, WebSocketStream};

use crate::harness::HarnessContext;
use crate::harness::SpawnOptions;
use crate::mcp::{McpSurface, MCP_SURFACE_ENV};

use super::{client::Client, strip_bridge_authority, supervisor, Error};

const MAX_MCP_MESSAGE: usize = 8 * 1024 * 1024;

pub struct Binding {
    executable: PathBuf,
    socket: PathBuf,
    channel: crate::config::Channel,
    owner: String,
    token: String,
    surface: Option<&'static str>,
}

impl Binding {
    pub fn for_spawn(context: &HarnessContext, options: &SpawnOptions) -> Result<Self, Error> {
        if !context.bridge_exe.is_absolute() || options.mcp_session_token.is_empty() {
            return Err(Error::Mcp);
        }
        Ok(Self {
            executable: context.bridge_exe.clone(),
            socket: context.mcp_socket.clone(),
            channel: context.channel,
            owner: options.owner_id.clone(),
            token: options.mcp_session_token.clone(),
            surface: options
                .declared_mcp_surface()
                .map(|surface| surface.as_str()),
        })
    }

    fn spawn(self) -> Result<Child, Error> {
        let mut command = crate::core_dump::command(&self.executable);
        strip_bridge_authority(&mut command);
        command
            .args([supervisor::MCP_COMMAND, "--task", &self.owner])
            .env(supervisor::MCP_PARENT_ENV, std::process::id().to_string())
            .env("BRIDGE_CHANNEL", self.channel.as_str())
            .env("BRIDGE_MCP_SOCKET", self.socket)
            .env("BRIDGE_MCP_TOKEN", self.token)
            .env_remove(super::PASSWORD_ENV)
            .env_remove("OPENCODE_SERVER_PASSWORD")
            .env_remove("OPENCODE_CONFIG_CONTENT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(surface) = self.surface {
            command.env(MCP_SURFACE_ENV, surface);
        }
        Command::from(command)
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| Error::Mcp)
    }
}

pub(super) fn reserved_name(name: &str) -> bool {
    // Match OpenCode's tool-name normalization. For example a configured
    // server named "build.post" could register "build_post_thread_message".
    let normalized: String = name
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    normalized == "build" || normalized.starts_with("build_")
}

pub(super) struct Mcp {
    worker: JoinHandle<Result<(), Error>>,
    stop: Option<oneshot::Sender<()>>,
    #[cfg(test)]
    pub(super) pid: u32,
}

impl Mcp {
    pub(super) async fn attach(
        client: &Client,
        binding: Binding,
        owned: Arc<RwLock<HashSet<String>>>,
    ) -> Result<Self, Error> {
        let config = WebSocketConfig {
            max_frame_size: Some(MAX_MCP_MESSAGE),
            max_message_size: Some(MAX_MCP_MESSAGE),
            ..WebSocketConfig::default()
        };
        let (socket, _) = tokio::time::timeout(
            Duration::from_secs(5),
            connect_async_with_config(client.mcp_upgrade()?, Some(config), false),
        )
        .await
        .map_err(|_| Error::TimedOut)?
        .map_err(|_| Error::Mcp)?;
        let surface = McpSurface::launched(&binding.owner, binding.surface);
        let identity = format!("build-{}[{}]", surface.as_str(), binding.owner);
        let child = binding.spawn()?;
        #[cfg(test)]
        let pid = child.id().ok_or(Error::Mcp)?;
        let (stop, closing) = oneshot::channel();
        let (listed, ready) = oneshot::channel();
        let mut channel = Self {
            worker: tokio::spawn(relay(
                socket,
                child,
                owned,
                closing,
                Handshake {
                    identity,
                    listed: Some(listed),
                    initialized: false,
                },
            )),
            stop: Some(stop),
            #[cfg(test)]
            pid,
        };
        tokio::select! {
            ready = tokio::time::timeout(Duration::from_secs(10), ready) => {
                ready.map_err(|_| Error::TimedOut)?.map_err(|_| Error::Mcp)?;
            }
            _ = &mut channel.worker => return Err(Error::Mcp),
        }
        Ok(channel)
    }

    pub(super) fn is_running(&self) -> bool {
        !self.worker.is_finished()
    }

    pub(super) async fn shutdown(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let _ = (&mut self.worker).await;
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn relay(
    mut socket: Socket,
    mut child: Child,
    owned: Arc<RwLock<HashSet<String>>>,
    closing: oneshot::Receiver<()>,
    mut handshake: Handshake,
) -> Result<(), Error> {
    let mut stdio = StdioServer {
        input: child.stdin.take().ok_or(Error::Mcp)?,
        output: BufReader::new(child.stdout.take().ok_or(Error::Mcp)?),
    };
    let result = tokio::select! {
        result = relay_requests(&mut socket, &mut stdio, &owned, &mut handshake) => result,
        _ = closing => Ok(()),
    };
    let _ = child.kill().await;
    result
}

async fn relay_requests(
    socket: &mut Socket,
    stdio: &mut StdioServer,
    owned: &RwLock<HashSet<String>>,
    handshake: &mut Handshake,
) -> Result<(), Error> {
    while let Some(frame) = socket.next().await {
        let frame = frame.map_err(|_| Error::Mcp)?;
        match frame {
            Message::Text(text) => {
                let request: Value = serde_json::from_str(&text).map_err(|_| Error::Mcp)?;
                if let Some(reply) = stdio.exchange(&request, owned).await? {
                    let registered = handshake.validate(&request, &reply)?;
                    socket
                        .send(Message::Text(reply))
                        .await
                        .map_err(|_| Error::Mcp)?;
                    if registered {
                        handshake.mark_listed();
                    }
                }
            }
            Message::Close(_) => return Err(Error::Mcp),
            Message::Ping(_) | Message::Pong(_) => socket.flush().await.map_err(|_| Error::Mcp)?,
            _ => return Err(Error::Mcp),
        }
    }
    Err(Error::Mcp)
}

struct Handshake {
    identity: String,
    listed: Option<oneshot::Sender<()>>,
    initialized: bool,
}

impl Handshake {
    fn validate(&mut self, request: &Value, reply: &str) -> Result<bool, Error> {
        if self.listed.is_none() {
            return Ok(false);
        }
        let response: Value = serde_json::from_str(reply).map_err(|_| Error::Mcp)?;
        if request["id"] != response["id"] {
            return Err(Error::Mcp);
        }
        match request["method"].as_str() {
            Some("initialize") => {
                self.initialized = response["result"]["serverInfo"]["name"] == self.identity;
                if !self.initialized {
                    return Err(Error::Mcp);
                }
                Ok(false)
            }
            Some("tools/list") if self.initialized => {
                let found = response["result"]["tools"].as_array().is_some_and(|tools| {
                    tools
                        .iter()
                        .any(|tool| tool["name"] == "post_thread_message")
                });
                found.then_some(true).ok_or(Error::Mcp)
            }
            _ => Ok(false),
        }
    }

    fn mark_listed(&mut self) {
        if let Some(listed) = self.listed.take() {
            let _ = listed.send(());
        }
    }
}

struct StdioServer {
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl StdioServer {
    async fn exchange(
        &mut self,
        request: &Value,
        owned: &RwLock<HashSet<String>>,
    ) -> Result<Option<String>, Error> {
        if request["method"] == "tools/call" && !owned_call(request, owned) {
            return Ok(Some(json!({
                "jsonrpc": "2.0", "id": request["id"],
                "error": {"code": -32602, "message": "Build MCP is unavailable to this OpenCode session."}
            }).to_string()));
        }

        // Re-encode so embedded line breaks never delimit MCP messages.
        self.input
            .write_all(request.to_string().as_bytes())
            .await
            .map_err(|_| Error::Mcp)?;
        self.input.write_all(b"\n").await.map_err(|_| Error::Mcp)?;
        if request.get("id").is_none() {
            return Ok(None);
        }
        let mut reply = String::new();
        let count = (&mut self.output)
            .take((MAX_MCP_MESSAGE + 1) as u64)
            .read_line(&mut reply)
            .await
            .map_err(|_| Error::Mcp)?;
        if count == 0 || count > MAX_MCP_MESSAGE || !reply.ends_with('\n') {
            return Err(Error::Mcp);
        }
        Ok(Some(reply))
    }
}

fn owned_call(request: &Value, owned: &RwLock<HashSet<String>>) -> bool {
    request["params"]["_meta"]["ai.opencode/sessionID"]
        .as_str()
        .is_some_and(|session| owned.read().unwrap().contains(session))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn forwards_only_the_owned_call_to_the_same_mcp_child() {
        let root = tempfile::tempdir().unwrap();
        let trace = root.path().join("request-methods");
        // This fixture records only the method name and answers one line per
        // request. The trace proves what crossed the guard, including init.
        let mut child = Command::from(crate::core_dump::command("/bin/sh"))
            .args([
                "-c",
                r#"
                while IFS= read -r line; do
                    case "$line" in
                        *'"method":"initialize"'*) method=initialize ;;
                        *'"method":"tools/list"'*) method=tools/list ;;
                        *'"method":"tools/call"'*) method=tools/call ;;
                        *) exit 1 ;;
                    esac
                    printf '%s\n' "$method" >> "$1"
                    printf '%s\n' '{"jsonrpc":"2.0","id":1,"result":{"from_child":true}}'
                done
            "#,
                "fixture",
                trace.to_str().unwrap(),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut server = StdioServer {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
        };
        let owned = RwLock::new(HashSet::from(["ses_fixture".into()]));
        for method in ["initialize", "tools/list"] {
            let message = json!({"id":1,"method":method});
            let reply = server.exchange(&message, &owned).await.unwrap().unwrap();
            assert!(reply.contains("from_child"));
        }
        for params in [
            json!({"name":"post_thread_message"}),
            json!({"name":"post_thread_message","_meta":{"ai.opencode/sessionID":"ses_elsewhere"}}),
        ] {
            let reply = server
                .exchange(
                    &json!({"id":1,"method":"tools/call","params":params}),
                    &owned,
                )
                .await
                .unwrap()
                .unwrap();
            assert!(!reply.contains("from_child"));
            assert!(reply.contains("unavailable"));
        }
        let call = json!({"id":1,"method":"tools/call","params":{
            "name":"post_thread_message","_meta":{"ai.opencode/sessionID":"ses_fixture"}
        }});
        let reply = server.exchange(&call, &owned).await.unwrap().unwrap();
        assert!(reply.contains("from_child"));
        drop(server);
        assert!(child.wait().await.unwrap().success());
        assert_eq!(
            std::fs::read_to_string(trace).unwrap(),
            "initialize\ntools/list\ntools/call\n"
        );
    }

    #[test]
    fn detects_names_that_collide_after_normalization() {
        for name in ["build", "build.post", "build_", "build-post_thread_message"] {
            assert_eq!(reserved_name(name), !name.contains('-'));
        }
    }
}
