use super::*;

const ALIAS: &str = "other-project-alias";

struct Fixture {
    _root: tempfile::TempDir,
    app: AppState,
    deleting_project: String,
    deleting_workspace: String,
    other_workspace: String,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let mut app =
            AppState::new_unrooted(root.path().join("worktrees"), "main", true, "unused.sock");
        let deleting_project = app.add_project(
            crate::git_fixture::init_repo_named(root.path(), "deleting"),
            "main".into(),
        );
        let other_project = app.add_project(
            crate::git_fixture::init_repo_named(root.path(), "other"),
            "main".into(),
        );
        let deleting_workspace = create_workspace(&mut app, &deleting_project);
        let other_workspace = create_workspace(&mut app, &other_project);
        let mut alias = app.workspaces.get(&deleting_workspace).unwrap().clone();
        alias.id = ALIAS.into();
        alias.project_id = other_project;
        app.workspaces.install_shared_workspace(Arc::new(alias));
        assert!(app.store.is_none());
        assert_prune_admitted(&app, ALIAS);
        assert_prune_admitted(&app, &other_workspace);
        Self {
            _root: root,
            app,
            deleting_project,
            deleting_workspace,
            other_workspace,
        }
    }

    fn delete_params(&self) -> serde_json::Value {
        json!({ "project_id": self.deleting_project, "confirm": true })
    }
}

fn create_workspace(app: &mut AppState, project: &str) -> String {
    app.dispatch(
        "workspace.create",
        &json!({"project_id": project, "name": "checkout", "isolation": "worktree"}),
    )
    .unwrap()["workspace_id"]
        .as_str()
        .unwrap()
        .into()
}

fn assert_prune_admitted(app: &AppState, workspace: &str) {
    let (holds, _) = app.prune_holds(workspace, false).expect("prune admission");
    assert!(holds.is_empty(), "{holds:?}");
}

#[test]
fn legacy_project_delete_excludes_prune_on_its_root_and_alias_only() {
    let mut fixture = Fixture::new();
    let params = fixture.delete_params();
    let app = &mut fixture.app;
    let (result, pending) = app.dispatch_deferring("project.delete", &params);
    assert!(result.is_ok(), "{result:?}");
    let pending = pending.expect("legacy deletion defers its filesystem cleanup");
    assert!(app.project_deletion_in_progress);
    assert!(app
        .prune_holds(&fixture.deleting_workspace, false)
        .is_none());
    assert!(app.prune_holds(ALIAS, false).is_none());
    assert_prune_admitted(app, &fixture.other_workspace);

    app.apply_deferred("project.delete", &params, pending.run())
        .unwrap();
    assert!(!app.project_deletion_in_progress);
    assert_prune_admitted(app, &fixture.other_workspace);
}

#[test]
fn legacy_project_delete_refuses_an_earlier_prune_of_an_alias() {
    let mut fixture = Fixture::new();
    let params = fixture.delete_params();
    fixture.app.reserve_workspace_for_test(ALIAS);
    let refused = fixture.app.project_delete(&params).unwrap_err();
    assert_eq!(refused, crate::reclaim::RESERVED);
    assert!(!fixture.app.project_deletion_in_progress);
    assert!(fixture
        .app
        .workspaces
        .get(&fixture.deleting_workspace)
        .unwrap()
        .root
        .is_dir());
}
