//! The user confirms a fresh, project-scoped inventory, never just a count.
use super::environment_deletion::call;
use super::project_agent::{rooted, workspace};
use super::tracker::{filed, tracked};
use super::*;

fn preview(app: &mut AppState, id: &str) -> Value {
    call(app, "project.delete_preview", json!({"project_id":id}))
}

fn confirm(snapshot: &Value) -> Value {
    assert!(snapshot["confirmation"].is_string(), "{snapshot}");
    json!({"project_id":snapshot["project_id"],"tasks":"delete","confirm":true,
        "confirmation":snapshot["confirmation"]})
}

#[test]
fn deletion_preview_keeps_sibling_and_source_and_counts_open_reviews() {
    let root = tempfile::tempdir().unwrap();
    let (home, mut app, id) = tracked(root.path());
    let sibling = app.add_environment_sibling_for_test(&id);
    let kept = filed(&mut app, &sibling, "Keep");
    let clean = workspace(&mut app, &id, "Clean");
    let reviewed = workspace(&mut app, &id, "Review");
    let review = call(
        &mut app,
        "tasks.review.open",
        json!({"workspace_id":reviewed,
        "request_id":"preview-review","title":"Review","description":"Review"}),
    );
    let snap = preview(&mut app, &id);
    assert_eq!(snap["tasks"], 1, "{snap}");
    assert_eq!(snap["workspaces"][0]["open_reviews"], 1, "{snap}");
    assert_eq!(snap["workspaces"][0]["id"], reviewed);
    assert_eq!(snap["workspaces"][1]["id"], clean);
    assert_eq!(snap["workspaces"][1]["unchecked"], false);
    assert_eq!(snap["workspaces"][1]["unique_commits"], 0);
    assert_eq!(snap["workspaces"][1]["unsaved_files"], 0);
    let repo = home.path().join("repo").canonicalize().unwrap();
    assert!(snap["kept_paths"]
        .as_array()
        .unwrap()
        .contains(&json!(repo)));
    call(&mut app, "project.delete", confirm(&snap));
    assert!(repo.is_dir());
    assert!(app.project(&sibling).is_some());
    let store = app.store.as_ref().unwrap();
    assert!(store
        .load_tracker_task(kept["id"].as_str().unwrap())
        .unwrap()
        .is_some());
    assert!(store
        .load_review(review["task"]["id"].as_str().unwrap())
        .unwrap()
        .is_none());
}

#[test]
fn deletion_preview_refuses_changes_even_at_same_count_and_retries_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let ws = workspace(&mut app, &id, "Writing");
    let config = root.path().join("config.json");
    app.config_path = Some(config.clone());
    app.persist();
    let file = app.workspaces.get(&ws).unwrap().directories[0]
        .path
        .join("note");
    std::fs::write(&file, "one").unwrap();
    let first = preview(&mut app, &id);
    assert_eq!(first["workspaces"][0]["unsaved_files"], 1, "{first}");
    std::fs::write(&file, "two").unwrap();
    let stale = app.handle(req("project.delete", confirm(&first)));
    assert!(
        stale["error"]
            .as_str()
            .unwrap()
            .contains("changed since preview"),
        "{stale}"
    );
    assert!(file.exists());
    let second = preview(&mut app, &id);
    workspace(&mut app, &id, "New");
    assert_eq!(
        app.handle(req("project.delete", confirm(&second)))["ok"],
        false
    );
    let third = preview(&mut app, &id);
    filed(&mut app, &id, "New task");
    assert_eq!(
        app.handle(req("project.delete", confirm(&third)))["ok"],
        false
    );
    let params = confirm(&preview(&mut app, &id));
    app.project_deletion_failure = Some("history");
    let failed = app.handle(req("project.delete", params.clone()));
    assert_eq!(failed["ok"], false, "{failed}");
    assert!(!file.exists(), "{failed}");
    drop(app);
    let mut app = rooted(root.path())
        .with_config(config)
        .unwrap()
        .with_task_store(root.path().join("store"))
        .unwrap();
    let pending = preview(&mut app, &id);
    assert_eq!(pending["phase"], "removing_history", "{pending}");
    assert_eq!(pending["active"], false);
    call(&mut app, "project.delete", params);
    assert_eq!(preview(&mut app, &id)["phase"], "complete");
}

#[test]
fn deletion_preview_covers_locks_without_changing_legacy_deletion() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let ws = workspace(&mut app, &id, "Important");
    let old = json!({"project_id":id,"tasks":"delete","confirm":true});
    let refused = app.handle(req("project.delete", old));
    assert_eq!(
        refused["error"],
        "Finish its workspaces before deleting tasks"
    );
    let params = confirm(&preview(&mut app, &id));
    let record = app.workspaces.set_locked(&ws, true).unwrap();
    let stale = app.handle(req("project.delete", params));
    assert_eq!(stale["ok"], false, "{stale}");
    let legacy = app.handle(req(
        "project.delete",
        json!({"project_id":id,"confirm":true}),
    ));
    assert_eq!(legacy["error_code"], "locked", "{legacy}");
    assert!(record.root.exists());
    let locked = preview(&mut app, &id);
    assert_eq!(locked["workspaces"][0]["locked"], true);
    call(&mut app, "project.delete", confirm(&locked));
    assert!(!record.root.exists());
}

