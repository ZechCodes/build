//! The one-time triage of open parentless agent tasks into Later (#1217 S8,
//! Sub-tasks Plan 3.8.3, checklist row 14).
//!
//! Every task here is staged in the shape filing left it before Later
//! existed: top-level and required whoever filed it. Then the boot pass runs
//! over the store, as it does once per store at boot.

use super::project_agent::project_agent;
use super::tracker::{filed, tracked};
use super::tracker_placement::mcp;
use super::tracker_tools::coding_agent;
use super::*;
use crate::store::Store;
use crate::tracker::{Actor, Assignee, Task};

fn id_of(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

fn detail(state: &mut AppState, task_id: &str) -> Value {
    let got = state.handle(req("tasks.get", json!({ "task_id": task_id })));
    assert_eq!(got["ok"], true, "{got:?}");
    got["result"].clone()
}

/// The `placed` events on a task's timeline, as `(actor, payload)`.
fn placed(state: &mut AppState, task_id: &str) -> Vec<(Value, Value)> {
    detail(state, task_id)["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["kind"] == "placed")
        .map(|entry| (entry["actor"].clone(), entry["payload"].clone()))
        .collect()
}

fn timeline_len(state: &mut AppState, task_id: &str) -> usize {
    detail(state, task_id)["timeline"].as_array().unwrap().len()
}

/// File a task and rewrite it to the pre-Later shape an agent's filing had:
/// filed by `filer`, top-level, required, unassigned, unwatched. `shape`
/// then gives it the one property a case is about.
fn staged(
    state: &mut AppState,
    store: &Store,
    project_id: &str,
    filer: &str,
    shape: impl FnOnce(&mut Task),
) -> String {
    let id = id_of(&filed(state, project_id, "stray"));
    let mut task = store.load_tracker_task(&id).unwrap().unwrap();
    task.created_by = Actor::Agent {
        agent_id: filer.to_string(),
    };
    task.later = false;
    task.watched = false;
    task.watch_started_after = None;
    task.assignee = None;
    task.links.parent_task_id = None;
    shape(&mut task);
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    id
}

struct Fixture {
    _home: tempfile::TempDir,
    _tmp: tempfile::TempDir,
    state: AppState,
    store: Store,
    project_id: String,
    worker: String,
    worker_who: (String, String),
    coordinator: String,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (home, mut state, project_id) = tracked(&state_root);
    let (_owner, coordinator) = project_agent(&mut state, &project_id);
    let worker_who = coding_agent(&mut state, &project_id, "noticer");
    let worker = worker_who.1.clone();
    let store = state.tracker_store().unwrap().clone();
    Fixture {
        _home: home,
        _tmp: tmp,
        state,
        store,
        project_id,
        worker,
        worker_who,
        coordinator,
    }
}

impl Fixture {
    fn stage(&mut self, filer: &str, shape: impl FnOnce(&mut Task)) -> String {
        let filer = filer.to_string();
        staged(
            &mut self.state,
            &self.store,
            &self.project_id,
            &filer,
            shape,
        )
    }

    /// Run the boot pass as a fresh store would: the store this fixture
    /// opened already ran it, over nothing.
    fn triage(&self) -> usize {
        assert_eq!(
            self.store.triage_parentless_into_later().unwrap(),
            0,
            "the boot that opened this store already ran it"
        );
        self.store.forget_triage();
        self.store.triage_parentless_into_later().unwrap()
    }

    fn later(&mut self, task_id: &str) -> bool {
        detail(&mut self.state, task_id)["task"]["later"] == true
    }
}

/// The selection rule, each exclusion on its own task beside the ones the
/// rule takes: the count is derived from this fixture alone.
#[test]
fn triage_takes_only_open_parentless_agent_backlog_nobody_is_waiting_on() {
    let mut f = fixture();
    let worker = f.worker.clone();
    let coordinator = f.coordinator.clone();
    let stray = f.stage(&worker, |_| {});
    let parent = f.stage("agent-parent-filer", |_| {});
    let finished_parent = f.stage(&worker, |_| {});

    let closed = f.stage(&worker, |task| {
        task.state = crate::tracker::TaskState::Closed;
        task.closed_at = Some(task.updated_at.clone());
    });
    let done = f.stage(&worker, |task| {
        task.status = crate::tracker::DONE_STATUS.into();
        task.done_at = Some(task.updated_at.clone());
    });
    let child = f.stage(&worker, |task| {
        task.links.parent_task_id = Some(parent.clone());
    });
    // A parent whose only sub-task is finished is backlog like any other.
    let finished_child = f.stage(&worker, |task| {
        task.links.parent_task_id = Some(finished_parent.clone());
        task.status = crate::tracker::DONE_STATUS.into();
        task.done_at = Some(task.updated_at.clone());
    });
    let in_progress = f.stage(&worker, |task| {
        task.status = crate::tracker::IN_PROGRESS_STATUS.into();
    });
    let in_review = f.stage(&worker, |task| {
        task.status = crate::tracker::IN_REVIEW_STATUS.into();
    });
    let by_coordinator = f.stage(&coordinator, |_| {});
    let by_user = f.stage(&worker, |task| task.created_by = Actor::User);
    let by_build = f.stage(&worker, |task| task.created_by = Actor::Build);
    let assigned_to_user = f.stage(&worker, |task| task.assignee = Some(Assignee::User));
    let watched = f.stage(&worker, |task| task.watched = true);
    let asked = f.stage(&worker, |_| {});
    f.store.set_asked_for_test(&asked, true);
    // Held by the user is an ask by itself; clear it so the assignee check
    // is what keeps this one.
    f.store.set_asked_for_test(&assigned_to_user, false);
    let already_later = f.stage(&worker, |task| task.later = true);

    assert_eq!(f.triage(), 2, "the stray and the finished work's parent");
    assert!(f.later(&stray));
    assert!(f.later(&finished_parent));
    for (case, id) in [
        ("closed", &closed),
        ("done", &done),
        ("has a parent", &child),
        ("has an open sub-task", &parent),
        ("a finished sub-task", &finished_child),
        ("in progress", &in_progress),
        ("in review", &in_review),
        ("filed by the coordinator", &by_coordinator),
        ("filed by the user", &by_user),
        ("filed by Build", &by_build),
        ("assigned to the user", &assigned_to_user),
        ("watched by the user", &watched),
        ("has an unread ask", &asked),
    ] {
        assert!(!f.later(id), "{case} is not triaged");
        assert!(placed(&mut f.state, id).is_empty(), "{case}: no event");
    }
    assert!(
        placed(&mut f.state, &already_later).is_empty(),
        "an already-Later task gets no second placement"
    );
}

/// A coordinator's filing is known by the identity the task recorded too,
/// so a pin the store no longer carries does not let triage take it.
#[test]
fn a_filing_whose_identity_says_coordinator_is_not_triaged() {
    let mut f = fixture();
    let id = f.stage("project-01OLDCOORDINATOR", |task| {
        let identity = crate::tracker::TaskAgentIdentity {
            agent_id: "project-01OLDCOORDINATOR".into(),
            name: None,
            project_role: Some(crate::project_roster::ProjectRole::Coordinator),
            ordinal: None,
            workspace_id: None,
            workspace_name: None,
            provider: None,
            available: false,
        };
        task.identities
            .insert("project-01OLDCOORDINATOR".into(), identity);
    });
    assert_eq!(f.triage(), 0);
    assert!(!f.later(&id));
}

/// Row 14: triage writes only `later` and one `placed` event, by Build, with
/// `by: "triage"`, and a second boot writes nothing.
#[test]
fn triage_writes_only_later_and_one_build_event_once() {
    let mut f = fixture();
    let worker = f.worker.clone();
    let id = f.stage(&worker, |_| {});
    let before = f.store.load_tracker_task(&id).unwrap().unwrap();
    let events_before = timeline_len(&mut f.state, &id);

    assert_eq!(f.triage(), 1);
    let after = f.store.load_tracker_task(&id).unwrap().unwrap();
    let mut expected = before.clone();
    expected.later = true;
    assert_eq!(
        serde_json::to_value(&after).unwrap(),
        serde_json::to_value(&expected).unwrap(),
        "nothing but `later` changes, `updated_at` included"
    );
    assert_eq!(
        placed(&mut f.state, &id),
        vec![(
            json!({ "kind": "build" }),
            json!({ "later": true, "by": "triage" })
        )]
    );
    assert_eq!(timeline_len(&mut f.state, &id), events_before + 1);

    // A restart: the marker in `meta` makes the pass a no-op, even over a
    // task that now matches again.
    let again = f.stage(&worker, |_| {});
    assert_eq!(f.store.triage_parentless_into_later().unwrap(), 0);
    assert!(!f.later(&again));
    assert_eq!(placed(&mut f.state, &id).len(), 1);
    assert_eq!(timeline_len(&mut f.state, &id), events_before + 1);
}

/// Promote undoes it: `place_task` with `later: false` puts the task back on
/// the board, and the timeline keeps both placements.
#[test]
fn promote_restores_a_triaged_task() {
    let mut f = fixture();
    let worker = f.worker.clone();
    let id = f.stage(&worker, |_| {});
    assert_eq!(f.triage(), 1);
    assert!(f.later(&id));

    let who = f.worker_who.clone();
    let promoted = mcp(
        &mut f.state,
        &who,
        "place_task",
        json!({ "task_id": id, "later": false }),
    )
    .unwrap();
    assert_ne!(promoted["task"]["later"], true);
    assert!(!f.later(&id));
    let payloads: Vec<Value> = placed(&mut f.state, &id)
        .into_iter()
        .map(|(_, payload)| payload)
        .collect();
    assert_eq!(
        payloads,
        vec![
            json!({ "later": true, "by": "triage" }),
            json!({ "later": false })
        ]
    );
}

/// The Later list the SPA reads holds a triaged task, and the board does not.
#[test]
fn a_triaged_task_is_in_the_later_list() {
    let mut f = fixture();
    let worker = f.worker.clone();
    let id = f.stage(&worker, |_| {});
    assert_eq!(f.triage(), 1);
    let project_id = f.project_id.clone();
    let listed = |state: &mut AppState, later: bool| -> Vec<String> {
        let got = state.handle(req(
            "tasks.list",
            json!({ "project_id": project_id, "summary": true, "later": later }),
        ));
        assert_eq!(got["ok"], true, "{got:?}");
        got["result"]["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(id_of)
            .collect()
    };
    assert_eq!(listed(&mut f.state, true), vec![id.clone()]);
    assert!(!listed(&mut f.state, false).contains(&id));
}
