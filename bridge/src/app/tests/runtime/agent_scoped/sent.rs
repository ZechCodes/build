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
