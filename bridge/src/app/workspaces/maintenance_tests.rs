use super::*;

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

// Current refresh split at the probe/settle boundary.
fn delayed_refresh(app: &AppState) -> impl FnOnce(&mut AppState) {
    let capabilities = app.workspaces.observe_local_capabilities();
    let finished = app.workspaces.observe_finished_local();
    move |app| {
        for workspace in capabilities {
            app.workspaces.apply_local_capabilities(workspace).unwrap();
        }
        for id in finished {
            app.workspaces.reopen(&id).unwrap();
        }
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
    app.refresh_workspace_snapshot_observations();
    assert!(std::sync::Arc::ptr_eq(&before, &app.read_view.load()));
}
