use super::*;
use crate::app::tests::runtime::frame_locks::{gated_tab, GatedHarness};
use crate::app::tests::tracker::filed;
use crate::app::tests::workspace_reclaim::now_ms;
use crate::harness::SessionStatusSnapshot;
use crate::session_summary::message_millis;
use crate::store::TaskStallChange;
use crate::tracker::Assignee;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};

const LAST_WORKED: &str = "2026-01-01T12:00:00Z";

#[test]
fn custody_headlines_do_not_change_stall_maintenance_classification() {
    use crate::app::runtime::stall_activity::is_stall_maintenance_message;
    use crate::thread::{Thread, ThreadItem, WebhookProvenance};

    let mut thread = Thread::new("custody");
    let old_body = "Build task custody\n\n#1 Task (In progress) — no agent assigned.";
    let new_body = concat!(
        "In progress task #1 has no assigned agent\n\n",
        "Check the task and arrange its next step.\n\n",
        "This task custody notice is from Build.",
    );
    thread.post_user_from_build(old_body, LAST_WORKED);
    thread.post_user_from_build(new_body, LAST_WORKED);
    thread.post_user(new_body, None, LAST_WORKED);
    thread.post_user(new_body, None, LAST_WORKED);
    thread.wear_webhook(WebhookProvenance {
        hook_id: "hook-1".into(),
        delivery_id: "delivery-1".into(),
        handler_revision: "revision-1".into(),
        received_at: LAST_WORKED.into(),
    });

    let saved = serde_json::to_string(&thread.items).unwrap();
    let restored: Vec<ThreadItem> = serde_json::from_str(&saved).unwrap();
    let classified: Vec<_> = restored
        .iter()
        .filter_map(|item| match item {
            ThreadItem::Message(message) => Some(is_stall_maintenance_message(message)),
            ThreadItem::Event(_) => None,
        })
        .collect();
    assert_eq!(classified, [true, true, false, false]);
}

