use super::*;
use crate::app::AppMutex;
use crate::mcp::{
    DoneServer, OPENCODE_AGENT_CREATION, TASK_APPROVAL_EDGES, TASK_SECRET_MCP_UNAVAILABLE,
};
use std::path::Path;
use tokio::net::UnixListener;

const CAPABILITY: &str = "tasks.secretAttachments";

fn discovery(agent: &str) -> Value {
    discover(agent, CAPABILITY)
}

fn discover(agent: &str, capability: &str) -> Value {
    frame(agent, json!({ "discover": capability }))
}

#[tokio::test]
async fn task_secret_mcp_closed_daemon_advertises_no_capability() {
    for (surface, name) in [(Surface::Coding, "coding"), (Surface::Project, "project")] {
        let (_dir, state, agent) = fixture(surface);
        assert_eq!(
            answer_with_policy(&state, discovery(&agent), false).await,
            Some(json!({
                "ok": true,
                "result": { "surface": name, "capabilities": [] }
            }))
        );
    }
}

#[tokio::test]
async fn task_secret_mcp_mixed_discovery_frame_never_applies_an_action() {
    let (_dir, state, agent) = fixture(Surface::Coding);
    let mut frame = discovery(&agent);
    frame["request"] = json!({ "action": "set_topic", "topic": PRIVATE_INPUT });
    let result = answer(&state, &frame).await;
    assert_eq!(
        result,
        Some(json!({ "ok": false, "error": "invalid MCP capability request" }))
    );
    assert_eq!(topic(&state, &agent), None);
}

const PROBE_TOPIC: &str = "Protected probe call";
const LEGACY_TOPIC: &str = "Ordinary topic call";
const LIST_TOOLS: &str = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
const CALL_PROBE: &str =
    r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"task_secret_probe"}}"#;
const CALL_SECRET_CREATE: &str = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_task","arguments":{"title":"Closed task","secret_ids":["sec_00000000-0000-0000-0000-000000000001"],"draft_id":"00000000-0000-0000-0000-000000000002","operation_id":"00000000-0000-0000-0000-000000000003"}}}"#;
const CALL_SECRET_COMMENT: &str = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"comment_task","arguments":{"task_id":"task-fixture","body":"","secret_ids":["sec_00000000-0000-0000-0000-000000000001"],"draft_id":"00000000-0000-0000-0000-000000000002","operation_id":"00000000-0000-0000-0000-000000000003"}}}"#;
const CALL_ATTACH: &str = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"attach_task_secrets","arguments":{"task_id":"task-fixture","secret_ids":["sec_00000000-0000-0000-0000-000000000001"],"expected_secret_ids":[],"draft_id":"00000000-0000-0000-0000-000000000002","operation_id":"00000000-0000-0000-0000-000000000003"}}}"#;
const PROTECTED_CALLS: [&str; 4] = [
    CALL_PROBE,
    CALL_SECRET_CREATE,
    CALL_SECRET_COMMENT,
    CALL_ATTACH,
];
const CALL_APPROVAL_EDGE: &str = r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"create_task","arguments":{"title":"Conditional task","waiting_on":[{"task_id":"task-fixture","condition":"review_approved"}]}}}"#;
const CALL_ORDINARY: &str = r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"set_topic","arguments":{"topic":"Ordinary topic call"}}}"#;

fn probe(agent: &str) -> Value {
    frame(
        agent,
        json!({ "request": {"action": "task_secret_probe", "topic": PROBE_TOPIC} }),
    )
}

fn unavailable() -> Value {
    json!({ "ok": false, "error": TASK_SECRET_MCP_UNAVAILABLE })
}

fn unauthorized() -> Value {
    json!({ "ok": false, "error": "unauthorized MCP session" })
}

fn topic(state: &Arc<AppMutex>, agent: &str) -> Option<String> {
    let app = state.lock().unwrap();
    let owner = app.entity_of_agent(agent).unwrap();
    app.resolve_agent(&owner, Some(agent)).unwrap().topic
}

async fn answer_with_policy(state: &Arc<AppMutex>, frame: Value, enabled: bool) -> Option<Value> {
    let (plane, timer) = {
        let app = state.lock().unwrap();
        (
            if enabled {
                ControlPlane::new(&app)
            } else {
                ControlPlane::legacy_task_secret_peer(&app)
            },
            app.frame_clock.frame(MCP_CONTROL_METHOD),
        )
    };
    let mut turn = Turn::take(&plane, &timer).await;
    handle_authenticated_mcp_frame(state, &frame, &timer, &mut turn).await
}

