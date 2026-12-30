//! A notice still waiting out its settle window when the bridge went down:
//! the next start wakes its agent, once, from what is stored.

use super::stall_activity::{boot, install_harness, mark_session_live};
use super::*;
use crate::agent_message::MessageKind;
use crate::thread::{MessageDeliveryStatus, ThreadItem};
use std::path::PathBuf;
use std::time::Duration;

/// One agent on a state root that outlives each start of the bridge.
struct Bridge {
    state: Arc<AppMutex>,
    root: PathBuf,
    owner: String,
    agent: String,
    _dirs: (tempfile::TempDir, tempfile::TempDir),
}

impl Bridge {
    fn started() -> Self {
        let (state, root, owner, agent, dirs) = standing_on(boot).shared();
        Self {
            state,
            root,
            owner,
            agent,
            _dirs: dirs,
        }
    }

    fn with<T>(&self, work: impl FnOnce(&mut AppState) -> T) -> T {
        work(&mut self.state.lock().unwrap())
    }

    fn notice(&self, body: &str) {
        self.notice_for(&self.agent, "task_notice", None, body);
    }

    fn notice_for(&self, agent: &str, phase: &'static str, kind: Option<MessageKind>, body: &str) {
        self.with(|app| {
            app.post_from_build_and_wake_as(&self.owner, agent, (phase, kind), |thread, now| {
                thread.post_user_from_build(body, now);
            })
            .unwrap();
        });
    }

    fn another_agent(&self) -> String {
        let added =
            self.with(|app| app.handle(req("agent.add", json!({ "entity_id": self.owner }))));
        added["result"]["agent"]["id"].as_str().unwrap().to_string()
    }

    /// The process is gone and wrote nothing on its way out.
    fn crash(&mut self) {
        self.state = boot(&self.root).shared();
    }

    /// The process wrote who was up before it went.
    fn stop(&mut self) {
        let roster = self.with(|app| app.resume_roster("previous"));
        self.crash();
        roster.save(&self.root).unwrap();
    }

    fn resume(&self) -> Vec<String> {
        AppState::resume_after_restart(&self.state, &self.root, "current")
    }

    /// Every turn due once the settle windows end, as the agent it wakes and
    /// whether it is only maintenance.
    fn wakes(&self) -> Vec<(String, bool)> {
        self.with(|app| {
            app.delivery_queue.lapse_settle_windows();
            let mut turns = app.take_pending_turns();
            let mut woken = Vec::new();
            while let Some((turn, mark)) = turns.next_turn() {
                woken.push((turn.agent_id.clone(), turn.is_stall_maintenance()));
                mark.settle(app);
            }
            woken
        })
    }

    fn assert_wakes_once(&self) {
        assert_eq!(self.wakes(), [(self.agent.clone(), false)]);
    }

    fn assert_wakes_nobody(&self) {
        assert_eq!(self.wakes(), []);
    }

    /// Start with a session that takes whatever is sent, straight away.
    fn resume_delivering(&self) -> Vec<String> {
        self.with(|app| {
            app.delivery_queue
                .set_notice_settle_window_for_test(Duration::ZERO);
            install_harness(app, &self.owner, &self.agent);
        });
        self.resume()
    }

    fn delivery_of(&self, body: &str) -> Option<MessageDeliveryStatus> {
        self.with(|app| {
            let thread = app.agent_conversation(&self.owner, Some(&self.agent));
            let mut items = thread.unwrap().items.iter();
            items.find_map(|item| match item {
                ThreadItem::Message(message) if message.body == body => message.delivery_status,
                _ => None,
            })
        })
    }

    fn sql(&self, statement: &str) {
        self.with(|app| {
            let store = app.store.as_ref().unwrap();
            store.writer_for_test().execute_batch(statement).unwrap();
        });
    }
}

#[test]
fn a_stop_inside_the_window_wakes_an_agent_that_was_not_running() {
    let mut bridge = Bridge::started();
    bridge.notice("Task #1 moved to Done.");
    bridge.stop();
    assert!(bridge.resume().is_empty(), "nobody was up");
    bridge.assert_wakes_once();
}

#[test]
fn a_stop_inside_the_window_wakes_an_agent_whose_session_was_idle_once() {
    let mut bridge = Bridge::started();
    bridge.with(|app| mark_session_live(app, &bridge.owner, &bridge.agent));
    let body = "Task #1 moved to Done.";
    bridge.notice(body);
    bridge.stop();
    assert_eq!(bridge.resume_delivering(), [bridge.agent.clone()]);
    assert_eq!(
        bridge.delivery_of(body),
        Some(MessageDeliveryStatus::Sent),
        "the resume carries the notice"
    );
    bridge.assert_wakes_nobody();
}

