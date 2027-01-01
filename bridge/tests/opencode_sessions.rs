//! Native OpenCode plus the real Build frame handler, store and scoped MCP.

#![cfg(any(target_os = "linux", target_os = "macos"))]

#[path = "opencode_sessions/mcp_creation.rs"]
mod mcp_creation;
#[path = "project_bridge/native_fixture.rs"]
mod native_fixture;
mod project_bridge;
#[path = "opencode_sessions/subagents.rs"]
mod subagents;

use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use build_bridge::config::Channel;
use project_bridge::{init_repo, Bridge, PATIENCE};
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

const REPLY: &str = "OpenCode fixture replied through MCP.";
const REVIEWER_PROMPT: &str = "Answer the fixture using the supplied Build conversation.";
const EXECUTE: &str = r#"return await tools.build.post_thread_message({status:"Working",body:"OpenCode fixture replied through MCP."})"#;
const CHILD: &str = "BUILD_TEST_OPENCODE_SESSIONS_CHILD";
const ROOT_PREFIX: &str = "oc-sessions-";
const UNAVAILABLE: &str = "OpenCode is unavailable on this device.";

#[test]
#[ignore = "requires a native OpenCode install discoverable with only /usr/bin:/bin"]
fn production_discovers_opencode_and_resumes_chat() {
    run_in_clean_home("production");
}

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn privately_registered_opencode_handles_build_chat() {
    run_in_clean_home("session-only");
}

fn session_fixture(root: std::path::PathBuf, bridge_exe: std::path::PathBuf) {
    let provider = Provider::start();
    let repo = init_repo(&root);
    configure(&root, &provider.address, false);
    let bridge = Bridge::boot_native(&root, bridge_exe.clone());
    assert!(!advertises_picker(&bridge));
    let settings = bridge.call("settings.set", json!({"default_harness":"opencode"}));
    assert_eq!(
        settings["ok"], false,
        "session-only device default: {settings}"
    );
    let (owner, main) = create_agent(&bridge, &repo);
    eprintln!("session-only: initial explicit turn");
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
    let refused = bridge.call("agent.choose", json!({"entity_id":owner,"agent_id":main}));
    assert_eq!(refused["ok"], false, "session-only reset: {refused}");
    assert!(
        refused["error"].to_string().contains("exact OpenCode"),
        "{refused}"
    );
    assert_saved_choice(&bridge, &owner, &main, &chosen);
    eprintln!("session-only: turn after clearing effort");
    begin_chat(&bridge, &owner, &main, "op-opencode-fixture-default");
    wait_for(&bridge, &owner, &main, |page| count_replies(page) == 2);
    wait_for_idle(&bridge, &owner, &main, "");
    bridge.shutdown();

    // The reopened Build roster and native home are the same, while both
    // daemons and their private MCP bindings are new.
    eprintln!("session-only: restart and replay");
    let bridge = Bridge::boot_native(&root, bridge_exe);
    assert_saved_choice(&bridge, &owner, &main, &chosen);
    begin_chat(&bridge, &owner, &main, "op-opencode-fixture-default");
    let initial_page = bridge.ok(
        "thread.page",
        json!({
            "entity_id":owner,"agent_id":main,"limit":50
        }),
    );
    assert_eq!(count_replies(&initial_page), 2);
    eprintln!("session-only: follow-up after restart");
    begin_chat(&bridge, &owner, &main, "op-opencode-fixture-followup");
    wait_for(&bridge, &owner, &main, |page| count_replies(page) == 3);
    wait_for_idle(&bridge, &owner, &main, "");
    eprintln!("session-only: missing credentials");
    missing_credentials_are_actionable(&bridge, &owner);
    bridge.shutdown();
}