#[tokio::test]
async fn task_secret_mcp_router_denied_on_discovery_and_raw_call() {
    let (_dir, state, agent) = fixture(Surface::Router);
    let mut claimed = discovery(&agent);
    claimed["surface"] = json!("project");
    assert_eq!(
        answer_with_policy(&state, claimed, true).await,
        Some(unavailable())
    );
    assert_eq!(
        answer_with_policy(&state, probe(&agent), true).await,
        Some(unavailable())
    );
    for call in [CALL_SECRET_CREATE, CALL_SECRET_COMMENT, CALL_ATTACH] {
        let action = DoneServer::new(&agent).handle_message(call).action.unwrap();
        assert_eq!(
            answer_with_policy(&state, frame(&agent, json!({"request": action})), true).await,
            Some(unavailable()),
        );
    }
}

#[tokio::test]
async fn task_secret_mcp_unknown_discovery_cannot_select_an_action_or_a_capability() {
    let (_dir, state, agent) = fixture(Surface::Coding);
    let mut unknown = discovery(&agent);
    unknown["discover"] = json!(PRIVATE_INPUT);
    assert_eq!(
        answer_with_policy(&state, unknown, true).await,
        Some(json!({ "ok": false, "error": "invalid MCP capability request" }))
    );
    let mut mixed = discovery(&agent);
    mixed["request"] = json!({ "action": "list_harnesses" });
    assert!(!crate::app::mcp::is_independent_read(&mixed));
    assert_eq!(
        answer_with_policy(&state, mixed, true).await,
        Some(json!({ "ok": false, "error": "invalid MCP capability request" }))
    );
}

#[tokio::test]
async fn task_secret_mcp_rotated_token_cannot_use_discovery_or_raw_call() {
    let (_dir, state, agent) = fixture(Surface::Project);
    let original = discovery(&agent);
    let valid = answer_with_policy(&state, original.clone(), true)
        .await
        .unwrap();
    assert_eq!(valid["result"]["capabilities"], json!([CAPABILITY]));

    state
        .lock()
        .unwrap()
        .test_install_mcp_token(agent.clone(), "replacement-mcp-token".into());
    for frame in [original, probe(&agent)] {
        assert_eq!(
            answer_with_policy(&state, frame, true).await,
            Some(unauthorized())
        );
    }
    assert_eq!(topic(&state, &agent), None);
}

#[tokio::test]
async fn task_secret_mcp_closed_daemon_rejects_forged_capability_before_dispatch() {
    let (_dir, state, agent) = fixture(Surface::Coding);
    let mut forged = probe(&agent);
    forged["capabilities"] = json!([CAPABILITY]);
    assert_eq!(
        answer_with_policy(&state, forged, false).await,
        Some(unavailable())
    );
    assert_eq!(topic(&state, &agent), None);
}

fn listen(dir: &Path) -> (UnixListener, String) {
    let path = dir.join("mcp-cap.sock");
    (
        UnixListener::bind(&path).unwrap(),
        path.to_str().unwrap().to_owned(),
    )
}

