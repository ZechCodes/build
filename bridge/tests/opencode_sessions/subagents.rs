use super::*;

const PARENT_PROMPT: &str = "Launch the fixture subagent.";
const PROJECT_PARENT_PROMPT: &str = "Launch the project fixture subagent.";
const CHILD_PROMPT: &str = "Inspect the synthetic fixture.";
const CHILD_TITLE: &str = "Inspect fixture project";
const CHILD_MODEL: &str = "fixture/gpt-6-luna";
const LIFECYCLE_PROMPT: &str = "Launch the fixture lifecycle group.";
const FAIL_PROMPT: &str = "Return the fixture provider failure.";
const FAIL_TITLE: &str = "Check a missing fixture";
const STOP_PROMPT: &str = "Hold the fixture child until Stop.";
const STOP_TITLE: &str = "Hold a fixture child";
const BULK_PROMPT: &str = "Launch the fixture history group.";
const BULK_CHILD_PROMPT: &str = "Complete the fixture history item.";
const BULK_CHILDREN: usize = 18;
const RESTART_PROMPT: &str = "Launch the fixture restart group.";
const NESTED_PROMPT: &str = "Launch a native nested fixture child.";
const NESTED_TITLE: &str = "Parent of nested fixture";
const RESTART_CHILD_PROMPT: &str = "Hold the fixture child through restart.";
const RESTART_TITLE: &str = "Hold a nested fixture child";
const RESUME_PROMPT: &str = "Report the fixture after restart.";

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn native_subagent_outlives_the_parent_turn_in_build_activity() {
    run_in_clean_home("subagents");
}

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn native_subagents_settle_and_stop_independently_after_the_parent_turn() {
    run_in_clean_home("subagent-lifecycle");
}

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn native_subagent_history_keeps_more_than_sixteen_and_reopens_a_nested_child() {
    run_in_clean_home("subagent-restart");
}

#[test]
#[ignore = "requires BUILD_TEST_OPENCODE pointing to a native OpenCode binary"]
fn native_subagent_appears_in_a_project_worker_roster() {
    for scenario in [
        "project-subagent-git",
        "project-subagent-folder",
        "project-subagent-mixed",
    ] {
        run_in_clean_home(scenario);
    }
}

pub(super) fn project_fixture(
    root: std::path::PathBuf,
    binary: std::path::PathBuf,
    scenario: &str,
) {
    let provider = SubagentProvider::start();
    configure(&root, &provider.address, false);
    add_child_model(&root);
    let sources = project_sources(&root, scenario);
    let bridge = Bridge::boot_native(&root, binary);
    let project = bridge.ok(
        "project.create",
        json!({"name":"Fixture","sources":sources}),
    );
    let run = bridge.ensure(project["project_id"].as_str().unwrap());
    let agent = add_parent(&bridge, &run);
    post_prompt(
        &bridge,
        &run,
        &agent,
        "op-project-subagent",
        PROJECT_PARENT_PROMPT,
    );

    let running = project_worker_digest(&bridge, &run, &agent, |row| {
        row["turn_open"] == false && row["surface_activity"]["agents_running"] == 1
    });
    assert_eq!(provider.child_started.load(Ordering::SeqCst), 1);
    assert_eq!(running["working"], true);
    assert_compact_project_roster(&bridge, &run, &agent);
    provider.release.add_permits(1);
    let settled = project_worker_digest(&bridge, &run, &agent, |row| {
        row["turn_open"] == false
            && row["working"] == false
            && row["surface_activity"]["agents_running"] == 0
    });

    assert_eq!(
        child(&running, CHILD_TITLE)["label"],
        "explore",
        "project worker lost its native child detail: {}",
        json!({"running": running, "settled": settled}),
    );
    assert_project_child_lifecycle(&running, &settled);
    bridge.shutdown();
}

