use super::project_agent::project_agent;
use super::runtime::frame_locks::{gated_tab, GatedHarness};
use super::tracker::{filed, tracked};
use super::workspace_reclaim::{call, daily, now_ms};
use super::*;
use crate::app::AppMutex;
use crate::harness::{AgentStatus, SessionStatusSnapshot};
use crate::mcp::BridgeAction;
use crate::tracker::Assignee;
use tokio::sync::watch;

const HOUR: i64 = 3_600_000;

#[test]
fn stall_service_delivers_to_a_coordinator_holding_the_task_until_they_act() {
    let temp = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(temp.path());
    let (owner, coordinator) = project_agent(&mut app, &project);
    let root = AppState::canonical_root(&app.runs[&owner].worktree.path);
    let key = TabKey::agent(&root, &coordinator);
    let choice = app.runs[&owner]
        .agents
        .by_id(&coordinator)
        .unwrap()
        .choice
        .clone();
    let mut tab = gated_tab(
        &root,
        TabRole::Agent {
            owner: owner.clone(),
            agent_id: coordinator.clone(),
            provider: choice.provider,
        },
        GatedHarness::new(),
    );
    tab.session_instance =
        app.record_agent_session_start(&owner, &coordinator, &root, &choice, "test");
    let (status, _) = watch::channel(SessionStatusSnapshot::new(AgentStatus::Waiting));
    tab.session = Arc::new(ReportSession(status.clone()));
    app.session_registry.test_insert_tab(key.clone(), tab);
    app.delivery_queue
        .set_notice_settle_window_for_test(Duration::ZERO);
    app.reclaim_policy = daily();
    let epic = seed_task(&mut app, &project, "Epic", None);
    let child = seed_task(&mut app, &project, "Coordinator action", Some(&epic));
    let state = app.shared();
    let idle_at = now_ms() + 3 * HOUR;

    AppState::sweep_task_stalls_at(&state, idle_at);
    assert!(state
        .lock()
        .unwrap()
        .session_registry
        .test_tab(&key)
        .unwrap()
        .last_delivered_at
        .is_some());
    assert_running_report_excluded(&state, &coordinator, &status);
    assert!(detail(&state, &epic)["task"]["stalled"].is_string());
    let child_detail = detail(&state, &child);
    assert!(child_detail["task"]["stalled"].is_string());
    let stall = child_detail["timeline"].as_array().unwrap().last().unwrap();
    assert_eq!(stall["kind"], "stalled");
    assert_eq!(stall["actor"], json!({"kind":"build"}));
    assert_initial_report(&seen_reports(&state, &owner, &coordinator));

    AppState::sweep_task_stalls_at(&state, idle_at + 1_000);
    assert_eq!(seen_reports(&state, &owner, &coordinator).len(), 1);
    assert_eq!(
        detail(&state, &child)["task"]["stalled"],
        child_detail["task"]["stalled"]
    );
    status.send_modify(|snapshot| {
        snapshot.status = AgentStatus::Waiting;
        snapshot.turn_open = Some(false);
        snapshot.ended_turn_count += 1;
        snapshot.working_since = None;
    });
    AppState::sweep_task_stalls_at(&state, idle_at + 24 * HOUR);
    assert_eq!(seen_reports(&state, &owner, &coordinator).len(), 2);

    state
        .lock()
        .unwrap()
        .on_agent_mcp_action(
            &owner,
            &coordinator,
            BridgeAction::TrackerCommentTask {
                task_id: child.clone(),
                body: "Resuming this task.".into(),
                refs: Vec::new(),
                track: None,
                attachments: Vec::new(),
                notify_user: None,
                mention_user: None,
            },
        )
        .unwrap();
    for id in [epic, child] {
        let detail = detail(&state, &id);
        assert!(detail["task"]["stalled"].is_null());
        assert!(detail["timeline"].as_array().unwrap().iter().any(|entry| {
            entry["kind"] == "stall_cleared" && entry["actor"] == json!({"kind":"build"})
        }));
    }
}

fn assert_initial_report(reports: &[String]) {
    assert_eq!(reports.len(), 1);
    let first = &reports[0];
    assert_eq!(
        first.lines().next(),
        Some("1 stalled task — #2 Coordinator action")
    );
    assert!(first.contains("#2 \"Coordinator action\""), "{first}");
    assert!(!first.contains("#1 \"Epic\""), "{first}");
}

fn assert_running_report_excluded(
    state: &Arc<AppMutex>,
    coordinator: &str,
    status: &watch::Sender<SessionStatusSnapshot>,
) {
    let snapshot = status.borrow().clone();
    assert_eq!(snapshot.status, AgentStatus::Working);
    assert_eq!(snapshot.turn_open, Some(true));
    let activity = state
        .lock()
        .unwrap()
        .stall_agent_activity(&[coordinator.to_owned()].into());
    let activity = &activity[coordinator];
    assert!(!activity.working, "a live report turn counts as task work");
    assert!(
        !activity.active,
        "a live report turn blocks a stalled-task sweep"
    );
}

struct ReportSession(watch::Sender<SessionStatusSnapshot>);

impl AgentSession for ReportSession {
    fn send_turn(&self, _turn: &Turn) -> Result<(), HarnessError> {
        self.0.send_modify(|snapshot| {
            snapshot.status = AgentStatus::Working;
            snapshot.turn_open = Some(true);
            snapshot.working_since = Some(crate::store::now_rfc3339());
        });
        Ok(())
    }

    fn status(&self) -> AgentStatus {
        self.0.borrow().status
    }

    fn status_changed(&self) -> Option<watch::Receiver<SessionStatusSnapshot>> {
        Some(self.0.subscribe())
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

fn seed_task(app: &mut AppState, project: &str, title: &str, parent: Option<&str>) -> String {
    let id = filed(app, project, title)["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let store = app.store.as_ref().unwrap();
    let mut task = store.load_tracker_task(&id).unwrap().unwrap();
    task.status = "in_progress".into();
    task.links.parent_task_id = parent.map(str::to_owned);
    task.assignee = parent.map(|_| Assignee::ProjectAgent);
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    id
}

fn seen_reports(state: &Arc<AppMutex>, owner: &str, coordinator: &str) -> Vec<String> {
    let app = state.lock().unwrap();
    app.runs[owner]
        .agents
        .by_id(coordinator)
        .unwrap()
        .thread
        .items
        .iter()
        .filter_map(|item| match item {
            crate::thread::ThreadItem::Message(message)
                if message.from_build
                    && message
                        .body
                        .ends_with(crate::templates::STALLED_TASKS_MESSAGE_FOOTER) =>
            {
                assert!(crate::app::runtime::stall_activity::is_stall_maintenance_message(message));
                assert_eq!(
                    message.delivery_status,
                    Some(crate::thread::MessageDeliveryStatus::Sent),
                    "the provider accepted the digest turn"
                );
                Some(message.body.clone())
            }
            _ => None,
        })
        .collect()
}

fn detail(state: &Arc<AppMutex>, id: &str) -> Value {
    call(state, "tasks.get", json!({"task_id":id}))["result"].clone()
}
