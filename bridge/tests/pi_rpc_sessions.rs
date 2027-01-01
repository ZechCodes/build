//! Pi through Build's real frame handler, durable chat and scoped MCP.

#![cfg(any(target_os = "linux", target_os = "macos"))]

#[path = "project_bridge/native_fixture.rs"]
mod native_fixture;
mod project_bridge;

#[path = "pi_rpc/session_provider.rs"]
mod provider;
#[path = "pi_rpc/sign_in.rs"]
mod sign_in;

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use build_bridge::config::Channel;
use project_bridge::{init_repo, Bridge, PATIENCE};
use provider::Provider;
use serde_json::{json, Value};

const CHILD: &str = "BUILD_TEST_PI_RPC_SESSIONS_CHILD";
const PREFIX: &str = "pi-rpc-session-";
const MODEL: &str = "mock/org/mock:model";
const REJECTED: &str = "mock/older-model";
const FIRST: &str = "Pi fixture first prompt after idle restart";
const INITIAL: &str = "Pi fixture first turn";
const SLOW: &str = "Pi fixture held turn";
const CANCELLED: &str = "Pi fixture queued turn to clear";
const FOLLOWUP: &str = "Pi fixture follow-up after restart";
const REJECT: &str = "Pi fixture rejected model turn";
const RECOVERY: &str = "Pi fixture explicitly switched turn";
const PROJECT: &str = "Pi fixture coordinator turn";
const WORKSPACE: &str = "Pi fixture workspace turn";
const AUTH: &str = "Pi fixture provider auth turn";
const LIMIT: &str = "Pi fixture reached its limit";
const RESET: u64 = 2_051_222_400;
const RESUMED_CHOICE: &str = "Pi fixture resumed the chosen thinking level";
const COMPACTED: &str = "Pi fixture continued after compaction";
const COMPACT_SUMMARY: &str = "Pi fixture durable compaction summary";
const STOP_COMPACT_ID: &str = "op-pi-fixture-stop-compact";
const STOP_COMPACT: &str = "/compact fixture compaction to stop";
const CHILD_PROMPT: &str = "Pi fixture owner-scoped child turn";
const MCP_REPLY: &str = "Pi fixture replied through scoped Build MCP.";
const STREAMED: &str = "Pi fixture streamed and settled.";
const DIFF: &str = "Pi fixture changed this file.";
const DIAG: &str = "fixture provider private diagnostic";
const CONFIRM_NOTICE: &str = "Pi requested confirmation in an extension";

#[test]
#[ignore = "requires BUILD_TEST_PI pointing to a native Pi 1.x executable"]
fn native_pi_exercises_build_sessions_in_isolation() {
    run_in_clean_home("fixture");
}

#[test]
#[ignore = "requires BUILD_TEST_PI pointing to a native Pi 1.x executable"]
fn dev_pi_setting_offers_pi_and_off_withdraws_it() {
    run_in_clean_home("dev-setting");
}

#[test]
#[ignore = "requires a native Pi install discoverable with only /usr/bin:/bin"]
fn production_discovers_pi_and_resumes_chat() {
    run_in_clean_home("production");
}

#[test]
#[ignore = "requires BUILD_TEST_PI_NODE_PREFIX with npm's bin/pi and a native bin/node"]
fn production_npm_pi_uses_node_and_resumes_chat() {
    run_in_clean_home("production-node");
}

fn run_in_clean_home(scenario: &str) {
    let root = tempfile::Builder::new()
        .prefix(PREFIX)
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir_in(native_fixture::scratch())
        .unwrap();
    let home = root.path().canonicalize().unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap());
    child
        .args([
            "--exact",
            "native_pi_sessions_child",
            "--ignored",
            "--nocapture",
        ])
        .env_clear()
        .env(CHILD, scenario)
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &home)
        .env("TMPDIR", &home)
        .env("PI_CODING_AGENT_DIR", home.join("pi"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_DATA_HOME", home.join("data"))
        .env("XDG_STATE_HOME", home.join("state"))
        .env("PI_OFFLINE", "1")
        .env("PI_TELEMETRY_DISABLED", "1")
        .env("BRIDGE_OPENCODE_BIN", "off");
    if scenario == "production-node" {
        let prefix = std::env::var_os("BUILD_TEST_PI_NODE_PREFIX").expect("npm prefix");
        let bin = std::fs::canonicalize(Path::new(&prefix).join("bin")).unwrap();
        let path = std::env::join_paths([bin.as_path(), Path::new("/usr/bin"), Path::new("/bin")])
            .unwrap();
        child.env("PATH", path).env("BRIDGE_PI_BIN", bin.join("pi"));
    } else if scenario != "production" || cfg!(target_os = "macos") {
        let native =
            std::fs::canonicalize(std::env::var_os("BUILD_TEST_PI").expect("native Pi path"))
                .unwrap();
        child.env("BUILD_TEST_PI", native);
    }
    if let Some(binary) = std::env::var_os("BUILD_TEST_BRIDGE_BIN") {
        child.env("BUILD_TEST_BRIDGE_BIN", binary);
    }
    assert!(
        child.status().unwrap().success(),
        "isolated Pi session fixture failed"
    );
}

#[test]
#[ignore = "private fixture child"]
fn native_pi_sessions_child() {
    let Ok(scenario) = std::env::var(CHILD) else {
        return;
    };
    let root = fresh_child_home();
    let exe = std::env::var_os("BUILD_TEST_BRIDGE_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_build-bridge").into());
    if scenario == "production" {
        #[cfg(target_os = "macos")]
        native_fixture::install(&root, "BUILD_TEST_PI", ".local/bin/pi");
        return production(&root, &exe, None);
    }
    if scenario == "production-node" {
        let pi = PathBuf::from(std::env::var_os("BRIDGE_PI_BIN").unwrap());
        let node = pi.with_file_name("node").canonicalize().unwrap();
        return production(&root, &exe, Some(&node));
    }
    let bin = root.join("bin");
    std::fs::create_dir(&bin).unwrap();
    let native = std::env::var_os("BUILD_TEST_PI").unwrap();
    std::os::unix::fs::symlink(&native, bin.join("pi")).unwrap();
    std::env::set_var(
        "PATH",
        std::env::join_paths([bin.as_path(), Path::new("/usr/bin"), Path::new("/bin")]).unwrap(),
    );
    match scenario.as_str() {
        "fixture" => {
            std::env::set_var("BUILD_TEST_ENABLE_PI_RPC", "1");
            native_sessions(&root, &exe);
        }
        "dev-setting" => dev_setting(&root, &exe, Path::new(&native)),
        _ => panic!("unknown Pi session fixture"),
    }
}

