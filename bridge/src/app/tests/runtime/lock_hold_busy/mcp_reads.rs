//! MCP socket timing on the realistic busy-state seed.
use super::*;
use crate::app::AppMutex;

mod cohort;
mod fixture;
use fixture::Fixture;

const REPORT_PREFIX: &str = "TASK771_MCP_READS ";
const TOOLS: [&str; 14] = [
    "list_task_dependents",
    "search_conversation",
    "read_review",
    "read_comment",
    "list_work",
    "list_workspaces",
    "read_conversation",
    "get_review",
    "get_task",
    "list_harnesses",
    "list_workspace_agents",
    "list_project_agents",
    "list_projects",
    "list_project_sources",
];
const BULK_TOOLS: [&str; 6] = [
    "list_tasks",
    "get_task",
    "search_conversation",
    "read_conversation",
    "get_review",
    "read_review",
];
const LIGHT_SQL_TOOLS: [&str; 2] = ["list_task_dependents", "read_comment"];

#[derive(Clone, Copy)]
enum Load {
    Readers,
    Busy,
    BusyWithTaskLists,
    BusyWithSaturatedSql,
}

impl Load {
    fn busy(self) -> bool {
        !matches!(self, Self::Readers)
    }

    fn task_lists(self) -> bool {
        matches!(self, Self::BusyWithTaskLists | Self::BusyWithSaturatedSql)
    }

