//! Real OpenCode acceptance tests. Run the ignored tests with a native
//! 2.6.7+ executable and this checkout's compiled build-bridge executable.
//! Every OpenCode instance uses temporary homes, synthetic login values,
//! and a loopback provider. Failures report states, never raw responses.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::{
    extract::State,
    http::header,
    routing::{get, post},
    Json, Router,
};
use reqwest::Method;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::{mpsc, Semaphore};

use super::super::{Error, McpBinding, OpenCode};
use crate::config::Channel;
#[cfg(target_os = "macos")]
use crate::harness::child_process::{mac_identity::process_info, macos};
use crate::harness::{dynamic_catalog::SelectionError, HarnessContext};
use crate::orchestrator::SpawnOptions;

const FIXTURE_CONTENT: &str = "fixture-file-contents-2061";
const COMPLETED: &str = "fixture-finished";
const MCP_CODE: &str = r#"return await tools.build.post_thread_message({status: "Working", body: "Synthetic handoff."})"#;
const DAEMON_REPLY: &str = "fixture-daemon-result";
const PROVIDER_TOKEN: &str = "synthetic-provider-fixture";
const SCOPED_TOKEN: &str = "synthetic-build-mcp-fixture";

struct Paths {
    _root: TempDir,
    root: PathBuf,
    project: PathBuf,
    outside: PathBuf,
    binary: PathBuf,
    bridge: PathBuf,
}

fn scratch_parent() -> PathBuf {
    #[cfg(target_os = "linux")]
    return "/tmp".into();
    #[cfg(target_os = "macos")]
    std::env::temp_dir()
}

impl Paths {
    fn new() -> Self {
        let parent = std::env::var_os("BUILD_TEST_OPENCODE_SCRATCH")
            .map_or_else(scratch_parent, PathBuf::from);
        let root = tempfile::Builder::new()
            .prefix("oc2061-")
            .tempdir_in(parent)
            .unwrap();
        Self::at(root)
    }

    fn at(root: TempDir) -> Self {
        let base = root.path().canonicalize().unwrap();
        let project = base.join("project");
        let outside = base.join("fixture.env.test");
        std::fs::create_dir(&project).unwrap();
        assert!(Command::new("git")
            .args(["init", "-q"])
            .current_dir(&project)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .status()
            .unwrap()
            .success());
        std::fs::write(&outside, FIXTURE_CONTENT).unwrap();
        Self {
            _root: root,
            root: base,
            project,
            outside,
            binary: std::env::var_os("BUILD_TEST_OPENCODE")
                .expect("native OpenCode path")
                .into(),
            bridge: std::env::var_os("BUILD_TEST_BRIDGE_BIN")
                .expect("this checkout's bridge binary")
                .into(),
        }
    }

    fn configure(&self, endpoint: &str, deny: bool, slow: bool) {
        let mut config = json!({
            "model":"fixture/fast",
            "providers":{"fixture":{
                "name":"Fixture","package":"@opencode/ai/providers/openai-compatible",
                "settings":{"baseURL":format!("{endpoint}/v1"),"apiKey":PROVIDER_TOKEN},
                "models":{"fast":{"name":"Fast fixture","capabilities":{"tools":true}}}
            }}
        });
        if deny {
            config["permissions"] =
                json!([{"action":"read","resource":self.outside,"effect":"deny"}]);
        }
        if slow {
            config["providers"]["ollama"] =
                json!({"settings":{"baseURL":format!("{endpoint}/v1")}});
        }
        self.write_config(config);
    }

    fn write_config(&self, config: Value) {
        std::fs::write(self.project.join("opencode.json"), config.to_string()).unwrap();
    }

    async fn launch(&self) -> OpenCode {
        let root = self.root.clone();
        OpenCode::start_with_environment(
            &self.binary,
            &self.project,
            &self.bridge,
            move |command| {
                clean_environment(command, &root);
            },
        )
        .await
        .expect("OpenCode private startup")
    }

