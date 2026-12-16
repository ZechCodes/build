use super::*;
use crate::thread::{MessageDeliveryStatus, ThreadItem};
use std::sync::atomic::{AtomicBool, Ordering};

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

fn check_waiting_after_send(complete_during_poll: bool) {
    const OPERATION: &str = "waiting-after-sent";
    const REPLY: &str = "The requested change is complete.";
    let fixture = Fixture::new();
    let key = &fixture.keys[0];
    let agent = crate::agent::derived_agent_id(A);
    let (poll, paused) = OffLockGate::new();
    {
        let mut app = fixture.state.lock().unwrap();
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
        let tab = app.session_registry.test_tab(key).unwrap();
        assert!(tab.live && !tab.session.reports_turn_ends());
        assert!(!app.entity_agents_working(A));
    }
    scoped_post(&fixture.state, OPERATION).unwrap();
    let state = Arc::clone(&fixture.state);
    let delivery = std::thread::spawn(move || {
        DeliveryRunner::drain(&state, &FrameClock::new().frame("agent.deliver"));
    });
    paused.wait_for_arrival();
    let sent = |items: &[ThreadItem]| {
        items.iter().any(|item| {
            matches!(
                item,
                ThreadItem::Message(message)
                    if message.operation_id.as_deref() == Some(OPERATION)
                        && message.delivery_status == Some(MessageDeliveryStatus::Sent)
            )
        })
    };
    let report = {
        let mut app = fixture.state.lock().unwrap();
        assert!(app.delivery_queue.agent_in_flight(key));
        assert!(sent(
            &app.require_store().unwrap().thread_items(&agent).unwrap()
        ));
        assert!(!app.entity_agents_working(A));
        let report = complete_during_poll.then(|| {
            let reply = app
                .on_agent_mcp_action(
                    A,
                    &agent,
                    crate::mcp::BridgeAction::PostThreadMessage {
                        still_working: false,
                        body: REPLY.into(),
                        options: Vec::new(),
                        attachments: Vec::new(),
                    },
                )
                .unwrap();
            reply["message_id"].as_str().unwrap().to_owned()
        });
        assert!(!app.entity_agents_working(A));
        report
    };
    paused.release();
    delivery.join().unwrap();
    let app = fixture.state.lock().unwrap();
    assert!(app.delivery_queue.fixture_is_drained());
    assert!(app.session_registry.test_tab(key).unwrap().live);
    let store = app.require_store().unwrap();
    let items = store.thread_items(&agent).unwrap();
    assert!(sent(&items));
    if let Some(id) = report {
        assert!(items.iter().any(|item| matches!(
            item,
            ThreadItem::Message(message) if message.id == id && message.body == REPLY
        )));
    }
    let runs = store.load_all_runs().unwrap();
    let run = runs.iter().find(|run| run.id == A).unwrap();
    let saved = run.agents.iter().find(|a| a.id == agent).unwrap();
    assert_eq!(saved.working_since.is_some(), !complete_during_poll);
    assert_eq!(app.entity_agents_working(A), !complete_during_poll);
}

#[test]
fn sent_poll_preserves_a_final_reply_before_the_work_clock_started() {
    check_waiting_after_send(true);
}

#[test]
fn sent_poll_starts_work_when_no_reply_intervenes() {
    check_waiting_after_send(false);
}