fn fresh_child_home() -> PathBuf {
    let home = PathBuf::from(std::env::var_os("HOME").unwrap());
    assert_eq!(home.canonicalize().unwrap(), home);
    native_fixture::check_root(&home);
    assert!(home
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with(PREFIX));
    assert_eq!(home.metadata().unwrap().permissions().mode() & 0o777, 0o700);
    for key in ["TMPDIR", "PI_CODING_AGENT_DIR"] {
        let path = PathBuf::from(std::env::var_os(key).unwrap());
        assert!(path.starts_with(&home));
    }
    assert!(
        home.read_dir().unwrap().next().is_none(),
        "fixture home must be fresh"
    );
    home
}

fn assert_node_session(root: &Path, node: &Path) {
    // The real RPC extension records the runtime of the session that has
    // Build's MCP proxy. A fallback to a native Pi cannot satisfy this.
    let marker = root.join("rpc-executable");
    let executable = std::fs::read_to_string(&marker).unwrap();
    assert_eq!(Path::new(&executable).canonicalize().unwrap(), node);
    std::fs::remove_file(marker).unwrap();
}

fn production(root: &Path, exe: &Path, node: Option<&Path>) {
    let provider = Provider::start();
    let repo = init_repo(root);
    configure(root, &repo, &provider.address);
    let boot = || {
        let bridge = Bridge::boot_native_for_channel(root, exe.to_owned(), Channel::Prod);
        wait_catalog(&bridge);
        bridge
    };
    let bridge = boot();
    let project = bridge.ok(
        "project.create",
        json!({"name":"Production Pi","sources":[{"path":repo}]}),
    );
    let coordinator = bridge.ok(
        "project.ensure_conversation",
        json!({
            "project_id":project["project_id"], "provider":"pi_rpc", "model":MODEL, "effort":"low"
        }),
    );
    let owner = coordinator["run_id"].as_str().unwrap().to_owned();
    let agent = create_worker_through_mcp(&bridge, &provider, &owner);
    first_turn(&bridge, &provider, root, &repo, &owner, &agent);
    if let Some(node) = node {
        assert_node_session(root, node);
        eprintln!("Production npm Pi ran under Node, created a worker through MCP and received {MCP_REPLY}");
    } else {
        eprintln!("Production Pi discovered on /usr/bin:/bin, created a worker through MCP and received {MCP_REPLY}");
    }

    const NEXT: &str = "mock/next-model";
    bridge.ok(
        "agent.choose",
        json!({
            "entity_id":owner,"agent_id":agent,"model":NEXT,"effort":"low"
        }),
    );
    prompt_replied(&bridge, &owner, &agent, "op-prod-pi-switch", RECOVERY);
    wait_idle(&bridge, &owner, &agent, NEXT, "low");
    assert_eq!(provider.first(RECOVERY).model, "next-model");
    stop_turn(&bridge, &provider, root, &owner, &agent, NEXT);
    let session = exact_session(root, &agent);
    shutdown_bridge(bridge, root);
    eprintln!("Production Pi switched from {MODEL} to {NEXT} and stopped a held turn");

    let bridge = boot();
    resume_turn(&bridge, &provider, root, &owner, &agent, &session, NEXT);
    assert_eq!(provider.first(FOLLOWUP).model, "next-model");
    if let Some(node) = node {
        assert_node_session(root, node);
    }
    eprintln!("Production Pi resumed the same session with history and {NEXT} after restart");
    shutdown_bridge(bridge, root);
}

fn dev_setting(root: &Path, exe: &Path, native: &Path) {
    let provider = Provider::start();
    let repo = init_repo(root);
    configure(root, &repo, &provider.address);
    // TMPDIR points inside this child’s synthetic home. Use a sibling so
    // the rejected agent directory is genuinely outside that home.
    let outside = tempfile::tempdir_in(root.parent().unwrap()).unwrap();
    assert!(!outside.path().starts_with(root));
    assert_fixture_rejects_external_home(root, exe, outside.path());
    assert_invalid_dev_executable_is_unavailable(root, exe);

    std::env::set_var("BRIDGE_PI_BIN", native);
    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    wait_catalog(&bridge);
    assert_dev_catalog(&bridge);
    let settings = bridge.ok("settings.set", json!({
        "default_harness":"pi_rpc", "project_agent":{"provider":"pi_rpc","model":MODEL,"effort":"low"}
    }));
    assert_eq!(settings["default_harness"], "pi_rpc");
    let project = bridge.ok(
        "project.create",
        json!({"name":"Dev Pi setting","sources":[{"path":&repo}]}),
    );
    let owner = bridge.ensure(project["project_id"].as_str().unwrap());
    let agent = add(
        &bridge,
        &owner,
        "Dev Pi",
        "pi_rpc",
        Some(MODEL),
        Some("low"),
    );
    let legacy = add(&bridge, &owner, "Pi TUI", "pi", None, None);
    assert_eq!(digest(&bridge, &owner, &agent)["has_terminal"], false);
    prompt_replied(&bridge, &owner, &agent, "op-dev-pi-fixture", FIRST);
    wait_idle(&bridge, &owner, &agent, MODEL, "low");
    assert_eq!(provider.count(FIRST), 1);
    create_worker_through_mcp(&bridge, &provider, &owner);
    shutdown_bridge(bridge, root);

    std::env::set_var("BRIDGE_PI_BIN", "off");
    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    assert_pi_hidden(&bridge);
    assert_eq!(digest(&bridge, &owner, &agent)["provider"], "pi_rpc");
    let saved = bridge.ok("settings.get", json!({}));
    assert_eq!(saved["default_harness"], "pi_rpc");
    assert_eq!(saved["project_agent"]["model"], MODEL);
    assert_saved_tui_can_start(&bridge, &provider, &owner, &legacy);
    shutdown_bridge(bridge, root);
}