#[test]
fn startup_retires_a_persisted_clock_with_no_resume_roster() {
    let mut standing = standing_on(boot);
    let (state, root, owner, agent) = standing.parts();
    state.start_agent_working(&owner, &agent, LAST_WORKED);
    let Standing {
        state, _home, _tmp, ..
    } = standing;
    drop(state);

    let app = boot(&root).shared();
    assert!(app.lock().unwrap().entity_agents_working(&owner));
    let changes = app.lock().unwrap().changes();
    let (browser, mut pushes, key) = SessionSender::observable("startup-clock");
    changes.subscribe(
        &browser,
        crate::changes::SubscriptionSpec {
            id: "startup-clock".into(),
            scope: crate::changes::Scope::All,
            kinds: [crate::changes::Kind::State].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    assert!(AppState::resume_after_restart(&app, &root, "current").is_empty());
    changes.flush();
    let items: Vec<_> = std::iter::from_fn(|| pushes.try_recv().ok())
        .flat_map(|push| {
            SessionSender::decrypt_push(&key, &push)["items"]
                .as_array()
                .unwrap()
                .clone()
        })
        .collect();
    let digest = items
        .iter()
        .filter(|item| item["entity_id"] == owner)
        .find_map(|item| {
            item["state"]["agents"]
                .as_array()?
                .iter()
                .find(|row| row["id"] == agent)
        })
        .expect("the startup reconciliation publishes the stopped agent");
    assert_eq!(digest["working"], false);
    assert_eq!(digest["working_time"], Value::Null);
    let app = app.lock().unwrap();
    assert!(!app.entity_agents_working(&owner));
    let saved = app.store.as_ref().unwrap().load_all_runs().unwrap();
    let worker = saved
        .iter()
        .find(|run| run.id == owner)
        .unwrap()
        .agents
        .iter()
        .find(|worker| worker.id == agent)
        .unwrap();
    assert!(worker.working_since.is_none());
    assert_eq!(worker.last_turn_activity_ms, message_millis(LAST_WORKED));
}

#[test]
fn startup_clock_reconciliation_releases_app_state_during_the_save() {
    use crate::app::scopes::state_guard_held;
    use crate::app::transactions::save_probe;

    let mut standing = standing_on(boot);
    let (state, root, owner, agent) = standing.parts();
    state.start_agent_working(&owner, &agent, LAST_WORKED);
    drop(standing.state);
    let app = boot(&root).shared();
    let store = app.store().unwrap();
    let occupied = store.writer_for_test();
    let (saving, at_save) = std::sync::mpsc::channel();
    let startup = {
        let app = Arc::clone(&app);
        std::thread::spawn(move || {
            save_probe::on_next_save(move || saving.send(state_guard_held()).unwrap());
            AppState::resume_after_restart(&app, &root, "current")
        })
    };
    let reached = at_save.recv_timeout(Duration::from_secs(10));
    let saved = store.load_all_runs().unwrap();
    let run = saved.iter().find(|run| run.id == owner).unwrap();
    let working_while_blocked = run
        .agents
        .iter()
        .any(|row| row.id == agent && row.working_since.is_some());
    drop(occupied);
    assert!(startup.join().unwrap().is_empty());
    assert!(
        !reached.expect("startup reached the roster write while SQLite was occupied"),
        "startup held the app guard while waiting for SQLite"
    );
    assert!(
        working_while_blocked,
        "readers saw the committed interval before the save"
    );
    assert!(!app.lock().unwrap().entity_agents_working(&owner));
    let saved = store.load_all_runs().unwrap();
    let run = saved.iter().find(|run| run.id == owner).unwrap();
    assert!(run
        .agents
        .iter()
        .find(|row| row.id == agent)
        .unwrap()
        .working_since
        .is_none());
}

#[test]
fn board_clock_ignores_an_orphan_while_a_younger_turn_is_resuming() {
    let mut fixture = standing();
    let (app, _, owner, agent) = fixture.parts();
    app.start_agent_working(&owner, &agent, "2026-01-01T01:00:00Z");
    let roster = app.resume_roster("previous");
    let added = app.handle(req("agent.add", json!({ "entity_id": owner })));
    let orphan = added["result"]["agent"]["id"].as_str().unwrap();
    app.start_agent_working(&owner, orphan, "2026-01-01T00:00:00Z");
    assert_eq!(app.resume_recorded_agents(&roster, "current"), [agent]);

    assert_eq!(
        app.working_since_for(&owner, None).as_deref(),
        Some("2026-01-01T01:00:00Z")
    );
}

#[test]
fn stall_activity_survives_reopening_a_live_idle_agents_session() {
    assert_maintenance_restart(false, false);
}

#[test]
fn stall_activity_survives_reopening_an_interrupted_stalled_report() {
    assert_maintenance_restart(true, false);
}

#[test]
fn stall_activity_survives_a_hard_kill_during_a_stalled_report() {
    assert_maintenance_restart(true, true);
}

#[test]
fn stall_activity_counts_a_resumed_worker_that_is_still_working() {
    let mut standing = standing_on(boot);
    let (state, root, owner, agent) = standing.parts();
    let project = state.projects.project_id_of(&owner).unwrap().to_owned();
    let project_key = state.projects.get(&project).unwrap().project_key.clone();
    let task_id = in_progress_task(state, &project, &agent);
    mark_session_live(state, &owner, &agent);
    state.start_agent_working(&owner, &agent, LAST_WORKED);
    let roster = state.resume_roster("previous");
    assert!(roster.agents[0].was_working);
    roster.save(&root).unwrap();

    let Standing {
        state, _home, _tmp, ..
    } = standing;
    drop(state);
    let mut app = boot(&root);
    let key = install_harness(&mut app, &owner, &agent);
    let shared = app.shared();
    assert_eq!(
        AppState::resume_after_restart(&shared, &root, "current"),
        std::slice::from_ref(&agent)
    );
    assert_eq!(
        shared
            .lock()
            .unwrap()
            .resolve_agent(&owner, Some(&agent))
            .unwrap()
            .working_since
            .as_deref(),
        Some(LAST_WORKED)
    );
    assert!(
        shared
            .lock()
            .unwrap()
            .session_registry
            .test_tab(&key)
            .unwrap()
            .session
            .work_state()
            .1
    );
    AppState::sweep_task_stalls_at(&shared, now_ms() + 3 * 3_600_000);
    let store = shared.lock().unwrap().store.clone().unwrap();
    assert!(
        store
            .load_tracker_task(&task_id)
            .unwrap()
            .unwrap()
            .stalled
            .is_none(),
        "the resumed builder is still working after the idle threshold"
    );
    assert!(store
        .load_task_stall_reports(&project_key)
        .unwrap()
        .reported
        .is_empty());
}

#[test]
fn stall_activity_republishes_the_live_roster_when_a_native_turn_replaces_maintenance() {
    let mut standing = standing_on(boot);
    let (state, root, owner, agent) = standing.parts();
    let mut snapshot = SessionStatusSnapshot::new(AgentStatus::Waiting);
    snapshot.last_worked_at = Some(LAST_WORKED.into());
    state.record_agent_status_snapshot(&owner, &agent, &snapshot);
    let (publisher, observed) = tokio::sync::watch::channel(snapshot.clone());
    let session: Arc<dyn AgentSession> = Arc::new(RestartSession {
        accepted: AtomicBool::new(false),
        observed: Some(observed),
    });
    install_session(state, &owner, &agent, Arc::clone(&session));
    let live = LiveRoster::start(&root, "previous");
    state.live_roster = Some(live.clone());
    state.begin_stall_nudge(&owner, &agent, &session, Spawned::Warm);
    snapshot.status = AgentStatus::Working;
    snapshot.turn_open = Some(true);
    snapshot.working_since = Some(LAST_WORKED.into());
    publisher.send_replace(snapshot.clone());
    state.record_agent_status_snapshot(&owner, &agent, &snapshot);
    live.settle();
    let read = || {
        let data = std::fs::read_to_string(root.join(LIVE_ROSTER_FILE)).unwrap();
        serde_json::from_str::<Value>(&data).unwrap()
    };
    assert_eq!(read()["agents"][0]["was_stall_maintenance"], true);

    // The provider closed the report and opened real work without changing
    // its aggregate Working status or the durable working clock.
    snapshot.ended_turn_count = 1;
    publisher.send_replace(snapshot.clone());
    let current = serde_json::to_value(state.resume_roster("previous")).unwrap();
    assert!(current["agents"][0]["was_stall_maintenance"].is_null());
    state.record_agent_status_snapshot(&owner, &agent, &snapshot);
    live.settle();
    assert_eq!(read()["agents"][0]["was_working"], true);
    assert!(read()["agents"][0]["was_stall_maintenance"].is_null());
}

fn assert_maintenance_restart(interrupted_report: bool, hard_kill: bool) {
    let mut standing = standing_on(boot);
    let (state, root, owner, agent) = standing.parts();
    let project = state.projects.project_id_of(&owner).unwrap().to_owned();
    let (task_id, marker) = stalled_task(state, &project, &agent);
    let mut completed = SessionStatusSnapshot::new(AgentStatus::Waiting);
    completed.last_worked_at = Some(LAST_WORKED.into());
    state.record_agent_status_snapshot(&owner, &agent, &completed);
    let live = hard_kill.then(|| LiveRoster::start(&root, "previous"));
    state.live_roster = live.clone();
    mark_session_live(state, &owner, &agent);
    if interrupted_report {
        begin_interrupted_report(state, &owner, &agent);
    }
    let roster = state.resume_roster("previous");
    assert_eq!(roster.agents.len(), 1);
    assert_eq!(roster.agents[0].was_working, interrupted_report);
    if let Some(live) = live {
        live.settle();
        assert!(crate::resume::promote_live_roster(&root));
    } else {
        roster.save(&root).unwrap();
    }

    let Standing {
        state, _home, _tmp, ..
    } = standing;
    drop(state);
    let mut resumed = boot(&root);
    let session_key = install_harness(&mut resumed, &owner, &agent);
    let shared = resumed.shared();
    assert_eq!(
        AppState::resume_after_restart(&shared, &root, "current"),
        vec![agent.clone()]
    );
    assert_resume_delivery_and_clock(&mut shared.lock().unwrap(), &owner, &agent, &session_key);

    AppState::sweep_task_stalls_at(&shared, now_ms() + 3 * 3_600_000);
    let store = shared.lock().unwrap().store.clone().unwrap();
    let after = store.load_tracker_task(&task_id).unwrap().unwrap();
    assert_eq!(after.stalled.as_deref(), Some(marker.as_str()));
}

fn assert_resume_delivery_and_clock(state: &mut AppState, owner: &str, agent: &str, key: &TabKey) {
    let tab = state.session_registry.test_tab(key).unwrap();
    assert!(tab.last_delivered_at.is_some());
    assert!(tab.session.work_state().1);
    let restart = state
        .agent_conversation(owner, Some(agent))
        .unwrap()
        .items
        .iter()
        .find_map(|item| match item {
            crate::thread::ThreadItem::Message(message)
                if message.from_build && message.body.starts_with("Build restarted at ") =>
            {
                Some(message)
            }
            _ => None,
        })
        .expect("Build's restart notice was posted");
    assert_eq!(
        restart.delivery_status,
        Some(crate::thread::MessageDeliveryStatus::Sent)
    );
    let agents = HashSet::from([agent.to_owned()]);
    let before = message_millis(LAST_WORKED);
    let activity = state.stall_agent_activity(&agents);
    assert!(!activity[agent].working);
    assert!(!activity[agent].active);
    assert_eq!(activity[agent].last_activity_ms, before);
    state.record_agent_working_since(owner, agent, None);
    assert_eq!(
        state.stall_agent_activity(&agents)[agent].last_activity_ms,
        before
    );
}

pub(super) fn boot(root: &Path) -> AppState {
    rooted(root)
        .with_config(root.join("config.json"))
        .unwrap()
        .with_task_store(root.join("store"))
        .unwrap()
}

fn stalled_task(state: &mut AppState, project: &str, agent: &str) -> (String, String) {
    let id = in_progress_task(state, project, agent);
    let store = state.store.as_ref().unwrap();
    let project_key = &state.projects.get(project).unwrap().project_key;
    let facts = store.task_stall_facts(project_key).unwrap();
    let marker = now_rfc3339();
    assert!(store
        .apply_task_stall_sweep(
            project_key,
            &facts,
            &[TaskStallChange {
                task_id: id.clone(),
                idle_secs: Some(3 * 3_600)
            }],
            &marker,
        )
        .unwrap());
    (id, marker)
}

fn in_progress_task(state: &mut AppState, project: &str, agent: &str) -> String {
    let id = filed(state, project, "Review restart idle clock")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let store = state.store.as_ref().unwrap();
    let mut task = store.load_tracker_task(&id).unwrap().unwrap();
    task.status = "in_progress".into();
    task.assignee = Some(Assignee::Agent {
        agent_id: agent.to_owned(),
    });
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    id
}

fn begin_interrupted_report(state: &mut AppState, owner: &str, agent: &str) {
    state
        .edit_agent_conversation(owner, agent, |thread, _| {
            thread.post_user_from_build(
                format!(
                    "{}The coordinator was reading this when Build stopped.",
                    crate::templates::LEGACY_STALLED_TASKS_MESSAGE_PREFIX
                ),
                now_rfc3339(),
            );
            Ok(())
        })
        .unwrap();
    let key = install_harness(state, owner, agent);
    let session = Arc::clone(&state.session_registry.test_tab(&key).unwrap().session);
    state.begin_stall_nudge(owner, agent, &session, Spawned::Warm);
    session.send_turn(&Turn::new("read the report")).unwrap();
    state.start_agent_working(owner, agent, &now_rfc3339());
}

pub(super) fn mark_session_live(state: &mut AppState, owner: &str, agent: &str) {
    state.edit_agent_record("mark test session live", owner, agent, |agent| {
        agent.state = AgentLifecycle::Live;
    });
}

pub(super) fn install_harness(state: &mut AppState, owner: &str, agent: &str) -> TabKey {
    install_session(
        state,
        owner,
        agent,
        Arc::new(RestartSession {
            accepted: AtomicBool::new(false),
            observed: None,
        }),
    )
}

fn install_session(
    state: &mut AppState,
    owner: &str,
    agent: &str,
    session: Arc<dyn AgentSession>,
) -> TabKey {
    let root = state.entity_agent_root(owner).unwrap();
    let choice = state.resolve_agent(owner, Some(agent)).unwrap().choice;
    let mut tab = gated_tab(
        &root,
        TabRole::Agent {
            owner: owner.to_owned(),
            agent_id: agent.to_owned(),
            provider: choice.provider,
        },
        GatedHarness::new(),
    );
    tab.session = session;
    tab.session_instance = state.record_agent_session_start(owner, agent, &root, &choice, "test");
    let key = TabKey::agent(&root, agent);
    state.session_registry.test_insert_tab(key.clone(), tab);
    key
}

struct RestartSession {
    accepted: AtomicBool,
    observed: Option<tokio::sync::watch::Receiver<SessionStatusSnapshot>>,
}

impl AgentSession for RestartSession {
    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        self.accepted.store(true, Ordering::Release);
        Ok(())
    }

    fn status(&self) -> AgentStatus {
        if let Some(observed) = &self.observed {
            return observed.borrow().status;
        }
        if self.accepted.load(Ordering::Acquire) {
            AgentStatus::Working
        } else {
            AgentStatus::Waiting
        }
    }

    fn status_changed(&self) -> Option<tokio::sync::watch::Receiver<SessionStatusSnapshot>> {
        self.observed.clone()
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
