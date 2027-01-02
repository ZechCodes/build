use super::*;

fn receipts(f: &Fixture) -> Vec<String> {
    let mut app = f.state.lock().unwrap();
    app.comment_reads.flush_for_test();
    let page = app.handle(req("tasks.get", json!({"task_id":f.task})));
    page["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| {
            entry["readers"].as_array().is_some_and(|readers| {
                readers
                    .iter()
                    .any(|reader| reader["agent_id"] == f.agent && reader["read_at"].is_string())
            })
        })
        .map(|entry| entry["id"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comment_receipts_only_for_successful_full_mcp_answers() {
    let f = Fixture::new();
    let first = history_reviews::comment(&f);
    let second = history_reviews::comment(&f);
    let turns = f.held_turns().await;
    let mut invalid = f.frame(f.get());
    invalid["session_token"] = json!("invalid");
    assert_eq!(f.reply(invalid).await["ok"], false);
    let list = BridgeAction::TrackerListTasks {
        state: None,
        status: None,
        label: None,
        limit: Some(1),
        cursor: None,
    };
    assert_eq!(f.reply(f.frame(list)).await["ok"], true);
    assert!(
        receipts(&f).is_empty(),
        "task rows and app reads carry no agent receipt"
    );
    let single = BridgeAction::TrackerReadComment {
        comment_id: second.clone(),
    };
    assert_eq!(f.reply(f.frame(single)).await["ok"], true);
    assert_eq!(receipts(&f), std::slice::from_ref(&second));
    assert_eq!(f.reply(f.frame(f.get())).await["ok"], true);
    let read = receipts(&f);
    assert_eq!(read.len(), 2);
    assert!(read.contains(&first) && read.contains(&second));
    drop(turns);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comment_receipts_skip_a_socket_closed_before_the_response() {
    let f = Fixture::new();
    history_reviews::comment(&f);
    let (mut client, daemon) = tokio::net::UnixStream::pair().unwrap();
    client
        .write_all(format!("{}\n", f.frame(f.get())).as_bytes())
        .await
        .unwrap();
    drop(client);
    handle_done_stream(f.state.clone(), daemon, f.plane.clone()).await;
    assert!(receipts(&f).is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comment_receipts_for_the_assigners_returned_timeline() {
    let f = Fixture::new();
    let id = history_reviews::comment(&f);
    {
        // A waiting assignment still returns a timeline but starts no agent.
        let mut app = f.state.lock().unwrap();
        let blocker = super::super::tracker::filed(&mut app, &f.project, "prerequisite");
        let answer = app.handle(req(
            "tasks.waiting_on.add",
            json!({"task_id":f.task,"waiting_on":[blocker["id"]]}),
        ));
        assert_eq!(answer["ok"], true, "{answer}");
        app.delivery_queue.clear_queued();
    }
    let action = BridgeAction::TrackerAssignTask {
        task_id: f.task.clone(),
        assignee: json!({"kind":"new_project_agent","agent_name":"Waiting worker"}),
        note: None,
        track: None,
    };
    let answer = f.reply(f.frame(action)).await;
    assert_eq!(answer["ok"], true, "{answer}");
    assert!(answer["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["id"] == id));
    assert_eq!(receipts(&f), [id]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comment_receipts_from_alerts_require_the_whole_body() {
    let f = Fixture::new();
    let full_id = {
        let mut app = f.state.lock().unwrap();
        let who = super::super::tracker_tools::coding_agent(&mut app, &f.project, "Writer");
        let changed = app.handle(req(
            "tasks.set_level",
            json!({"task_id":f.task, "level":"muted"}),
        ));
        assert_eq!(changed["ok"], true, "{changed}");
        let mut post = |body: &str| {
            super::super::tracker_tools::call(
                &mut app,
                &who,
                BridgeAction::TrackerCommentTask {
                    task_id: f.task.clone(),
                    body: body.into(),
                    refs: vec![],
                    attachments: vec![],
                    track: None,
                    alert: Some(crate::alert::AlertDraft::ask()),
                },
            )
            .unwrap()
        };
        post("First line\nOther words hidden from the alert.");
        let full = post("Whole comment");
        app.delivery_queue.clear_queued();
        full["comment"]["id"].as_str().unwrap().to_owned()
    };
    let action = BridgeAction::ListAlerts {
        held: true,
        agent_id: None,
        task_id: Some(f.task.clone()),
        all: false,
        cursor: None,
    };
    let answer = f.reply(f.frame(action)).await;
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(
        answer["result"]["alerts"].as_array().unwrap().len(),
        2,
        "{answer}"
    );
    assert_eq!(receipts(&f), [full_id]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comment_receipts_from_reply_quotes_exclude_shortened_excerpts() {
    let f = Fixture::new();
    let long = {
        let mut app = f.state.lock().unwrap();
        let added = app.handle(req(
            "tasks.comment",
            json!({"task_id":f.task,"body":"Long sentence. ".repeat(40)}),
        ));
        assert_eq!(added["ok"], true, "{added}");
        assert!(added["result"]["comment"]["readers"].is_array());
        added["result"]["comment"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let short = history_reviews::comment(&f);
    for id in [long, short.clone()] {
        let action = BridgeAction::TrackerReviewCommentTask {
            task_id: f.task.clone(),
            body: "My response".into(),
            refs: vec![],
            attachments: vec![],
            track: None,
            alert: None,
            anchor: None,
            opinion: None,
            reply_to: Some(id),
        };
        let answer = f.reply(f.frame(action)).await;
        assert_eq!(answer["ok"], true, "{answer}");
        assert!(answer["result"]["comment"]["reply_quote"]["excerpt"].is_string());
        assert!(answer["result"]["comment"].get("readers").is_none());
    }
    assert_eq!(receipts(&f), [short]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comment_receipts_follow_the_stdio_flush_not_the_daemon_write() {
    struct Output(bool);
    impl std::io::Write for Output {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            if self.0 {
                Ok(())
            } else {
                Err(std::io::ErrorKind::BrokenPipe.into())
            }
        }
    }

    let f = Fixture::new();
    let id = history_reviews::comment(&f);
    let path = f._root.path().join("comment-reads.sock");
    let listener = tokio::net::UnixListener::bind(&path).unwrap();
    for delivered in [false, true] {
        let socket = path.clone();
        let agent = f.agent.clone();
        let request = json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
            "params":{"name":"read_comment","arguments":{"comment_id":id}}})
        .to_string();
        let adapter = tokio::task::spawn_blocking(move || {
            crate::mcp::DoneServer::for_owner(agent).run_stdio_with_daemon(
                request.as_bytes(),
                Output(delivered),
                |_| unreachable!(),
                socket.to_str(),
                Some(TOKEN),
            )
        });
        let (daemon, _) = tokio::time::timeout(WATCHDOG, listener.accept())
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(
            WATCHDOG,
            handle_done_stream(f.state.clone(), daemon, f.plane.clone()),
        )
        .await
        .unwrap();
        assert_eq!(adapter.await.unwrap().is_ok(), delivered);
        assert_eq!(receipts(&f).contains(&id), delivered);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comment_receipts_from_search_only_include_complete_tagged_passages_in_returned_hits() {
    let f = Fixture::new();
    let hidden = history_reviews::comment(&f);
    let visible = history_reviews::comment(&f);
    let cut = history_reviews::comment(&f);
    {
        let mut app = f.state.lock().unwrap();
        app.edit_agent_conversation(&f.owner, &f.agent, |thread, _| {
            let quote = "history reader comment body";
            for (id, prefix) in [
                (&hidden, String::new()),
                (&visible, "π\n\t  ".repeat(70)),
                (&cut, format!("{quote}{}", "x".repeat(149))),
            ] {
                thread
                    .post_user_from_build(format!("find {prefix}{quote}"), "2026-12-26T12:00:00Z");
                let start = "find ".len() + prefix.len();
                thread.quoted_comment(&f.task, id, start..start + quote.len());
            }
            Ok(())
        })
        .unwrap();
    }
    let action = BridgeAction::SearchConversation {
        query: crate::thread::ConversationQuery {
            text: Some("find".to_owned()),
            limit: 2,
            ..Default::default()
        },
    };
    let answer = f.reply(f.frame(action)).await;
    let hits = answer["result"]["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 2);
    assert!(hits[0]["excerpt"].as_str().unwrap().ends_with('…'));
    assert!(hits[1]["excerpt"]
        .as_str()
        .unwrap()
        .ends_with("history reader comment body"));
    assert!(!answer.to_string().contains(&visible));
    assert_eq!(receipts(&f), [visible]);
}

fn set_coordinator_tracking(f: &Fixture, tracking: bool, project: &str) {
    let mut app = f.state.lock().unwrap();
    app.projects
        .rename_project(&f.project, project.into())
        .unwrap();
    let answer = set_task_tracking(&mut app, &f.task, &f.agent, tracking);
    assert_eq!(answer["ok"], true, "{answer}");
    app.publish_read_metadata_only();
}

fn coordinator_reader(f: &Fixture, id: &str) -> Option<Value> {
    let mut app = f.state.lock().unwrap();
    app.comment_reads.flush_for_test();
    let page = app.handle(req("tasks.get", json!({"task_id":f.task})));
    page["result"]["timeline"]
        .as_array()?
        .iter()
        .find(|row| row["id"] == id)?["readers"]
        .as_array()?
        .iter()
        .find(|reader| reader["agent_id"] == f.agent)
        .cloned()
}

#[test]
fn comment_receipts_keep_the_coordinator_default_at_post_time() {
    let f = Fixture::new();
    set_coordinator_tracking(&f, true, "Garden");
    let first = history_reviews::comment(&f);
    set_coordinator_tracking(&f, true, "Orchard");
    let second = history_reviews::comment(&f);
    assert_eq!(
        coordinator_reader(&f, &first).unwrap()["name"],
        "Garden Builder"
    );
    assert_eq!(
        coordinator_reader(&f, &second).unwrap()["name"],
        "Orchard Builder"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn comment_receipts_keep_a_late_coordinators_default_at_first_read() {
    let f = Fixture::new();
    set_coordinator_tracking(&f, false, "Garden");
    let id = history_reviews::comment(&f);
    assert!(coordinator_reader(&f, &id).is_none());
    set_coordinator_tracking(&f, true, "Orchard");
    let answer = f.reply(f.frame(f.get())).await;
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(receipts(&f), std::slice::from_ref(&id));
    set_coordinator_tracking(&f, false, "Fields");
    assert_eq!(
        coordinator_reader(&f, &id).unwrap()["name"],
        "Orchard Builder"
    );
}