fn create_worker_through_mcp(bridge: &Bridge, provider: &Provider, owner: &str) -> String {
    let pin = bridge.roster(owner, true)["pinned_agent_id"]
        .as_str()
        .unwrap()
        .to_owned();
    prompt_replied(bridge, owner, &pin, "op-pi-project", PROJECT);
    wait_idle(bridge, owner, &pin, MODEL, "low");
    assert_eq!(
        provider
            .first(PROJECT)
            .pi_creation_tools
            .into_iter()
            .collect::<Vec<_>>(),
        [
            "mcp__build__add_project_agent",
            "mcp__build__add_workspace_agent"
        ]
    );
    check_child_activity(bridge, provider, owner, &pin)
}

fn assert_dev_catalog(bridge: &Bridge) {
    let greeting = bridge.ok("session.hello", json!({}));
    assert!(greeting["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("models.dynamicCatalog")));
    let legacy = bridge.ok("models.list", json!({}));
    assert_eq!(
        legacy,
        bridge.ok("models.list", json!({"include_dynamic":false}))
    );
    assert!(legacy.get("dynamic_harnesses").is_none());
    assert!(legacy.get("dynamic_harnesses_with_completeness").is_none());
    let static_ids = legacy["providers"].as_array().unwrap();
    assert!(static_ids
        .iter()
        .any(|row| row["id"] == "pi" && row["label"] == "Pi TUI"));
    assert!(static_ids.iter().all(|row| row["id"] != "pi_rpc"));
}

fn assert_fixture_rejects_external_home(root: &Path, exe: &Path, outside: &Path) {
    std::env::set_var("BUILD_TEST_ENABLE_PI_RPC", "1");
    std::env::set_var("PI_CODING_AGENT_DIR", outside);
    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    assert_pi_hidden(&bridge);
    shutdown_bridge(bridge, root);
    std::env::set_var("PI_CODING_AGENT_DIR", root.join("pi"));
    std::env::remove_var("BUILD_TEST_ENABLE_PI_RPC");
}

fn assert_invalid_dev_executable_is_unavailable(root: &Path, exe: &Path) {
    let script = root.join("pi-wrapper");
    std::fs::write(&script, "#!/bin/sh\ntouch \"$HOME/wrapper-ran\"\n").unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    for binary in [script.as_path(), Path::new("/usr/bin/true")] {
        std::env::set_var("BRIDGE_PI_BIN", binary);
        let bridge = Bridge::boot_native(root, exe.to_path_buf());
        wait_until(
            "Pi executable was not listed as unavailable",
            || bridge.ok("models.list", json!({"include_dynamic":true})),
            |catalog| {
                catalog["dynamic_harnesses_with_completeness"]
                    .as_array()
                    .is_some_and(|rows| {
                        rows.iter().any(|row| {
                            row["id"] == "pi_rpc"
                                && row["discovery"]["state"] == "error"
                                && matches!(
                                    row["discovery"]["code"].as_str(),
                                    Some("unsupported_version" | "unavailable")
                                )
                                && row["providers"] == json!([])
                        })
                    })
            },
        );
        let refused = bridge.call("settings.set", json!({"default_harness":"pi_rpc"}));
        assert_eq!(refused["ok"], false, "{refused}");
        shutdown_bridge(bridge, root);
    }
    assert!(!root.join("wrapper-ran").exists());
}

fn assert_pi_hidden(bridge: &Bridge) {
    let offers = bridge.ok("models.list", json!({"include_dynamic":true}));
    for field in [
        "providers",
        "dynamic_harnesses",
        "dynamic_harnesses_with_completeness",
    ] {
        let contains_pi = offers[field]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["id"] == "pi_rpc"));
        assert!(!contains_pi, "Pi RPC leaked into {field}");
    }
}

