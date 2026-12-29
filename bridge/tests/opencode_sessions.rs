//! Native OpenCode plus the real Build frame handler, store and scoped MCP.

#![cfg(target_os = "linux")]

mod project_bridge;

use axum::{
    extract::State,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use project_bridge::{init_repo, Bridge, PATIENCE};
use serde_json::{json, Value};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const REPLY: &str = "OpenCode fixture replied through MCP.";
const REVIEWER_PROMPT: &str = "Answer the fixture using the supplied Build conversation.";
const EXECUTE: &str = r#"return await tools.build.post_thread_message({status:"Working",body:"OpenCode fixture replied through MCP."})"#;

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn privately_registered_opencode_handles_build_chat() {
    if std::env::var_os("BUILD_TEST_ENABLE_OPENCODE").is_none() {
        run_in_clean_home();
        return;
    }
    let root = std::path::PathBuf::from(std::env::var_os("HOME").unwrap());
    let bridge_exe = std::path::PathBuf::from(env!("CARGO_BIN_EXE_build-bridge"));
    let provider = Provider::start();
    let repo = init_repo(&root);
    configure(&root, &provider.address);
    let bridge = Bridge::boot_native(&root, bridge_exe.clone());
    let (owner, main) = create_agent(&bridge, &repo);
    begin_chat(&bridge, &owner, &main, "op-opencode-fixture-initial");
    assert!(provider.calls.load(Ordering::SeqCst) >= 1);
    wait_for_idle(&bridge, &owner, &main, "low");
    let chosen = bridge.ok(
        "agent.choose",
        json!({
            "entity_id":owner,"agent_id":main,"model":"fixture/fast"
        }),
    );
    assert!(chosen["effort"].is_null());
    begin_chat(&bridge, &owner, &main, "op-opencode-fixture-default");
    wait_for(&bridge, &owner, &main, |page| count_replies(page) == 2);
    wait_for_idle(&bridge, &owner, &main, "");
    bridge.shutdown();

    // The reopened Build roster and native home are the same, while both
    // daemons and their private MCP bindings are new.
    let bridge = Bridge::boot_native(&root, bridge_exe);
    begin_chat(&bridge, &owner, &main, "op-opencode-fixture-default");
    let initial_page = bridge.ok(
        "thread.page",
        json!({
            "entity_id":owner,"agent_id":main,"limit":50
        }),
    );
    assert_eq!(count_replies(&initial_page), 2);
    begin_chat(&bridge, &owner, &main, "op-opencode-fixture-followup");
    wait_for(&bridge, &owner, &main, |page| count_replies(page) == 3);
    wait_for_idle(&bridge, &owner, &main, "");
    missing_credentials_are_actionable(&bridge, &owner);
    bridge.shutdown();
}

fn run_in_clean_home() {
    let native = std::env::var_os("BUILD_TEST_OPENCODE").expect("set the native binary path");
    let root = tempfile::Builder::new()
        .prefix("oc2062-")
        .tempdir_in("/tmp")
        .unwrap();
    let result = Command::new(std::env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            "privately_registered_opencode_handles_build_chat",
        ])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", root.path())
        .env("OPENCODE_TEST_HOME", root.path())
        .env("OPENCODE_DISABLE_MODELS_FETCH", "1")
        .env("OPENCODE_DISABLE_FILEWATCHER", "1")
        .env("BUILD_TEST_ENABLE_OPENCODE", "1")
        .env("BUILD_TEST_OPENCODE", native)
        .status()
        .unwrap();
    assert!(result.success(), "isolated OpenCode app fixture failed");
}

fn configure(root: &std::path::Path, address: &str) {
    let config = root.join(".config/opencode");
    std::fs::create_dir_all(&config).unwrap();
    let settings = json!({
        "model":"fixture/fast",
        "providers":{"fixture":{
            "name":"Fixture","package":"@opencode/ai/providers/openai-compatible",
            "settings":{"baseURL":format!("{address}/v1"),"apiKey":"synthetic-fixture"},
            "models":{"fast":{"name":"Fast fixture","capabilities":{"tools":true}}}
        },"no-key":{
            "name":"Missing credentials fixture","package":"@opencode/ai/providers/openai-compatible",
            "settings":{"baseURL":format!("{address}/v1")},
            "models":{"missing-auth":{"name":"Missing credentials","capabilities":{"tools":true}}}
        }}
    });
    std::fs::write(config.join("opencode.json"), settings.to_string()).unwrap();
}

fn create_agent(bridge: &Bridge, repo: &std::path::Path) -> (String, String) {
    let catalog = bridge.ok("models.list", json!({"include_dynamic":true}));
    assert_eq!(catalog["dynamic_harnesses"], json!([]));
    assert!(catalog["providers"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["id"] != "opencode"));
    let project = bridge.ok(
        "project.create",
        json!({"name":"Fixture","sources":[{"path":repo}]}),
    );
    let owner = bridge.ensure(project["project_id"].as_str().unwrap());
    let agent = bridge.ok("agent.add", json!({
        "entity_id":owner, "name":"Native fixture", "provider":"opencode", "model":"fixture/fast", "effort":"low"
    }));
    assert_eq!(agent["agent"]["provider"], "opencode");
    (owner, agent["agent"]["id"].as_str().unwrap().to_string())
}

