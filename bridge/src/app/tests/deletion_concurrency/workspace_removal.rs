use super::*;
use crate::app::DeferredJob;
use crate::workspace::{Workspace, WorkspaceRegistry};

struct Pair {
    root: tempfile::TempDir,
    _repo: tempfile::TempDir,
    app: AppState,
    first: Workspace,
    second: Workspace,
}

impl Pair {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let (repo, mut app, first_project) = tracked(root.path());
        let second_repo = crate::git_fixture::init_repo_named(root.path(), "second");
        let second_project = app.add_project(second_repo, "main".into());
        let first = workspace(&mut app, &first_project, "First workspace");
        let second = workspace(&mut app, &second_project, "Second workspace");
        Self {
            root,
            _repo: repo,
            first: app.workspaces.get(&first).unwrap().clone(),
            second: app.workspaces.get(&second).unwrap().clone(),
            app,
        }
    }
}

fn admit_delete(app: &mut AppState, workspace: &Workspace) -> (Value, DeferredJob) {
    let request = json!({"workspace_id": workspace.id});
    let (admitted, job) = app.dispatch_deferring("workspace.delete", &request);
    assert!(admitted.is_ok(), "{admitted:?}");
    (request, job.expect("delete hands off its filesystem work"))
}

fn complete_delete(app: &mut AppState, params: &Value, job: DeferredJob) -> Result<Value, String> {
    app.apply_deferred("workspace.delete", params, job.run())
}

#[test]
fn admitted_workspace_removal_survives_disjoint_rename() {
    let Pair {
        root: _root,
        _repo,
        mut app,
        first,
        second,
    } = Pair::new();
    let (request, job) = admit_delete(&mut app, &first);
    let renamed = app
        .dispatch(
            "workspace.rename",
            &json!({"workspace_id": second.id, "name": "Renamed sibling"}),
        )
        .unwrap();
    assert_eq!(renamed["name"], "Renamed sibling");
    assert_eq!(
        complete_delete(&mut app, &request, job).unwrap()["deleted"],
        true
    );
    assert!(!first.root.exists());
    assert_eq!(
        app.workspaces.get(&second.id).unwrap().name,
        "Renamed sibling"
    );
}

#[test]
fn admitted_workspace_removal_survives_staggered_disjoint_settlement() {
    let Pair {
        root: _root,
        _repo,
        mut app,
        first,
        second,
    } = Pair::new();
    let (first_request, first_job) = admit_delete(&mut app, &first);
    let (second_request, second_job) = admit_delete(&mut app, &second);
    assert_eq!(
        complete_delete(&mut app, &first_request, first_job).unwrap()["deleted"],
        true
    );
    assert!(app.workspaces.get(&first.id).is_none());
    assert!(second.root.is_dir(), "the second worker has not run");

    assert_eq!(
        complete_delete(&mut app, &second_request, second_job).unwrap()["deleted"],
        true
    );
    assert!(app.workspaces.get(&second.id).is_none());
    assert!(!second.root.exists());
}

#[test]
fn admitted_workspace_removal_refuses_a_new_physical_alias() {
    let Pair {
        root,
        _repo,
        mut app,
        first,
        second,
    } = Pair::new();
    let (request, job) = admit_delete(&mut app, &first);
    let selected_revision = app.workspaces.topology_revision(&first.id).unwrap();
    let physical = &first.directories[0].path;
    let raw_alias = root.path().join("new-alias");
    std::os::unix::fs::symlink(physical, &raw_alias).unwrap();
    let mut alias = WorkspaceRegistry::prepare_root_adoption(
        app.workspaces.root(),
        &second.project_id,
        "discovered-overlap".into(),
        "Discovered alias".into(),
        raw_alias,
        "source-1".into(),
        true,
    );
    alias.locked = true;
    app.workspaces.install_prepared_root_adoption(alias);
    assert!(selected_revision.is_current());

    let error = complete_delete(&mut app, &request, job).unwrap_err();
    assert!(
        error.contains("checkout paths changed before removal"),
        "{error}"
    );
    assert!(physical.join("README.md").is_file());
    assert!(app.workspaces.get(&first.id).is_some());
    assert!(app.workspaces.get("discovered-overlap").unwrap().locked);
}