fn native_sessions(root: &Path, exe: &Path) {
    let provider = Provider::start();
    let repo = init_repo(root);
    let settings = configure(root, &repo, &provider.address);
    assert_private_fixture_hidden_in_production(root, exe, &repo);
    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    wait_catalog(&bridge);
    let project = bridge.ok(
        "project.create",
        json!({"name":"Pi fixture","sources":[{"path":repo}]}),
    );
    let coordinator = bridge.ok(
        "project.ensure_conversation",
        json!({
            "project_id":project["project_id"], "provider":"pi_rpc", "model":MODEL, "effort":"low"
        }),
    );
    let owner = coordinator["run_id"].as_str().unwrap();
    let legacy = add(&bridge, owner, "Pi TUI fixture", "pi", None, None);
    assert_eq!(digest(&bridge, owner, &legacy)["provider"], "pi");
    assert_eq!(digest(&bridge, owner, &legacy)["has_terminal"], true);
    let agent = add(
        &bridge,
        owner,
        "Pi RPC fixture",
        "pi_rpc",
        Some(MODEL),
        Some("low"),
    );
    assert_eq!(digest(&bridge, owner, &agent)["has_terminal"], false);
    eprintln!("Pi fixture: restart exact idle session before provider work");
    let (bridge, idle_session) =
        restart_before_first_prompt(bridge, exe, &provider, root, owner, &agent);
    prompt_replied(&bridge, owner, &agent, "op-pi-fixture-idle-first", FIRST);
    wait_idle(&bridge, owner, &agent, MODEL, "low");
    assert_eq!(
        provider.total(),
        1,
        "one provider request after the idle restart"
    );
    assert_eq!(provider.count(FIRST), 1);
    eprintln!("Pi fixture: native chat, trust and scoped tools");
    first_turn(&bridge, &provider, root, &repo, owner, &agent);
    eprintln!("Pi fixture: Stop while the provider stream is held");
    stop_turn(&bridge, &provider, root, owner, &agent, MODEL);
    let session = exact_session(root, &agent);
    assert_eq!(session, idle_session);
    shutdown_bridge(bridge, root);

    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    assert_eq!(digest(&bridge, owner, &legacy)["provider"], "pi");
    assert_eq!(digest(&bridge, owner, &legacy)["has_terminal"], true);
    assert_saved_tui_can_start(&bridge, &provider, owner, &legacy);
    eprintln!("Pi fixture: exact restart and durable receipt replay");
    resume_turn(&bridge, &provider, root, owner, &agent, &session, MODEL);
    eprintln!("Pi fixture: model rejection and explicit switch");
    recover_model(&bridge, &provider, owner, &agent);
    eprintln!("Pi fixture: Stop during pending compaction");
    stop_compaction(&bridge, root, owner, &agent, &session);
    eprintln!("Pi fixture: slow manual compaction preserves the session");
    compact_turn(&bridge, &provider, owner, &agent, &session);
    auth_error(&bridge, &provider, owner, &agent);
    eprintln!("Pi fixture: coordinator, child and workspace scopes");
    check_scopes(&bridge, &provider, owner, &project["project_id"], &repo);
    shutdown_bridge(bridge, root);

    eprintln!("Pi fixture: exact restart after model and thinking changes");
    resume_choice(root, exe, &provider, owner, &agent, &session);
    eprintln!("Pi fixture: unavailable exact session and quota reset");
    assert_refuses_invalid_identity(root, exe, &provider, owner, &agent, &session);
    usage_limit(root, exe, &provider, owner);
    eprintln!("Pi fixture: refusal and recovery when the selected provider is signed out");
    sign_in::check(root, exe, &provider, owner);
    let mut persisted: Value =
        serde_json::from_slice(&std::fs::read(root.join("pi/settings.json")).unwrap()).unwrap();
    // Starting the saved TUI can mark the current release's changelog as seen.
    persisted
        .as_object_mut()
        .unwrap()
        .remove("lastChangelogVersion");
    assert_eq!(persisted, settings);
    assert!(!root.join("pi/trust.json").exists());
    assert!(!root.join("untrusted-project-loaded").exists());
}

fn assert_saved_tui_can_start(bridge: &Bridge, provider: &Provider, owner: &str, agent: &str) {
    let calls = provider.total();
    bridge.ok("agent.start", json!({"id":owner, "agent_id":agent}));
    wait_until(
        "the saved Pi TUI agent did not open a live terminal",
        || digest(bridge, owner, agent),
        |state| {
            state["state"] == "live" && state["provider"] == "pi" && state["has_terminal"] == true
        },
    );
    assert_eq!(
        provider.total(),
        calls,
        "starting an idle Pi TUI reached the provider"
    );
}

fn restart_before_first_prompt(
    bridge: Bridge,
    exe: &Path,
    provider: &Provider,
    root: &Path,
    owner: &str,
    agent: &str,
) -> (Bridge, PathBuf) {
    let initialize = |bridge: &Bridge| {
        bridge.ok("agent.start", json!({"id":owner, "agent_id":agent}));
        wait_idle(bridge, owner, agent, MODEL, "low");
        assert_eq!(provider.total(), 0, "an idle launch reached the provider");
        let path = exact_session(root, agent);
        let text = std::fs::read_to_string(&path).unwrap();
        let header: Value = serde_json::from_str(text.lines().next().unwrap()).unwrap();
        let id = header["id"].as_str().unwrap();
        assert!(!id.is_empty());
        assert_eq!(path.parent().unwrap().file_name().unwrap(), id);
        (path, id.to_owned())
    };
    let original = initialize(&bridge);
    shutdown_bridge(bridge, root);
    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    assert_eq!(initialize(&bridge), original);
    (bridge, original.0)
}

fn shutdown_bridge(bridge: Bridge, home: &Path) {
    bridge.shutdown();
    wait_until(
        "a Pi RPC launch directory survived bridge shutdown",
        || {
            home.read_dir()
                .unwrap()
                .filter_map(Result::ok)
                .any(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("build-pi-rpc-")
                })
        },
        |active| !active,
    );
}

fn assert_private_fixture_hidden_in_production(root: &Path, exe: &Path, repo: &Path) {
    let state = root.join("prod");
    std::fs::create_dir(&state).unwrap();
    let bridge = Bridge::boot_native_for_channel(&state, exe.to_path_buf(), Channel::Prod);
    assert_pi_hidden(&bridge);
    let project = bridge.ok(
        "project.create",
        json!({"name":"Production control","sources":[{"path":repo}]}),
    );
    let owner = bridge.ensure(project["project_id"].as_str().unwrap());
    let refused = bridge.call(
        "agent.add",
        json!({
            "entity_id":owner, "name":"Unavailable Pi", "provider":"pi_rpc", "model":MODEL
        }),
    );
    assert_eq!(
        refused["ok"], false,
        "production admitted an isolated Pi harness"
    );
    shutdown_bridge(bridge, root);
}