#[test]
fn a_crash_inside_the_window_wakes_the_agent() {
    let mut bridge = Bridge::started();
    bridge.notice("Task #1 moved to Done.");
    bridge.crash();
    bridge.resume();
    bridge.assert_wakes_once();
}

#[test]
fn several_waiting_notices_wake_their_agent_once() {
    let mut bridge = Bridge::started();
    for body in ["Task #1 moved.", "Task #2 moved.", "Task #3 moved."] {
        bridge.notice(body);
    }
    let other = bridge.another_agent();
    bridge.notice_for(&other, "task_notice", None, "Task #4 moved.");
    bridge.crash();
    bridge.resume();
    let mut wakes = bridge.wakes();
    wakes.sort();
    let mut expected = [(bridge.agent.clone(), false), (other, false)];
    expected.sort();
    assert_eq!(wakes, expected);
}

#[test]
fn a_user_post_between_roster_entries_keeps_the_post_and_restart_notice() {
    use crate::app::runtime::resume::before_resume_entry;
    use crate::harness::{test_session_factory, OpenedSession, SessionOutput};

    const BODY: &str = "Check the newly arriving user message";
    const OPERATION: &str = "posted-between-resume-entries";
    let mut bridge = Bridge::started();
    let another = bridge.another_agent();
    let roster = bridge.with(|app| {
        for agent in [&bridge.agent, &another] {
            mark_session_live(app, &bridge.owner, agent);
        }
        app.resume_roster("previous")
    });
    assert_eq!(roster.agents.len(), 2);
    let [first, second] = roster.agents.as_slice() else {
        unreachable!()
    };
    let target = second.agent_id.clone();
    bridge.crash();
    roster.save(&bridge.root).unwrap();
    let checkout = bridge.with(|app| {
        install_harness(app, &bridge.owner, &first.agent_id);
        app.entity_agent_root(&bridge.owner).unwrap()
    });
    let turns = SessionLog::default();
    let factory_log = turns.clone();
    let opens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let opens_at_factory = Arc::clone(&opens);
    let _provider = test_session_factory::install(
        checkout.clone(),
        Arc::new(move |_, _| {
            opens_at_factory.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let (activity, output) = tokio::sync::broadcast::channel(16);
            Ok(OpenedSession {
                session: Arc::new(
                    DictatedSession::reporting(AgentStatus::Waiting)
                        .reporting_activity(activity)
                        .recording_into(&factory_log),
                ),
                output: SessionOutput::reporting(output, None),
            })
        }),
    );

    let handler = AppState::handler(Arc::clone(&bridge.state));
    let state = Arc::clone(&bridge.state);
    let key = TabKey::agent(&checkout, &target);
    let during = turns.clone();
    let owner = bridge.owner.clone();
    let agent = target.clone();
    before_resume_entry::on_next(move || {
        before_resume_entry::on_next(move || {
            assert!(state
                .lock()
                .unwrap()
                .session_registry
                .test_tab(&key)
                .is_none());
            let reply = handler.call(
                SessionSender::detached("restart-race"),
                req(
                    "thread.post",
                    json!({
                        "entity_id":owner,"agent_id":agent,"body":BODY,"operation_id":OPERATION,
                    }),
                ),
            );
            assert_eq!(reply["ok"], true, "{reply}");
            assert!(state
                .lock()
                .unwrap()
                .session_registry
                .test_tab(&key)
                .is_some());
            assert_eq!(during.turns().len(), 1);
            assert!(during.turns()[0].contains(BODY));
        });
    });

    assert_eq!(bridge.resume(), [first.agent_id.clone(), target.clone()]);
    let sent = turns.turns();
    assert!(
        sent.len() <= 2,
        "the restart may send at most one extra turn: {sent:?}"
    );
    assert_eq!(opens.load(std::sync::atomic::Ordering::Relaxed), 1);
    let receipt = bridge
        .state
        .store()
        .unwrap()
        .operation(OPERATION)
        .unwrap()
        .unwrap();
    assert_eq!(receipt.status, crate::operation::OperationStatus::Delivered);
    bridge.with(|app| {
        let thread = app
            .agent_conversation(&bridge.owner, Some(&target))
            .unwrap();
        let messages: Vec<_> = thread
            .items
            .iter()
            .filter_map(|item| match item {
                ThreadItem::Message(message) => Some(message),
                _ => None,
            })
            .collect();
        assert_eq!(
            messages
                .iter()
                .filter(|message| message.body == BODY)
                .count(),
            1
        );
        assert_eq!(
            messages
                .iter()
                .filter(|message| message.body.contains("Build restarted at"))
                .count(),
            1
        );
    });
}

