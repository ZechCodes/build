use super::*;
use crate::thread::{MessageDeliveryStatus, ThreadItem};
use std::sync::atomic::{AtomicBool, Ordering};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn occupied_writer_leaves_chat_task_and_delivery_admission_responsive() {
    use crate::app::tests::runtime::sql_reads::final_answer;
    use crate::carrier::testing::{client_request, session_init, ChannelWire};
    use crate::carrier::{FrameIntake, OutboundEnvelope};

    const OPERATION: &str = "occupied-writer-turn";
    let fixture = Fixture::new();
    let state = &fixture.state;
    let agent = crate::agent::derived_agent_id(B);
    let store = state.store().unwrap().clone();
    let checked_store = store.clone();
    let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
    let task_id = {
        let mut app = state.lock().unwrap();
        let project = app.projects.project_id_of(A).unwrap().to_owned();
        let task = crate::app::tests::tracker::filed(&mut app, &project, "open during a slow save");
        insert_agent_tab(
            &mut app,
            &fixture.keys[1].root,
            B,
            &agent,
            DictatedSession::reporting(AgentStatus::Waiting).before_each_send(move || {
                let receipt = checked_store.operation(OPERATION).unwrap().unwrap();
                assert_eq!(receipt.status, crate::operation::OperationStatus::Claimed);
                let _ = sent.send(());
            }),
        );
        let (reply, deferred) = app.dispatch_deferring(
            "thread.post",
            &json!({"entity_id":B,"body":"durable message","operation_id":OPERATION}),
        );
        assert!(reply.is_ok() && deferred.is_none(), "{reply:?}");
        task["id"].as_str().unwrap().to_owned()
    };
    // Open the real read lane before injecting contention. Handler
    // construction itself recovers the creation journal through the writer.
    let transport = crate::transport::generate_transport_keypair();
    let intake = FrameIntake::new(AppState::handler(Arc::clone(state)), transport.clone());
    let key = crate::transport::generate_session_key();
    let mut wire = ChannelWire::open();
    wire.open_session(
        &intake,
        "contended",
        &session_init("contended", &transport.public_key_b64, &key),
    )
    .unwrap();
    assert!(matches!(
        wire.outbound.try_recv(),
        Ok(OutboundEnvelope::SessionAccept { .. })
    ));
    let (held, started) = tokio::sync::oneshot::channel();
    let (release, released) = mpsc::channel();
    let writer = std::thread::spawn(move || {
        store
            .writer()
            .durable_transaction_with_barrier(
                |tx| {
                    tx.execute(
                        "INSERT INTO meta (key, value) VALUES ('slow-writer-test', 'held')",
                        [],
                    )?;
                    Ok::<_, crate::store::StoreError>(())
                },
                |_, _| {
                    held.send(()).unwrap();
                    std::thread::sleep(Duration::from_secs(3));
                    // Keep the transaction open until the early-provider
                    // observation, even if the test thread was descheduled.
                    let _ = released.recv_timeout(WATCHDOG);
                    Ok(())
                },
            )
            .unwrap();
    });
    started.await.unwrap();

    let timer = FrameClock::new().frame("agent.deliver");
    let began = std::time::Instant::now();
    DeliveryRunner::drain(state, &timer);
    let admission = began.elapsed();
    let answers = tokio::time::timeout(Duration::from_millis(100), async {
        wire.accept(
            &intake,
            client_request(
                &key,
                "contended",
                "data",
                json!({
                    "id": 1, "method": "thread.page", "params": {"entity_id": A}
                }),
            ),
        )
        .await
        .unwrap();
        let chat = final_answer(&mut wire, &key).await;
        wire.accept(
            &intake,
            client_request(
                &key,
                "contended",
                "data",
                json!({
                    "id": 2, "method": "tasks.get", "params": {"task_id": task_id}
                }),
            ),
        )
        .await
        .unwrap();
        let task = final_answer(&mut wire, &key).await;
        (chat, task)
    })
    .await;
    let early = received.try_recv().is_ok();
    release.send(()).unwrap();
    writer.join().unwrap();

    assert!(
        admission < Duration::from_millis(100),
        "delivery admission took {admission:?}"
    );
    assert!(!early, "provider ran before the durable claim");
    let (chat, task) = answers.expect("chat and task reads waited for SQLite writer");
    assert_eq!(chat["ok"], true, "{chat}");
    assert_eq!(
        task["result"]["task"]["title"], "open during a slow save",
        "{task}"
    );
    assert_eq!(
        tokio::time::timeout(WATCHDOG, received.recv())
            .await
            .unwrap(),
        Some(())
    );
}