fn assert_saved_choice(bridge: &Bridge, owner: &str, id: &str, chosen: &Value) {
    let roster = bridge.roster(owner, true);
    let saved = roster["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .unwrap();
    assert_eq!(saved["model"], "fixture/fast");
    assert_eq!(saved["choice_revision"], chosen["choice_revision"]);
}

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn isolated_picker_discovers_the_native_catalog() {
    run_in_clean_home("picker");
}

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn dev_offer_launches_without_private_route_flags() {
    run_in_clean_home("dev-offer");
}

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn dev_discovery_uses_the_native_install_without_running_the_wrapper() {
    run_in_clean_home("dev-discover");
}

fn wrapper_first_on_path(root: &std::path::Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let bin = root.join("bin");
    std::fs::create_dir(&bin).unwrap();
    let wrapper = bin.join("opencode");
    let marker = root.join("wrapper-ran");
    std::fs::write(&wrapper, "#!/bin/sh\ntouch \"$HOME/wrapper-ran\"\nexit 1\n").unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::env::set_var(
        "PATH",
        std::env::join_paths([bin.as_path(), "/usr/bin".as_ref(), "/bin".as_ref()]).unwrap(),
    );
    (wrapper, marker)
}

fn dev_discovery_fixture(root: std::path::PathBuf, bridge_exe: std::path::PathBuf) {
    let (wrapper, marker) = wrapper_first_on_path(&root);
    let package =
        root.join(".local/share/mise/installs/opencode/latest/node_modules/@opencode/cli/bin");
    std::fs::create_dir_all(&package).unwrap();
    let native = std::env::var_os("BUILD_TEST_OPENCODE").unwrap();
    let installed = package.join("opencode.exe");
    std::os::unix::fs::symlink(native, &installed).unwrap();

    std::env::set_var("BRIDGE_OPENCODE_BIN", "auto");
    let (owner, agent, provider) = picker_fixture(root.clone(), bridge_exe.clone());
    assert!(!marker.exists());
    let prior_requests = provider.requests.load(Ordering::SeqCst);

    std::env::set_var("BRIDGE_OPENCODE_BIN", &wrapper);
    let bridge = Bridge::boot_native(&root, bridge_exe.clone());
    assert_unavailable(&bridge, &owner);
    bridge.shutdown();

    std::env::set_var("BRIDGE_OPENCODE_BIN", "off");
    let bridge = Bridge::boot_native(&root, bridge_exe);
    assert!(!advertises_picker(&bridge));
    assert_disabled_default_can_change(&bridge, &owner, &agent);
    bridge.shutdown();

    assert!(!marker.exists());
    assert_eq!(provider.requests.load(Ordering::SeqCst), prior_requests);
}

fn dev_offer_fixture(root: std::path::PathBuf, bridge_exe: std::path::PathBuf) {
    let (wrapper, marker) = wrapper_first_on_path(&root);

    // First prove that the dev override can discover, create and run the real
    // carrier, including a restart with a saved OpenCode default.
    let (owner, agent, provider) = picker_fixture(root.clone(), bridge_exe.clone());
    assert!(!marker.exists());
    let prior_requests = provider.requests.load(Ordering::SeqCst);

    for rejected in [
        wrapper.as_path(),
        std::path::Path::new("/usr/bin/true"),
        std::path::Path::new("off"),
    ] {
        std::env::set_var("BRIDGE_OPENCODE_BIN", rejected);
        let bridge = Bridge::boot_native(&root, bridge_exe.clone());
        let disabled = rejected == std::path::Path::new("off");
        if disabled {
            assert!(!advertises_picker(&bridge));
            let reply = bridge.ok("models.list", json!({"include_dynamic":true}));
            assert_eq!(reply["dynamic_harnesses"], json!([]));
            assert!(reply.get("dynamic_harnesses_with_completeness").is_none());
        } else {
            assert_unavailable(&bridge, &owner);
        }
        assert_eq!(
            bridge.ok("settings.get", json!({}))["default_harness"],
            "opencode"
        );
        let saved = bridge.ok("settings.set", json!({"watch_agent_filed_tasks":false}));
        assert_eq!(saved["default_harness"], "opencode");
        if disabled {
            assert_disabled_default_can_change(&bridge, &owner, &agent);
        }
        bridge.shutdown();
        assert!(!marker.exists());
        assert_eq!(provider.requests.load(Ordering::SeqCst), prior_requests);
    }
    eprintln!("dev offer disabled: {UNAVAILABLE} (0 provider requests)");
}

fn assert_unavailable(bridge: &Bridge, owner: &str) {
    let deadline = Instant::now() + PATIENCE;
    loop {
        let reply = bridge.ok("models.list", json!({"include_dynamic":true}));
        let offer = &reply["dynamic_harnesses_with_completeness"][0];
        if offer["id"] == "opencode" && offer["discovery"]["state"] == "error" {
            assert!(
                matches!(
                    offer["discovery"]["code"].as_str(),
                    Some("unsupported_version" | "unavailable")
                ),
                "{offer}"
            );
            assert_eq!(offer["providers"], json!([]));
            break;
        }
        assert!(
            Instant::now() < deadline,
            "missing OpenCode refusal: {reply}"
        );
        std::thread::sleep(Duration::from_millis(75));
    }
    let reply = bridge.call(
        "agent.add",
        json!({
            "entity_id":owner, "name":"Unavailable", "provider":"opencode", "model":"fixture/fast"
        }),
    );
    assert_eq!(reply["ok"], false, "{reply}");
}

fn assert_disabled_default_can_change(bridge: &Bridge, owner: &str, agent: &str) {
    let settings = bridge.ok("settings.set", json!({"default_harness":"claude_adk"}));
    assert_eq!(settings["default_harness"], "claude_adk");
    let roster = bridge.roster(owner, true);
    assert_eq!(roster["agents"][0]["id"], agent);
    assert_eq!(roster["agents"][0]["provider"], "opencode");
    assert_eq!(roster["agents"][0]["model"], "");
    bridge.ok("thread.post", json!({
        "entity_id":owner,"agent_id":agent,"operation_id":"op-opencode-disabled","body":"Fixture after disablement"
    }));
    let deadline = Instant::now() + PATIENCE;
    loop {
        let roster = bridge.roster(owner, true);
        let saved = &roster["agents"][0];
        if !saved["start_error"].is_null() {
            assert!(
                saved["start_error"]
                    .as_str()
                    .unwrap()
                    .starts_with(UNAVAILABLE),
                "{saved}"
            );
            assert_eq!(saved["provider"], "opencode");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "disabled OpenCode did not report a start refusal"
        );
        std::thread::sleep(Duration::from_millis(75));
    }
}

fn picker_fixture(
    root: std::path::PathBuf,
    binary: std::path::PathBuf,
) -> (String, String, Provider) {
    let provider = Provider::start();
    let repo = init_repo(&root);
    configure(&root, &provider.address, true);
    if std::env::var_os("BUILD_TEST_ENABLE_OPENCODE").is_some() {
        assert_private_picker_hidden_in_production(&root, binary.clone());
    }

    let bridge = Bridge::boot_native(&root, binary.clone());
    let legacy = bridge.ok("models.list", json!({}));
    assert!(legacy.get("dynamic_harnesses").is_none());
    assert!(legacy.get("dynamic_harnesses_with_completeness").is_none());

    let offer = wait_for_offer(&bridge, "fixture/fast");
    assert!(advertises_picker(&bridge));
    assert!(offered_model(&offer, "ollama/slow:fixture").is_none());
    let fast = offered_model(&offer, "fixture/fast").unwrap();
    assert!(fast["efforts"].as_array().unwrap().contains(&json!("low")));
    assert_eq!(provider.calls.load(Ordering::SeqCst), 0);
    test_project_default_and_variant(&bridge, &repo, &provider);
    eprintln!("picker: save OpenCode as the device fallback");
    let settings = bridge.ok("settings.set", json!({"default_harness":"opencode"}));
    assert_eq!(settings["default_harness"], "opencode");
    assert_default_catalog(&bridge);
    bridge.shutdown();

    eprintln!("picker: restart and create from the saved device fallback");
    let bridge = Bridge::boot_native(&root, binary);
    assert_eq!(
        bridge.ok("settings.get", json!({}))["default_harness"],
        "opencode"
    );
    wait_for_offer(&bridge, "fixture/fast");
    assert_default_catalog(&bridge);
    let other = root.join("other");
    std::fs::create_dir(&other).unwrap();
    let repo = init_repo(&other);
    let project = bridge.ok(
        "project.create",
        json!({"name":"Fallback","sources":[{"path":repo}]}),
    );
    let owner = bridge.ensure(project["project_id"].as_str().unwrap());
    let roster = bridge.roster(&owner, true);
    let agent = &roster["agents"][0];
    assert_eq!(agent["provider"], "opencode");
    assert_eq!(agent["model"], "");
    let id = agent["id"].as_str().unwrap().to_string();
    begin_chat(&bridge, &owner, &id, "op-opencode-device-fallback");
    let digest = wait_for_idle(&bridge, &owner, &id, "");
    assert_eq!(digest["active_model"], "fixture/z-default");
    assert_eq!(
        provider.models.lock().unwrap().last(),
        Some(&("z-default".to_owned(), None))
    );
    bridge.shutdown();
    (owner, id, provider)
}

fn assert_private_picker_hidden_in_production(root: &std::path::Path, binary: std::path::PathBuf) {
    let prod = Bridge::boot_native_for_channel(root, binary, build_bridge::config::Channel::Prod);
    assert!(!advertises_picker(&prod));
    let catalog = prod.ok("models.list", json!({"include_dynamic":true}));
    assert_eq!(catalog["dynamic_harnesses"], json!([]));
    assert!(catalog.get("dynamic_harnesses_with_completeness").is_none());
    prod.shutdown();
}

fn assert_default_catalog(bridge: &Bridge) {
    let legacy = bridge.ok("models.list", json!({}));
    let dynamic = bridge.ok("models.list", json!({"include_dynamic":true}));
    for reply in [&legacy, &dynamic] {
        assert_eq!(reply["default_provider"], "opencode");
        assert_eq!(reply["models"], json!([]));
        assert_eq!(reply["efforts"], json!([]));
        assert!(reply["providers"]
            .as_array()
            .unwrap()
            .iter()
            .all(|row| row["id"] != "opencode"));
    }
    assert!(legacy.get("dynamic_harnesses_with_completeness").is_none());
    assert_eq!(dynamic["dynamic_harnesses"], json!([]));
    assert_eq!(
        dynamic["dynamic_harnesses_with_completeness"][0]["id"],
        "opencode"
    );
}

fn wait_for_offer(bridge: &Bridge, model: &str) -> Value {
    let deadline = Instant::now() + PATIENCE;
    loop {
        let reply = bridge.ok("models.list", json!({"include_dynamic":true}));
        assert_eq!(reply["dynamic_harnesses"], json!([]));
        let offer = &reply["dynamic_harnesses_with_completeness"][0];
        if offered_model(offer, model).is_some() {
            assert_eq!(
                reply["dynamic_harnesses_with_completeness"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
            assert_eq!(offer["id"], "opencode");
            assert_eq!(offer["discovery"]["state"], "ready");
            assert_eq!(offer["complete"], false);
            assert!(offer.get("dropped_models").is_none());
            assert!(!reply.to_string().contains("synthetic-fixture"));
            return offer.clone();
        }
        assert!(
            Instant::now() < deadline,
            "native catalog did not load {model}: {offer}"
        );
        std::thread::sleep(Duration::from_millis(75));
    }
}

fn offered_model<'a>(offer: &'a Value, id: &str) -> Option<&'a Value> {
    offer["providers"]
        .as_array()?
        .iter()
        .flat_map(|provider| provider["models"].as_array().into_iter().flatten())
        .find(|model| model["id"] == id)
}

fn test_project_default_and_variant(bridge: &Bridge, repo: &std::path::Path, provider: &Provider) {
    let project = bridge.ok(
        "project.create",
        json!({"name":"Fixture","sources":[{"path":repo}]}),
    );
    let run = bridge.ok(
        "project.ensure_conversation",
        json!({
            "project_id":project["project_id"], "provider":"opencode"
        }),
    );
    let owner = run["run_id"].as_str().unwrap();
    let roster = bridge.roster(owner, true);
    let agent = &roster["agents"][0];
    assert_eq!(agent["provider"], "opencode");
    let id = agent["id"].as_str().unwrap();

    let turns = [
        (None, None, "z-default"),
        (Some("fixture/fast"), Some("low"), "fast"),
        (Some("fixture/fast"), None, "fast"),
        (None, None, "z-default"),
    ];
    for (turn, (saved, variant, active)) in turns.into_iter().enumerate() {
        if turn != 0 {
            let mut params = json!({"entity_id":owner,"agent_id":id});
            if let Some(model) = saved {
                params["model"] = json!(model);
            }
            if let Some(effort) = variant {
                params["effort"] = json!(effort);
            }
            let chosen = bridge.ok("agent.choose", params);
            assert_eq!(chosen["model"], json!(saved));
            assert_eq!(chosen["effort"], json!(variant));
        }
        begin_chat(bridge, owner, id, &format!("op-opencode-picker-{turn}"));
        let digest = wait_for_idle(bridge, owner, id, variant.unwrap_or_default());
        assert_eq!(digest["model"], saved.unwrap_or_default());
        assert_eq!(digest["active_model"], format!("fixture/{active}"));
        assert_provider_choice(provider, turn, active, variant);
        if turn == 1 {
            let offer = wait_for_offer(bridge, "fixture/fast");
            assert!(offered_model(&offer, "ollama/slow:fixture").is_none());
            provider.slow.add_permits(8);
            wait_for_offer(bridge, "ollama/slow:fixture");
        }
    }
}

fn assert_provider_choice(provider: &Provider, turn: usize, active: &str, variant: Option<&str>) {
    let observed = provider.models.lock().unwrap();
    assert_eq!(observed.len(), turn + 1, "{observed:?}");
    assert_eq!(
        observed[turn],
        (active.to_owned(), variant.map(str::to_owned))
    );
}

fn advertises_picker(bridge: &Bridge) -> bool {
    bridge.ok("session.hello", json!({}))["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("models.dynamicCatalog"))
}

#[test]
#[ignore = "private fixture child"]
fn opencode_sessions_child() {
    let Ok(scenario) = std::env::var(CHILD) else {
        return;
    };
    let root = fresh_child_home();
    #[cfg(target_os = "macos")]
    if scenario == "production" {
        native_fixture::install(&root, "BUILD_TEST_OPENCODE", ".opencode/bin/opencode");
    }
    let binary = std::env::var_os("BUILD_TEST_BRIDGE_BIN")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_build-bridge").into());
    match scenario.as_str() {
        "picker" => {
            picker_fixture(root, binary);
        }
        "dev-offer" => dev_offer_fixture(root, binary),
        "dev-discover" => dev_discovery_fixture(root, binary),
        "mcp-creation" => mcp_creation::fixture(root, binary, Channel::Dev),
        "production" => mcp_creation::fixture(root, binary, Channel::Prod),
        "session-only" => session_fixture(root, binary),
        "subagents" => subagents::fixture(root, binary),
        "subagent-lifecycle" => subagents::lifecycle_fixture(root, binary),
        "subagent-restart" => subagents::restart_fixture(root, binary),
        "project-subagent-git" | "project-subagent-folder" | "project-subagent-mixed" => {
            subagents::project_fixture(root, binary, &scenario)
        }
        _ => panic!("unknown isolated OpenCode fixture scenario"),
    }
}

fn fresh_child_home() -> std::path::PathBuf {
    let home = std::path::PathBuf::from(std::env::var_os("HOME").unwrap());
    assert_eq!(home.canonicalize().unwrap(), home);
    native_fixture::check_root(&home);
    assert!(home
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with(ROOT_PREFIX));
    for key in ["TMPDIR", "OPENCODE_TEST_HOME"] {
        assert_eq!(std::env::var_os(key).as_deref(), Some(home.as_os_str()));
    }
    assert_eq!(home.metadata().unwrap().permissions().mode() & 0o777, 0o700);
    assert!(
        home.read_dir().unwrap().next().is_none(),
        "fixture home must be fresh"
    );
    home
}

fn run_in_clean_home(scenario: &str) {
    let scratch = native_fixture::scratch();
    if let Some(home) = std::env::home_dir().and_then(|home| home.canonicalize().ok()) {
        assert!(
            !scratch.starts_with(home),
            "fixture TMPDIR must be outside the caller's home"
        );
    }
    let root = tempfile::Builder::new()
        .prefix(ROOT_PREFIX)
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir_in(scratch)
        .unwrap();
    let home = root.path().canonicalize().unwrap();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--ignored",
            "--exact",
            "opencode_sessions_child",
            "--nocapture",
        ])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &home)
        .env("TMPDIR", &home)
        .env("OPENCODE_TEST_HOME", &home)
        .env("BRIDGE_PI_BIN", "off")
        .env(CHILD, scenario)
        .env("OPENCODE_DISABLE_MODELS_FETCH", "1")
        .env("OPENCODE_DISABLE_FILEWATCHER", "1");
    #[cfg(target_os = "macos")]
    if scenario == "production" {
        command.env(
            "BUILD_TEST_OPENCODE",
            std::env::var_os("BUILD_TEST_OPENCODE").unwrap(),
        );
    }
    if scenario != "production" {
        let native = std::env::var_os("BUILD_TEST_OPENCODE").expect("set the native binary path");
        if scenario == "dev-discover" {
            command.env("BUILD_TEST_OPENCODE", native);
        } else if scenario == "dev-offer" {
            command.env("BRIDGE_OPENCODE_BIN", native);
        } else {
            command
                .env("BUILD_TEST_ENABLE_OPENCODE", "1")
                .env("BUILD_TEST_OPENCODE", native);
        }
    }
    if matches!(scenario, "picker" | "mcp-creation") {
        command.env("BUILD_TEST_ENABLE_OPENCODE_PICKER", "1");
    }
    if let Some(binary) = std::env::var_os("BUILD_TEST_BRIDGE_BIN") {
        command.env("BUILD_TEST_BRIDGE_BIN", binary);
    }
    let result = command.status().unwrap();
    assert!(result.success(), "isolated OpenCode app fixture failed");
}