fn wait_for_idle(bridge: &Bridge, owner: &str, id: &str, effort: &str) {
    let deadline = Instant::now() + PATIENCE;
    loop {
        let roster = bridge.roster(owner, true);
        let agent = roster["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|agent| agent["id"] == id)
            .unwrap();
        if agent["state"] == "live"
            && agent["turn_open"] == false
            && agent["effort"] == effort
            && agent["active_effort"] == effort
        {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "OpenCode did not confirm the idle variant: {agent}"
        );
        std::thread::sleep(Duration::from_millis(75));
    }
}

fn missing_credentials_are_actionable(bridge: &Bridge, owner: &str) {
    let agent = bridge.ok("agent.add", json!({
        "entity_id":owner,"name":"Missing credentials","provider":"opencode","model":"no-key/missing-auth"
    }));
    let id = agent["agent"]["id"].as_str().unwrap();
    bridge.ok("thread.post", json!({
        "entity_id":owner,"agent_id":id,"operation_id":"op-opencode-fixture-auth","body":"fixture auth check"
    }));
    wait_for(bridge, owner, id, |page| {
        let text = page.to_string().to_ascii_lowercase();
        text.contains("sign in") && !text.contains("synthetic auth diagnostic")
    });
}

fn begin_chat(bridge: &Bridge, owner: &str, agent: &str, operation: &str) -> Value {
    let reply = bridge.ok(
        "thread.post",
        json!({
            "entity_id":owner,"agent_id":agent,"operation_id":operation,"body":REVIEWER_PROMPT
        }),
    );
    wait_for(bridge, owner, agent, |page| {
        count_replies(page) >= 1
            && page["items"].as_array().unwrap().iter().any(|item| {
                item["data"]["operation_id"] == operation
                    && item["data"]["delivery_status"] == "seen"
            })
    });
    reply
}

fn count_replies(page: &Value) -> usize {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item.to_string().contains(REPLY))
        .count()
}

fn wait_for(bridge: &Bridge, owner: &str, agent: &str, done: impl Fn(&Value) -> bool) {
    let deadline = Instant::now() + PATIENCE;
    loop {
        let page = bridge.ok(
            "thread.page",
            json!({"entity_id":owner,"agent_id":agent,"limit":50}),
        );
        if done(&page) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "OpenCode activity or receipt did not settle: {page}"
        );
        std::thread::sleep(Duration::from_millis(75));
    }
}

struct Provider {
    address: String,
    calls: Arc<AtomicUsize>,
    _runtime: tokio::runtime::Runtime,
}

impl Provider {
    fn start() -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let socket = runtime
            .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
            .unwrap();
        let address = format!("http://{}", socket.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let server = Router::new()
            .route("/v1/chat/completions", post(chat))
            .with_state(calls.clone());
        runtime.spawn(async move { axum::serve(socket, server).await.unwrap() });
        Self {
            address,
            calls,
            _runtime: runtime,
        }
    }
}

async fn chat(State(calls): State<Arc<AtomicUsize>>, Json(input): Json<Value>) -> Response {
    if input["model"] == "missing-auth" {
        return (StatusCode::UNAUTHORIZED, Json(json!({
            "error":{"type":"invalid_request_error","code":"invalid_api_key","message":"synthetic auth diagnostic"}
        }))).into_response();
    }
    let last = input["messages"]
        .as_array()
        .and_then(|messages| messages.last());
    let can_execute = input["tools"].as_array().is_some_and(|tools| {
        tools
            .iter()
            .any(|tool| tool["function"]["name"] == "execute")
    });
    let call_build = can_execute
        && last.is_some_and(|message| {
            message["role"] == "user" && message["content"].to_string().contains(REVIEWER_PROMPT)
        });
    let (delta, finish) = if call_build {
        let index = calls.fetch_add(1, Ordering::SeqCst);
        (
            json!({"tool_calls":[{"index":0,"id":format!("call_fixture_{index}"),"type":"function",
            "function":{"name":"execute","arguments":json!({"code":EXECUTE}).to_string()}}]}),
            "tool_calls",
        )
    } else {
        (json!({"content":"Synthetic model output."}), "stop")
    };
    let chunk = |delta: Value, finish: Value| {
        json!({
            "id":"fixture","object":"chat.completion.chunk","model":"fast","created":1,
            "choices":[{"index":0,"delta":delta,"finish_reason":finish}]
        })
    };
    (
        [(header::CONTENT_TYPE, "text/event-stream")],
        format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            chunk(delta, Value::Null),
            chunk(json!({}), json!(finish))
        ),
    )
        .into_response()
}
