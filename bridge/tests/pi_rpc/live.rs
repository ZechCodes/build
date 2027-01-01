use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::Duration;

use build_bridge::config::Channel;
use build_bridge::harness::dynamic_catalog::Auth;
use build_bridge::harness::pi_rpc::{Error, PiBinary, PiRpc};
use build_bridge::harness::HarnessContext;
use build_bridge::mcp::{DoneServer, McpSurface};
use build_bridge::orchestrator::SpawnOptions;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use wiremock::{
    matchers::{method, path},
    Mock, MockServer, Request, ResponseTemplate,
};

const MODEL: &str = "org/mock:model";
const RESULT: &str = "scoped fixture reply";
const TEXT: &str = "Pi RPC\u{2028}tool reply\u{2029}complete";
const OWNER: &str = "project-fixture-worker";
const TOKEN: &str = "synthetic-pi-rpc-scope";
const BRIDGE: &str = env!("CARGO_BIN_EXE_build-bridge");

#[test]
#[ignore = "requires BUILD_TEST_PI pointing to a native Pi 1.x executable"]
fn native_pi_rpc_scopes_tools_and_reaps_the_process_tree() {
    if let Some(mode) = std::env::var_os("BUILD_TEST_PI_RPC_CASE") {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(case(mode.to_str().unwrap()));
        return;
    }
    let binary =
        std::fs::canonicalize(std::env::var_os("BUILD_TEST_PI").expect("native Pi path")).unwrap();
    let mut failed = Vec::new();
    for mode in [
        "round_trip",
        "override",
        "disabled",
        "inactive_tools",
        "early_confirmation",
    ] {
        let home = tempfile::tempdir().unwrap();
        let status = isolated(&binary, home.path(), mode).status().unwrap();
        if !status.success() {
            failed.push(mode);
        }
    }
    assert!(failed.is_empty(), "native fixture cases failed: {failed:?}");
    check_crash(&binary);
}