fn configure(root: &std::path::Path, address: &str, picker: bool) {
    let config = root.join(".config/opencode");
    std::fs::create_dir_all(&config).unwrap();
    let mut settings = json!({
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
    if picker {
        settings["model"] = json!("fixture/z-default");
        settings["providers"]["fixture"]["models"]["z-default"] =
            json!({"name":"Z default fixture","capabilities":{"tools":true}});
        settings["providers"]["ollama"] = json!({"settings":{"baseURL":format!("{address}/v1")}});
    }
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

fn wait_for_idle(bridge: &Bridge, owner: &str, id: &str, effort: &str) -> Value {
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
            return agent.clone();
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
    requests: Arc<AtomicUsize>,
    models: ModelRequests,
    slow: Arc<Semaphore>,
    creation_script: Arc<Mutex<Option<String>>>,
    next_turn: NextTurn,
    _runtime: tokio::runtime::Runtime,
}

type NextTurn = Arc<Mutex<Option<(std::sync::mpsc::Sender<Value>, bool)>>>;
type ModelRequests = Arc<Mutex<Vec<(String, Option<String>)>>>;

#[derive(Clone)]
struct ProviderState {
    calls: Arc<AtomicUsize>,
    models: ModelRequests,
    slow: Arc<Semaphore>,
    creation_script: Arc<Mutex<Option<String>>>,
    next_turn: NextTurn,
}

impl Provider {
    fn observe_next_turn(&self, hold: bool) -> std::sync::mpsc::Receiver<Value> {
        let (sender, receiver) = std::sync::mpsc::channel();
        assert!(self
            .next_turn
            .lock()
            .unwrap()
            .replace((sender, hold))
            .is_none());
        receiver
    }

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
        let requests = Arc::new(AtomicUsize::new(0));
        let models = Arc::new(Mutex::new(Vec::new()));
        let slow = Arc::new(Semaphore::new(0));
        let creation_script = Arc::new(Mutex::new(None));
        let next_turn = NextTurn::default();
        let server = Router::new()
            .route("/v1/chat/completions", post(chat))
            .route("/api/tags", get(slow_tags))
            .route("/api/show", post(slow_show))
            .layer(middleware::from_fn_with_state(
                requests.clone(),
                count_request,
            ))
            .with_state(ProviderState {
                calls: calls.clone(),
                models: models.clone(),
                slow: slow.clone(),
                creation_script: creation_script.clone(),
                next_turn: next_turn.clone(),
            });
        runtime.spawn(async move { axum::serve(socket, server).await.unwrap() });
        Self {
            address,
            calls,
            requests,
            models,
            slow,
            creation_script,
            next_turn,
            _runtime: runtime,
        }
    }
}

async fn count_request(
    State(requests): State<Arc<AtomicUsize>>,
    request: Request,
    next: Next,
) -> Response {
    requests.fetch_add(1, Ordering::SeqCst);
    next.run(request).await
}

async fn slow_tags(State(state): State<ProviderState>) -> Json<Value> {
    let _gate = state.slow.acquire().await.unwrap();
    Json(json!({"models":[{
        "name":"Slow fixture", "model":"slow:fixture", "modified_at":"2026-01-01",
        "size":10,"digest":"synthetic","details":{
            "format":"gguf","family":"fictional","parameter_size":"1B","quantization_level":"none"
        }
    }]}))
}

async fn slow_show() -> Json<Value> {
    Json(
        json!({"capabilities":["completion","tools"],"model_info":{"fixture.context_length":4096}}),
    )
}

async fn observe_turn(state: &ProviderState, input: &Value) {
    let observed = state.next_turn.lock().unwrap().take();
    if let Some((sender, hold)) = observed {
        sender.send(input.clone()).unwrap();
        if hold {
            std::future::pending::<()>().await;
        }
    }
}

async fn chat(State(state): State<ProviderState>, Json(input): Json<Value>) -> Response {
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
    let prompt = last.filter(|message| can_execute && message["role"] == "user");
    if prompt.is_some() {
        observe_turn(&state, &input).await;
    }
    let script = prompt.and_then(|message| {
        let content = message["content"].to_string();
        if content.contains(REVIEWER_PROMPT) {
            Some(EXECUTE.to_owned())
        } else if content.contains(mcp_creation::CREATE_PROMPT) {
            state.creation_script.lock().unwrap().clone()
        } else {
            None
        }
    });
    let (delta, finish) = if let Some(script) = script {
        let index = state.calls.fetch_add(1, Ordering::SeqCst);
        state.models.lock().unwrap().push((
            input["model"].as_str().unwrap().into(),
            input["reasoning_effort"].as_str().map(str::to_owned),
        ));
        (
            json!({"tool_calls":[{"index":0,"id":format!("call_fixture_{index}"),"type":"function",
            "function":{"name":"execute","arguments":json!({"code":script}).to_string()}}]}),
            "tool_calls",
        )
    } else {
        (json!({"content":"Synthetic model output."}), "stop")
    };
    let chunk = |delta: Value, finish: Value| {
        json!({
            "id":"fixture","object":"chat.completion.chunk","model":input["model"],"created":1,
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