    fn binding(&self) -> McpBinding {
        McpBinding::for_spawn(
            &HarnessContext {
                channel: Channel::Prod,
                bridge_exe: self.bridge.clone(),
                mcp_socket: self.root.join("mcp.sock"),
                state_root: self.root.clone(),
            },
            &SpawnOptions {
                owner_id: "run-fixture-2061".into(),
                mcp_session_token: SCOPED_TOKEN.into(),
                ..SpawnOptions::default()
            },
        )
        .unwrap()
    }
}

fn clean_environment(command: &mut Command, root: &Path) {
    command.env_clear().env("PATH", "/usr/bin:/bin");
    #[cfg(target_os = "macos")]
    command.env("TMPDIR", root);
    for (var, name) in [
        ("HOME", "home"),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_STATE_HOME", "state"),
        ("XDG_RUNTIME_DIR", "runtime"),
    ] {
        let path = root.join(name);
        std::fs::create_dir_all(&path).unwrap();
        command.env(var, path);
    }
    command
        .env("OPENCODE_DISABLE_MODELS_FETCH", "1")
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .env("OPENCODE_DISABLE_FILEWATCHER", "1")
        .env("OPENCODE_TEST_HOME", root.join("home"));
}

struct Provider {
    endpoint: String,
    seen: mpsc::UnboundedReceiver<Outcome>,
    release_slow: Arc<Semaphore>,
    _task: Task,
}

#[derive(Debug, PartialEq, Eq)]
struct Outcome {
    contains_file: bool,
    contains_mcp_result: bool,
    environment_clean: bool,
    rejected: bool,
}

#[derive(Clone)]
struct ProviderState {
    outside: PathBuf,
    outcomes: mpsc::UnboundedSender<Outcome>,
    release: Arc<Semaphore>,
}

impl Provider {
    async fn start(paths: &Paths) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (outcomes, seen) = mpsc::unbounded_channel();
        let release_slow = Arc::new(Semaphore::new(0));
        let app = Router::new()
            .route("/v1/chat/completions", post(chat))
            .route("/api/tags", get(slow_tags))
            .route("/api/show", post(slow_show))
            .with_state(ProviderState {
                outside: paths.outside.clone(),
                outcomes,
                release: Arc::clone(&release_slow),
            });
        Self {
            endpoint,
            seen,
            release_slow,
            _task: Task(tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            })),
        }
    }

    async fn outcome(&mut self) -> Outcome {
        deadline(self.seen.recv())
            .await
            .expect("fixture provider received a tool outcome")
    }
}

async fn slow_tags(State(state): State<ProviderState>) -> Json<Value> {
    let _gate = state.release.acquire().await.unwrap();
    Json(json!({"models":[{
        "name":"Slow fixture", "model":"slow:fixture", "modified_at":"2026-01-01",
        "size":10, "digest":"synthetic", "details":{
            "format":"gguf","family":"fictional","parameter_size":"1B","quantization_level":"none"
        }
    }]}))
}

async fn slow_show() -> Json<Value> {
    Json(
        json!({"capabilities":["completion","tools"],"model_info":{"fixture.context_length":4096}}),
    )
}