fn project_sources(root: &std::path::Path, scenario: &str) -> Vec<Value> {
    let plain = root.join("plain source");
    std::fs::create_dir(&plain).unwrap();
    let primary = if scenario == "project-subagent-folder" {
        plain.clone()
    } else {
        init_repo(root)
    };
    let mut sources = vec![json!({"path":primary})];
    if scenario == "project-subagent-mixed" {
        sources.push(json!({"path":plain}));
    }
    sources
}

fn assert_compact_project_roster(bridge: &Bridge, run: &str, agent: &str) {
    let roster = bridge.roster(run, true);
    assert_ne!(roster["pinned_agent_id"], agent);
    let worker = project_worker(&roster, agent);
    assert_eq!(worker["project_role"], "worker");
    assert_eq!(worker["surface_activity"]["agents_running"], 1);
    assert!(worker.get("surfaces").is_none());
    let legacy = bridge.roster(run, false);
    assert!(!legacy["agents"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["id"] == agent));
}

fn project_worker_digest(
    bridge: &Bridge,
    run: &str,
    agent: &str,
    ready: impl Fn(&Value) -> bool,
) -> Value {
    let deadline = Instant::now() + PATIENCE;
    loop {
        let roster = bridge.ok(
            "agent.list",
            json!({
                "entity_id":run, "include_project_workers":true, "include_surfaces":true
            }),
        );
        let row = project_worker(&roster, agent);
        if ready(row) {
            return row.clone();
        }
        assert!(
            Instant::now() < deadline,
            "project worker did not reach expected activity: {row}"
        );
        std::thread::sleep(Duration::from_millis(75));
    }
}

fn project_worker<'a>(roster: &'a Value, agent: &str) -> &'a Value {
    roster["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == agent)
        .unwrap()
}

fn assert_project_child_lifecycle(running: &Value, settled: &Value) {
    let live = child(running, CHILD_TITLE);
    assert_eq!(live["state"], "running");
    assert_eq!(live["model"], CHILD_MODEL);
    assert!(live["started_at"].is_u64());
    let finished = child(settled, CHILD_TITLE);
    assert_eq!(finished["id"], live["id"]);
    assert_eq!(finished["state"], "done");
    assert!(finished["duration_ms"].as_u64().is_some_and(|ms| ms > 0));
}