fn add(
    bridge: &Bridge,
    owner: &str,
    name: &str,
    provider: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> String {
    let row = bridge.ok(
        "agent.add",
        json!({
            "entity_id":owner, "name":name, "provider":provider, "model":model, "effort":effort
        }),
    );
    assert_eq!(row["agent"]["provider"], provider);
    row["agent"]["id"].as_str().unwrap().to_owned()
}

fn digest(bridge: &Bridge, owner: &str, agent: &str) -> Value {
    bridge.roster(owner, true)["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == agent)
        .expect("agent listed under its exact owner")
        .clone()
}

fn post_prompt(bridge: &Bridge, owner: &str, agent: &str, operation: &str, body: &str) {
    bridge.ok(
        "thread.post",
        json!({
            "entity_id":owner, "agent_id":agent, "operation_id":operation, "body":body
        }),
    );
}

fn page(bridge: &Bridge, owner: &str, agent: &str) -> Value {
    bridge.ok(
        "thread.page",
        json!({"entity_id":owner, "agent_id":agent, "limit":100}),
    )
}

fn seen(page: &Value, operation: &str) -> bool {
    page["items"].as_array().unwrap().iter().any(|item| {
        item["data"]["operation_id"] == operation && item["data"]["delivery_status"] == "seen"
    })
}

fn message_count(page: &Value, body: &str) -> usize {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| {
            item["data"]["body"]
                .as_str()
                .is_some_and(|text| text.contains(body))
        })
        .count()
}

fn wait_until<T>(what: &str, mut observe: impl FnMut() -> T, condition: impl Fn(&T) -> bool) -> T {
    let deadline = Instant::now() + PATIENCE;
    loop {
        let observed = observe();
        if condition(&observed) {
            return observed;
        }
        assert!(Instant::now() < deadline, "{what}");
        std::thread::sleep(Duration::from_millis(60));
    }
}

fn wait_idle(bridge: &Bridge, owner: &str, agent: &str, model: &str, effort: &str) -> Value {
    wait_until(
        "Pi did not confirm the idle model and thinking level",
        || digest(bridge, owner, agent),
        |state| {
            state["state"] == "live"
                && state["turn_open"] == false
                && state["active_model"] == model
                && state["active_effort"] == effort
        },
    )
}

fn prompt_replied(bridge: &Bridge, owner: &str, agent: &str, operation: &str, body: &str) {
    post_prompt(bridge, owner, agent, operation, body);
    wait_until(
        "Pi prompt was not consumed",
        || page(bridge, owner, agent),
        |page| seen(page, operation),
    );
}

fn configure(root: &Path, repo: &Path, address: &str) -> Value {
    let agent = root.join("pi");
    std::fs::create_dir_all(agent.join("extensions")).unwrap();
    let settings = json!({
        "defaultProvider":"mock", "defaultModel":"org/mock:model",
        "defaultThinkingLevel":"minimal", "defaultProjectTrust":"ask",
        "compaction":{"enabled":false,"keepRecentTokens":10}, "retry":{"enabled":false}
    });
    std::fs::write(agent.join("settings.json"), settings.to_string()).unwrap();
    let models = json!({
        "providers":{"mock":{
            "api":"openai-completions","baseUrl":format!("{address}/v1"),"apiKey":"synthetic-fixture",
            "models":[
                {"id":"org/mock:model","reasoning":true,"contextWindow":100000,"maxTokens":2048,
                 "compat":{"supportsReasoningEffort":true}},
                {"id":"next-model","reasoning":true,"contextWindow":100000,"maxTokens":2048,
                 "compat":{"supportsReasoningEffort":true}},
                {"id":"older-model","reasoning":false,"contextWindow":100000,"maxTokens":2048}
            ]
        }}
    });
    std::fs::write(agent.join("models.json"), models.to_string()).unwrap();
    std::fs::write(
        agent.join("extensions/record.ts"),
        include_str!("pi_rpc/session_fixture.ts"),
    )
    .unwrap();
    std::fs::create_dir_all(repo.join(".pi/extensions")).unwrap();
    std::fs::write(
        repo.join(".pi/extensions/untrusted.ts"),
        r#"
import { writeFileSync } from "node:fs";
import { join } from "node:path";
export default function () {
  writeFileSync(join(process.env.HOME, "untrusted-project-loaded"), "loaded");
}
"#,
    )
    .unwrap();
    settings
}

fn wait_catalog(bridge: &Bridge) {
    let offer = wait_until(
        "Pi RPC did not list both native models",
        || bridge.ok("models.list", json!({"include_dynamic":true})),
        |offer| {
            let rows = &offer["dynamic_harnesses_with_completeness"];
            rows.as_array().is_some_and(|rows| {
                rows.iter().any(|row| {
                    row["id"] == "pi_rpc"
                        && row["discovery"]["state"] == "ready"
                        && row.to_string().contains(MODEL)
                        && row.to_string().contains(REJECTED)
                })
            })
        },
    );
    assert!(!offer.to_string().contains("synthetic-fixture"));
}

fn first_turn(
    bridge: &Bridge,
    provider: &Provider,
    root: &Path,
    repo: &Path,
    owner: &str,
    agent: &str,
) {
    prompt_replied(bridge, owner, agent, "op-pi-fixture-first", INITIAL);
    let history = wait_until(
        "Pi did not report the dialog refusal and scoped MCP reply",
        || page(bridge, owner, agent),
        |page| message_count(page, MCP_REPLY) == 1 && page.to_string().contains(CONFIRM_NOTICE),
    );
    assert!(!history.to_string().contains("private confirmation text"));
    assert_eq!(
        std::fs::read_to_string(root.join("confirmation-result")).unwrap(),
        "false"
    );
    assert!(!root.join("ambient-authority").exists());
    assert!(!root.join("native-mcp-command").exists());
    assert!(!root.join("untrusted-project-loaded").exists());
    assert_turn_activity(bridge, owner, agent);
    assert_eq!(
        std::fs::read_to_string(repo.join("README.md")).unwrap(),
        format!("{DIFF}\n")
    );
    assert_eq!(
        provider.count(INITIAL),
        2,
        "one prompt and one tool result follow-up"
    );
    let request = provider.first(INITIAL);
    assert_eq!(request.model, "org/mock:model");
    assert_eq!(request.effort.as_deref(), Some("low"));
    assert!(request.framed);
    assert!(request.tools.contains("mcp__build__post_thread_message"));
    assert!(request.tools.contains("mcp__build__open_review"));
    assert!(!request.tools.contains("mcp__build__list_project_sources"));
}

fn assert_turn_activity(bridge: &Bridge, owner: &str, agent: &str) {
    let state = wait_idle(bridge, owner, agent, MODEL, "low");
    assert!(state["last_context_tokens"]
        .as_u64()
        .is_some_and(|tokens| tokens > 0));
    let activity = bridge.ok(
        "thread.activity",
        json!({"entity_id":owner, "agent_id":agent, "from_sequence":1,
            "through_sequence":page(bridge, owner, agent)["thread_last_sequence"], "limit":100}),
    );
    assert!(
        activity.to_string().contains(STREAMED),
        "missing assistant stream"
    );
    assert!(
        activity.to_string().contains("post_thread_message"),
        "missing tool activity"
    );
}

fn stop_turn(
    bridge: &Bridge,
    provider: &Provider,
    root: &Path,
    owner: &str,
    agent: &str,
    model: &str,
) {
    post_prompt(bridge, owner, agent, "op-pi-fixture-stop", SLOW);
    let state = wait_until(
        "Pi did not begin the held turn",
        || digest(bridge, owner, agent),
        |state| state["turn_open"] == true && provider.count(SLOW) == 1,
    );
    assert_eq!(
        std::fs::read_to_string(root.join("native-follow-up-queued")).unwrap(),
        "queued"
    );
    wait_until(
        "Pi did not publish streaming text before the held turn ended",
        || page(bridge, owner, agent),
        |page| page.to_string().contains("Pi fixture partial output."),
    );
    let cleared = build_bridge::harness::pi_rpc::testing::observe_next_queue_clear(CANCELLED);
    let stopped = bridge.ok(
        "agent.interrupt",
        json!({
            "entity_id":owner, "agent_id":agent, "conversation_id":state["conversation_id"]
        }),
    );
    assert_eq!(stopped["interrupted"], true);
    let order = wait_until(
        "Pi did not receive abort",
        || std::fs::read_to_string(root.join("stop-command-order")).ok(),
        Option::is_some,
    );
    assert_eq!(order.as_deref(), Some("clear then abort"));
    assert_eq!(cleared.try_recv(), Ok(1));
    wait_idle(bridge, owner, agent, model, "low");
    assert_eq!(provider.count(CANCELLED), 0);
}

fn exact_session(root: &Path, agent: &str) -> PathBuf {
    let identities = root.join("harness/pi-rpc/sessions").join(agent);
    let paths: Vec<_> = identities
        .read_dir()
        .unwrap()
        .map(|entry| entry.unwrap().path().join("session.jsonl"))
        .filter(|path| path.is_file())
        .collect();
    assert_eq!(paths.len(), 1, "one private Pi session per Build agent");
    paths.into_iter().next().unwrap()
}

fn resume_turn(
    bridge: &Bridge,
    provider: &Provider,
    root: &Path,
    owner: &str,
    agent: &str,
    session: &Path,
    model: &str,
) {
    let before = provider.count(INITIAL);
    post_prompt(bridge, owner, agent, "op-pi-fixture-first", INITIAL);
    let history = page(bridge, owner, agent);
    assert_eq!(message_count(&history, INITIAL), 1);
    assert_eq!(message_count(&history, MCP_REPLY), 1);
    prompt_replied(bridge, owner, agent, "op-pi-fixture-resume", FOLLOWUP);
    wait_idle(bridge, owner, agent, model, "low");
    assert_eq!(provider.count(INITIAL), before);
    assert_eq!(provider.count(SLOW), 1);
    assert_eq!(provider.count(FOLLOWUP), 1);
    assert_eq!(provider.count(CANCELLED), 0);
    assert!(provider.first(FOLLOWUP).history);
    assert_eq!(exact_session(root, agent), session);
}

fn recover_model(bridge: &Bridge, provider: &Provider, owner: &str, agent: &str) {
    bridge.ok(
        "agent.choose",
        json!({"entity_id":owner,"agent_id":agent,"model":REJECTED}),
    );
    post_prompt(bridge, owner, agent, "op-pi-fixture-rejected", REJECT);
    let history = wait_until(
        "the rejected model did not produce an actionable notice",
        || page(bridge, owner, agent),
        |page| {
            let text = page.to_string().to_ascii_lowercase();
            text.contains("provider rejected this model") && text.contains("choose a model")
        },
    );
    assert!(!history.to_string().contains(DIAG));
    let state = wait_until(
        "model picker did not retain the exact rejected model ID",
        || digest(bridge, owner, agent),
        |state| state["rejected_model"] == REJECTED,
    );
    assert_eq!(state["model"], REJECTED);
    assert_eq!(provider.count(REJECT), 1, "rejected model was retried");
    assert_eq!(provider.first(REJECT).model, "older-model");
    bridge.ok(
        "agent.choose",
        json!({"entity_id":owner,"agent_id":agent,"model":MODEL,"effort":"high"}),
    );
    prompt_replied(bridge, owner, agent, "op-pi-fixture-recover", RECOVERY);
    let state = wait_idle(bridge, owner, agent, MODEL, "high");
    assert_ne!(state["rejected_model"], MODEL);
    assert_eq!(provider.first(RECOVERY).effort.as_deref(), Some("high"));
}

fn compact_turn(bridge: &Bridge, provider: &Provider, owner: &str, agent: &str, session: &Path) {
    const OPERATION: &str = "op-pi-fixture-compact";
    post_prompt(
        bridge,
        owner,
        agent,
        OPERATION,
        "/compact fixture compaction focus",
    );
    wait_until(
        "Pi did not persist the requested compaction",
        || compaction_summaries(session),
        |summaries| !summaries.is_empty(),
    );
    wait_until(
        "Pi did not confirm compaction",
        || page(bridge, owner, agent),
        |page| seen(page, OPERATION),
    );
    wait_idle(bridge, owner, agent, MODEL, "high");
    prompt_replied(
        bridge,
        owner,
        agent,
        "op-pi-fixture-after-compact",
        COMPACTED,
    );
    wait_idle(bridge, owner, agent, MODEL, "high");
    assert!(provider.first(COMPACTED).summary);
    assert_eq!(compaction_summaries(session), [COMPACT_SUMMARY]);
}

fn stop_compaction(bridge: &Bridge, root: &Path, owner: &str, agent: &str, session: &Path) {
    post_prompt(bridge, owner, agent, STOP_COMPACT_ID, STOP_COMPACT);
    let trace = root.join("compaction-stop");
    wait_until(
        "Pi never started the stoppable compaction",
        || std::fs::read_to_string(&trace).ok(),
        |text| text.as_deref() == Some("started\n"),
    );
    let state = digest(bridge, owner, agent);
    assert_eq!(state["turn_open"], true);
    let stopped = bridge.ok(
        "agent.interrupt",
        json!({
            "entity_id":owner, "agent_id":agent, "conversation_id":state["conversation_id"]
        }),
    );
    assert_eq!(stopped["interrupted"], true);
    wait_until(
        "Pi did not cancel the pending compaction",
        || std::fs::read_to_string(&trace).ok(),
        |text| text.as_deref() == Some("started\naborted\n"),
    );
    wait_idle(bridge, owner, agent, MODEL, "high");
    assert!(!seen(&page(bridge, owner, agent), STOP_COMPACT_ID));
    assert!(compaction_summaries(session).is_empty());
}

fn compaction_summaries(session: &Path) -> Vec<String> {
    std::fs::read_to_string(session)
        .unwrap()
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|entry| entry["type"] == "compaction")
        .map(|entry| entry["summary"].as_str().unwrap().to_owned())
        .collect()
}