    fn name(self) -> &'static str {
        match self {
            Self::Readers => "mixed_reads_only",
            Self::Busy => "busy_with_mixed_reads",
            Self::BusyWithTaskLists => "busy_with_list_tasks",
            Self::BusyWithSaturatedSql => "busy_with_four_heavy_sql_types",
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "release timing comparison: realistic seed, mixed read streams only"]
async fn mixed_mcp_reads_without_writers() {
    cohort::measure(Load::Readers).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "release timing regression: busy writers, status and RPC"]
async fn mixed_mcp_reads_with_busy_writers() {
    cohort::measure(Load::Busy).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "release timing regression: same busy cohort plus heavy list_tasks"]
async fn mixed_mcp_reads_with_busy_writers_and_task_lists() {
    cohort::measure(Load::BusyWithTaskLists).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "#771 release timing regression: concurrent bursts across four heavy SQL types"]
async fn mixed_mcp_reads_with_four_heavy_sql_types() {
    cohort::measure(Load::BusyWithSaturatedSql).await;
}

#[test]
#[ignore = "manual diagnostic: requires BST_MCP_TIMING_REPLAY recorded log"]
fn replay_recorded_busy_mcp_read_budgets() {
    let path = std::env::var_os("BST_MCP_TIMING_REPLAY")
        .expect("set BST_MCP_TIMING_REPLAY to a recorded mixed-cohort log");
    let log = std::fs::read_to_string(path).expect("recorded timing log is readable");
    let mut reports = log
        .lines()
        .filter_map(|line| line.split_once(REPORT_PREFIX).map(|(_, json)| json))
        .peekable();
    assert!(
        reports.peek().is_some(),
        "recorded log contains no {REPORT_PREFIX}JSON"
    );
    let fixture = Fixture::example();
    for recorded in reports {
        let report: Value = serde_json::from_str(recorded).expect("recorded timing JSON is valid");
        let load = [
            Load::Readers,
            Load::Busy,
            Load::BusyWithTaskLists,
            Load::BusyWithSaturatedSql,
        ]
        .into_iter()
        .find(|load| report["load"] == load.name())
        .expect("recorded report names a supported load");
        let background = cohort::background_load(load, &fixture);
        assert_measurements(&report["measurements"], load, &background);
    }
}

fn assert_measurements(measurements: &Value, load: Load, background: &[(BridgeAction, usize)]) {
    for tool in TOOLS
        .into_iter()
        .chain((!background.is_empty()).then_some("list_tasks"))
    {
        let mixed = if tool == "list_tasks" { 0 } else { AGENTS };
        let extra = background
            .iter()
            .find(|(action, _)| action.tool_name() == tool)
            .map_or(0, |(_, streams)| *streams);
        let control = if load.busy() && CONTROL_TOOLS.contains(&tool) {
            AGENTS
        } else {
            0
        };
        let count = (mixed + extra + control) * ROUNDS;
        assert_mcp_measurement(measurements, tool, count);
        let bulk = &measurements[format!("mcp.control:{tool}")]["read.bulk_wait"];
        if BULK_TOOLS.contains(&tool) {
            assert_eq!(bulk["count"], count, "{tool} combined SQL admission");
        } else {
            assert!(bulk.is_null(), "{tool} must bypass the combined SQL quota");
        }
    }
    if measurements.get("git.show").is_some() {
        assert_rpc_measurements(measurements);
    }
}

fn assert_mcp_measurement(measurements: &Value, tool: &str, count: usize) {
    let row = &measurements[format!("mcp.control:{tool}")];
    assert_read_samples(tool, row, count);
    assert_read_budget(tool, row);
}

fn assert_rpc_measurements(measurements: &Value) {
    for method in ["git.show", "tasks.review.get"] {
        let row = &measurements[method];
        assert_eq!(row["client.total"]["count"], RPC_SAMPLES, "{method}");
        assert_read_budget(method, row);
    }
}

fn assert_read_samples(tool: &str, row: &Value, count: usize) {
    for phase in [
        "client.total",
        "frame.total",
        "frame.pool_wait",
        "read.admission.total",
        "read.query.total",
        "read.run.total",
        "read.finish.total",
        "reply.serialization",
    ] {
        assert_eq!(row[phase]["count"], count, "{tool} {phase}");
    }
    if BULK_TOOLS.contains(&tool) || LIGHT_SQL_TOOLS.contains(&tool) {
        assert_eq!(
            row["read.class_wait"]["count"], count,
            "{tool} per-type admission"
        );
        assert_eq!(
            row["read.sql_wait"]["count"], count,
            "{tool} SQL acquisition"
        );
    }
    for phase in ["frame.held", "frame.lock_wait", "frame.permit_wait"] {
        assert_eq!(row[phase]["count"], count, "{tool} {phase}");
        assert_eq!(row[phase]["max_ms"], 0.0, "{tool} bypasses {phase}");
    }
}

fn assert_read_budget(tool: &str, row: &Value) {
    let latency = &row["client.total"];
    for percentile in ["p99_ms", "max_ms"] {
        let elapsed = latency[percentile]
            .as_f64()
            .expect("independent read caller latency is measured");
        assert!(
            elapsed <= MAX_BUSY_MCP_READ_RESPONSE_MS,
            "{tool} {percentile} exceeds {MAX_BUSY_MCP_READ_RESPONSE_MS}ms: {latency}"
        );
    }
}

async fn reply(client: &mut tokio::io::BufReader<tokio::net::UnixStream>, frame: Value) -> Value {
    client
        .get_mut()
        .write_all(format!("{frame}\n").as_bytes())
        .await
        .unwrap();
    let mut response = String::new();
    let bytes = tokio::time::timeout(REQUEST_PATIENCE, client.read_line(&mut response))
        .await
        .unwrap()
        .unwrap();
    assert!(bytes > 0, "real socket reply must complete");
    serde_json::from_str(&response).unwrap()
}

#[test]
fn focused_read_recipes_use_the_exact_independent_lane() {
    let fixture = Fixture::example();
    let cases = fixture.cases();
    assert_eq!(
        cases
            .iter()
            .map(BridgeAction::tool_name)
            .collect::<Vec<_>>(),
        TOOLS
    );
    for action in cases.into_iter().chain([fixture.task_list()]) {
        let frame = fixture.frame("coding-agent", &action);
        assert!(crate::app::mcp::is_independent_read(&frame));
        let mut reported = frame;
        reported["report"] = json!({"status":"blocked","summary":"report precedence"});
        assert!(!crate::app::mcp::is_independent_read(&reported));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn focused_read_recipes_return_saved_witnesses() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(root.path());
    let task = filed(&mut app, &project, "focused read task")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let dependent = filed(&mut app, &project, "focused dependent")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let workspace =
        crate::app::tests::project_agent::workspace(&mut app, &project, "focused-read-recipes");
    let selected = app.handle(req(
        "workspace.ensure_conversation",
        json!({"workspace_id":workspace}),
    ));
    assert_eq!(selected["ok"], true, "{selected}");
    let owner = selected["result"]["entity_id"].as_str().unwrap().to_owned();
    let added = app.handle(req("agent.add", json!({"entity_id":owner})));
    assert_eq!(added["ok"], true, "{added}");
    let agent = added["result"]["agent"]["id"].as_str().unwrap().to_owned();
    assert_eq!(primary_agent_id(&app, &owner), agent);
    let mut active = app.take_run(&owner).unwrap();
    seed_history(
        &mut active.agents.by_id_mut(&agent).unwrap().thread,
        HISTORY_ITEMS,
    );
    app.finish_run_mutation(owner.clone(), active).unwrap();
    let fixture = Fixture::seed(&mut app, &workspace, &task, &dependent, &owner, &agent);
    app.test_install_mcp_token(agent.clone(), format!("busy-token-{agent}"));
    app.delivery_queue.clear_queued();
    app.initialize_read_context();
    app.initialize_snapshot_projection();
    let state = Arc::new(AppMutex::new(app));
    let plane = ControlPlane::new(&state.lock().unwrap());
    let (client, daemon) = tokio::net::UnixStream::pair().unwrap();
    let server = tokio::spawn(handle_done_stream(state, daemon, plane));
    let mut client = tokio::io::BufReader::new(client);
    for action in fixture.cases().into_iter().chain([fixture.task_list()]) {
        let response = reply(&mut client, fixture.frame(&agent, &action)).await;
        fixture.assert_reply(&action, &response);
    }
    drop(client);
    server.await.unwrap();
}