async fn run_stdio(socket: String, agent: String, input: &[&str]) -> Vec<Value> {
    let input = input.join("\n");
    tokio::task::spawn_blocking(move || {
        let mut output = Vec::new();
        DoneServer::for_owner(agent)
            .run_stdio_with_daemon(
                input.as_bytes(),
                &mut output,
                |_| panic!("these tools must not report done"),
                Some(&socket),
                Some(TOKEN),
            )
            .unwrap();
        std::str::from_utf8(&output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    })
    .await
    .unwrap()
}

fn inventory_probes(agent: &str) -> [(Value, bool); 3] {
    [
        (discover(agent, CAPABILITY), true),
        (discover(agent, TASK_APPROVAL_EDGES), true),
        (discover(agent, OPENCODE_AGENT_CREATION), true),
    ]
}

fn invocation(agent: &str, call: &str) -> Value {
    let action = DoneServer::for_owner(agent)
        .handle_message(call)
        .action
        .unwrap();
    let mut expected = frame(agent, json!({ "request": action }));
    if call == CALL_SECRET_COMMENT {
        expected["confirm_output"] = json!(true);
    }
    expected
}

async fn run_against_daemon(
    dir: &Path,
    state: &Arc<AppMutex>,
    agent: &str,
    expected: [(Value, bool); 5],
    input: &[&str],
) -> Vec<Value> {
    let (listener, path) = listen(dir);
    let state = Arc::clone(state);
    let daemon = tokio::spawn(async move {
        for (expected, enabled) in expected {
            let mut socket = accept_request(&listener).await;
            let request = read_request(&mut socket).await;
            assert_eq!(request, expected);
            let reply = answer_with_policy(&state, request, enabled).await.unwrap();
            write_reply(&mut socket, &format!("{reply}\n")).await;
        }
    });
    let replies = run_stdio(path, agent.into(), input).await;
    daemon.await.unwrap();
    replies
}

fn assert_inventory(reply: &Value, agent: &str) {
    let expected: Value = serde_json::from_str(
        &DoneServer::for_owner(agent)
            .handle_message(LIST_TOOLS)
            .reply
            .unwrap(),
    )
    .unwrap();
    assert_eq!(reply, &expected);
}

fn assert_capable_inventory(reply: &Value, agent: &str) {
    let mut normalized = reply.clone();
    let tools = normalized["result"]["tools"].as_array_mut().unwrap();
    let ordinary: Value = serde_json::from_str(
        &DoneServer::for_owner(agent)
            .handle_message(LIST_TOOLS)
            .reply
            .unwrap(),
    )
    .unwrap();
    let legacy = ordinary["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), legacy.len() + 1);
    // The attach tool follows the task tools, ahead of the library's, the
    // alert tools and any webhook tools.
    let attach = tools
        .iter()
        .position(|tool| tool["name"] == "attach_task_secrets")
        .expect("the capable inventory offers attach_task_secrets");
    assert_eq!(attach, legacy.len() - later_tool_count(legacy));
    tools.remove(attach);
    for (tool, expected) in tools.iter_mut().zip(legacy) {
        assert_eq!(tool["name"], expected["name"]);
        if matches!(tool["name"].as_str(), Some("create_task" | "link_task")) {
            assert_approval_inventory(tool, expected);
        }
        if matches!(tool["name"].as_str(), Some("create_task" | "comment_task")) {
            assert_eq!(
                tool["inputSchema"]["properties"]["secret_ids"]["type"],
                "array"
            );
            *tool = expected.clone();
        }
    }
    assert_eq!(normalized, ordinary);
}

fn later_tool_count(tools: &[Value]) -> usize {
    tools
        .iter()
        .filter(|tool| {
            matches!(
                tool["name"].as_str(),
                Some(
                    "create_webhook"
                        | "delete_webhook"
                        | "publish_asset"
                        | "publish_page"
                        | "list_project_library"
                        | "remove_page"
                        | "list_alerts"
                        | "answer_alert"
                        | "surface_alert"
                        | "clear_alert"
                )
            )
        })
        .count()
}

fn assert_approval_inventory(tool: &mut Value, legacy: &Value) {
    assert_eq!(
        tool["inputSchema"]["properties"]["waiting_on"],
        json!({
            "type":"array", "maxItems":20, "items":{"oneOf":[
                {"type":"string","minLength":1},
                {"type":"object","additionalProperties":false,"required":["task_id","condition"],
                 "properties":{"task_id":{"type":"string","minLength":1},"condition":{"enum":["done","review_approved"]}}}
            ]}
        })
    );
    let description = tool["description"]
        .as_str()
        .unwrap()
        .strip_suffix(" Use a review_approved edge when current deciding approval is enough.")
        .expect("the capable inventory explains approval waits")
        .to_owned();
    tool["description"] = json!(description);
    tool["inputSchema"]["properties"]["waiting_on"] =
        legacy["inputSchema"]["properties"]["waiting_on"].clone();
}

fn assert_tool_refused(reply: &Value) {
    assert_eq!(reply["id"], 2);
    assert_eq!(reply["result"]["isError"], true);
    assert_eq!(
        reply["result"]["content"][0]["text"],
        TASK_SECRET_MCP_UNAVAILABLE
    );
}

fn assert_approval_call_refused(reply: &Value) {
    assert_eq!(reply["id"], 4);
    assert_eq!(reply["result"]["isError"], true);
    assert_eq!(
        reply["result"]["content"][0]["text"],
        "Update the Build daemon to use conditional prerequisites."
    );
}

fn assert_tool_topic(reply: &Value, expected: &str) {
    assert_eq!(reply["result"]["isError"], false, "{reply}");
    let result: Value =
        serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(result["topic"], expected);
}

#[tokio::test]
async fn task_secret_mcp_stdio_discovers_and_invokes_on_both_working_surfaces() {
    for surface in [Surface::Coding, Surface::Project] {
        let (dir, state, agent) = fixture(surface);
        let [secret_tools, approval_tools, creation_tools] = inventory_probes(&agent);
        let replies = run_against_daemon(
            dir.path(),
            &state,
            &agent,
            [
                secret_tools,
                approval_tools,
                creation_tools,
                (discovery(&agent), true),
                (probe(&agent), true),
            ],
            &[LIST_TOOLS, CALL_PROBE],
        )
        .await;
        assert_eq!(replies.len(), 2);
        assert_capable_inventory(&replies[0], &agent);
        assert_tool_topic(&replies[1], PROBE_TOPIC);
        assert_eq!(topic(&state, &agent).as_deref(), Some(PROBE_TOPIC));
    }
}

#[tokio::test]
async fn task_secret_mcp_stdio_rechecks_cached_discovery_after_downgrade() {
    for protected in PROTECTED_CALLS {
        let (dir, state, agent) = fixture(Surface::Coding);
        let [secret_tools, approval_tools, creation_tools] = inventory_probes(&agent);
        let replies = run_against_daemon(
            dir.path(),
            &state,
            &agent,
            [
                secret_tools,
                approval_tools,
                creation_tools,
                (discovery(&agent), false),
                (invocation(&agent, CALL_ORDINARY), false),
            ],
            &[LIST_TOOLS, protected, CALL_ORDINARY],
        )
        .await;
        assert_eq!(replies.len(), 3);
        assert_capable_inventory(&replies[0], &agent);
        assert_tool_refused(&replies[1]);
        assert_tool_topic(&replies[2], LEGACY_TOPIC);
        assert_eq!(topic(&state, &agent).as_deref(), Some(LEGACY_TOPIC));
    }
}

#[tokio::test]
async fn approval_waits_mcp_stdio_rechecks_cached_discovery_after_downgrade() {
    let (dir, state, agent) = fixture(Surface::Coding);
    let [secret_tools, approval_tools, creation_tools] = inventory_probes(&agent);
    let replies = run_against_daemon(
        dir.path(),
        &state,
        &agent,
        [
            secret_tools,
            approval_tools,
            creation_tools,
            (discover(&agent, TASK_APPROVAL_EDGES), false),
            (invocation(&agent, CALL_ORDINARY), false),
        ],
        &[LIST_TOOLS, CALL_APPROVAL_EDGE, CALL_ORDINARY],
    )
    .await;
    assert_eq!(replies.len(), 3);
    assert_capable_inventory(&replies[0], &agent);
    assert_approval_call_refused(&replies[1]);
    assert_tool_topic(&replies[2], LEGACY_TOPIC);
    assert_eq!(topic(&state, &agent).as_deref(), Some(LEGACY_TOPIC));
}

#[tokio::test]
async fn task_secret_mcp_daemon_rechecks_when_downgrade_follows_invocation_discovery() {
    for protected in PROTECTED_CALLS {
        let (dir, state, agent) = fixture(Surface::Project);
        let [secret_tools, approval_tools, creation_tools] = inventory_probes(&agent);
        let replies = run_against_daemon(
            dir.path(),
            &state,
            &agent,
            [
                secret_tools,
                approval_tools,
                creation_tools,
                (discovery(&agent), true),
                (invocation(&agent, protected), false),
            ],
            &[LIST_TOOLS, protected],
        )
        .await;
        assert_eq!(replies.len(), 2);
        assert_tool_refused(&replies[1]);
        assert_eq!(topic(&state, &agent), None);
    }
}

async fn read_request(socket: &mut tokio::io::BufReader<tokio::net::UnixStream>) -> Value {
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(5), socket.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_str(&line).unwrap()
}

async fn accept_request(listener: &UnixListener) -> tokio::io::BufReader<tokio::net::UnixStream> {
    let (socket, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .expect("adapter must connect for each expected frame")
        .unwrap();
    tokio::io::BufReader::new(socket)
}

async fn write_reply(socket: &mut tokio::io::BufReader<tokio::net::UnixStream>, reply: &str) {
    socket.get_mut().write_all(reply.as_bytes()).await.unwrap();
}

async fn scripted_peer(listener: UnixListener, agent: String, discovery_reply: String) {
    // Inventory probes the advertised capabilities. Each protected invocation probes its
    // own again. A failing probe must never forward the protected operation.
    for capability in [
        CAPABILITY,
        TASK_APPROVAL_EDGES,
        OPENCODE_AGENT_CREATION,
        CAPABILITY,
        TASK_APPROVAL_EDGES,
    ] {
        let mut socket = accept_request(&listener).await;
        assert_eq!(
            read_request(&mut socket).await,
            discover(&agent, capability)
        );
        write_reply(&mut socket, &discovery_reply).await;
    }
    let mut socket = accept_request(&listener).await;
    assert_eq!(
        read_request(&mut socket).await,
        frame(
            &agent,
            json!({ "request": { "action": "set_topic", "topic": LEGACY_TOPIC } })
        ),
    );
    let reply = json!({ "ok": true, "result": { "topic": LEGACY_TOPIC } });
    write_reply(&mut socket, &format!("{reply}\n")).await;
}

#[tokio::test]
async fn task_secret_mcp_stdio_legacy_and_failed_discovery_preserve_ordinary_calls() {
    let dir = tempfile::tempdir().unwrap();
    let agent = "agent-legacy-adapter";
    for reply in [
        format!("{}\n", parse_error()),
        String::new(),
        "{broken json\n".into(),
        format!(
            "{}\n",
            json!({"ok": true, "result": {
                "surface": "coding", "capabilities": [CAPABILITY, 17]
            }})
        ),
        format!(
            "{}\n",
            json!({"ok": true, "result": {
                "surface": "project", "capabilities": [CAPABILITY, TASK_APPROVAL_EDGES]
            }})
        ),
    ] {
        let (listener, path) = listen(dir.path());
        let peer = tokio::spawn(scripted_peer(listener, agent.into(), reply));
        let replies = run_stdio(
            path.clone(),
            agent.into(),
            &[LIST_TOOLS, CALL_PROBE, CALL_APPROVAL_EDGE, CALL_ORDINARY],
        )
        .await;
        peer.await.unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(replies.len(), 4);
        assert_inventory(&replies[0], agent);
        assert_tool_refused(&replies[1]);
        assert_approval_call_refused(&replies[2]);
        assert_tool_topic(&replies[3], LEGACY_TOPIC);
    }
}

#[tokio::test]
async fn task_secret_mcp_stdio_router_keeps_legacy_tools_without_a_probe() {
    for protected in PROTECTED_CALLS {
        let (_dir, _state, agent) = fixture(Surface::Router);
        let replies = run_stdio(
            "/missing-mcp-test-socket".into(),
            agent.clone(),
            &[LIST_TOOLS, protected],
        )
        .await;
        assert_eq!(replies.len(), 2);
        assert_inventory(&replies[0], &agent);
        assert_eq!(replies[0]["result"]["tools"].as_array().unwrap().len(), 6);
        assert_tool_refused(&replies[1]);
    }
}

#[tokio::test]
async fn task_secret_mcp_rejects_stale_issued_generation_even_when_token_matches() {
    use crate::app::runtime::sessions::McpIssuer;

    let (_dir, state, agent) = fixture(Surface::Coding);
    {
        let mut app = state.lock().unwrap();
        let owner = app.entity_of_agent(&agent).unwrap();
        let mut stale = app.live_mcp_issued_address(&owner, &agent).unwrap();
        stale.thread_id = "previous-conversation-generation".into();
        app.session_registry.install_mcp_token(
            agent.clone(),
            TOKEN.into(),
            McpIssuer::Coding(stale),
        );
    }
    for frame in [discovery(&agent), probe(&agent)] {
        assert_eq!(
            answer_with_policy(&state, frame, true).await,
            Some(unauthorized())
        );
    }
    assert_eq!(topic(&state, &agent), None);
}

#[tokio::test]
async fn task_secret_mcp_capable_daemon_accepts_legacy_action_without_discovery() {
    let (_dir, state, agent) = fixture(Surface::Project);
    let legacy = frame(
        &agent,
        json!({
            "request": { "action": "set_topic", "topic": LEGACY_TOPIC }
        }),
    );
    assert_eq!(
        answer_with_policy(&state, legacy, true).await,
        Some(json!({ "ok": true, "result": { "topic": LEGACY_TOPIC } })),
    );
}
