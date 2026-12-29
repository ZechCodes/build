use super::project_agent::{added_project, project_agent, rooted, workspace};
use super::tracker_tools::coding_agent;
use super::*;
use crate::app::AppMutex;
use crate::harness::installed::Readings;
use crate::mcp::DoneServer;

const MODEL: &str = "fixture/org/Fast:exact";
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
        let (repo_home, repo) = init_repo();
        let root = tempfile::tempdir().unwrap();
        let readings = Readings::with_fixture_opencode(root.path());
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
                    Some(TOKEN),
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
    f.state.lock().unwrap().cli_readings = Readings::inert();
    let legacy = f.request("tools/list", json!({})).await;
    f.state.lock().unwrap().cli_readings = f.readings.clone();
    let before = f.request("tools/list", json!({})).await;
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