#[test]
fn deletion_preview_waits_for_provisioning_and_filesystem_claims() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let ws = workspace(&mut app, &id, "Important");
    let params = confirm(&preview(&mut app, &id));
    let lease = app.claim_project_filesystem(&id);
    let busy = preview(&mut app, &id);
    assert_eq!(busy["retryable"], true);
    assert!(busy["confirmation"].is_null());
    let mut record = app.workspaces.get(&ws).unwrap().clone();
    record.status = crate::workspace::WorkspaceStatus::Provisioning;
    crate::workspace::persist_review_workspace(&record).unwrap();
    app.workspaces.reload().unwrap();
    let blocked = preview(&mut app, &id);
    assert!(
        blocked["blockers"].to_string().contains("Important"),
        "{blocked}"
    );
    assert!(blocked["confirmation"].is_null());
    assert_eq!(app.handle(req("project.delete", params))["ok"], false);
    assert!(record.root.exists());
    drop(lease);
    // A stale provisioning label, with no live writer or pending journal.
    let stalled = preview(&mut app, &id);
    assert_eq!(stalled["workspaces"][0]["unchecked"], true);
    call(&mut app, "project.delete", confirm(&stalled));
    assert!(!record.root.exists());
}

#[test]
fn deletion_preview_after_interrupted_provisioning_restart() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let ws = workspace(&mut app, &id, "Interrupted");
    let mut record = app.workspaces.get(&ws).unwrap().clone();
    record.status = crate::workspace::WorkspaceStatus::Provisioning;
    crate::workspace::persist_review_workspace(&record).unwrap();
    let config = root.path().join("config.json");
    app.config_path = Some(config.clone());
    app.persist();
    drop(app);
    let mut app = rooted(root.path())
        .with_config(config)
        .unwrap()
        .with_task_store(root.path().join("store"))
        .unwrap();
    let fresh = preview(&mut app, &id);
    assert_eq!(fresh["workspaces"][0]["id"], ws);
    call(&mut app, "project.delete", confirm(&fresh));
    assert!(!record.root.exists());
}

#[test]
fn deletion_preview_rechecks_commits_and_respects_independent_git_locks() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let ws = workspace(&mut app, &id, "Linked");
    let path = app.workspaces.get(&ws).unwrap().directories[0].path.clone();
    let before = confirm(&preview(&mut app, &id));
    git_in(&path, &["commit", "--allow-empty", "-m", "Only here"]);
    let refused = app.handle(req("project.delete", before));
    assert_eq!(refused["ok"], false, "{refused}");
    let after = preview(&mut app, &id);
    assert_eq!(after["workspaces"][0]["unique_commits"], 0, "{after}");
    assert_eq!(
        after["workspaces"][0]["kept_commits"][0]["count"], 1,
        "{after}"
    );
    let source = app.projects.get(&id).unwrap().repo_path.clone();
    git_in(&source, &["worktree", "lock", path.to_str().unwrap()]);
    let blocked = preview(&mut app, &id);
    assert!(
        blocked["blockers"].to_string().contains("Git lock"),
        "{blocked}"
    );
    assert!(blocked["confirmation"].is_null());
    assert_eq!(
        app.handle(req("project.delete", confirm(&after)))["ok"],
        false
    );
    assert!(path.is_dir());
}

#[test]
fn deletion_preview_keeps_external_checkouts_and_their_changes() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let managed = workspace(&mut app, &id, "Managed");
    let mut adopted = app.workspaces.get(&managed).unwrap().clone();
    let external = crate::git_fixture::init_repo_named(root.path(), "external");
    let file = external.join("uncommitted");
    std::fs::write(&file, "keep").unwrap();
    adopted.id = "outside".into();
    adopted.name = "External".into();
    adopted.root = external.clone();
    adopted.managed = false;
    adopted.directories[0].path = external.clone();
    app.workspaces
        .install_shared_workspace(std::sync::Arc::new(adopted));
    let snap = preview(&mut app, &id);
    assert!(snap["kept_paths"]
        .as_array()
        .unwrap()
        .contains(&json!(external)));
    let rows = snap["workspaces"].as_array().unwrap();
    let row = rows.iter().find(|r| r["id"] == "outside").unwrap();
    assert_eq!(row["unsaved_files"], 0);
    call(&mut app, "project.delete", confirm(&snap));
    assert_eq!(std::fs::read_to_string(file).unwrap(), "keep");
}

mod git_loss;