fn isolated(binary: &Path, home: &Path, mode: &str) -> Command {
    let mut command = Command::new(std::env::current_exe().unwrap());
    let bridge = std::env::var_os("BUILD_TEST_BRIDGE_BIN").unwrap_or_else(|| BRIDGE.into());
    command
        .env_clear()
        .env("BUILD_TEST_BRIDGE_BIN", bridge)
        .env("HOME", home)
        .env("PI_CODING_AGENT_DIR", home.join("pi"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_DATA_HOME", home.join("data"))
        .env("XDG_STATE_HOME", home.join("state"))
        .env("TMPDIR", home)
        .env("PATH", "/usr/bin:/bin")
        .env("PI_OFFLINE", "1")
        .env("PI_TELEMETRY_DISABLED", "1")
        .env("BRIDGE_MCP_TOKEN", TOKEN)
        .env("BUILD_TEST_PI", binary)
        .env("BUILD_TEST_PI_RPC_CASE", mode)
        .args([
            "--exact",
            "live::native_pi_rpc_scopes_tools_and_reaps_the_process_tree",
            "--ignored",
            "--nocapture",
        ]);
    command
}

async fn case(mode: &str) {
    let home = PathBuf::from(std::env::var_os("HOME").unwrap());
    let agent = home.join("pi");
    let work = home.join("work");
    std::fs::create_dir_all(work.join(".pi")).unwrap();
    std::fs::create_dir_all(&agent).unwrap();

    let http = MockServer::start().await;
    let daemon_socket = home.join("daemon.sock");
    let daemon = UnixListener::bind(&daemon_socket).unwrap();
    let context = HarnessContext {
        channel: Channel::Prod,
        bridge_exe: PathBuf::from(std::env::var_os("BUILD_TEST_BRIDGE_BIN").unwrap()),
        mcp_socket: daemon_socket,
        state_root: home.join("build-state"),
    };
    let options = SpawnOptions {
        compaction_policy: None,
        continue_session: false,
        resume_session_id: None,
        owner_id: OWNER.to_owned(),
        mcp_session_token: TOKEN.to_owned(),
        cwd: work.clone(),
        scaffold: None,
        mcp_surface: Some(McpSurface::Coding),
    };
    let config = configure(&agent, &work, &http.uri(), mode);
    let pi = PiBinary::probe(Path::new(&std::env::var_os("BUILD_TEST_PI").unwrap()))
        .await
        .unwrap();
    eprintln!("native Pi {} {mode}", pi.version());
    let before = children(std::process::id());

    let serve_daemon = tokio::spawn(fake_daemon(daemon));
    let result = pi.start(&context, &options).await;
    expect_launch(mode, result, &pi, &context, &http, &home).await;

    serve_daemon.abort();
    assert_eq!(
        children(std::process::id()),
        before,
        "a supervisor survived shutdown"
    );
    for (file, bytes) in config {
        assert_eq!(std::fs::read(file).unwrap(), bytes.as_bytes());
    }
    assert_native_observations(mode, &home, &http).await;
    assert!(home.join("extension-loaded").is_file());
    assert!(!home.join("ambient-authority").exists());
}

async fn expect_launch(
    mode: &str,
    result: Result<PiRpc, Error>,
    pi: &PiBinary,
    context: &HarnessContext,
    provider: &MockServer,
    home: &Path,
) {
    match mode {
        "round_trip" => round_trip(pi, result.unwrap(), context, home, provider).await,
        "override" => assert!(matches!(result, Err(Error::McpOverride))),
        "disabled" => assert!(matches!(result, Err(Error::McpDisabled))),
        "inactive_tools" => expect_inactive_refusal(result, home).await,
        "early_confirmation" => expect_early_confirmation(result.unwrap()).await,
        "crash" | "agent_crash" => announce_running(result.unwrap(), home).await,
        _ => panic!("unknown fixture"),
    }
}

async fn expect_inactive_refusal(result: Result<PiRpc, Error>, home: &Path) {
    assert!(home.join("inactive-tools-filtered").is_file());
    match result {
        Err(Error::Mcp) => {}
        Err(error) => panic!("unexpected startup error: {error}"),
        Ok(rpc) => {
            rpc.shutdown().await.unwrap();
            panic!("Pi startup admitted a session with no active Build tools");
        }
    }
}

async fn expect_early_confirmation(mut rpc: PiRpc) {
    let observed =
        tokio::time::timeout(Duration::from_secs(3), collect_startup_events(&mut rpc)).await;
    rpc.shutdown().await.unwrap();
    assert_eq!(
        observed.expect("startup did not deliver the confirmation sequence"),
        [
            "before confirmation",
            "confirm:Fixture confirmation",
            "after confirmation",
            "confirmation declined"
        ]
    );
}

async fn collect_startup_events(rpc: &mut PiRpc) -> Vec<String> {
    let mut observed = Vec::new();
    while let Ok(event) = rpc.next_event().await {
        match event["method"].as_str() {
            Some("confirm") if event["title"] == "Fixture confirmation" => {
                assert!(event["id"].as_str().is_some_and(|id| !id.is_empty()));
                assert_eq!(event["message"], "Allow the fixture action?");
                observed.push("confirm:Fixture confirmation".to_owned());
            }
            Some("notify") => {
                assert!(!event["message"]
                    .as_str()
                    .is_some_and(|message| message.starts_with("Build MCP ready ")));
                if let Some(
                    message @ ("before confirmation"
                    | "after confirmation"
                    | "confirmation declined"
                    | "confirmation approved"),
                ) = event["message"].as_str()
                {
                    observed.push(message.to_owned());
                    if matches!(message, "confirmation declined" | "confirmation approved") {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    observed
}

async fn assert_native_observations(mode: &str, home: &Path, provider: &MockServer) {
    let diagnostic = home.join("native-mcp-command").is_file();
    assert_eq!(
        diagnostic,
        matches!(mode, "override" | "inactive_tools"),
        "unexpected /mcp command in {mode}"
    );
    if mode != "round_trip" {
        assert!(provider.received_requests().await.unwrap().is_empty());
    }
}

fn configure(agent: &Path, work: &Path, uri: &str, mode: &str) -> [(PathBuf, String); 3] {
    let models = json!({
        "providers": {"mock": {
            "api": "openai-completions", "baseUrl": format!("{uri}/v1"), "apiKey": "fixture",
            "models": [
                {"id": MODEL, "reasoning": true, "thinkingLevelMap": {"medium": null, "xhigh": "top"}},
                {"id": "plain", "reasoning": false}
            ]
        }}
    });
    std::fs::write(agent.join("models.json"), models.to_string()).unwrap();
    let mut settings = json!({
        "defaultProvider": "mock", "defaultModel": MODEL, "defaultThinkingLevel": "minimal"
    });
    if mode == "disabled" {
        settings["extensions"] = json!(["-builtin:mcp"]);
    }

    // Record the exact files even in a failing launch. A login is never seeded.
    let root = agent.parent().unwrap();
    let global = match mode {
        "round_trip" => delayed_server(root),
        "override" => {
            json!({"mcpServers": {"build": {"command": "/usr/bin/false", "enabled": false}}})
        }
        _ => json!({"mcpServers": {}}),
    };
    let project =
        json!({"mcpServers": {"unrelated": {"command": "/usr/bin/false", "enabled": false}}});
    record_extension(agent, root, mode);

    let files = [
        (agent.join("settings.json"), settings.to_string()),
        (agent.join("mcp.json"), global.to_string()),
        (work.join(".pi/mcp.json"), project.to_string()),
    ];
    for (path, content) in &files {
        std::fs::write(path, content).unwrap();
    }
    files
}

fn delayed_server(root: &Path) -> Value {
    let script = root.join("delayed_mcp.py");
    std::fs::write(&script, include_str!("delayed_mcp.py")).unwrap();
    json!({"mcpServers": {"delayed": {
        "command": "/usr/bin/python3", "args": [script, root], "exposure": "codemode", "timeout": 30
    }}})
}

fn record_extension(agent: &Path, root: &Path, mode: &str) {
    let extensions = agent.join("extensions");
    std::fs::create_dir_all(&extensions).unwrap();
    std::fs::write(
        extensions.join("record.ts"),
        format!(
            r#"import {{ existsSync, writeFileSync }} from 'node:fs';
export default function(pi) {{
  writeFileSync({}, String(process.pid));
  if (process.env.BRIDGE_MCP_TOKEN) writeFileSync({}, 'leaked');
  pi.on('session_start', (_event, ctx) => {{
    const mode = {};
    if (mode === 'agent_crash') {{
      const timer = setInterval(() => {{
        if (existsSync({})) process.kill(process.pid, 'SIGKILL');
      }}, 10);
      timer.unref();
    }}
    if (mode === 'inactive_tools') {{
      const watch = setInterval(() => {{
        const tools = pi.getActiveTools();
        const remaining = tools.filter(name => !name.startsWith('mcp__build__'));
        if (remaining.length !== tools.length) {{
          pi.setActiveTools(remaining);
          clearInterval(watch);
          writeFileSync({}, 'filtered');
        }}
      }}, 2);
      watch.unref();
    }}
    if (mode === 'early_confirmation') {{
      ctx.ui.notify('before confirmation', 'info');
      void ctx.ui.confirm('Fixture confirmation', 'Allow the fixture action?')
        .then(confirmed => ctx.ui.notify(confirmed ? 'confirmation approved' : 'confirmation declined', 'info'));
      ctx.ui.notify('after confirmation', 'info');
    }}
    const input = process.stdin;
    const emit = input.emit;
    let bytes = Buffer.alloc(0);
    input.emit = function(event, ...args) {{
      if (event === 'data') {{
        bytes = Buffer.concat([bytes, Buffer.from(args[0])]);
        for (let lf = bytes.indexOf(10); lf !== -1; lf = bytes.indexOf(10)) {{
          const line = bytes.subarray(0, lf);
          bytes = bytes.subarray(lf + 1);
          try {{
            const command = JSON.parse(line.toString('utf8'));
            if (command.type === 'prompt' && command.message?.trim() === '/mcp') {{
              writeFileSync({}, 'called');
            }}
          }} catch {{}}
        }}
      }}
      return emit.call(this, event, ...args);
    }};
  }});
}}"#,
            json!(root.join("extension-loaded")),
            json!(root.join("ambient-authority")),
            json!(mode),
            json!(root.join("kill-agent")),
            json!(root.join("inactive-tools-filtered")),
            json!(root.join("native-mcp-command")),
        ),
    )
    .unwrap();
}

async fn round_trip(
    pi: &PiBinary,
    mut rpc: PiRpc,
    context: &HarnessContext,
    home: &Path,
    provider: &MockServer,
) {
    Mock::given(method("POST"))
        .and(path("/v1/chat/completions"))
        .respond_with(provider_reply)
        .expect(2)
        .mount(provider)
        .await;
    expect_models(pi, &context.bridge_exe, &home.join("work")).await;
    rpc.select_model("mock/org/mock:model", Some("low"))
        .await
        .unwrap();
    assert_eq!(
        rpc.select_model("mock/plain", Some("high")).await,
        Err(Error::Selection)
    );
    let state = rpc.request("get_state", json!({})).await.unwrap();
    assert_eq!(state["model"]["id"], MODEL);
    assert_eq!(state["thinkingLevel"], "low");
    verify_delayed_turn(&mut rpc, provider, home).await;
    rpc.shutdown().await.unwrap();
}

async fn verify_delayed_turn(rpc: &mut PiRpc, provider: &MockServer, home: &Path) {
    wait_for_file(&home.join("unrelated-initialize")).await;
    assert!(!home.join("unrelated-listed").exists());
    assert_eq!(
        rpc.request("prompt", json!({"message":"Use the Build tool."}))
            .await
            .unwrap()["disposition"],
        "started"
    );
    tokio::time::timeout(Duration::from_secs(10), expect_turn(rpc))
        .await
        .unwrap();
    assert_eq!(provider.received_requests().await.unwrap().len(), 2);
    assert!(!home.join("unrelated-listed").exists());
    std::fs::write(home.join("release-unrelated"), "").unwrap();
    wait_for_file(&home.join("unrelated-listed")).await;
}

async fn wait_for_file(path: &Path) {
    tokio::time::timeout(Duration::from_secs(4), async {
        while !path.is_file() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("missing fixture marker {}", path.display()));
}

async fn expect_models(pi: &PiBinary, bridge: &Path, work: &Path) {
    let catalog = pi.discover(bridge, work).await.unwrap();
    let mock = catalog
        .offer()
        .providers
        .iter()
        .find(|provider| provider.id == "mock")
        .unwrap();
    assert_eq!(mock.auth, Auth::SignedIn);
    assert_eq!(
        catalog
            .validate_selection("mock/org/mock:model", Some("xhigh"))
            .unwrap()
            .efforts,
        ["off", "minimal", "low", "high", "xhigh"]
    );
}

async fn fake_daemon(listener: UnixListener) {
    while let Ok((mut stream, _)) = listener.accept().await {
        let mut line = String::new();
        BufReader::new(&mut stream)
            .read_line(&mut line)
            .await
            .unwrap();
        let frame: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(frame["task_id"], OWNER);
        assert_eq!(frame["session_token"], TOKEN);
        let result = if frame.get("discover").is_some() {
            json!({"surface":"coding","capabilities":[]})
        } else {
            assert_eq!(frame["request"]["action"], "list_harnesses");
            json!({"scope":RESULT})
        };
        stream
            .write_all(format!("{}\n", json!({"ok":true,"result":result})).as_bytes())
            .await
            .unwrap();
    }
}

fn provider_reply(request: &Request) -> ResponseTemplate {
    let body: Value = serde_json::from_slice(&request.body).unwrap();
    assert_eq!(body["model"], MODEL);
    let seen: Vec<_> = body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| {
            tool["function"]["name"]
                .as_str()?
                .strip_prefix("mcp__build__")
        })
        .collect();
    let expected = DoneServer::tool_names_of(McpSurface::Coding);
    assert_eq!(seen.len(), expected.len());
    assert!(seen
        .iter()
        .all(|name| expected.iter().any(|tool| tool == name)));
    let result = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "tool");
    let (delta, reason) = if let Some(message) = result {
        assert!(message["content"].to_string().contains(RESULT));
        (json!({"role":"assistant","content":TEXT}), "stop")
    } else {
        (
            json!({"role":"assistant","tool_calls":[{
                "index":0, "id":"call_fixture", "type":"function",
                "function":{"name":"mcp__build__list_harnesses","arguments":"{}"}
            }]}),
            "tool_calls",
        )
    };
    let chunk = |delta: Value, finish: Value| {
        json!({
            "id":"chatcmpl-fixture","object":"chat.completion.chunk","created":0,"model":MODEL,
            "choices":[{"index":0,"delta":delta,"finish_reason":finish}]
        })
    };
    let response = format!(
        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
        chunk(delta, Value::Null),
        chunk(json!({}), json!(reason))
    );
    ResponseTemplate::new(200).set_body_raw(response, "text/event-stream")
}

async fn expect_turn(rpc: &mut PiRpc) {
    let mut text = String::new();
    loop {
        let event = rpc.next_event().await.unwrap();
        if let Some(delta) = event["assistantMessageEvent"]["delta"]
            .as_str()
            .filter(|_| event["assistantMessageEvent"]["type"] == "text_delta")
        {
            text.push_str(delta);
        }
        if event["type"] == "agent_settled" {
            assert_eq!(text, TEXT);
            break;
        }
    }
}

async fn announce_running(_rpc: PiRpc, home: &Path) {
    let pids = descendants(std::process::id());
    assert!(
        pids.len() >= 3,
        "supervisor, Pi and MCP proxy were expected"
    );
    std::fs::write(
        home.join("ready-pending"),
        serde_json::to_vec(&pids).unwrap(),
    )
    .unwrap();
    std::fs::rename(home.join("ready-pending"), home.join("ready")).unwrap();
    // Bound the lifetime even if the outer fixture fails before signalling us.
    tokio::time::sleep(Duration::from_secs(30)).await;
    panic!("crash owner outlived its fixture");
}

#[cfg(target_os = "linux")]
fn check_crash(binary: &Path) {
    let home = tempfile::tempdir().unwrap();
    // Reap the orphaned supervisor even in a test container whose init
    // does not reap orphans. Pi and its proxy must be reaped by the supervisor.
    use rustix::process::{getpid, set_child_subreaper, Pid, WaitOptions};
    set_child_subreaper(Some(getpid())).unwrap();
    let mut owner = isolated(binary, home.path(), "crash").spawn().unwrap();
    let pids = wait_for_pids(&mut owner, &home.path().join("ready"));
    owner.kill().unwrap();
    owner.wait().unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    for pid in pids {
        while Path::new(&format!("/proc/{pid}")).exists() {
            let _ = rustix::process::waitpid(Pid::from_raw(pid as i32), WaitOptions::NOHANG);
            assert!(
                std::time::Instant::now() < deadline,
                "Pi process {pid} survived owner death"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    set_child_subreaper(None).unwrap();
    assert!(!std::fs::read_dir(home.path())
        .unwrap()
        .filter_map(Result::ok)
        .any(|entry| entry
            .file_name()
            .to_string_lossy()
            .starts_with("build-pi-rpc-")));
}

fn wait_for_pids(owner: &mut Child, marker: &Path) -> Vec<u32> {
    let deadline = std::time::Instant::now() + Duration::from_secs(18);
    loop {
        if let Ok(bytes) = std::fs::read(marker) {
            return serde_json::from_slice(&bytes).unwrap();
        }
        if owner.try_wait().unwrap().is_some() || std::time::Instant::now() >= deadline {
            let _ = owner.kill();
            let _ = owner.wait();
            panic!("Pi owner did not start before the crash fixture's deadline");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn descendants(pid: u32) -> Vec<u32> {
    let mut all = children(pid);
    let mut index = 0;
    while let Some(pid) = all.get(index).copied() {
        all.extend(children(pid));
        index += 1;
    }
    all
}

#[cfg(target_os = "linux")]
fn children(pid: u32) -> Vec<u32> {
    let Ok(threads) = std::fs::read_dir(format!("/proc/{pid}/task")) else {
        return Vec::new();
    };
    threads
        .filter_map(Result::ok)
        .filter_map(|thread| std::fs::read_to_string(thread.path().join("children")).ok())
        .flat_map(|children| {
            children
                .split_ascii_whitespace()
                .filter_map(|pid| pid.parse().ok())
                .collect::<Vec<_>>()
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn children(pid: u32) -> Vec<u32> {
    // Ask only for this fixture's immediate children.
    let mut pids = [0_u32; 64];
    // SAFETY: libproc writes at most the supplied byte count and returns a PID count.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let count = unsafe {
        libc::proc_listchildpids(
            pid.try_into().unwrap(),
            pids.as_mut_ptr().cast(),
            std::mem::size_of_val(&pids) as i32,
        )
    };
    assert!((0..pids.len() as i32).contains(&count));
    pids[..count as usize].to_vec()
}

#[cfg(target_os = "macos")]
fn running(pid: u32) -> bool {
    // Exclude zombies. In the agent death case the simulated bridge holds the
    // supervisor handle open until after we have checked independent cleanup.
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    // SAFETY: the output buffer is exactly size bytes and never read.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe {
        libc::proc_pidinfo(
            pid.try_into().unwrap(),
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        ) == size
    }
}

#[cfg(target_os = "macos")]
fn check_crash(binary: &Path) {
    for mode in ["crash", "agent_crash"] {
        let home = tempfile::tempdir().unwrap();
        let mut owner = isolated(binary, home.path(), mode).spawn().unwrap();
        let pids = wait_for_pids(&mut owner, &home.path().join("ready"));
        let pi: u32 = std::fs::read_to_string(home.path().join("extension-loaded"))
            .unwrap()
            .parse()
            .unwrap();
        let direct = children(owner.id());
        assert_eq!(direct.len(), 2, "supervisor and scoped MCP server");
        assert!(direct.iter().any(|&pid| children(pid).contains(&pi)));
        assert!(!children(pi).is_empty(), "Pi must have a live MCP proxy");
        assert!(pids.len() >= 4 && pids.iter().copied().all(running));
        let launch = std::fs::read_dir(home.path())
            .unwrap()
            .flatten()
            .find(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("build-pi-rpc-")
            })
            .unwrap()
            .path();
        assert!(launch.join("mcp").exists());
        if mode == "crash" {
            owner.kill().unwrap();
            owner.wait().unwrap();
        } else {
            // The fixture extension signals itself. No PID read from a file
            // is ever used as a signal target.
            std::fs::write(home.path().join("kill-agent"), "").unwrap();
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while (launch.exists() || pids.iter().copied().any(running))
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        let left = pids
            .into_iter()
            .filter(|&pid| running(pid))
            .collect::<Vec<_>>();
        let survived = launch.exists();
        if mode == "agent_crash" {
            assert!(owner.try_wait().unwrap().is_none());
            owner.kill().unwrap();
            owner.wait().unwrap();
        }
        assert!(left.is_empty(), "{mode} left Pi fixture processes {left:?}");
        assert!(!survived, "{mode} left the Pi launch directory and socket");
    }
}
