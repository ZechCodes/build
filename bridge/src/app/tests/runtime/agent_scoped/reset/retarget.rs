use super::super::{physical::Alias, scoped_post, A};
use super::*;
use crate::thread::{MessageDeliveryStatus, ThreadItem};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const BUSY: &str = "conversation.reset: session delivery is in progress; try again shortly";
const OPERATION: &str = "retarget-after-sent";

/// A terminal with no turn reports. Only the unlocked poll after the
/// handoff pauses, so reset can run while its delivery ticket is still out.
struct SentPoll {
    sent: AtomicBool,
    gate: OffLockGate,
}

impl AgentSession for SentPoll {
    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        self.sent.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn status(&self) -> AgentStatus {
        if !crate::app::scopes::is_entered() && self.sent.swap(false, Ordering::SeqCst) {
            self.gate.arrive();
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

fn assert_refused(state: &AppMutex, params: &Value) {
    assert_eq!(begin_reset(state, params).err().as_deref(), Some(BUSY));
    let app = state.lock().unwrap();
    assert_eq!(
        app.agent_conversation(A, None).unwrap().id,
        params["expected_thread_id"]
    );
}

fn pause_sent_poll(fixture: &Alias) -> (Value, impl FnOnce()) {
    let state = &fixture.state;
    let key = fixture.turn.tab_key();
    let agent = &fixture.turn.agent_id;
    let (gate, poll) = OffLockGate::new();
    {
        let mut app = state.lock().unwrap();
        app.session_registry.test_tab_mut(&key).unwrap().session = Arc::new(SentPoll {
            sent: AtomicBool::new(false),
            gate,
        });
    }
    scoped_post(state, OPERATION).unwrap();
    let worker = Arc::clone(state);
    let delivery = std::thread::spawn(move || {
        DeliveryRunner::drain(&worker, &FrameClock::new().frame("agent.deliver"));
    });
    poll.wait_for_arrival();
    let params = {
        let app = state.lock().unwrap();
        assert!(app.delivery_queue.agent_in_flight(&key));
        let items = app.require_store().unwrap().thread_items(agent).unwrap();
        assert!(items.iter().any(|item| matches!(
            item,
            ThreadItem::Message(message)
                if message.operation_id.as_deref() == Some(OPERATION)
                    && message.delivery_status == Some(MessageDeliveryStatus::Sent)
        )));
        reset_params(&app, A, agent)
    };
    (params, move || {
        poll.release();
        delivery.join().unwrap();
    })
}

#[test]
fn retarget_during_sent_poll_cannot_reset_under_the_old_session() {
    let fixture = Alias::new(AgentStatus::Waiting);
    let state = &fixture.state;
    let key = fixture.turn.tab_key();
    let (params, resume) = pause_sent_poll(&fixture);
    fixture.redirect();
    let refusal = match begin_reset(state, &params) {
        Ok(work) => {
            finish_reset(state, &params, work);
            None
        }
        Err(error) => Some(error),
    };
    resume();
    {
        let app = state.lock().unwrap();
        assert!(app.delivery_queue.fixture_is_drained());
        if refusal.is_none() {
            assert!(!app.entity_agents_working(A), "the old poll restarted work");
            assert!(
                !app.session_registry.contains(&key),
                "old tab survived reset"
            );
        }
        assert_eq!(refusal.as_deref(), Some(BUSY));
        assert_eq!(
            app.agent_conversation(A, None).unwrap().id,
            params["expected_thread_id"]
        );
    }
    // The ticket is gone, but the old live session still needs retirement.
    assert_refused(state, &params);
    std::fs::remove_file(&fixture.alias).unwrap();
    std::os::unix::fs::symlink(&key.root, &fixture.alias).unwrap();
    finish_reset(state, &params, begin_reset(state, &params).unwrap());
    let app = state.lock().unwrap();
    assert!(!app.session_registry.contains(&key));
    assert!(!app.entity_agents_working(A));
    assert!(app.operation_receipt(OPERATION).unwrap().is_none());
}

#[test]
fn retarget_after_reset_claim_does_not_revive_the_retired_session() {
    let fixture = Alias::new(AgentStatus::Waiting);
    let state = &fixture.state;
    let key = fixture.turn.tab_key();
    let (params, resume) = pause_sent_poll(&fixture);
    let work = begin_reset(state, &params).unwrap();
    fixture.redirect();
    resume();
    {
        let app = state.lock().unwrap();
        assert!(app.delivery_queue.fixture_is_drained());
        assert!(!app.session_registry.contains(&key));
        assert!(!app.entity_agents_working(A), "the old poll restarted work");
    }
    finish_reset(state, &params, work);
    let app = state.lock().unwrap();
    assert!(!app.session_registry.contains(&key));
    assert!(!app.entity_agents_working(A));
}

#[test]
fn retarget_cannot_hide_a_spawn_claim_or_silent_delivery_from_reset() {
    let mut fixture = Alias::new(AgentStatus::Waiting);
    let state = &fixture.state;
    let key = fixture.turn.tab_key();
    let (params, claim) = {
        let mut app = state.lock().unwrap();
        app.session_registry.test_remove_tab(&key).unwrap();
        let params = reset_params(&app, A, &fixture.turn.agent_id);
        (params, app.session_registry.take_spawn_claim(key))
    };
    fixture.redirect();
    assert_refused(state, &params);
    fixture.turn.say = None;
    let ticket = {
        let mut app = state.lock().unwrap();
        app.session_registry.settle_spawn_claim(claim);
        app.delivery_queue.start(&fixture.turn)
    };
    assert_refused(state, &params);
    state.lock().unwrap().delivery_queue.settle(ticket);
    finish_reset(state, &params, begin_reset(state, &params).unwrap());
}

struct LateReport {
    report: OffLockGate,
    artifact: PathBuf,
}

impl AgentSession for LateReport {
    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        unreachable!("the terminal has reached EOF")
    }
    fn status(&self) -> AgentStatus {
        AgentStatus::Ended { code: Some(0) }
    }
    fn active_choice(&self) -> (Option<String>, Option<String>) {
        self.report.arrive();
        (Some("retired-model".into()), None)
    }
    fn conversation_artifacts(&self) -> Vec<PathBuf> {
        vec![self.artifact.clone()]
    }
    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }
    fn exited_within(&self, _: Duration) -> bool {
        true
    }
    fn end(&self) {}
    fn backdate_last_output(&self, _: Duration) {}
}

/// Pause after EOF marks the exact registration ended, before the terminal's
/// final self-report returns to the registry.
fn pause_eof(state: &Arc<AppMutex>, key: &TabKey) -> impl FnOnce() {
    let (report, paused) = OffLockGate::new();
    let (session, instance, screen, artifact) = {
        let mut app = state.lock().unwrap();
        let instance = app.session_registry.session_instance(key).unwrap();
        let artifact = app.state_root.join(format!("{}.log", instance.id));
        std::fs::write(&artifact, "old transcript").unwrap();
        let mut tab = app.session_registry.test_tab_mut(key).unwrap();
        tab.session = Arc::new(LateReport {
            report,
            artifact: artifact.clone(),
        });
        let screen = ScreenHandle::new(&key.tab_id, 80, 24);
        tab.screen = Some(screen.clone());
        (Arc::clone(&tab.session), instance, screen, artifact)
    };
    let worker = Arc::clone(state);
    let old = key.clone();
    let pump = std::thread::spawn(move || {
        end_of_session(&worker, &old, &session, Some(&instance), &screen);
    });
    paused.wait_for_arrival();
    move || {
        paused.release();
        pump.join().unwrap();
        assert!(
            !artifact.exists(),
            "retained session artifact survived reset"
        );
    }
}

#[test]
fn reset_retires_ended_tabs_at_both_checkouts_before_late_reports() {
    let fixture = Alias::new(AgentStatus::Waiting);
    let state = &fixture.state;
    let first = fixture.turn.tab_key();
    let agent = &fixture.turn.agent_id;
    let first_report = pause_eof(state, &first);
    fixture.redirect();
    let (second, peer, peer_history, params) = {
        let mut app = state.lock().unwrap();
        let root = app.entity_agent_root(A).unwrap();
        assert_ne!(root, first.root);
        let idle = || DictatedSession::reporting(AgentStatus::Waiting);
        let second = insert_agent_tab(&mut app, &root, A, agent, idle());
        let added = app.agent_add(&json!({"entity_id": A})).unwrap();
        let other = added["agent"]["id"].as_str().unwrap();
        let peer = insert_agent_tab(&mut app, &root, A, other, idle());
        let history = app.agent_conversation(A, Some(other)).unwrap().clone();
        (second, peer, history, reset_params(&app, A, agent))
    };
    let second_report = pause_eof(state, &second);
    {
        let app = state.lock().unwrap();
        assert!(app.delivery_queue.fixture_is_drained());
        for key in [&first, &second] {
            assert!(!app.session_registry.test_tab(key).unwrap().live);
        }
    }
    let work = begin_reset(state, &params).expect("both sessions reached EOF");
    let thread = finish_reset(state, &params, work);
    first_report();
    second_report();
    let app = state.lock().unwrap();
    for key in [&first, &second] {
        assert!(
            !app.session_registry.contains(key),
            "{key:?} survived reset"
        );
    }
    let reset = app.entity_agents(A).unwrap().by_id(agent).unwrap();
    assert_eq!(reset.thread.id, thread);
    assert!(reset.thread.sessions.is_empty());
    assert_eq!(reset.active_model, None);
    assert_eq!(reset.resume_session_id, None);
    let sibling = app.session_registry.session_instance(&peer).unwrap();
    assert!(app.session_registry.agent_is_live(&peer));
    assert_eq!(
        app.agent_conversation(A, Some(&sibling.agent_id)).unwrap(),
        &peer_history
    );
}
