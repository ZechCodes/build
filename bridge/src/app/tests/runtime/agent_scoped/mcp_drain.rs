use super::*;
use crate::agent::derived_agent_id;
use crate::app::mcp::{handle_done_stream, ControlPlane};
use crate::app::runtime::agents::scoped::agent_set;
use crate::mcp::BridgeAction;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

#[tokio::test]
async fn mcp_comment_waits_on_sqlite_without_holding_app_state() {
    let fixture = Fixture::new();
    let state = &fixture.state;
    let caller = derived_agent_id(A);
    let token = "writer-contended-mcp-token";
    let (plane, task_id) = {
        let mut app = state.lock().unwrap();
        let project = app.projects.project_id_of(A).unwrap().to_owned();
        let task =
            crate::app::tests::tracker::filed(&mut app, &project, "comment under contention");
        app.test_install_mcp_token(caller.clone(), token.into());
        (
            ControlPlane::new(&app),
            task["id"].as_str().unwrap().to_owned(),
        )
    };
    let context = state.read_context().unwrap();
    let claim = agent_set(&context.delivery_owners(A, Some(&caller)).unwrap()).unwrap();
    let store = state.store().unwrap().clone();
    let (held, started) = tokio::sync::oneshot::channel();
    let (release, released) = mpsc::channel();
    let writer = std::thread::spawn(move || {
        let _guard = store.writer_for_test();
        held.send(()).unwrap();
        let _ = released.recv_timeout(WATCHDOG);
    });
    started.await.unwrap();

    let (client, server) = tokio::net::UnixStream::pair().unwrap();
    let socket = tokio::spawn(handle_done_stream(Arc::clone(state), server, plane));
    let (read, mut write) = client.into_split();
    let request = json!({
        "task_id": caller, "session_token": token,
        "request": BridgeAction::TrackerCommentTask {
            task_id, body: "save this after SQLite is available".into(), refs: Vec::new(),
            track: None, attachments: Vec::new(), alert: None,
        },
    });
    write
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    let admitted = tokio::time::timeout(WATCHDOG, async {
        loop {
            if state
                .scopes()
                .try_reserve("test.mcp_comment_probe", claim.clone())
                .is_none()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await;
    let discover = crate::app::scopes::ScopeSet::builder()
        .shared(
            &crate::app::scopes::OwnerChain::default(),
            crate::app::scopes::ScopeLevel::Device,
        )
        .build();
    let available = tokio::time::timeout(Duration::from_millis(100), async {
        loop {
            if state
                .try_scoped("test.mcp_comment_app", discover.clone())
                .is_ok()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .is_ok();
    release.send(()).unwrap();
    writer.join().unwrap();
    admitted.expect("the comment should wait at its scoped write");
    assert!(
        available,
        "the comment held the app mutex or exclusive Device scope"
    );

    let mut replies = tokio::io::BufReader::new(read).lines();
    let answer = tokio::time::timeout(WATCHDOG, replies.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let answer: Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(
        answer["result"]["comment"]["body"],
        "save this after SQLite is available"
    );
    drop(write);
    socket.await.unwrap();
}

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