/// Like a terminal, this session has no turn-boundary pump. The process
/// exits during the Sent roster save, before the EOF worker closes its tab.
struct ExitDuringReceipt(Arc<AtomicBool>);

impl AgentSession for ExitDuringReceipt {
    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        let exited = Arc::clone(&self.0);
        save_probe::on_next_save(move || exited.store(true, Ordering::SeqCst));
        Ok(())
    }

    fn status(&self) -> AgentStatus {
        if self.0.load(Ordering::SeqCst) {
            AgentStatus::Ended { code: Some(0) }
        } else {
            AgentStatus::Waiting
        }
    }

    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }

    fn exited_within(&self, _: Duration) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    fn end(&self) {}
    fn backdate_last_output(&self, _: Duration) {}
}

#[test]
fn exit_during_sent_save_keeps_receipt_without_restarting_work() {
    let fixture = Fixture::new();
    let state = &fixture.state;
    let key = &fixture.keys[0];
    let agent = crate::agent::derived_agent_id(A);
    let exited = Arc::new(AtomicBool::new(false));
    let id = "exit-during-sent";
    {
        let mut app = state.lock().unwrap();
        insert_agent_tab(
            &mut app,
            &key.root,
            A,
            &agent,
            ExitDuringReceipt(Arc::clone(&exited)),
        );
        assert!(!app.entity_agents_working(A));
    }
    scoped_post(state, id).unwrap();
    DeliveryRunner::drain(state, &FrameClock::new().frame("agent.deliver"));

    let app = state.lock().unwrap();
    let tab = app.session_registry.test_tab(key).unwrap();
    assert!(tab.live && exited.load(Ordering::SeqCst), "EOF is pending");
    let store = app.require_store().unwrap();
    let messages = store.thread_items(&agent).unwrap();
    assert!(messages.iter().any(|item| matches!(
        item,
        ThreadItem::Message(message)
            if message.operation_id.as_deref() == Some(id)
                && message.delivery_status == Some(MessageDeliveryStatus::Sent)
    )));
    let runs = store.load_all_runs().unwrap();
    let run = runs.iter().find(|run| run.id == A).unwrap();
    let saved = run.agents.iter().find(|a| a.id == agent).unwrap();
    assert!(
        saved.working_since.is_none(),
        "dead process was marked Working"
    );
    assert!(!app.entity_agents_working(A));
    assert!(tab.last_delivered_at.is_none());
}

/// A live terminal with no turn-boundary pump. Pause its first unlocked
/// status read after the write so an MCP reply can finish that same turn.
struct WaitingAfterSend {
    sent: AtomicBool,
    poll: OffLockGate,
}

impl AgentSession for WaitingAfterSend {
    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        self.sent.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn status(&self) -> AgentStatus {
        if !crate::app::scopes::is_entered() && self.sent.swap(false, Ordering::SeqCst) {
            self.poll.arrive();
        }
        AgentStatus::Waiting
    }

    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }
    fn exited_within(&self, _: Duration) -> bool {
        false
    }
    fn end(&self) {}
    fn backdate_last_output(&self, _: Duration) {}
}

const OPERATION: &str = "waiting-after-sent";
const REPLY: &str = "The requested change is complete.";

