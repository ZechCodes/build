//! A settle stage, a tracker assignment and a router tool hand back the work
//! that follows them, rather than parking it on [`AppState`] for the drain to
//! find (#127).

use super::project_agent::workspace;
use super::routing::router::captured;
use super::tracker::{filed, tracked};
use super::tracker_tools::coding_agent;
use super::workspace_reclaim::{finish, linked_workspace};
use super::*;
use crate::app::tracker::scoped::mutation::TaskAdmission;
use crate::app::VerbReply;

/// The reply carries the work.
fn assert_returned(what: &str, reply: &VerbReply) {
    assert!(reply.is_deferred(), "{what} returned no work");
}

/// The job a settled stage handed on, claimed the way a drain claims it.
fn next_of(what: &str, settled: (Value, Option<DeferredJob>)) -> DeferredJob {
    settled
        .1
        .unwrap_or_else(|| panic!("{what} returned no work, answered {}", settled.0))
}

fn work_of(reply: VerbReply) -> DeferredWork {
    reply
        .into_work()
        .unwrap_or_else(|answer| panic!("no work, answered {answer}"))
}

fn project_id_of(state: &mut AppState) -> String {
    let listed = state.handle(req("project.list", json!({})));
    listed["result"]["projects"][0]["project_id"]
        .as_str()
        .expect("a project row")
        .to_string()
}

fn task_id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}

#[test]
fn a_file_preparation_returns_its_mutation_stage() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let parent = tempfile::tempdir().unwrap();
    let reply = state
        .fs_mkdir(&json!({ "parent": parent.path(), "name": "made" }))
        .expect("fs.mkdir captures its host folder");
    let job = state.claim_returned(reply);
    let prepared = state.settle_stage(job).expect("the folder is prepared");
    let mutation = next_of("fs.mkdir preparation", prepared);

    let (_, after) = state.settle_stage(mutation).expect("the folder is made");
    assert!(after.is_none(), "the mutation stage is the last");
    assert!(parent.path().join("made").is_dir());
}

#[test]
fn a_reclaim_probe_returns_the_final_probe_and_then_the_removal() {
    let (_tmp, shared, _project, ws, task) = linked_workspace();
    finish(&shared, &task);
    let mut state = shared.lock().unwrap();
    let params = json!({ "workspace_id": ws });
    let reply = state
        .route("workspace.reclaim", &params, None)
        .expect("reclaim reserves the workspace");

    let job = state.claim_returned(reply);
    let settled = state
        .settle_stage(job)
        .expect("the initial probe finds nothing held");
    let final_probe = next_of("the initial reclaim probe", settled);

    // The final probe still reads the workspace idle: the only job out is
    // its own, and nothing else is waiting on the guard.
    let settled = state
        .settle_stage(final_probe)
        .expect("the final probe finds nothing held");
    let _removal = next_of("the final reclaim probe", settled);
}

/// "Another verb's job is outstanding" is the filesystem claim that job
/// holds: reclaim is refused as busy while a caller holds it, and once it is
/// released the probes read the workspace idle.
#[test]
fn a_held_returned_job_keeps_reclaim_busy_by_its_claim() {
    let (_tmp, shared, _project, ws, task) = linked_workspace();
    finish(&shared, &task);
    let mut state = shared.lock().unwrap();
    let params = json!({ "workspace_id": ws });
    // The router's project listing: a verb whose rows are read off-lock.
    let listing = state.defer_router_project_list();
    let held = state.claim_returned(listing);
    let Err(refused) = state.route("workspace.reclaim", &params, None) else {
        panic!("reclaim admitted while another verb's job was held");
    };
    assert!(
        format!("{refused:?}").contains("another filesystem operation is still running"),
        "{refused:?}"
    );
    drop(held);

    let reply = state
        .route("workspace.reclaim", &params, None)
        .expect("reclaim reserves the workspace once the job is released");
    let job = state.claim_returned(reply);
    let settled = state
        .settle_stage(job)
        .expect("the initial probe finds nothing held");
    let final_probe = next_of("the initial reclaim probe", settled);
    let settled = state
        .settle_stage(final_probe)
        .expect("the final probe finds nothing held");
    let _removal = next_of("the final reclaim probe", settled);
}

