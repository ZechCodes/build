use super::*;

const CAPABILITY: &str = "tasks.secretAttachments";

fn discovery(agent: &str) -> Value {
    frame(agent, json!({ "discover": CAPABILITY }))
}

#[tokio::test]
async fn task_secret_mcp_closed_daemon_advertises_no_capability() {
    for (surface, name) in [(Surface::Coding, "coding"), (Surface::Project, "project")] {
        let (_dir, state, agent) = fixture(surface);
        assert_eq!(
            answer(&state, &discovery(&agent)).await,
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
}
