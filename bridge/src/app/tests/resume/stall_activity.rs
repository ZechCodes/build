use super::*;
use crate::app::tests::runtime::frame_locks::{gated_tab, GatedHarness};
use crate::app::tests::tracker::filed;
use crate::app::tests::workspace_reclaim::now_ms;
use crate::harness::SessionStatusSnapshot;
use crate::session_summary::message_millis;
use crate::store::TaskStallChange;
use crate::tracker::Assignee;
use std::collections::HashSet;

const LAST_WORKED: &str = "2026-01-01T12:00:00Z";

#[test]
fn stall_activity_survives_reopening_a_live_idle_agents_session() {
    assert_maintenance_restart(false);
}

#[test]
fn stall_activity_survives_reopening_an_interrupted_stalled_report() {
    assert_maintenance_restart(true);
}

fn assert_maintenance_restart(interrupted_report: bool) {
    let mut standing = standing_on(boot);
    let (state, root, owner, agent) = standing.parts();
    let project = state.projects.project_id_of(&owner).unwrap().to_owned();
    let (task_id, marker) = stalled_task(state, &project, &agent);
    let mut completed = SessionStatusSnapshot::new(AgentStatus::Waiting);
    completed.last_worked_at = Some(LAST_WORKED.into());
    state.record_agent_status_snapshot(&owner, &agent, &completed);
    state.edit_agent_record("mark test session live", &owner, &agent, |agent| {
        agent.state = AgentLifecycle::Live;
    });
    if interrupted_report {
        begin_interrupted_report(state, &owner, &agent);
    }
    let roster = state.resume_roster("previous");
    assert_eq!(roster.agents.len(), 1);
    assert_eq!(roster.agents[0].was_working, interrupted_report);
    roster.save(&root).unwrap();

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
    assert!(state
        .session_registry
        .test_tab(key)
        .unwrap()
        .last_delivered_at
        .is_some());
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
    assert_eq!(
        state.stall_agent_activity(&agents)[agent].last_activity_ms,
        before
    );
    state.record_agent_working_since(owner, agent, None);
    assert_eq!(
        state.stall_agent_activity(&agents)[agent].last_activity_ms,
        before
    );
}

fn boot(root: &Path) -> AppState {
    rooted(root)
        .with_config(root.join("config.json"))
        .unwrap()
        .with_task_store(root.join("store"))
        .unwrap()
}

fn stalled_task(state: &mut AppState, project: &str, agent: &str) -> (String, String) {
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

fn begin_interrupted_report(state: &mut AppState, owner: &str, agent: &str) {
    state
        .edit_agent_conversation(owner, agent, |thread, _| {
            thread.post_user_from_build(
                format!(
                    "{}The coordinator was reading this when Build stopped.",
                    crate::templates::STALLED_TASKS_MESSAGE_PREFIX
                ),
                now_rfc3339(),
            );
            Ok(())
        })
        .unwrap();
    state.begin_stall_nudge(owner, agent, &GatedHarness::new(), Spawned::Warm);
    state.start_agent_working(owner, agent, &now_rfc3339());
}

fn install_harness(state: &mut AppState, owner: &str, agent: &str) -> TabKey {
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
    tab.session_instance = state.record_agent_session_start(owner, agent, &root, &choice, "test");
    let key = TabKey::agent(&root, agent);
    state.session_registry.test_insert_tab(key.clone(), tab);
    key
}