/// Every stage of a project deletion until it answers.
fn delete_stage_by_stage(state: &mut AppState, project: &str) -> Result<Value, String> {
    let reply = state
        .route(
            "project.delete",
            &json!({ "project_id": project, "confirm": true, "tasks": "delete" }),
            None,
        )
        .expect("project.delete admits the deletion");
    let mut job = state.claim_returned(reply);
    for _ in 0..16 {
        let (value, next) = state.settle_stage(job)?;
        let Some(next) = next else {
            return Ok(value);
        };
        assert!(
            !state.project_deletion_operations.is_empty(),
            "a stage that hands on keeps the deletion's operation"
        );
        job = next;
    }
    panic!("project deletion never answered");
}

#[test]
fn a_project_deletion_stage_returns_the_next_stage() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut state, project) = tracked(root.path());
    filed(&mut state, &project, "Goes with it");

    let answered = delete_stage_by_stage(&mut state, &project).expect("the project is deleted");
    assert_eq!(answered["deleted"], json!(true), "{answered:?}");
    assert!(
        state.project_deletion_operations.is_empty(),
        "the last stage ends the deletion"
    );
    assert!(state.projects.get(&project).is_none());
}

#[test]
fn a_refused_config_removal_returns_its_reconciliation() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut state, project) = tracked(root.path());
    state.project_deletion_failure = Some("config");

    let refused = delete_stage_by_stage(&mut state, &project).expect_err("config removal fails");
    assert!(
        refused.contains("injected project deletion config failure"),
        "{refused}"
    );
    assert!(
        state.project_deletion_operations.is_empty(),
        "the reconciliation ends the refused deletion"
    );
    assert!(state.projects.get(&project).is_some());
}

#[test]
fn an_assignment_to_a_new_workspace_returns_its_delivery() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&state_root);
    let id = task_id(&filed(&mut state, &project, "Hand it over"));
    let reply = state
        .route(
            "tasks.assign",
            &json!({ "task_id": id, "assignee": { "kind": "new_workspace", "isolation": "worktree" } }),
            None,
        )
        .expect("tasks.assign admits the delivery");
    assert_returned("tasks.assign", &reply);
}

#[test]
fn a_task_filed_with_an_assignee_returns_its_delivery() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&state_root);
    let reply = state
        .route(
            "tasks.create",
            &json!({
                "project_id": project,
                "title": "Filed and handed over",
                "assignee": { "kind": "new_workspace", "isolation": "worktree" },
            }),
            None,
        )
        .expect("tasks.create admits the delivery");
    assert_returned("tasks.create", &reply);
}

#[test]
fn an_agent_assignment_with_tracking_returns_its_delivery() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (_home, mut state, project) = tracked(&state_root);
    let ws = workspace(&mut state, &project, "here");
    let caller = coding_agent(&mut state, &project, "caller");
    let id = task_id(&filed(&mut state, &project, "Track the hand-over"));
    let shared = state.shared();
    let mut state = shared.lock().unwrap();
    let reply = crate::app::transactions::AgentWrite::inline(&mut state)
        .task_surface_action(
            &caller.0,
            &caller.1,
            &crate::mcp::BridgeAction::TrackerAssignTask {
                task_id: id,
                assignee: json!({ "kind": "new_agent", "workspace_id": ws }),
                note: None,
                track: Some(true),
            },
            None,
            &TaskAdmission::Unscoped,
            &Default::default(),
        )
        .expect("a tracker tool")
        .expect("an agent may assign");
    assert_returned("assign_task with track", &reply);
    assert!(
        matches!(work_of(reply), DeferredWork::TaskDelivery(_)),
        "the delivery, with its tracking follow-up"
    );
}

#[test]
fn a_router_project_listing_returns_its_row_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let (capture_id, _) = captured(&mut state, "which project is this for");
    let reply = state
        .on_router_mcp_action(&capture_id, crate::mcp::BridgeAction::ListProjects)
        .expect("the router may list projects");
    assert_returned("the router's list_projects", &reply);
}

#[test]
fn a_reroute_to_a_branch_returns_its_dispatch() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = project_id_of(&mut state);
    let (capture_id, _) = captured(&mut state, "add the CSV export");
    let reply = state
        .route(
            "capture.reroute",
            &json!({
                "capture_id": capture_id,
                "project_id": project_id,
                "kind": "branch",
                "branch": "build/csv-export",
            }),
            None,
        )
        .expect("the reroute is admitted");
    assert_returned("capture.reroute", &reply);
}
