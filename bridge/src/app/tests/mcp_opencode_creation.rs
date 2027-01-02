use super::project_agent::{added_project, project_agent, rooted, workspace};
use super::tracker_tools::coding_agent;
use super::*;
use crate::app::AppMutex;
use crate::harness::installed::Readings;
use crate::mcp::DoneServer;
use crate::models::AgentProvider;

const MODEL: &str = "fixture/org/Fast:exact";
const PI_MODEL: &str = "fixture/org/Pi:exact";
const VARIANT: &str = "meditative";
const TOKEN: &str = "synthetic-opencode-creation-session";
const TOOLS: [&str; 2] = ["add_workspace_agent", "add_project_agent"];

enum Caller {
    Coordinator,
    Workspace,
}

struct Fixture {
    _repo_home: tempfile::TempDir,
    root: tempfile::TempDir,
    state: Arc<AppMutex>,
    readings: Arc<Readings>,
    agent: String,
    socket: String,
    workspace: String,
}

impl Fixture {
    async fn start(caller: Caller) -> Self {
        Self::with_harnesses(caller, true, false).await
    }

    async fn with_harnesses(caller: Caller, opencode: bool, pi_rpc: bool) -> Self {
        let (repo_home, repo) = init_repo();
        let root = tempfile::tempdir().unwrap();
        let readings = Readings::with_creation_fixtures(root.path(), opencode, pi_rpc);
        let mut app = rooted(root.path())
            .with_config(root.path().join("config.json"))
            .unwrap()
            .with_task_store(root.path().join("store"))
            .unwrap()
            .with_cli_readings(readings.clone());
        let project = added_project(&mut app, &repo);
        let workspace = workspace(&mut app, &project, "OpenCode workers");
        let (_, agent) = match caller {
            Caller::Coordinator => project_agent(&mut app, &project),
            Caller::Workspace => coding_agent(&mut app, &project, "Workspace caller"),
        };
        app.test_install_mcp_token(agent.clone(), TOKEN.into());
        let state = app.shared();
        let socket = root.path().join("mcp.sock").to_str().unwrap().to_owned();
        AppState::spawn_done_socket(state.clone(), socket.clone());
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !Path::new(&socket).exists() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        Self {
            _repo_home: repo_home,
            root,
            state,
            readings,
            agent,
            socket,
            workspace,
        }
    }

    async fn request(&self, method: &str, params: Value) -> Value {
        self.request_with_token(method, params, TOKEN).await
    }

    async fn request_with_token(&self, method: &str, params: Value, token: &'static str) -> Value {
        let frame = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}).to_string();
        let agent = self.agent.clone();
        let socket = self.socket.clone();
        tokio::task::spawn_blocking(move || {
            let mut output = Vec::new();
            DoneServer::for_owner(agent)
                .run_stdio_with_daemon(
                    frame.as_bytes(),
                    &mut output,
                    |_| {},
                    Some(&socket),
                    Some(token),
                )
                .unwrap();
            let reply: Value = serde_json::from_slice(&output).unwrap();
            reply["result"].clone()
        })
        .await
        .unwrap()
    }

    async fn call(&self, name: &str, mut arguments: Value) -> Value {
        if name == "add_workspace_agent" {
            arguments["workspace_id"] = json!(self.workspace);
        }
        self.request("tools/call", json!({"name":name,"arguments":arguments}))
            .await
    }

    fn publish(&self, complete: bool) {
        self.readings.publish_dynamic_offer(serde_json::from_value(json!({
            "id":"opencode", "label":"OpenCode", "discovery":{"state":"ready"}, "complete":complete,
            "providers":[{"id":"fixture","label":"Synthetic","availability":"available",
                "auth":"not_required","models":[{"id":MODEL,"label":"Fast fixture","efforts":[VARIANT]}]}]
        })).unwrap());
    }

    fn publish_pi(&self) {
        self.readings.publish_dynamic_offer(serde_json::from_value(json!({
            "id":"pi_rpc", "label":"Pi", "discovery":{"state":"ready"}, "complete":false,
            "providers":[{"id":"fixture","label":"Synthetic","availability":"available",
                "auth":"not_required","models":[{"id":PI_MODEL,"label":"Pi fixture","efforts":["low"]}]}]
        })).unwrap());
    }

    fn snapshot(
        &self,
    ) -> (
        Vec<crate::store::PersistedRun>,
        usize,
        usize,
        bool,
        Option<Vec<u8>>,
    ) {
        let app = self.state.lock().unwrap();
        (
            app.require_store().unwrap().load_all_runs().unwrap(),
            app.runs.len(),
            app.runs.values().map(|run| run.agents.iter().count()).sum(),
            app.delivery_queue.is_idle(),
            std::fs::read(self.root.path().join("config.json")).ok(),
        )
    }

    async fn refuses(&self, tool: &str, arguments: Value, why: &str) {
        let before = self.snapshot();
        let reply = self.call(tool, arguments).await;
        assert_eq!(reply["isError"], true, "{tool}: {reply}");
        assert!(
            reply["content"][0]["text"].as_str().unwrap().contains(why),
            "{tool}: {reply}"
        );
        assert_eq!(self.snapshot(), before, "{tool}: refusal had side effects");
    }

    async fn succeeds(&self, tool: &str, arguments: Value) -> Value {
        let reply = self.call(tool, arguments).await;
        assert_eq!(reply["isError"], false, "{tool}: {reply}");
        serde_json::from_str(reply["content"][0]["text"].as_str().unwrap()).unwrap()
    }
}