fn resume_choice(
    root: &Path,
    exe: &Path,
    provider: &Provider,
    owner: &str,
    agent: &str,
    session: &Path,
) {
    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    post_prompt(&bridge, owner, agent, STOP_COMPACT_ID, STOP_COMPACT);
    prompt_replied(
        &bridge,
        owner,
        agent,
        "op-pi-fixture-resume-choice",
        RESUMED_CHOICE,
    );
    wait_idle(&bridge, owner, agent, MODEL, "high");
    let observed = provider.first(RESUMED_CHOICE);
    assert_eq!(provider.count(RESUMED_CHOICE), 1);
    assert_eq!(observed.model, "org/mock:model");
    assert_eq!(observed.effort.as_deref(), Some("high"));
    assert!(observed.summary);
    assert_eq!(exact_session(root, agent), session);
    assert_eq!(compaction_summaries(session), [COMPACT_SUMMARY]);
    assert_eq!(
        std::fs::read_to_string(root.join("compaction-stop")).unwrap(),
        "started\naborted\n"
    );
    assert!(!seen(&page(&bridge, owner, agent), STOP_COMPACT_ID));
    shutdown_bridge(bridge, root);
}

fn auth_error(bridge: &Bridge, provider: &Provider, owner: &str, agent: &str) {
    post_prompt(bridge, owner, agent, "op-pi-fixture-auth", AUTH);
    let history = wait_until(
        "Pi did not report actionable sign-in steps",
        || page(bridge, owner, agent),
        |page| page.to_string().contains("Sign in with Pi"),
    );
    assert!(!history.to_string().contains(DIAG));
    assert_eq!(provider.count(AUTH), 1);
}