async fn chat(
    State(state): State<ProviderState>,
    Json(input): Json<Value>,
) -> ([(header::HeaderName, &'static str); 1], String) {
    let messages = input["messages"].as_array().unwrap();
    let tool = messages
        .iter()
        .rev()
        .take_while(|item| item["role"] != "user")
        .find(|item| item["role"] == "tool");
    let (delta, reason) = if let Some(tool) = tool {
        let result = tool["content"].to_string().to_lowercase();
        let _ = state.outcomes.send(Outcome {
            contains_file: result.contains(FIXTURE_CONTENT),
            contains_mcp_result: result.contains(DAEMON_REPLY),
            environment_clean: result.contains("fixture-env-clean"),
            rejected: ["reject", "denied", "not permitted", "not allowed"]
                .iter()
                .any(|needle| result.contains(needle)),
        });
        (json!({"content":COMPLETED}), "stop")
    } else if input["tools"]
        .as_array()
        .is_some_and(|tools| !tools.is_empty())
    {
        let prompt = messages
            .iter()
            .rev()
            .find(|item| item["role"] == "user")
            .unwrap()["content"]
            .to_string();
        let (name, arguments) = if prompt.contains("fixture call Build") {
            ("execute", json!({"code":MCP_CODE}))
        } else if prompt.contains("fixture environment") {
            (
                "shell",
                json!({"command":concat!(
                    "if [ -z \"${OPENCODE_PASSWORD+x}\" ] && ",
                    "[ -z \"${OPENCODE_SERVER_PASSWORD+x}\" ] && ",
                    "[ -z \"${OPENCODE_CONFIG_CONTENT+x}\" ] && ",
                    "[ -z \"${BRIDGE_MCP_TOKEN+x}\" ]; then printf fixture-env-clean; fi"
                )}),
            )
        } else {
            ("read", json!({"path":state.outside}))
        };
        // Checking the model's actual tool inventory detects dropped or
        // renamed Build MCP tools even if the model could emit a name anyway.
        assert!(
            input["tools"].as_array().is_some_and(|tools| tools
                .iter()
                .any(|tool| { tool["function"]["name"] == name })),
            "fixture tool was absent from the model's inventory"
        );
        (
            json!({"tool_calls":[{"index":0,"id":"call_fixture","type":"function",
            "function":{"name":name,"arguments":arguments.to_string()}}]}),
            "tool_calls",
        )
    } else {
        // The same provider may receive an unrelated title request.
        (json!({"content":"Fixture"}), "stop")
    };
    let chunk = |delta: Value, finish: Value| {
        json!({
            "id":"fixture-response","object":"chat.completion.chunk","model":"fast","created":1,
            "choices":[{"index":0,"delta":delta,"finish_reason":finish}]
        })
    };
    let stream = format!(
        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
        chunk(delta, Value::Null),
        chunk(json!({}), json!(reason)),
    );
    ([(header::CONTENT_TYPE, "text/event-stream")], stream)
}

struct Task(tokio::task::JoinHandle<()>);
impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn deadline<T>(work: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(15), work)
        .await
        .expect("fixture deadline")
}

async fn wait_until(mut condition: impl AsyncFnMut() -> bool) {
    deadline(async {
        while !condition().await {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
}

async fn prompt(server: &OpenCode, session: &str, text: &str) {
    let response = server
        .client
        .send(
            Method::POST,
            &format!("/api/session/{session}/prompt"),
            Some(&json!({"text":text})),
        )
        .await
        .expect("prompt request");
    assert!(
        response.status().is_success(),
        "prompt refused with {}",
        response.status()
    );
}

async fn pending(server: &OpenCode, session: &str) -> bool {
    let reply: Value = server
        .client
        .read(&format!("/api/session/{session}/permission"))
        .await
        .unwrap();
    reply["data"]
        .as_array()
        .is_some_and(|list| !list.is_empty())
}

async fn synthetic_daemon(paths: &Paths) -> (Task, mpsc::UnboundedReceiver<bool>) {
    let listener = UnixListener::bind(paths.root.join("mcp.sock")).unwrap();
    let (observed, actions) = mpsc::unbounded_channel();
    let task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut line = String::new();
            BufReader::new(&mut stream)
                .read_line(&mut line)
                .await
                .unwrap();
            let frame: Value = serde_json::from_str(&line).unwrap();
            let current =
                frame["task_id"] == "run-fixture-2061" && frame["session_token"] == SCOPED_TOKEN;
            if frame.get("request").is_some() {
                let _ = observed
                    .send(current && frame["request"].to_string().contains("Synthetic handoff."));
            }
            let response = if current {
                json!({"ok":true,"result":{"fixture":DAEMON_REPLY}})
            } else {
                json!({"ok":false,"error":"Fixture binding was refused."})
            };
            let _ = stream.write_all(format!("{response}\n").as_bytes()).await;
        }
    });
    (Task(task), actions)
}

#[tokio::test]
#[ignore = "requires native OpenCode and the compiled build-bridge binary"]
async fn live_slow_catalog_preserves_saved_id_across_refresh() {
    let paths = Paths::new();
    let provider = Provider::start(&paths).await;
    paths.configure(&provider.endpoint, false, true);
    let server = paths.launch().await;
    let saved_model = "ollama/slow:fixture";
    let first = server.discover_catalog().await.unwrap();
    assert!(first.validate_selection("fixture/fast", None).is_ok());
    assert_eq!(
        first.validate_selection(saved_model, None),
        Err(SelectionError::IncompleteCatalog)
    );
    assert_eq!(first.initial_offer().dropped_models, 0);
    provider.release_slow.add_permits(1);
    wait_until(async || {
        server
            .discover_catalog()
            .await
            .unwrap()
            .validate_selection(saved_model, None)
            .is_ok()
    })
    .await;
    server.shutdown().await.unwrap();
}

#[tokio::test]
#[ignore = "requires native OpenCode and the compiled build-bridge binary"]
async fn live_permission_and_scoped_mcp_round_trip() {
    let paths = Paths::new();
    let mut provider = Provider::start(&paths).await;
    paths.configure(&provider.endpoint, false, false);
    let (_daemon, mut actions) = synthetic_daemon(&paths).await;
    let mut server = paths.launch().await;
    server.attach_build_mcp(paths.binding()).await.unwrap();

    let ordinary = server.client.create_session().await.unwrap();
    prompt(&server, &ordinary, "fixture read baseline").await;
    wait_until(async || pending(&server, &ordinary).await).await;

    let owned = server.create_session().await.unwrap();
    prompt(&server, &owned, "fixture read owned").await;
    let result = provider.outcome().await;
    assert!(result.contains_file);
    assert!(!result.rejected);
    assert!(pending(&server, &ordinary).await);
    assert_eq!(server.interrupt(&ordinary).await, Err(Error::Session));

    let mcp = server.create_session().await.unwrap();
    prompt(&server, &mcp, "fixture call Build").await;
    assert_eq!(deadline(actions.recv()).await, Some(true));
    assert!(provider.outcome().await.contains_mcp_result);
    let env = server.create_session().await.unwrap();
    prompt(&server, &env, "fixture environment").await;
    assert!(provider.outcome().await.environment_clean);
    server.shutdown().await.unwrap();

    paths.configure(&provider.endpoint, true, false);
    let mut denied = paths.launch().await;
    let owned = denied.create_session().await.unwrap();
    prompt(&denied, &owned, "fixture read denied").await;
    let result = provider.outcome().await;
    assert!(result.rejected);
    assert!(!result.contains_file);
    wait_until(async || {
        let messages: Value = denied
            .client
            .read(&format!("/api/session/{owned}/message"))
            .await
            .unwrap();
        let serialized = messages.to_string();
        serialized.contains("permission.rejected")
            && serialized.contains(COMPLETED)
            && !serialized.contains(FIXTURE_CONTENT)
    })
    .await;
    denied.shutdown().await.unwrap();
}

#[tokio::test]
#[ignore = "requires native OpenCode and the compiled build-bridge binary"]
async fn live_refuses_a_disabled_configured_build_mcp() {
    let paths = Paths::new();
    paths.write_config(json!({
        "mcp":{"servers":{"build":{"type":"local","command":["/usr/bin/false"],"disabled":true}}}
    }));
    let mut server = paths.launch().await;
    assert_eq!(
        server.attach_build_mcp(paths.binding()).await,
        Err(Error::McpOverride)
    );
    server.shutdown().await.unwrap();
}

#[tokio::test]
#[ignore = "helper invoked by live_abrupt_owner_death_closes_server_and_mcp"]
async fn abrupt_owner_fixture() {
    let Some(report) = std::env::var_os("BUILD_TEST_OPENCODE_CRASH_REPORT").map(PathBuf::from)
    else {
        return;
    };
    let paths = Paths::new();
    let provider = Provider::start(&paths).await;
    paths.configure(&provider.endpoint, false, false);
    let (_daemon, _) = synthetic_daemon(&paths).await;
    let mut server = paths.launch().await;
    server.attach_build_mcp(paths.binding()).await.unwrap();
    let info: Value = server.client.read("/api/info").await.unwrap();
    let pid = info["pid"].as_u64().unwrap();
    #[cfg(target_os = "linux")]
    let extra = detached_child(&paths, &mut server).await;
    // A detached process already reparented to launchd is outside the Mac
    // cleanup guarantee. Verify that the supervisor itself exits instead.
    #[cfg(target_os = "macos")]
    let extra = supervised_server(pid).0;
    let stamp = json!({
        "pids":[pid, server.mcp.as_ref().unwrap().pid, extra],
        "port":server.client.test_port(),
    });
    let pending = report.with_extension("pending");
    std::fs::write(&pending, stamp.to_string()).unwrap();
    std::fs::rename(pending, report).unwrap();
    std::future::pending::<()>().await;
}

#[cfg(target_os = "linux")]
async fn detached_child(paths: &Paths, server: &mut OpenCode) -> u64 {
    let session = server.create_session().await.unwrap();
    let detached = paths.project.join("detached-pid");
    let shell = server.client.send(
        Method::POST,
        &format!("/api/session/{session}/shell"),
        Some(&json!({"command":r#"setsid /bin/sleep 120 >/dev/null 2>&1 & printf '%s' "$!" > detached-pid"#})),
    ).await.unwrap();
    assert!(shell.status().is_success());
    wait_until(async || detached.is_file()).await;
    std::fs::read_to_string(detached)
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

#[tokio::test]
#[ignore = "requires native OpenCode and the compiled build-bridge binary"]
async fn live_abrupt_owner_death_closes_server_and_mcp() {
    let scratch = tempfile::tempdir_in(scratch_parent()).unwrap();
    let report = scratch.path().join("ready");
    let mut owner = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            "harness::opencode::tests::live::abrupt_owner_fixture",
        ])
        .env("BUILD_TEST_OPENCODE_CRASH_REPORT", &report)
        .env("BUILD_TEST_OPENCODE_SCRATCH", scratch.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    wait_until(async || report.is_file()).await;
    let stamp: Value = serde_json::from_slice(&std::fs::read(report).unwrap()).unwrap();
    let pids: [u64; 3] = serde_json::from_value(stamp["pids"].clone()).unwrap();
    let port = stamp["port"].as_u64().unwrap() as u16;
    assert_live(&pids, port).await;
    owner.kill().await.unwrap();
    wait_for_cleanup(&pids, port).await;
}

async fn assert_live(pids: &[u64], port: u16) {
    assert!(pids.iter().copied().all(running));
    assert!(tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .is_ok());
}

async fn wait_for_cleanup(pids: &[u64], port: u16) {
    wait_until(async || {
        !pids.iter().copied().any(running)
            && tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_err()
    })
    .await;
}

#[cfg(target_os = "macos")]
fn supervised_server(pid: u64) -> (u64, macos::Birth) {
    let server = process_info(pid.try_into().unwrap()).unwrap();
    let parent = server.bsd.pbi_ppid;
    let supervisor = process_info(parent.try_into().unwrap()).unwrap();
    assert_eq!(server.parent_id, supervisor.unique_id);
    assert_eq!(supervisor.bsd.pbi_ppid, std::process::id());
    (parent.into(), macos::Birth::from(&server))
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "requires native OpenCode and the compiled build-bridge binary"]
async fn live_abrupt_server_death_closes_listener_and_mcp() {
    let paths = Paths::new();
    let provider = Provider::start(&paths).await;
    paths.configure(&provider.endpoint, false, false);
    let (_daemon, _) = synthetic_daemon(&paths).await;
    let mut server = paths.launch().await;
    server.attach_build_mcp(paths.binding()).await.unwrap();
    let info: Value = server.client.read("/api/info").await.unwrap();
    let pid = info["pid"].as_u64().unwrap();
    let (supervisor, birth) = supervised_server(pid);
    let pids = [pid, server.mcp.as_ref().unwrap().pid.into(), supervisor];
    let port = server.client.test_port();
    assert_live(&pids, port).await;
    let agent = rustix::process::Pid::from_raw(pid.try_into().unwrap()).unwrap();
    macos::stop_if_same(agent, birth).unwrap();
    // Retain the bridge and both leases so cleanup has to follow server death.
    wait_for_cleanup(&pids, port).await;
    drop(server);
}

#[cfg(target_os = "macos")]
fn running(pid: u64) -> bool {
    process_info(pid.try_into().unwrap()).is_some()
}

#[cfg(target_os = "linux")]
fn running(pid: u64) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| {
            stat.rsplit_once(") ")
                .map(|(_, state)| !state.starts_with('Z'))
        })
        .unwrap_or(false)
}

#[tokio::test]
#[ignore = "requires native OpenCode and the compiled build-bridge binary"]
async fn live_four_servers_share_storage_with_ordinary_opencode() {
    let paths = Paths::new();
    let provider = Provider::start(&paths).await;
    paths.configure(&provider.endpoint, false, false);

    let password = uuid::Uuid::new_v4().to_string();
    let mut command = Command::new(&paths.binary);
    clean_environment(&mut command, &paths.root);
    let ordinary = command
        .args([
            "serve",
            "--stdio",
            "--hostname",
            "127.0.0.1",
            "--port",
            "0",
            "--log-level",
            "none",
        ])
        .current_dir(&paths.project)
        .env("OPENCODE_PASSWORD", &password)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let (ordinary_lease, address) = super::super::supervisor::Lease::read_startup(
        ordinary,
        Instant::now() + Duration::from_secs(10),
    )
    .unwrap();
    let ordinary =
        super::super::Client::new(address, paths.project.to_str().unwrap().into(), &password)
            .unwrap();
    let ordinary_session = ordinary.create_session().await.unwrap();

    let (first, second, third, fourth) = tokio::join!(
        paths.launch(),
        paths.launch(),
        paths.launch(),
        paths.launch()
    );
    let mut private = [first, second, third, fourth];
    let mut sessions = std::collections::HashSet::from([ordinary_session]);
    #[cfg(target_os = "linux")]
    let mut memory = Vec::new();
    for server in &mut private {
        assert!(sessions.insert(server.create_session().await.unwrap()));
        #[cfg(target_os = "linux")]
        {
            let info: Value = server.client.read("/api/info").await.unwrap();
            memory.push(idle_rss(info["pid"].as_u64().unwrap()));
        }
    }
    let listed: Value = ordinary.read("/api/session").await.unwrap();
    let seen = listed["data"].as_array().unwrap();
    for id in sessions {
        assert!(seen.iter().any(|row| row["id"] == id));
    }
    #[cfg(target_os = "linux")]
    eprintln!(
        "OpenCode server VmRSS (KiB) after creation with shared synthetic storage: {memory:?}"
    );
    for server in private {
        server.shutdown().await.unwrap();
    }
    ordinary_lease.shutdown().await.unwrap();
}

#[cfg(target_os = "linux")]
fn idle_rss(pid: u64) -> u64 {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .unwrap()
        .lines()
        .find_map(|line| {
            let rest = line.strip_prefix("VmRSS:")?;
            rest.split_ascii_whitespace().next()?.parse().ok()
        })
        .unwrap()
}

#[tokio::test]
#[ignore = "helper invoked by live_bridge_death_before_gate_release"]
async fn unreleased_owner_fixture() {
    let Some(root) = std::env::var_os("BUILD_TEST_OPENCODE_UNRELEASED").map(PathBuf::from) else {
        return;
    };
    let bridge = PathBuf::from(std::env::var_os("BUILD_TEST_BRIDGE_BIN").unwrap());
    let mut command = supervisor_command(&bridge, &root.join("fixture-server"), &root);
    command.env("FIXTURE_STARTED", root.join("started"));
    let child = command.spawn().unwrap();
    let pid = child.id();
    wait_until(async || gate_open(&root.join("gate"))).await;
    let file = root.join("pid.pending");
    std::fs::write(&file, pid.to_string()).unwrap();
    std::fs::rename(file, root.join("pid")).unwrap();
    let _child = child; // Retain the lease until the disposable owner dies.
    std::future::pending::<()>().await;
}

#[tokio::test]
#[ignore = "requires the compiled build-bridge binary"]
async fn live_bridge_death_before_gate_release() {
    let scratch = tempfile::tempdir_in(scratch_parent()).unwrap();
    let root = scratch.path();
    make_gate(root);
    let fixture = root.join("fixture-server");
    crate::isolation::test_fixture::write_executable(
        &fixture,
        "#!/bin/sh\nprintf '%s\\n' started > \"$FIXTURE_STARTED\"\n",
    );
    let mut owner = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            "harness::opencode::tests::live::unreleased_owner_fixture",
        ])
        .env("BUILD_TEST_OPENCODE_UNRELEASED", root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    wait_until(async || root.join("pid").is_file()).await;
    let supervisor: u64 = std::fs::read_to_string(root.join("pid"))
        .unwrap()
        .parse()
        .unwrap();
    assert!(running(supervisor));
    assert!(children(supervisor).is_empty());
    owner.kill().await.unwrap();
    wait_until(async || !running(supervisor)).await;
    assert!(!root.join("started").exists());
}

#[tokio::test]
#[ignore = "requires native OpenCode and the compiled build-bridge binary"]
async fn live_delayed_gate_release_starts_one_server() {
    use std::io::Write;

    let paths = Paths::new();
    make_gate(&paths.root);
    let password = uuid::Uuid::new_v4().to_string();
    let mut command = supervisor_command(&paths.bridge, &paths.binary, &paths.root);
    command
        .current_dir(&paths.project)
        .env("OPENCODE_PASSWORD", &password);
    let child = command.spawn().unwrap();
    let pid = child.id();
    wait_until(async || gate_open(&paths.root.join("gate"))).await;
    assert!(children(pid.into()).is_empty());
    std::fs::OpenOptions::new()
        .write(true)
        .open(paths.root.join("gate"))
        .unwrap()
        .write_all(b"go\n")
        .unwrap();
    let (lease, address) = super::super::supervisor::Lease::read_startup(
        child,
        Instant::now() + Duration::from_secs(10),
    )
    .unwrap();
    let client =
        super::super::Client::new(address, paths.project.to_str().unwrap().into(), &password)
            .unwrap();
    client.verify().await.unwrap();
    let info: Value = client.read("/api/info").await.unwrap();
    assert_eq!(children(pid.into()), [info["pid"].as_u64().unwrap()]);
    lease.shutdown().await.unwrap();
}

fn supervisor_command(bridge: &Path, binary: &Path, root: &Path) -> Command {
    use super::super::supervisor::{BINARY_ENV, COMMAND, GATE_ENV};

    let mut command = Command::new(bridge);
    clean_environment(&mut command, root);
    command
        .arg(COMMAND)
        .env(BINARY_ENV, binary)
        .env(GATE_ENV, root.join("gate"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command
}

fn make_gate(root: &Path) {
    assert!(Command::new("/usr/bin/mkfifo")
        .arg(root.join("gate"))
        .status()
        .unwrap()
        .success());
}

fn gate_open(path: &Path) -> bool {
    use std::os::unix::fs::OpenOptionsExt;

    // A nonblocking write-only open succeeds once the supervisor holds
    // the read end. The probe closes without writing a release line.
    std::fs::OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .is_ok()
}

#[cfg(target_os = "macos")]
fn children(pid: u64) -> Vec<u64> {
    let parent = rustix::process::Pid::from_raw(pid.try_into().unwrap()).unwrap();
    macos::children(parent)
        .into_iter()
        .map(|child| child.try_into().unwrap())
        .collect()
}

#[cfg(target_os = "linux")]
fn children(pid: u64) -> Vec<u64> {
    std::fs::read_to_string(format!("/proc/{pid}/task/{pid}/children"))
        .unwrap()
        .split_ascii_whitespace()
        .map(|child| child.parse().unwrap())
        .collect()
}

#[tokio::test]
#[ignore = "requires native OpenCode and the compiled build-bridge binary"]
async fn live_restart_rejects_foreign_ids_and_preserves_one_mcp_call() {
    use crate::harness::opencode::{
        chat::{prompt_id, Model},
        events::Events,
    };
    use crate::provider_recovery::RecoveryScope;

    let paths = Paths::new();
    let mut provider = Provider::start(&paths).await;
    paths.configure(&provider.endpoint, false, false);
    let (_daemon, mut actions) = synthetic_daemon(&paths).await;
    let scope = RecoveryScope {
        entity_id: "fixture-owner".into(),
        agent_id: "fixture-agent".into(),
        conversation_id: "fixture-build-conversation".into(),
        thread_id: "fixture-thread".into(),
    };
    let model = Model {
        provider: "fixture".into(),
        id: "fast".into(),
        variant: None,
    };
    let mut server = paths.launch().await;
    server.attach_build_mcp(paths.binding()).await.unwrap();
    let foreign = server.client.create_session().await.unwrap();
    let id = server.verify_or_create(&scope, None, &model).await.unwrap();
    let operation = "fixture-op-original";
    let message_id = prompt_id(&id, operation);
    let subscribed = Events::subscribe(&server.client).await.unwrap();
    drop(subscribed);
    assert!(!server.client.active(&id).await.unwrap());
    let _subscribed = Events::subscribe(&server.client).await.unwrap();
    let _permission = server.monitor_permissions(&id).unwrap();
    server
        .client
        .start_input(
            &id,
            &message_id,
            Some("fixture call Build"),
            Some(operation),
        )
        .await
        .unwrap();
    assert_eq!(deadline(actions.recv()).await, Some(true));
    assert!(provider.outcome().await.contains_mcp_result);
    wait_until(async || !server.client.active(&id).await.unwrap()).await;
    server.shutdown().await.unwrap();

    let mut restarted = paths.launch().await;
    restarted.attach_build_mcp(paths.binding()).await.unwrap();
    assert_eq!(
        restarted
            .verify_or_create(&scope, Some(&foreign), &model)
            .await,
        Err(Error::Session)
    );
    assert_eq!(
        restarted.monitor_permissions(&foreign).err(),
        Some(Error::Session)
    );
    assert_eq!(
        restarted
            .verify_or_create(&scope, Some(&id), &model)
            .await
            .unwrap(),
        id
    );
    let original = restarted
        .client
        .message(&id, &message_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(original["metadata"]["buildOperation"], operation);
    let variant = Model {
        variant: Some("high".into()),
        ..model
    };
    crate::harness::opencode::worker::validate_model(&restarted, &variant)
        .await
        .unwrap();
    restarted.client.set_model(&id, &variant).await.unwrap();
    assert_eq!(
        restarted.client.session(&id).await.unwrap().unwrap().model,
        Some(variant)
    );
    let messages = restarted
        .client
        .messages_through(&id, &message_id)
        .await
        .unwrap();
    assert_eq!(
        messages
            .iter()
            .filter(|message| message["id"] == message_id)
            .count(),
        1
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(750), actions.recv())
            .await
            .is_err()
    );
    prompt(&restarted, &id, "fixture read before Stop").await;
    wait_until(async || pending(&restarted, &id).await).await;
    restarted.interrupt(&id).await.unwrap();
    wait_until(async || !pending(&restarted, &id).await).await;

    let _rearmed = restarted.monitor_permissions(&id).unwrap();
    prompt(&restarted, &id, "fixture read after Stop").await;
    let followup = provider.outcome().await;
    assert!(followup.contains_file && !followup.rejected);
    restarted.shutdown().await.unwrap();
}