fn properties<'a>(inventory: &'a Value, name: &str) -> &'a Value {
    let tool = inventory["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == name)
        .unwrap();
    &tool["inputSchema"]["properties"]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_code_creation_schema_survives_late_discovery_and_rollback() {
    let f = Fixture::start(Caller::Coordinator).await;
    // The socket is bound before the read service captures its shared readings.
    // Finish a request before swapping in the legacy discovery fixture.
    let startup = f.request("tools/list", json!({})).await;
    f.state.lock().unwrap().cli_readings = Readings::inert();
    let legacy = f.request("tools/list", json!({})).await;
    f.state.lock().unwrap().cli_readings = f.readings.clone();
    let before = f.request("tools/list", json!({})).await;
    assert_eq!(
        startup, before,
        "restoring the readings restores the schema"
    );
    let initial_catalog = f.succeeds("list_harnesses", json!({})).await;
    f.publish(true);
    let ready = f.request("tools/list", json!({})).await;
    let catalog = f.succeeds("list_harnesses", json!({})).await;
    assert_eq!(initial_catalog["harnesses"], catalog["harnesses"]);
    assert_eq!(
        catalog["dynamic_harnesses_with_completeness"][0]["id"],
        "opencode"
    );
    for tool in TOOLS {
        let schema = properties(&ready, tool);
        let harnesses = schema["harness"]["enum"].as_array().unwrap();
        assert!(harnesses.contains(&json!("opencode")), "{tool}: {schema}");
        assert!(!harnesses.contains(&json!("pi_rpc")));
        assert_eq!(schema["effort"]["type"], "string");
        assert!(schema["effort"].get("enum").is_none());
    }
    assert_eq!(before, ready, "a client may cache its initial tools/list");
    f.state.lock().unwrap().cli_readings = Readings::inert();
    let rolled_back = f.request("tools/list", json!({})).await;
    assert_eq!(legacy, rolled_back);
    for tool in TOOLS {
        let schema = properties(&rolled_back, tool);
        assert!(!schema["harness"]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("opencode")));
        assert!(!schema["effort"]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!(VARIANT)));
        f.refuses(
            tool,
            json!({"name":"Stale request","harness":"opencode","model":MODEL,"effort":VARIANT}),
            "OpenCode is unavailable on this device",
        )
        .await;
        f.refuses(
            tool,
            json!({"name":"Disabled default","harness":"opencode"}),
            "OpenCode is unavailable on this device",
        )
        .await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saved_pi_choices_keep_their_device_gate_and_settings() {
    let f = Fixture::with_harnesses(Caller::Coordinator, false, true).await;
    f.publish_pi();
    {
        let mut app = f.state.lock().unwrap();
        app.default_harness = AgentProvider::Pi;
        app.project_agent = crate::models::ProjectAgentChoice {
            provider: Some(AgentProvider::Pi),
            model: Some(PI_MODEL.into()),
            effort: Some("low".into()),
        };
    }
    let worker = f
        .succeeds("add_project_agent", json!({"name":"Pi worker"}))
        .await;
    assert_eq!(worker["agent"]["provider"], "pi_rpc");
    assert_eq!(worker["agent"]["model"], PI_MODEL);
    assert_eq!(worker["agent"]["effort"], "low");
    let agent = f
        .succeeds("add_workspace_agent", json!({"name":"Pi agent"}))
        .await;
    assert_eq!(agent["agent"]["provider"], "pi_rpc");
    {
        let mut app = f.state.lock().unwrap();
        assert_eq!(app.default_harness, AgentProvider::Pi);
        assert_eq!(app.project_agent.provider, Some(AgentProvider::Pi));
        app.cli_readings = Readings::inert();
    }
    for tool in TOOLS {
        f.refuses(tool, json!({"name":"Unavailable Pi"}), "unavailable")
            .await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cached_terminal_harnesses_never_create_terminal_agents() {
    let f = Fixture::start(Caller::Coordinator).await;
    for tool in TOOLS {
        f.refuses(tool, json!({"name":"Old Pi","harness":"pi"}), "Pi")
            .await;
        for (old, new) in [("claude", "claude_adk"), ("codex", "codex_app_server")] {
            let reply = f
                .succeeds(tool, json!({"name":format!("Old {old}"), "harness":old}))
                .await;
            assert_eq!(reply["agent"]["provider"], new, "{reply:?}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_code_creation_admits_both_scopes_before_writing() {
    let f = Fixture::start(Caller::Coordinator).await;
    f.publish(false);
    for tool in TOOLS {
        f.refuses(
            tool,
            json!({"name":"Unknown model","harness":"opencode","model":"fixture/missing"}),
            "could not confirm this model",
        )
        .await;
        f.refuses(tool, json!({"name":"Unknown variant","harness":"opencode","model":MODEL,"effort":"imagined"}),
            "does not offer this effort").await;
        f.refuses(
            tool,
            json!({"name":"Wrong harness","harness":"codex_app_server","effort":VARIANT}),
            "invalid effort",
        )
        .await;
        f.refuses(
            tool,
            json!({"name":"Invalid effort type","harness":"opencode","model":MODEL,"effort":42}),
            "invalid effort",
        )
        .await;
    }
    for tool in TOOLS {
        let result = f
            .succeeds(
                tool,
                json!({"name":"Exact worker","harness":"opencode","model":MODEL,"effort":VARIANT}),
            )
            .await;
        assert_eq!(result["agent"]["provider"], "opencode");
        assert_eq!(result["agent"]["created_by"], f.agent);
        assert_eq!(result["agent"]["model"], MODEL);
        assert_eq!(result["agent"]["effort"], VARIANT);
    }
    f.publish(true);
    for tool in TOOLS {
        f.refuses(
            tool,
            json!({"name":"Removed model","harness":"opencode","model":"fixture/missing"}),
            "selected model is missing",
        )
        .await;
        let result = f
            .succeeds(tool, json!({"name":"Default worker","harness":"opencode"}))
            .await;
        assert_eq!(result["agent"]["provider"], "opencode");
        assert_eq!(result["agent"]["created_by"], f.agent);
        assert_eq!(result["agent"]["model"], "");
        assert_eq!(result["agent"]["effort"], "");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_code_creation_keeps_the_role_model_when_only_a_variant_is_named() {
    let f = Fixture::start(Caller::Coordinator).await;
    f.publish(true);
    f.state
        .lock()
        .unwrap()
        .settings_set(&json!({"role_models":[{
            "provider":"opencode","model":MODEL,"roles":["reviewer"],"capability":"generalist"
        }]}))
        .unwrap();
    for tool in TOOLS {
        let result = f
            .succeeds(
                tool,
                json!({"name":"Role reviewer","role":"reviewer","effort":VARIANT}),
            )
            .await;
        assert_eq!(result["agent"]["provider"], "opencode");
        assert_eq!(result["agent"]["model"], MODEL);
        assert_eq!(result["agent"]["effort"], VARIANT);
        assert_eq!(result["capability"], "generalist");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_code_creation_preserves_the_cold_project_coordinator_default() {
    let f = Fixture::start(Caller::Workspace).await;
    f.publish(true);
    {
        let mut app = f.state.lock().unwrap();
        app.settings_set(&json!({"project_agent":{"provider":"codex_app_server"}}))
            .unwrap();
        assert!(app
            .runs
            .values()
            .all(|run| !app.is_project_conversation_owner(&run.run.id.0)));
    }
    let tool = "add_project_agent";
    f.refuses(
        tool,
        json!({"name":"Invalid worker","harness":"opencode","model":"fixture/missing"}),
        "selected model is missing",
    )
    .await;
    let created = f
        .succeeds(
            tool,
            json!({"name":"Exact worker","harness":"opencode","model":MODEL,"effort":VARIANT}),
        )
        .await;
    let app = f.state.lock().unwrap();
    let owner = created["entity_id"].as_str().unwrap();
    let agents = &app.runs[owner].agents;
    let pin = agents.by_id(app.project_pin(owner).unwrap()).unwrap();
    let worker = agents
        .by_id(created["agent"]["id"].as_str().unwrap())
        .unwrap();
    assert_eq!(
        pin.choice.provider,
        crate::models::AgentProvider::CodexAppServer
    );
    assert_eq!(
        worker.choice.provider,
        crate::models::AgentProvider::OpenCode
    );
    assert_eq!(worker.choice.model.as_deref(), Some(MODEL));
    assert_eq!(worker.choice.effort.as_deref(), Some(VARIANT));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn creation_tools_follow_independent_device_opt_ins() {
    let cases = [(false, false), (true, false), (false, true), (true, true)];
    for (opencode, pi_rpc) in cases {
        for caller in [Caller::Coordinator, Caller::Workspace] {
            let f = Fixture::with_harnesses(caller, opencode, pi_rpc).await;
            check_creation_matrix(&f, opencode, pi_rpc).await;
        }
    }
}

async fn check_creation_matrix(f: &Fixture, opencode: bool, pi_rpc: bool) {
    let loading = f.request("tools/list", json!({})).await;
    if opencode {
        f.publish(false);
    }
    if pi_rpc {
        f.publish_pi();
    }
    let ready = f.request("tools/list", json!({})).await;
    assert_eq!(
        loading, ready,
        "clients can cache tools/list while models load"
    );

    let catalog = f.succeeds("list_harnesses", json!({})).await;
    let dynamic = catalog["dynamic_harnesses_with_completeness"].as_array();
    for (id, enabled) in [("opencode", opencode), ("pi_rpc", pi_rpc)] {
        assert_eq!(
            dynamic.is_some_and(|offers| offers.iter().any(|offer| offer["id"] == id)),
            enabled,
            "list_harnesses: {id}"
        );
    }

    let assignee = &properties(&ready, "assign_task")["assignee"]["properties"];
    for tool in TOOLS {
        assert_eq!(assignee["harness"], properties(&ready, tool)["harness"]);
        assert_creation_schema(properties(&ready, tool), opencode, pi_rpc);
        check_creation_call(f, tool, "opencode", MODEL, VARIANT, opencode).await;
        check_creation_call(f, tool, "pi_rpc", PI_MODEL, "low", pi_rpc).await;
        check_disallowed_choices(f, tool, opencode, pi_rpc).await;
    }

    check_independent_withdrawal(f, opencode, pi_rpc).await;
}

fn assert_creation_schema(schema: &Value, opencode: bool, pi_rpc: bool) {
    let harnesses = schema["harness"]["enum"].as_array().unwrap();
    assert_eq!(harnesses.contains(&json!("opencode")), opencode);
    assert_eq!(harnesses.contains(&json!("pi_rpc")), pi_rpc);
    for hidden in ["claude", "codex", "pi"] {
        assert!(!harnesses.contains(&json!(hidden)));
    }
    let label = schema["harness"]["description"].as_str().unwrap();
    assert!(!label.contains("TUI"));
    assert!(label.contains("codex_app_server — Codex"));
    assert!(label.contains("claude_adk — Claude Code"));
    assert_eq!(label.contains("pi_rpc — Pi"), pi_rpc);
    assert_eq!(schema["effort"].get("enum").is_none(), opencode || pi_rpc);
}

async fn check_disallowed_choices(f: &Fixture, tool: &str, opencode: bool, pi_rpc: bool) {
    f.refuses(
        tool,
        json!({"name":"Invalid static effort","harness":"codex_app_server","effort":VARIANT}),
        "invalid effort",
    )
    .await;
    if pi_rpc {
        f.refuses(
            tool,
            json!({"name":"Unknown Pi model","harness":"pi_rpc","model":"fixture/missing"}),
            "could not confirm this model",
        )
        .await;
        f.refuses(
            tool,
            json!({"name":"Invalid Pi effort","harness":"pi_rpc","model":PI_MODEL,"effort":"high"}),
            "does not offer this effort",
        )
        .await;
    }
    if opencode {
        f.refuses(tool, json!({"name":"Invalid OpenCode variant","harness":"opencode","model":MODEL,"effort":"low"}),
            "does not offer this effort").await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dynamic_creation_schema_requires_an_authenticated_session() {
    let f = Fixture::with_harnesses(Caller::Coordinator, true, true).await;
    let unauthorized = f
        .request_with_token("tools/list", json!({}), "invalid-session-token")
        .await;
    for tool in TOOLS {
        let schema = properties(&unauthorized, tool);
        let harnesses = schema["harness"]["enum"].as_array().unwrap();
        assert!(!harnesses.contains(&json!("pi_rpc")));
        assert!(!harnesses.contains(&json!("opencode")));
        for hidden in ["claude", "codex", "pi"] {
            assert!(!harnesses.contains(&json!(hidden)));
        }
    }
}

async fn check_independent_withdrawal(f: &Fixture, opencode: bool, pi_rpc: bool) {
    let current = Readings::with_creation_fixtures(f.root.path(), false, pi_rpc);
    f.state.lock().unwrap().cli_readings = current;
    for tool in TOOLS {
        check_creation_call(f, tool, "opencode", MODEL, VARIANT, false).await;
        if pi_rpc {
            let created = f
                .succeeds(tool, json!({"name":"Pi after disable","harness":"pi_rpc"}))
                .await;
            assert_eq!(created["agent"]["provider"], "pi_rpc");
        }
    }

    let current = Readings::with_creation_fixtures(f.root.path(), opencode, false);
    f.state.lock().unwrap().cli_readings = current;
    for tool in TOOLS {
        check_creation_call(f, tool, "pi_rpc", PI_MODEL, "low", false).await;
        if opencode {
            let created = f
                .succeeds(
                    tool,
                    json!({"name":"OpenCode after disable","harness":"opencode"}),
                )
                .await;
            assert_eq!(created["agent"]["provider"], "opencode");
        }
    }
}

async fn check_creation_call(
    f: &Fixture,
    tool: &str,
    harness: &str,
    model: &str,
    effort: &str,
    enabled: bool,
) {
    let arguments =
        json!({"name":format!("{harness} worker"),"harness":harness,"model":model,"effort":effort});
    if enabled {
        let result = f.succeeds(tool, arguments).await;
        assert_eq!(result["agent"]["provider"], harness);
        assert_eq!(result["agent"]["created_by"], f.agent);
        assert_eq!(result["agent"]["model"], model);
        assert_eq!(result["agent"]["effort"], effort);
    } else {
        f.refuses(tool, arguments, "unavailable on this device")
            .await;
        f.refuses(
            tool,
            json!({"name":"Disabled default","harness":harness}),
            "unavailable on this device",
        )
        .await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pi_creation_uses_the_ready_role_model_with_an_effort_override() {
    let f = Fixture::with_harnesses(Caller::Coordinator, false, true).await;
    f.publish_pi();
    f.state.lock().unwrap().settings_set(&json!({"role_models":[{
        "provider":AgentProvider::PiRpc,"model":PI_MODEL,"roles":["reviewer"],"capability":"generalist"
    }]})).unwrap();
    for tool in TOOLS {
        f.refuses(
            tool,
            json!({"name":"Pi invalid override","role":"reviewer","effort":"high"}),
            "does not offer this effort",
        )
        .await;
        let result = f
            .succeeds(
                tool,
                json!({"name":"Pi reviewer","role":"reviewer","effort":"low"}),
            )
            .await;
        assert_eq!(result["agent"]["provider"], "pi_rpc");
        assert_eq!(result["agent"]["model"], PI_MODEL);
        assert_eq!(result["agent"]["effort"], "low");
        assert_eq!(result["capability"], "generalist");
    }
}
