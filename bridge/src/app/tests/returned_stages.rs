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

/// The reply carries the work and the slot stays empty.
fn assert_returned(state: &AppState, what: &str, reply: &VerbReply) {
    assert!(
        state.deferred_work.is_none(),
        "{what} parked its work instead of returning it"
    );
    assert!(reply.is_deferred(), "{what} returned no work");
}

/// Run one git stage off the guard and write it back, as the drain does,
/// without the drain's own claiming of whatever the stage leaves behind.
fn settle_stage(state: &mut AppState, work: DeferredWork) -> Result<VerbReply, String> {
    let DeferredWork::Git(git) = work else {
        panic!("a git stage");
    };
    let result = git.run();
    state.apply_git(&git, result).map(VerbReply::from)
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
    let prepared = settle_stage(&mut state, work_of(reply)).expect("the folder is prepared");
    assert_returned(&state, "fs.mkdir preparation", &prepared);

    let made = settle_stage(&mut state, work_of(prepared)).expect("the folder is made");
    assert!(!made.is_deferred(), "the mutation stage is the last");
    assert!(state.deferred_work.is_none());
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

    let final_probe =
        settle_stage(&mut state, work_of(reply)).expect("the initial probe finds nothing held");
    assert_returned(&state, "the initial reclaim probe", &final_probe);

    // With the slot empty the final probe still reads the workspace idle:
    // nothing else is waiting on the guard.
    let removal =
        settle_stage(&mut state, work_of(final_probe)).expect("the final probe finds nothing held");
    assert_returned(&state, "the final reclaim probe", &removal);
}

/// The reclaim probe's old busy check read the slot, which no Git settle
/// fills now. "Another verb's job is outstanding" is the filesystem claim that
/// job holds: reclaim is refused as busy while a caller holds it, and once it
/// is released the probes read the workspace idle with the slot empty.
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
    let final_probe =
        settle_stage(&mut state, work_of(reply)).expect("the initial probe finds nothing held");
    let removal =
        settle_stage(&mut state, work_of(final_probe)).expect("the final probe finds nothing held");
    assert_returned(&state, "the final reclaim probe", &removal);
}

/// Every stage of a project deletion until it answers.
fn delete_stage_by_stage(state: &mut AppState, project: &str) -> Result<VerbReply, String> {
    let reply = state
        .route(
            "project.delete",
            &json!({ "project_id": project, "confirm": true, "tasks": "delete" }),
            None,
        )
        .expect("project.delete admits the deletion");
    let mut work = work_of(reply);
    for _ in 0..16 {
        let settled = settle_stage(state, work)?;
        assert!(
            state.deferred_work.is_none(),
            "a project deletion stage parked its next stage instead of returning it"
        );
        if !settled.is_deferred() {
            return Ok(settled);
        }
        assert_returned(state, "a project deletion stage", &settled);
        assert!(
            !state.project_deletion_operations.is_empty(),
            "a stage that hands on keeps the deletion's operation"
        );
        work = work_of(settled);
    }
    panic!("project deletion never answered");
}

#[test]
fn a_project_deletion_stage_returns_the_next_stage() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut state, project) = tracked(root.path());
    filed(&mut state, &project, "Goes with it");

    let answered = delete_stage_by_stage(&mut state, &project).expect("the project is deleted");
    assert_eq!(
        answered.answered().map(|answer| answer["deleted"].clone()),
        Some(json!(true)),
        "{answered:?}"
    );
    assert!(state.deferred_work.is_none());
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
    assert!(state.deferred_work.is_none());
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
    assert_returned(&state, "tasks.assign", &reply);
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
    assert_returned(&state, "tasks.create", &reply);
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
    let reply = state
        .task_surface_action(
            &caller.0,
            &caller.1,
            &crate::mcp::BridgeAction::TrackerAssignTask {
                task_id: id,
                assignee: json!({ "kind": "new_agent", "workspace_id": ws }),
                note: None,
                track: Some(true),
                notify_user: None,
            },
            None,
            &TaskAdmission::Unscoped,
        )
        .expect("a tracker tool")
        .expect("an agent may assign");
    assert_returned(&state, "assign_task with track", &reply);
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
        .map(VerbReply::from)
        .expect("the router may list projects");
    assert_returned(&state, "the router's list_projects", &reply);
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
    assert_returned(&state, "capture.reroute", &reply);
}
