use super::*;
use crate::app::AppMutex;

fn fixture() -> (tempfile::TempDir, AppState) {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repository");
    std::fs::create_dir(&repo).unwrap();
    let mut app = AppState::new(
        repo,
        root.path().join("worktrees"),
        "main",
        true,
        "unused.sock",
    );
    app.refresh_workspace_snapshot_observations();
    (root, app)
}

fn newly_initialized(app: &mut AppState, root: &Path, id: &str) -> Workspace {
    let path = root.join(id);
    std::fs::create_dir(&path).unwrap();
    let workspace = app.workspaces.adopt_root(
        "proj-1",
        id.into(),
        id.into(),
        path.clone(),
        "root".into(),
        false,
    );
    git2::Repository::init(&path).unwrap();
    workspace
}

fn delayed_refresh(app: &AppState) -> impl FnOnce(&mut AppState) {
    let changes = app.capture_workspace_snapshot_refresh().load();
    move |app| {
        app.install_workspace_snapshot_refresh(changes);
    }
}

#[test]
fn delayed_workspace_probe_rejects_replaced_rows_and_keeps_sibling_progress() {
    let (root, mut app) = fixture();
    for id in ["changed", "removed", "restored", "sibling"] {
        newly_initialized(&mut app, root.path(), id);
    }
    let settle = delayed_refresh(&app);
    app.workspaces.set_locked("changed", true).unwrap();
    app.workspaces.forget("removed");
    app.workspaces.set_locked("restored", true).unwrap();
    app.workspaces.set_locked("restored", false).unwrap();
    settle(&mut app);
    let row = |id| app.workspaces.get(id).unwrap();
    assert!(row("sibling").directories[0].is_git);
    assert!(row("changed").locked);
    assert!(app.workspaces.get("removed").is_none());
    assert!(!row("restored").directories[0].is_git);
}

#[test]
fn delayed_reopen_cannot_undo_newer_finish_proof() {
    let (root, mut app) = fixture();
    let mut workspace = newly_initialized(&mut app, root.path(), "proof");
    workspace.directories[0].is_git = true;
    workspace.status = crate::workspace::WorkspaceStatus::Finished;
    workspace.directories[0].finished_head = Some("old".into());
    app.workspaces
        .apply_local_capabilities(workspace.clone())
        .unwrap();
    let settle = delayed_refresh(&app);
    workspace.directories[0].finished_head = Some("new".into());
    app.workspaces
        .apply_local_capabilities(workspace.clone())
        .unwrap();
    settle(&mut app);
    assert_eq!(app.workspaces.get("proof"), Some(&workspace));
}

#[test]
fn periodic_unchanged_workspace_pass_skips_duplicate_projection() {
    let (_root, mut app) = fixture();
    app.initialize_snapshot_projection();
    let before = app.read_view.load();
    delayed_refresh(&app)(&mut app);
    assert!(std::sync::Arc::ptr_eq(&before, &app.read_view.load()));
}

#[test]
fn delayed_discovery_cannot_revive_reconfigured_parked_project() {
    let (root, mut app) = fixture();
    let path = root.path().join("returning");
    std::fs::create_dir(&path).unwrap();
    app.projects
        .park(json!({"id":"proj-7","name":"before","path":path}));
    let settle = delayed_refresh(&app);
    app.projects.take_returned(|_| true);
    app.projects
        .park(json!({"id":"proj-7","name":"after","path":path}));
    settle(&mut app);
    assert!(app.projects.get("proj-7").is_none());
    assert_eq!(app.projects.parked()[0]["name"], "after");
    delayed_refresh(&app)(&mut app);
    assert!(app.projects.get("proj-7").is_some());
}

#[test]
fn delayed_capability_probe_yields_to_newer_unchanged_observation() {
    let (root, mut app) = fixture();
    let row = newly_initialized(&mut app, root.path(), "newer");
    let settle = delayed_refresh(&app);
    std::fs::remove_dir_all(row.root.join(".git")).unwrap();
    delayed_refresh(&app)(&mut app);
    settle(&mut app);
    assert_eq!(app.workspaces.get("newer"), Some(&row));
}

#[test]
fn delayed_adoption_requires_current_project_identity() {
    let (_root, mut app) = fixture();
    let id = "legacy-proj-1";
    app.workspaces.forget(id);
    delayed_refresh(&app)(&mut app);
    assert!(app.workspaces.get(id).is_some());
    app.workspaces.forget(id);
    let settle = delayed_refresh(&app);
    app.projects.remove("proj-1");
    settle(&mut app);
    assert!(app.workspaces.get(id).is_none());
}

#[test]
fn workspace_probe_respects_a_new_reclaim_reservation_while_its_sibling_progresses() {
    let (root, mut app) = fixture();
    let reserved = newly_initialized(&mut app, root.path(), "reserved");
    newly_initialized(&mut app, root.path(), "available");
    let settle = delayed_refresh(&app);
    app.reserve_workspace_for_test("reserved");
    settle(&mut app);
    assert!(app.workspaces.get("available").unwrap().directories[0].is_git);
    assert_eq!(app.workspaces.get("reserved"), Some(&reserved));
    app.release_workspace_reservation_for_test("reserved");
    delayed_refresh(&app)(&mut app);
    assert!(app.workspaces.get("reserved").unwrap().directories[0].is_git);
}

#[test]
fn maintenance_git_probe_observes_after_capture_while_app_is_busy() {
    let (root, mut app) = fixture();
    let path = root.path().join("late");
    std::fs::create_dir(&path).unwrap();
    app.workspaces.adopt_root(
        "proj-1",
        "late".into(),
        "late".into(),
        path.clone(),
        "root".into(),
        false,
    );
    let app = AppMutex::new(app);
    let capture = app.lock().unwrap().capture_workspace_snapshot_refresh();
    let mut busy = app.lock().unwrap();
    git2::Repository::init(&path).unwrap();
    let changes = std::thread::spawn(move || capture.load()).join().unwrap();
    busy.install_workspace_snapshot_refresh(changes);
    assert!(busy.workspaces.get("late").unwrap().directories[0].is_git);
}

#[test]
fn replaced_project_rejects_delayed_adoption_and_capability_updates() {
    let (root, mut app) = fixture();
    let alias = "legacy-proj-1";
    app.workspaces.forget(alias);
    let row = newly_initialized(&mut app, root.path(), "existing");
    let registration = app.projects.get("proj-1").unwrap().registration_generation;
    let settle = delayed_refresh(&app);
    app.projects.remove("proj-1");
    let entry = json!({"id":"proj-1","path":root.path().join("repository")});
    assert_eq!(
        app.restore_configured_project(&entry).as_deref(),
        Some("proj-1")
    );
    assert_ne!(
        registration,
        app.projects.get("proj-1").unwrap().registration_generation
    );
    settle(&mut app);
    assert!(app.workspaces.get(alias).is_none());
    assert_eq!(app.workspaces.get("existing"), Some(&row));
    delayed_refresh(&app)(&mut app);
    assert!(app.workspaces.get(alias).is_some());
    assert!(app.workspaces.get("existing").unwrap().directories[0].is_git);
}