fn final_reply(app: &mut AppState, agent: &str) -> String {
    let reply = app
        .on_agent_mcp_action(
            A,
            agent,
            crate::mcp::BridgeAction::PostThreadMessage {
                still_working: false,
                body: REPLY.into(),
                waiting: false,
                blocked: false,
                alert: None,
                attachments: Vec::new(),
            },
        )
        .unwrap();
    assert!(!app.entity_agents_working(A));
    reply["message_id"].as_str().unwrap().to_owned()
}

fn assert_sent(items: &[ThreadItem]) {
    assert!(items.iter().any(|item| matches!(
        item,
        ThreadItem::Message(message)
            if message.operation_id.as_deref() == Some(OPERATION)
                && message.delivery_status == Some(MessageDeliveryStatus::Sent)
    )));
}

fn assert_reloaded(app: &AppState, agent: &str, report: Option<&str>) {
    let runs = app.require_store().unwrap().load_all_runs().unwrap();
    let run = runs.iter().find(|run| run.id == A).unwrap();
    let saved = run.agents.iter().find(|a| a.id == agent).unwrap();
    assert_sent(&saved.thread.items);
    if let Some(id) = report {
        assert!(saved.thread.items.iter().any(|item| matches!(
            item,
            ThreadItem::Message(message)
                if message.id == id && message.body == REPLY && !message.still_working
        )));
    }
    assert_eq!(saved.working_since.is_some(), report.is_none());
    assert_eq!(app.entity_agents_working(A), report.is_none());
}

fn check_waiting_after_send(
    state: &Arc<AppMutex>,
    key: &TabKey,
    initially_working: bool,
    during_poll: impl FnOnce(&str) -> Option<String>,
) {
    let agent = crate::agent::derived_agent_id(A);
    let (poll, paused) = OffLockGate::new();
    let (session, instance, binding) = {
        let mut app = state.lock().unwrap();
        insert_agent_tab(
            &mut app,
            &key.root,
            A,
            &agent,
            WaitingAfterSend {
                sent: AtomicBool::new(false),
                poll,
            },
        );
        if initially_working {
            app.record_agent_working_since(A, &agent, Some(now_rfc3339()));
        }
        let tab = app.session_registry.test_tab(key).unwrap();
        assert!(tab.live && !tab.session.reports_turn_ends());
        assert_eq!(app.entity_agents_working(A), initially_working);
        (
            Arc::clone(&tab.session),
            tab.session_instance.clone().unwrap(),
            app.resolve_conversation_address(A, Some(&agent)).unwrap(),
        )
    };
    scoped_post(state, OPERATION).unwrap();
    let worker = Arc::clone(state);
    let delivery = std::thread::spawn(move || {
        DeliveryRunner::drain(&worker, &FrameClock::new().frame("agent.deliver"));
    });
    paused.wait_for_arrival();
    {
        let app = state.lock().unwrap();
        assert!(app.delivery_queue.agent_in_flight(key));
        assert_sent(&app.require_store().unwrap().thread_items(&agent).unwrap());
        assert_eq!(app.entity_agents_working(A), initially_working);
    }
    let report = during_poll(&agent);
    paused.release();
    delivery.join().unwrap();
    let app = state.lock().unwrap();
    assert!(app.delivery_queue.fixture_is_drained());
    let tab = app.session_registry.test_tab(key).unwrap();
    assert!(tab.live && Arc::ptr_eq(&tab.session, &session));
    assert_eq!(tab.session_instance.as_ref(), Some(&instance));
    assert_eq!(
        app.resolve_conversation_address(A, Some(&agent)).unwrap(),
        binding
    );
    assert_reloaded(&app, &agent, report.as_deref());
}

#[test]
fn sent_poll_preserves_a_final_reply_before_the_work_clock_started() {
    let fixture = Fixture::new();
    check_waiting_after_send(&fixture.state, &fixture.keys[0], false, |agent| {
        Some(final_reply(&mut fixture.state.lock().unwrap(), agent))
    });
}

