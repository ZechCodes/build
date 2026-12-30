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

#[test]
fn mcp_filing_with_a_shared_attachment_keeps_the_file_when_its_source_resets() {
    use crate::app::mcp::{
        handle_authenticated_mcp_frame, Turn as ControlTurn, MCP_CONTROL_METHOD,
    };
    use crate::test_support::off_lock::OffLockGate;
    use rusqlite::functions::FunctionFlags;

    let fixture = Fixture::new();
    let state = &fixture.state;
    let token = "reuse-attachment-token";
    let bytes = b"Only the source conversation initially owns these bytes.";
    let source = derived_agent_id(A);
    let filer = derived_agent_id(B);
    let (plane, clock, path, reset) = {
        let mut app = state.lock().unwrap();
        insert_agent_tab(
            &mut app,
            &fixture.keys[0].root,
            A,
            &source,
            DictatedSession::reporting(AgentStatus::Waiting),
        );
        let uploaded = app.handle(req(
            "thread.attach",
            json!({
                "entity_id": A,
                "agent_id": source,
                "filename": "reuse-on-task.txt",
                "content_b64": crate::encoding::b64encode(bytes),
            }),
        ));
        assert_eq!(uploaded["ok"], true, "{uploaded}");
        let address = app.resolve_conversation_address(A, Some(&source)).unwrap();
        let reset = json!({
            "project_id": app.projects.project_id_of(A).unwrap(),
            "entity_id": A,
            "agent_id": source,
            "conversation_id": address.conversation_id,
            "expected_thread_id": app.conversation_at(&address).unwrap().id,
        });
        app.test_install_mcp_token(filer.clone(), token.into());
        (
            ControlPlane::new(&app),
            app.frame_clock.clone(),
            uploaded["result"]["path"].clone(),
            reset,
        )
    };

    // The task row and its attachment reference exist in B's private
    // transaction. Pause before either can become visible to A's reset.
    let (inserting, insert) = OffLockGate::new();
    let store = state.store().unwrap();
    {
        let connection = store.writer_for_test();
        connection
            .create_scalar_function("pause_filing", 0, FunctionFlags::SQLITE_UTF8, move |_| {
                inserting.arrive();
                Ok(0)
            })
            .unwrap();
        connection
            .execute_batch(
                "CREATE TEMP TRIGGER pause_filing_before_commit
                AFTER INSERT ON tracker_tasks BEGIN SELECT pause_filing(); END;",
            )
            .unwrap();
    }

    let handler = AppState::handler(Arc::clone(state));
    let (filed, cleared) = std::thread::scope(|threads| {
        let insert = insert;
        let frame = json!({
            "task_id": filer,
            "session_token": token,
            "request": BridgeAction::TrackerCreateTask {
                title: "Reuse the attached file".into(),
                body: None,
                status: None,
                priority: None,
                labels: Vec::new(),
                placement: Default::default(),
                attachments: vec![json!({"path": path})],
                track: None,
                level: None,
            },
        });
        let filing = threads.spawn(move || {
            let timer = clock.frame(MCP_CONTROL_METHOD);
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let mut turn = ControlTurn::take(&plane, &timer).await;
                    handle_authenticated_mcp_frame(state, &frame, &timer, &mut turn)
                        .await
                        .unwrap()
                })
        });
        insert.wait_for_arrival();
        let (progress, reached) = mpsc::channel();
        let handler = &handler;
        let clearing = threads.spawn(move || {
            // Correct code makes reset wait for the app lock. If filing
            // drops that lock, wait until reset has made its last decision
            // about the staged bytes, just before it queues its write.
            install_test_lock_witness(progress.clone());
            save_probe::on_next_save(move || {
                let _ = progress.send(());
            });
            call(handler, "conversation.reset", reset)
        });
        reached.recv_timeout(WATCHDOG).unwrap();
        insert.release();
        (filing.join().unwrap(), clearing.join().unwrap())
    });
    assert_eq!(filed["ok"], true, "{filed}");
    assert_eq!(cleared["ok"], true, "{cleared}");
    let read = call(
        &handler,
        "tasks.attachment",
        json!({"task_id":filed["result"]["task"]["id"],"path":path}),
    );
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(
        crate::encoding::b64decode(read["result"]["content_b64"].as_str().unwrap()).unwrap(),
        bytes,
    );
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
