#![cfg(unix)]

use build_bridge::mcp::DoneServer;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;

#[tokio::test]
async fn task_secret_mcp_attach_production_adapter_requires_live_capability() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mcp.sock");
    let listener = UnixListener::bind(&path).unwrap();
    let adapter = tokio::task::spawn_blocking(move || {
        let input = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
            "name":"attach_task_secrets","arguments":{
                "task_id":"task-fixture",
                "secret_ids":["sec_00000000-0000-0000-0000-000000000001"],
                "expected_secret_ids":[],
                "draft_id":"00000000-0000-0000-0000-000000000002",
                "operation_id":"00000000-0000-0000-0000-000000000003",
            }
        }})
        .to_string();
        let mut output = Vec::new();
        DoneServer::new("agent-fixture")
            .run_stdio_with_daemon(
                input.as_bytes(),
                &mut output,
                |_| unreachable!(),
                path.to_str(),
                Some("fixture-session"),
            )
            .unwrap();
        serde_json::from_slice::<Value>(&output).unwrap()
    });

    let (stream, _) = tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
        .await
        .expect("attach must request live discovery")
        .unwrap();
    let mut stream = BufReader::new(stream);
    let mut line = String::new();
    stream.read_line(&mut line).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap(),
        json!({"task_id":"agent-fixture","session_token":"fixture-session","discover":"tasks.secretAttachments"}),
    );
    stream
        .get_mut()
        .write_all(b"{\"ok\":true,\"result\":{\"surface\":\"coding\",\"capabilities\":[]}}\n")
        .await
        .unwrap();
    let reply = adapter.await.unwrap();
    assert_eq!(reply["id"], 1);
    assert_eq!(reply["result"]["isError"], true);
    assert_eq!(
        reply["result"]["content"][0]["text"],
        "MCP task secret attachments are unavailable",
    );
}