fn usage_limit(root: &Path, exe: &Path, provider: &Provider, owner: &str) {
    let bridge = Bridge::boot_native(root, exe.to_path_buf());
    let agent = add(
        &bridge,
        owner,
        "Quota Pi fixture",
        "pi_rpc",
        Some(MODEL),
        Some("low"),
    );
    post_prompt(&bridge, owner, &agent, "op-pi-fixture-limit", LIMIT);
    let expected_reset = time::OffsetDateTime::from_unix_timestamp(RESET.try_into().unwrap())
        .unwrap()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap();
    let board = wait_until(
        "Pi did not report the provider's exact quota reset",
        || bridge.ok("board.list", json!({})),
        |board| {
            board["usage_limits"].as_array().is_some_and(|limits| {
                limits.iter().any(|limit| {
                    limit["harness"] == "pi_rpc" && limit["resets_at"] == expected_reset
                })
            })
        },
    );
    assert!(!board.to_string().contains(DIAG));
    assert_eq!(provider.count(LIMIT), 1);
    shutdown_bridge(bridge, root);
}

fn check_scopes(bridge: &Bridge, provider: &Provider, owner: &str, project: &Value, repo: &Path) {
    let pin = bridge.roster(owner, true)["pinned_agent_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(digest(bridge, owner, &pin)["provider"], "pi_rpc");
    prompt_replied(bridge, owner, &pin, "op-pi-fixture-coordinator", PROJECT);
    wait_idle(bridge, owner, &pin, MODEL, "low");
    let changes = bridge.ok(
        "git.diff",
        json!({
            "project_id":project, "paths":["README.md"]
        }),
    );
    assert!(changes["files"].as_array().unwrap().iter().any(|file| {
        file["path"] == "README.md"
            && file["patch"]
                .as_str()
                .is_some_and(|patch| patch.contains(DIFF))
    }));
    let request = provider.first(PROJECT);
    assert!(request.tools.contains("mcp__build__add_project_agent"));
    assert!(request.tools.contains("mcp__build__list_project_sources"));
    assert!(!request.tools.contains("mcp__build__set_workspace_name"));

    check_child_activity(bridge, provider, owner, &pin);

    let ws = bridge.ok(
        "workspace.create",
        json!({"project_id":project, "name":"Fixture workspace", "isolation":"worktree"}),
    );
    let workspace = bridge.ok(
        "workspace.ensure_conversation",
        json!({"workspace_id":ws["workspace_id"]}),
    );
    let ws_owner = workspace["run_id"].as_str().unwrap();
    let ws_agent = add(
        bridge,
        ws_owner,
        "Workspace Pi",
        "pi_rpc",
        Some(MODEL),
        Some("low"),
    );
    prompt_replied(
        bridge,
        ws_owner,
        &ws_agent,
        "op-pi-fixture-workspace",
        WORKSPACE,
    );
    wait_idle(bridge, ws_owner, &ws_agent, MODEL, "low");
    assert!(provider
        .first(WORKSPACE)
        .tools
        .contains("mcp__build__open_review"));
    assert_eq!(
        std::fs::read_to_string(repo.join("README.md")).unwrap(),
        format!("{DIFF}\n")
    );
}

fn check_child_activity(bridge: &Bridge, provider: &Provider, owner: &str, pin: &str) -> String {
    let child = wait_until(
        "scoped sub-agent was not registered by the coordinator",
        || {
            bridge.roster(owner, true)["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["name"] == "Pi scoped child")
                .cloned()
        },
        Option::is_some,
    )
    .unwrap();
    assert_eq!(child["provider"], "pi_rpc");
    assert_eq!(child["created_by"], pin);
    assert_eq!(child["model"], MODEL);
    assert_eq!(child["effort"], "low");
    let child_id = child["id"].as_str().unwrap();
    post_prompt(
        bridge,
        owner,
        child_id,
        "op-pi-fixture-scoped-child",
        CHILD_PROMPT,
    );
    wait_until(
        "Pi child was never working while the provider awaited release",
        || digest(bridge, owner, child_id),
        |child| {
            child["working"] == true
                && child["turn_open"] == true
                && provider.count(CHILD_PROMPT) == 1
        },
    );
    let assert_activity = |expected| {
        let roster = bridge.roster(owner, true);
        let agents = roster["agents"].as_array().unwrap();
        let coordinator = agents.iter().find(|row| row["id"] == pin).unwrap();
        assert_eq!(coordinator["working"], false);
        assert_eq!(
            coordinator["surface_activity"]["agents_running"]
                .as_u64()
                .unwrap_or(0),
            0
        );
        let children: Vec<_> = agents
            .iter()
            .filter(|row| row["created_by"] == pin)
            .collect();
        assert_eq!(children.len(), 1);
        assert_eq!(children[0]["id"], child_id);
        assert_eq!(children[0]["working"], expected);
    };
    assert_activity(true);
    assert!(provider
        .first(CHILD_PROMPT)
        .tools
        .contains("mcp__build__open_review"));
    provider.finish_child();
    wait_until(
        "the Pi child never returned to an idle live session",
        || digest(bridge, owner, child_id),
        |child| child["working"] == false && child["turn_open"] == false,
    );
    wait_idle(bridge, owner, child_id, MODEL, "low");
    assert_activity(false);
    eprintln!("Pi fixture: coordinator-owned child reported working, then settled while reusable");
    child_id.to_owned()
}

fn assert_refuses_invalid_identity(
    root: &Path,
    exe: &Path,
    provider: &Provider,
    owner: &str,
    agent: &str,
    session: &Path,
) {
    let bytes = std::fs::read_to_string(session).unwrap();
    let (header, entries) = bytes.split_once('\n').unwrap();
    let mut record: Value = serde_json::from_str(header).unwrap();
    record["id"] = json!(uuid::Uuid::new_v4().to_string());
    let alternate = session.with_file_name("alternate.jsonl");
    std::fs::write(&alternate, format!("{record}\n{entries}")).unwrap();
    std::fs::set_permissions(&alternate, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::remove_file(session).unwrap();
    let prior = provider.total();
    for (operation, mismatch) in [
        ("op-pi-fixture-missing", false),
        ("op-pi-fixture-mismatched", true),
    ] {
        if mismatch {
            std::fs::write(session, format!("{record}\n{entries}")).unwrap();
            std::fs::set_permissions(session, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let bridge = Bridge::boot_native(root, exe.to_path_buf());
        post_prompt(&bridge, owner, agent, operation, "Pi fixture refusal");
        let state = wait_until(
            "invalid exact session did not refuse to start",
            || digest(&bridge, owner, agent),
            |state| !state["start_error"].is_null(),
        );
        assert!(state["start_error"]
            .as_str()
            .is_some_and(|error| error.contains("session")));
        assert_eq!(
            provider.total(),
            prior,
            "invalid session reached a provider"
        );
        shutdown_bridge(bridge, root);
    }
}