#[test]
fn a_second_restart_before_delivery_still_wakes_the_agent() {
    let mut bridge = Bridge::started();
    bridge.notice("Task #1 moved to Done.");
    for _ in 0..2 {
        bridge.crash();
        bridge.resume();
    }
    bridge.assert_wakes_once();
}

#[test]
fn a_second_restart_never_delivers_a_notice_twice() {
    let mut bridge = Bridge::started();
    let body = "Task #1 moved to Done.";
    bridge.notice(body);
    bridge.crash();
    bridge.resume_delivering();
    assert_eq!(
        bridge.delivery_of(body),
        Some(MessageDeliveryStatus::Sent),
        "the first start delivers it"
    );
    bridge.crash();
    bridge.resume();
    bridge.assert_wakes_nobody();
}

#[test]
fn notices_stored_before_the_upgrade_wake_nobody() {
    let mut bridge = Bridge::started();
    bridge.notice("Task #1 moved to Done.");
    // What an earlier bridge left behind: the message, and no record of a wake.
    bridge.sql("DROP TABLE IF EXISTS notice_wakes");
    bridge.crash();
    bridge.resume();
    bridge.assert_wakes_nobody();
}

#[test]
fn a_removed_agent_is_not_woken() {
    let mut bridge = Bridge::started();
    let other = bridge.another_agent();
    bridge.notice_for(&other, "task_notice", None, "Task #1 moved.");
    let removed = bridge.with(|app| {
        app.handle(req(
            "agent.remove",
            json!({ "entity_id": bridge.owner, "agent_id": other }),
        ))
    });
    assert_eq!(removed["ok"], true, "{removed:?}");
    bridge.crash();
    bridge.resume();
    bridge.assert_wakes_nobody();
}

#[test]
fn an_agent_whose_workspace_is_gone_is_not_woken() {
    let mut bridge = Bridge::started();
    bridge.notice("Task #1 moved to Done.");
    bridge.crash();
    let checkout = bridge.with(|app| app.runs[&bridge.owner].worktree.path.clone());
    std::fs::rename(&checkout, checkout.with_extension("gone")).unwrap();
    bridge.resume();
    bridge.assert_wakes_nobody();
}

#[test]
fn an_archived_project_keeps_its_agents_asleep() {
    let mut bridge = Bridge::started();
    bridge.notice("Task #1 moved to Done.");
    bridge.crash();
    bridge.with(|app| app.projects.at_mut(0).archived_at = Some(1));
    bridge.resume();
    bridge.assert_wakes_nobody();
}

#[test]
fn a_roll_that_opts_out_leaves_the_wake_for_the_next_start() {
    let mut bridge = Bridge::started();
    bridge.notice("Task #1 moved to Done.");
    bridge.crash();
    std::fs::write(bridge.root.join(OPT_OUT_FILE), "").unwrap();
    bridge.resume();
    bridge.assert_wakes_nobody();
    bridge.crash();
    bridge.resume();
    bridge.assert_wakes_once();
}

#[test]
fn a_waiting_stall_report_still_wakes_as_maintenance() {
    let mut bridge = Bridge::started();
    let report = format!(
        "Task #1 stalled.\n\n{}",
        crate::templates::STALLED_TASKS_MESSAGE_FOOTER
    );
    let kind = Some(MessageKind::StalledTasks);
    bridge.notice_for(&bridge.agent, "stalled_tasks", kind, &report);
    bridge.crash();
    bridge.resume();
    assert_eq!(bridge.wakes(), [(bridge.agent.clone(), true)]);
}

/// The restart notice is Build's own and rides the turn that brought the
/// agent back; it is no reason to wake anybody at a later start.
#[test]
fn the_restart_notice_itself_wakes_nobody_later() {
    let mut bridge = Bridge::started();
    bridge.with(|app| mark_session_live(app, &bridge.owner, &bridge.agent));
    bridge.stop();
    assert_eq!(bridge.resume().len(), 1);
    bridge.with(|app| {
        app.edit_agent_record(
            "the session closed",
            &bridge.owner,
            &bridge.agent,
            |agent| {
                agent.state = AgentLifecycle::Idle;
            },
        )
    });
    bridge.crash();
    bridge.resume();
    bridge.assert_wakes_nobody();
}