pub(super) fn fixture(root: std::path::PathBuf, binary: std::path::PathBuf) {
    let provider = SubagentProvider::start();
    let (bridge, workspace, run, agent) = prepare_run(&root, binary, &provider);
    post_prompt(&bridge, &run, &agent, "op-subagents", PARENT_PROMPT);
    let deadline = Instant::now() + PATIENCE;
    while provider.child_started.load(Ordering::SeqCst) == 0 {
        assert!(
            Instant::now() < deadline,
            "native subagent never called its model"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    let running = observe_digest(&bridge, &workspace, &agent, |digest| {
        digest["state"] == "live"
            && digest["turn_open"] == false
            && digest["surfaces"]["subagents"][0]["state"] == "running"
    });
    let compact = compact_digest(&bridge, &run, &agent);
    provider.release.add_permits(1);
    let settled = observe_digest(&bridge, &workspace, &agent, |digest| {
        matches!(
            digest["surfaces"]["subagents"][0]["state"].as_str(),
            Some("done" | "completed")
        ) && digest["turn_open"] == false
    });

    assert_eq!(
        compact["surface_activity"]["agents_running"],
        1,
        "missing compact subagent activity: {}",
        json!({"running": running, "settled": settled, "compact": compact}),
    );
    assert_child_lifecycle(&running, &settled);
    bridge.shutdown();
}

fn assert_child_lifecycle(running: &Value, settled: &Value) {
    assert_eq!(running["surface_activity"]["agents_running"], 1);
    assert_eq!(running["turn_open"], false);
    let child = &running["surfaces"]["subagents"][0];
    assert_eq!(child["state"], "running");
    assert_eq!(child["label"], "general");
    assert_eq!(child["description"], CHILD_TITLE);
    assert_eq!(child["model"], CHILD_MODEL);
    assert!(child["started_at"].as_u64().is_some());
    assert!(child["duration_ms"].is_null());

    let finished = &settled["surfaces"]["subagents"][0];
    assert_eq!(finished["id"], child["id"]);
    assert_eq!(finished["state"], "done");
    assert!(finished["duration_ms"].as_u64().is_some_and(|ms| ms > 0));
    assert_eq!(finished["tokens"], 18);
    assert_eq!(settled["surface_activity"]["agents_running"], 0);
}

pub(super) fn lifecycle_fixture(root: std::path::PathBuf, binary: std::path::PathBuf) {
    let provider = SubagentProvider::start();
    let (bridge, workspace, run, agent) = prepare_run(&root, binary, &provider);
    post_prompt(
        &bridge,
        &run,
        &agent,
        "op-subagents-lifecycle",
        LIFECYCLE_PROMPT,
    );
    let concurrent = required_digest(&bridge, &workspace, &agent, |digest| {
        digest["turn_open"] == false
            && has_state(digest, CHILD_TITLE, "running")
            && has_state(digest, STOP_TITLE, "running")
            && has_state(digest, FAIL_TITLE, "failed")
    });
    assert_eq!(concurrent["surface_activity"]["agents_running"], 2);
    let compact = compact_digest(&bridge, &run, &agent);
    assert_eq!(compact["surface_activity"]["agents_running"], 2);
    assert!(compact.get("surfaces").is_none());
    assert_ne!(
        child(&concurrent, CHILD_TITLE)["id"],
        child(&concurrent, STOP_TITLE)["id"]
    );

    provider.release.add_permits(1);
    let mixed = required_digest(&bridge, &workspace, &agent, |digest| {
        digest["can_interrupt"] == true
            && has_state(digest, CHILD_TITLE, "done")
            && has_state(digest, FAIL_TITLE, "failed")
            && has_state(digest, STOP_TITLE, "running")
    });
    assert_eq!(mixed["turn_open"], false);
    assert_eq!(mixed["surface_activity"]["agents_running"], 1);
    assert_eq!(child(&mixed, CHILD_TITLE)["tokens"], 18);
    assert!(child(&mixed, FAIL_TITLE)["duration_ms"].is_u64());
    stop(&bridge, &run, &agent, &mixed);

    let settled = required_digest(&bridge, &workspace, &agent, |digest| {
        has_state(digest, STOP_TITLE, "failed") && digest["surface_activity"]["agents_running"] == 0
    });
    let stopped = child(&settled, STOP_TITLE);
    assert_eq!(stopped["id"], child(&mixed, STOP_TITLE)["id"]);
    assert!(stopped["duration_ms"].as_u64().is_some_and(|ms| ms > 0));
    assert!(
        stopped["tokens"].is_null(),
        "the stopped provider was never released"
    );
    bridge.shutdown();
}

pub(super) fn restart_fixture(root: std::path::PathBuf, binary: std::path::PathBuf) {
    let provider = SubagentProvider::start();
    let (bridge, workspace, run, agent) = prepare_run(&root, binary.clone(), &provider);
    post_prompt(&bridge, &run, &agent, "op-subagents-history", BULK_PROMPT);
    let history = required_digest(&bridge, &workspace, &agent, |digest| {
        (0..BULK_CHILDREN).all(|index| has_state(digest, &bulk_title(index), "done"))
    });
    let history_ids = children(&history)
        .iter()
        .map(|row| row["id"].as_str().unwrap().to_owned())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(history_ids.len(), BULK_CHILDREN);

    post_prompt(&bridge, &run, &agent, "op-subagents-hold", RESTART_PROMPT);
    let held = required_digest(&bridge, &workspace, &agent, |digest| {
        provider.restart_started.load(Ordering::SeqCst) == 1
            && has_state(digest, provider.restart_title(), "running")
            && digest["turn_open"] == false
    });
    assert_eq!(provider.restart_started.load(Ordering::SeqCst), 1);
    let title = provider.restart_title();
    let held_id = child(&held, title)["id"].clone();
    if provider.nested_supported.load(Ordering::SeqCst) {
        assert_ne!(child(&held, NESTED_TITLE)["id"], held_id);
        assert_eq!(children(&held).len(), BULK_CHILDREN + 2);
    }
    bridge.shutdown();

    let bridge = Bridge::boot_native(&root, binary);
    post_prompt(&bridge, &run, &agent, "op-subagents-reopen", RESUME_PROMPT);
    wait_for(&bridge, &run, &agent, |page| {
        page["items"].as_array().unwrap().iter().any(|item| {
            item["data"]["operation_id"] == "op-subagents-reopen"
                && item["data"]["delivery_status"] == "seen"
        })
    });
    let reopened = required_digest(&bridge, &workspace, &agent, |digest| {
        child(digest, title)["id"] == held_id && digest["turn_open"] == false
    });
    assert_eq!(reopened["surface_activity"]["agents_running"], 0);
    assert_eq!(
        compact_digest(&bridge, &run, &agent)["surface_activity"]["agents_running"],
        0
    );
    assert_eq!(child(&reopened, title)["id"], held_id);
    assert_eq!(child(&reopened, title)["state"], "failed");
    assert!(child(&reopened, title)["duration_ms"].is_null());
    assert_eq!(
        children(&reopened)
            .iter()
            .filter(|row| row["id"] == held_id)
            .count(),
        1
    );
    assert!(history_ids.iter().all(|id| children(&reopened)
        .iter()
        .any(|row| row["id"] == id.as_str() && row["state"] == "done")));
    assert_eq!(provider.restart_started.load(Ordering::SeqCst), 1);
    bridge.shutdown();
}

fn prepare_run(
    root: &std::path::Path,
    binary: std::path::PathBuf,
    provider: &SubagentProvider,
) -> (Bridge, String, String, String) {
    configure(root, &provider.address, false);
    add_child_model(root);
    let repo = init_repo(root);
    let bridge = Bridge::boot_native(root, binary);
    let (workspace, run) = new_run(&bridge, &repo);
    let agent = add_parent(&bridge, &run);
    (bridge, workspace, run, agent)
}

fn add_parent(bridge: &Bridge, run: &str) -> String {
    bridge.ok(
        "agent.add",
        json!({"entity_id":run,"name":"Native parent","provider":"opencode","model":"fixture/fast"}),
    )["agent"]["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn post_prompt(bridge: &Bridge, run: &str, agent: &str, operation: &str, body: &str) {
    bridge.ok(
        "thread.post",
        json!({
            "entity_id":run,"agent_id":agent,"operation_id":operation,"body":body
        }),
    );
}

fn stop(bridge: &Bridge, run: &str, agent: &str, digest: &Value) {
    bridge.ok(
        "agent.interrupt",
        json!({
            "entity_id":run,"agent_id":agent,
            "conversation_id":digest["conversation_id"],"thread_id":digest["thread_id"],
        }),
    );
}

fn compact_digest(bridge: &Bridge, run: &str, agent: &str) -> Value {
    bridge.roster(run, false)["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == agent)
        .unwrap()
        .clone()
}

fn children(digest: &Value) -> &[Value] {
    digest["surfaces"]["subagents"]
        .as_array()
        .map_or(&[], Vec::as_slice)
}

fn child<'a>(digest: &'a Value, title: &str) -> &'a Value {
    children(digest)
        .iter()
        .find(|row| row["description"] == title)
        .unwrap_or(&Value::Null)
}

fn has_state(digest: &Value, title: &str, state: &str) -> bool {
    child(digest, title)["state"] == state
}

fn bulk_title(index: usize) -> String {
    format!("Inspect history item {index}")
}

fn add_child_model(root: &std::path::Path) {
    let config = root.join(".config/opencode/opencode.json");
    let mut contents: Value = serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap();
    contents["providers"]["fixture"]["models"]["gpt-6-luna"] =
        json!({"name":"Fixture Luna","capabilities":{"tools":true}});
    std::fs::write(config, contents.to_string()).unwrap();
}

fn new_run(bridge: &Bridge, repo: &std::path::Path) -> (String, String) {
    let project = bridge.ok(
        "project.create",
        json!({"name":"Fixture","sources":[{"path":repo}]}),
    );
    let workspace = bridge.ok(
        "workspace.create",
        json!({"project_id":project["project_id"],"name":"subagent-fixture","isolation":"worktree"}),
    );
    let run = bridge.ok(
        "workspace.ensure_conversation",
        json!({"workspace_id":workspace["workspace_id"]}),
    )["run_id"]
        .as_str()
        .unwrap()
        .to_owned();
    (workspace["workspace_id"].as_str().unwrap().to_owned(), run)
}

fn observe_digest(
    bridge: &Bridge,
    workspace: &str,
    agent: &str,
    ready: impl Fn(&Value) -> bool,
) -> Value {
    observe_digest_until(bridge, workspace, agent, Duration::from_secs(7), ready)
}

fn required_digest(
    bridge: &Bridge,
    workspace: &str,
    agent: &str,
    ready: impl Fn(&Value) -> bool,
) -> Value {
    let digest = observe_digest_until(bridge, workspace, agent, PATIENCE, &ready);
    assert!(
        ready(&digest),
        "subagent observations did not settle: {digest}"
    );
    digest
}

fn observe_digest_until(
    bridge: &Bridge,
    workspace: &str,
    agent: &str,
    patience: Duration,
    ready: impl Fn(&Value) -> bool,
) -> Value {
    let deadline = Instant::now() + patience;
    loop {
        let view = bridge.ok(
            "workspace.get",
            json!({"workspace_id":workspace,"agent_id":agent,"thread_limit":1}),
        );
        let digest = view["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["id"] == agent)
            .unwrap();
        if ready(digest) || Instant::now() >= deadline {
            return digest.clone();
        }
        std::thread::sleep(Duration::from_millis(75));
    }
}

struct SubagentProvider {
    address: String,
    child_started: Arc<AtomicUsize>,
    release: Arc<Semaphore>,
    restart_started: Arc<AtomicUsize>,
    nested_supported: Arc<std::sync::atomic::AtomicBool>,
    _runtime: tokio::runtime::Runtime,
}

#[derive(Clone)]
struct ChildRequests {
    child_started: Arc<AtomicUsize>,
    release: Arc<Semaphore>,
    restart_started: Arc<AtomicUsize>,
    nested_supported: Arc<std::sync::atomic::AtomicBool>,
    hold: Arc<Semaphore>,
}

impl SubagentProvider {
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
        let child_started = Arc::new(AtomicUsize::new(0));
        let release = Arc::new(Semaphore::new(0));
        let restart_started = Arc::new(AtomicUsize::new(0));
        let nested_supported = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let server = Router::new()
            .route("/v1/chat/completions", post(child_chat))
            .with_state(ChildRequests {
                child_started: child_started.clone(),
                release: release.clone(),
                restart_started: restart_started.clone(),
                nested_supported: nested_supported.clone(),
                hold: Arc::new(Semaphore::new(0)),
            });
        runtime.spawn(async move { axum::serve(socket, server).await.unwrap() });
        Self {
            address,
            child_started,
            release,
            restart_started,
            nested_supported,
            _runtime: runtime,
        }
    }

    fn restart_title(&self) -> &'static str {
        if self.nested_supported.load(Ordering::SeqCst) {
            RESTART_TITLE
        } else {
            NESTED_TITLE
        }
    }
}

async fn child_chat(State(state): State<ChildRequests>, Json(input): Json<Value>) -> Response {
    let last = input["messages"].as_array().unwrap().last().unwrap();
    if last["role"] != "user" {
        return fixture_reply(&input, json!({"content":"Synthetic model output."}), "stop");
    }
    let content = last["content"].to_string();
    if let Some(calls) = launch_calls(&state, &input, &content) {
        return fixture_reply(&input, json!({"tool_calls":calls}), "tool_calls");
    }
    if content.contains(FAIL_PROMPT) {
        return (StatusCode::UNAUTHORIZED, Json(json!({
            "error":{"type":"invalid_request_error","code":"invalid_api_key","message":"synthetic child failure"}
        }))).into_response();
    }
    hold_child(&state, &input, &content).await;
    fixture_reply(&input, json!({"content":"Synthetic model output."}), "stop")
}

fn launch_calls(state: &ChildRequests, input: &Value, content: &str) -> Option<Vec<Value>> {
    if content.contains(PROJECT_PARENT_PROMPT) {
        return Some(vec![subagent_call_for(
            0,
            CHILD_TITLE,
            CHILD_PROMPT,
            "explore",
        )]);
    }
    if content.contains(PARENT_PROMPT) {
        return Some(vec![subagent_call(0, CHILD_TITLE, CHILD_PROMPT)]);
    }
    if content.contains(LIFECYCLE_PROMPT) {
        return Some(vec![
            subagent_call(0, CHILD_TITLE, CHILD_PROMPT),
            subagent_call(1, FAIL_TITLE, FAIL_PROMPT),
            subagent_call(2, STOP_TITLE, STOP_PROMPT),
        ]);
    }
    if content.contains(BULK_PROMPT) {
        return Some(
            (0..BULK_CHILDREN)
                .map(|index| subagent_call(index, &bulk_title(index), BULK_CHILD_PROMPT))
                .collect(),
        );
    }
    if content.contains(RESTART_PROMPT) {
        return Some(vec![subagent_call(0, NESTED_TITLE, NESTED_PROMPT)]);
    }
    if content.contains(NESTED_PROMPT) && offers_subagent_tool(input) {
        state.nested_supported.store(true, Ordering::SeqCst);
        return Some(vec![subagent_call(0, RESTART_TITLE, RESTART_CHILD_PROMPT)]);
    }
    None
}

fn offers_subagent_tool(input: &Value) -> bool {
    input["tools"].as_array().is_some_and(|tools| {
        tools
            .iter()
            .any(|tool| tool["function"]["name"] == "subagent")
    })
}

fn subagent_call(index: usize, title: &str, prompt: &str) -> Value {
    subagent_call_for(index, title, prompt, "general")
}

fn subagent_call_for(index: usize, title: &str, prompt: &str, agent: &str) -> Value {
    json!({
        "index":index,"id":format!("call_fixture_child_{index}"),"type":"function","function":{
            "name":"subagent",
            "arguments":json!({
                "agent":agent,"description":title,"prompt":prompt,"model":CHILD_MODEL,
            }).to_string()
        }
    })
}

async fn hold_child(state: &ChildRequests, input: &Value, content: &str) {
    if input["model"] != "gpt-6-luna" {
        return;
    }
    if content.contains(CHILD_PROMPT) {
        state.child_started.fetch_add(1, Ordering::SeqCst);
        state.release.acquire().await.unwrap().forget();
    } else if content.contains(RESTART_CHILD_PROMPT) || content.contains(NESTED_PROMPT) {
        state.restart_started.fetch_add(1, Ordering::SeqCst);
        state.hold.acquire().await.unwrap().forget();
    } else if content.contains(STOP_PROMPT) {
        state.hold.acquire().await.unwrap().forget();
    }
}

fn fixture_reply(input: &Value, delta: Value, finish: &str) -> Response {
    let chunk = |delta: Value, reason: Value| {
        json!({
            "id":"fixture","object":"chat.completion.chunk","model":input["model"],"created":1,
            "choices":[{"index":0,"delta":delta,"finish_reason":reason}],
            "usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}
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
