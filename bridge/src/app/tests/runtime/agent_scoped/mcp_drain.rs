use super::*;
use crate::agent::derived_agent_id;
use crate::app::mcp::{handle_done_stream, ControlPlane};
use crate::app::runtime::agents::scoped::agent_set;
use crate::mcp::BridgeAction;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

#[tokio::test]
async fn mcp_tool_replies_while_an_unrelated_delivery_waits_for_admission() {
    let fixture = Fixture::new();
    let state = &fixture.state;
    let caller = derived_agent_id(A);
    let recipient = derived_agent_id(B);
    let token = "mcp-drain-token";
    let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
    let plane = {
        let mut app = state.lock().unwrap();
        insert_agent_tab(
            &mut app,
            &fixture.keys[1].root,
            B,
            &recipient,
            DictatedSession::reporting(AgentStatus::Waiting).before_each_send(move || {
                let _ = sent.send(());
            }),
        );
        app.test_install_mcp_token(caller.clone(), token.into());
        let params = json!({
            "entity_id": B, "body": "queued for another agent", "operation_id": "mcp-drain-turn"
        });
        let (answer, work) = app.dispatch_deferring("thread.post", &params);
        assert!(answer.is_ok() && work.is_none(), "{answer:?}");
        assert_eq!(app.delivery_queue.queued_len(), 1);
        ControlPlane::new(&app)
    };
    let context = state.read_context().unwrap();
    let claim = agent_set(&context.delivery_owners(B, Some(&recipient)).unwrap()).unwrap();
    let held = state
        .scopes()
        .reserve("test.mcp_delivery", claim, None)
        .unwrap();

    let (client, server) = tokio::net::UnixStream::pair().unwrap();
    let socket = tokio::spawn(handle_done_stream(Arc::clone(state), server, plane));
    let (read, mut write) = client.into_split();
    let request = json!({
        "task_id": caller, "session_token": token,
        "request": BridgeAction::SetTopic { topic: "Isolate MCP reply".into() },
    });
    write
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    let mut replies = tokio::io::BufReader::new(read).lines();
    let answer = tokio::time::timeout(Duration::from_secs(3), replies.next_line()).await;
    assert!(
        received.try_recv().is_err(),
        "the held recipient received the turn early"
    );
    drop(held);

    assert_eq!(
        tokio::time::timeout(WATCHDOG, received.recv())
            .await
            .unwrap(),
        Some(())
    );
    drop(write);
    socket.await.unwrap();
    let answer = answer.expect("the MCP tool waited for an unrelated queued recipient");
    let answer: Value = serde_json::from_str(&answer.unwrap().unwrap()).unwrap();
    assert_eq!(
        answer,
        json!({"ok": true, "result": {"topic": "Isolate MCP reply"}})
    );
}