#[test]
fn sent_poll_preserves_a_done_report_before_the_work_clock_started() {
    use crate::thread::MessageOutcome;

    let fixture = Fixture::new();
    let state = &fixture.state;
    check_waiting_after_send(state, &fixture.keys[0], false, |agent| {
        let generation = state
            .lock()
            .unwrap()
            .mcp_conversation_generation(A, agent)
            .unwrap();
        let reply = super::report_done(state, &generation, REPLY);
        assert!(reply.is_none(), "{reply:?}");

        let app = state.lock().unwrap();
        assert!(!app.entity_agents_working(A));
        let report = app
            .agent_conversation(A, Some(agent))
            .unwrap()
            .items
            .iter()
            .find_map(|item| match item {
                ThreadItem::Message(message)
                    if message.body == REPLY
                        && message.outcome == Some(MessageOutcome::Completed) =>
                {
                    Some(message.id.clone())
                }
                _ => None,
            })
            .expect("the done report must be committed before the poll resumes");
        Some(report)
    });
}

#[test]
fn sent_poll_preserves_a_final_reply_that_stopped_an_existing_clock() {
    let fixture = Fixture::new();
    check_waiting_after_send(&fixture.state, &fixture.keys[0], true, |agent| {
        Some(final_reply(&mut fixture.state.lock().unwrap(), agent))
    });
}

#[test]
fn sent_poll_starts_work_when_no_reply_intervenes() {
    let fixture = Fixture::new();
    check_waiting_after_send(&fixture.state, &fixture.keys[0], false, |_| None);
}

#[test]
fn sent_poll_preserves_the_same_agents_reply_from_another_checkout() {
    let fixture = super::physical::Alias::new(AgentStatus::Waiting);
    let original = fixture.turn.tab_key();
    check_waiting_after_send(&fixture.state, &original, false, |agent| {
        fixture.redirect();
        let root = AppState::canonical_root(&fixture.alias);
        assert_ne!(root, original.root);
        let mut app = fixture.state.lock().unwrap();
        let second = insert_agent_tab(
            &mut app,
            &root,
            A,
            agent,
            DictatedSession::reporting(AgentStatus::Working),
        );
        assert_eq!(app.entity_agent_root(A).unwrap(), root);
        let first = app.session_registry.test_tab(&original).unwrap();
        let other = app.session_registry.test_tab(&second).unwrap();
        assert!(first.live && other.live);
        let first = first.session_instance.as_ref().unwrap();
        let other = other.session_instance.as_ref().unwrap();
        assert_ne!(first.id, other.id);
        assert_eq!(first.agent_id, other.agent_id);
        assert_eq!(first.conversation_id, other.conversation_id);
        Some(final_reply(&mut app, agent))
    });
}

struct CompletionDuringSend(OffLockGate);

impl AgentSession for CompletionDuringSend {
    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        self.0.arrive();
        Ok(())
    }

    fn status(&self) -> AgentStatus {
        AgentStatus::Waiting
    }
    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }
    fn exited_within(&self, _: Duration) -> bool {
        false
    }
    fn end(&self) {}
    fn backdate_last_output(&self, _: Duration) {}
}

#[test]
fn delivery_regression_completion_during_send_keeps_sent_and_stopped_clock() {
    for initially_working in [false, true] {
        let fixture = Fixture::new();
        let state = &fixture.state;
        let agent = crate::agent::derived_agent_id(A);
        let (send, paused) = OffLockGate::new();
        {
            let mut app = state.lock().unwrap();
            insert_agent_tab(
                &mut app,
                &fixture.keys[0].root,
                A,
                &agent,
                CompletionDuringSend(send),
            );
            if initially_working {
                app.record_agent_working_since(A, &agent, Some(now_rfc3339()));
            }
            assert_eq!(app.entity_agents_working(A), initially_working);
        }
        scoped_post(state, OPERATION).unwrap();
        let report = std::thread::scope(|threads| {
            let paused = paused;
            threads
                .spawn(|| DeliveryRunner::drain(state, &FrameClock::new().frame("agent.deliver")));
            paused.wait_for_arrival();
            let report = final_reply(&mut state.lock().unwrap(), &agent);
            paused.release();
            report
        });
        assert_reloaded(&state.lock().unwrap(), &agent, Some(&report));
    }
}
