//! Task ownership for admission has one source: the published read overlay.
use super::project_agent::added_project;
use super::tracker::{filed, tracked};
use super::*;
use crate::api::ApiError;

fn overlay_key(app: &AppState, task: &str) -> Option<String> {
    app.read_context
        .load()
        .as_deref()
        .and_then(|context| context.tasks().admission_keys.get(task).cloned())
}

fn deletion_fence(project_id: &str, project_key: &str) -> crate::store::ProjectDeletionPlan {
    serde_json::from_value(json!({
        "project_id": project_id, "project_key": project_key,
        "project_config": {}, "environment_config": {}, "delete_tasks": false,
        "roots": [], "checkouts": [], "rift_root": "/unused", "run_ids": [],
        "plan_ids": [], "capture_ids": [], "workspace_ids": [], "inventory": {}
    }))
    .unwrap()
}

#[test]
fn committed_task_move_reaches_guards_only_through_the_overlay() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(home.path());
    let elsewhere = added_project(&mut app, &init_repo_named(home.path(), "elsewhere"));
    let task = filed(&mut app, &project, "Moved");
    // A commit never starts the overlay; the handler does.
    app.initialize_read_context();
    let moved = app.handle(req(
        "tasks.update",
        json!({"task_id":task["id"],"status":"in_progress"}),
    ));
    assert_eq!(moved["ok"], true, "{moved}");
    let task = task["id"].as_str().unwrap();
    let key = app.project(&project).unwrap().project_key.clone();
    assert_eq!(overlay_key(&app, task).as_deref(), Some(key.as_str()));
    let params = json!({"task_id":task,"body":"Guarded"});
    assert!(app.guard_archived_rpc("tasks.comment", &params).is_ok());

    // The overlay alone now names the other project as the owner.
    let elsewhere_key = app.project(&elsewhere).unwrap().project_key.clone();
    app.publish_task_admission_for_test(task, &elsewhere_key);
    let index = app.projects.iter().position(|p| p.id == elsewhere).unwrap();
    app.projects.at_mut(index).archived_at = Some(1);
    let archived = app.guard_archived_rpc("tasks.comment", &params);
    assert!(
        matches!(archived, Err(ApiError::ProjectArchived { .. })),
        "the archive guard must read the overlay: {archived:?}"
    );
    app.projects.at_mut(index).archived_at = None;
    app.project_deletion_fences
        .push(deletion_fence("proj-unlisted", &elsewhere_key));
    let fenced = app.guard_archived_rpc("tasks.comment", &params);
    assert!(
        fenced
            .as_ref()
            .is_err_and(|error| format!("{error:?}").contains("deletion-pending")),
        "the deletion fence must read the overlay: {fenced:?}"
    );
}

#[test]
fn scoped_claims_resolve_the_task_project_only_through_the_overlay() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(home.path());
    let elsewhere = added_project(&mut app, &init_repo_named(home.path(), "elsewhere"));
    let task = filed(&mut app, &project, "Claimed");
    app.initialize_read_context();
    let task = task["id"].as_str().unwrap();
    let key = app.project(&project).unwrap().project_key.clone();
    assert_eq!(
        app.task_project_identity_for_test(task).unwrap(),
        (project.clone(), key)
    );

    // The overlay alone now names the other project as the owner.
    let elsewhere_key = app.project(&elsewhere).unwrap().project_key.clone();
    app.publish_task_admission_for_test(task, &elsewhere_key);
    assert_eq!(
        app.task_project_identity_for_test(task).unwrap(),
        (elsewhere, elsewhere_key),
        "scoped claims must resolve the task's project from the overlay"
    );
}
