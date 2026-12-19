use super::*;

#[test]
fn a_reclaim_reservation_refuses_removal_through_a_physical_alias() {
    let (tmp, state, _project, id, _task) = linked_workspace();
    let repo = crate::git_fixture::init_repo_named(tmp.path(), "alias-project");
    let mut app = state.lock().unwrap();
    let alias_project = super::super::project_agent::added_project(&mut app, &repo);
    let workspace = app.workspaces.get(&id).unwrap().clone();
    let mut alias = workspace.clone();
    alias.id = "workspace-alias".into();
    alias.project_id = alias_project;
    alias.root = repo.join("distinct-workspace-root");
    alias.managed = false;
    app.workspaces
        .install_shared_workspace(Arc::new(alias.clone()));

    app.reserve_workspace_for_test(&id);
    let params = json!({ "workspace_id": alias.id });
    let (refused, work) = app.dispatch_deferring("workspace.delete", &params);
    assert_eq!(refused.unwrap_err().message(), crate::reclaim::BUSY);
    assert!(work.is_none());
    app.release_workspace_reservation_for_test(&id);
    assert!(!app.workspace_reserved(&alias.id));

    // The alias names the same checkout from a different root and project.
    // Holding it first must also protect the registered workspace.
    app.reserve_workspace_for_test(&alias.id);
    let params = json!({ "workspace_id": id });
    let (refused, work) = app.dispatch_deferring("workspace.delete", &params);
    assert_eq!(refused.unwrap_err().message(), crate::reclaim::BUSY);
    assert!(work.is_none());
    app.release_workspace_reservation_for_test(&alias.id);
    assert!(!app.workspace_reserved(&id));
}

#[test]
fn a_reclaim_reservation_protects_a_checkout_in_a_parent_workspace_root() {
    let (_tmp, state, _, id, _) = linked_workspace();
    let mut app = state.lock().unwrap();
    let workspace = app.workspaces.get(&id).unwrap().clone();
    let mut parent = workspace;
    parent.id = "workspace-parent".into();
    parent.root = parent.root.parent().unwrap().to_owned();
    parent.directories.clear();
    let parent_id = parent.id.clone();
    app.workspaces.install_shared_workspace(Arc::new(parent));

    app.reserve_workspace_for_test(&id);
    assert!(app.workspace_reserved(&parent_id));
    app.release_workspace_reservation_for_test(&id);
    app.reserve_workspace_for_test(&parent_id);
    assert!(app.workspace_reserved(&id));
    app.release_workspace_reservation_for_test(&parent_id);
}

#[test]
fn recorded_project_deletion_refuses_a_reclaim_reserved_root() {
    let (_tmp, state, project, id, task) = linked_workspace();
    finish(&state, &task);
    let params = json!({ "workspace_id": id });
    let (answer, measuring) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    assert!(answer.is_ok(), "{answer:?}");
    let final_probe = next_reclaim_work(&state, &params, measuring.unwrap());

    let refused = call(
        &state,
        "project.delete",
        json!({ "project_id": project, "confirm": true }),
    );
    assert_eq!(refused["error_code"], "busy", "{refused:?}");
    let removing = next_reclaim_work(&state, &params, final_probe).run();
    let next = state
        .lock()
        .unwrap()
        .apply_deferred_stage("workspace.reclaim", &params, removing);
    let DeferredNext::Answered(answer) = next else {
        panic!("reclaim deferred more work after removal");
    };
    assert!(answer.is_ok(), "{answer:?}");
}

#[test]
fn reclaim_refuses_an_alias_of_a_root_claimed_by_recorded_project_deletion() {
    let (tmp, state, project, id, _task) = linked_workspace();
    let repo = crate::git_fixture::init_repo_named(tmp.path(), "alias-project");
    let mut app = state.lock().unwrap();
    let alias_project = super::super::project_agent::added_project(&mut app, &repo);
    let mut alias = app.workspaces.get(&id).unwrap().clone();
    alias.id = "workspace-alias".into();
    alias.project_id = alias_project;
    alias.managed = false;
    let alias_id = alias.id.clone();
    app.workspaces.install_shared_workspace(Arc::new(alias));

    let delete_params = json!({ "project_id": project, "confirm": true });
    let (answer, deleting) = app.dispatch_deferring("project.delete", &delete_params);
    assert!(answer.is_ok() && deleting.is_some(), "{answer:?}");

    let params = json!({ "workspace_id": alias_id });
    let (refused, work) = app.dispatch_deferring("workspace.reclaim", &params);
    assert_eq!(refused.unwrap_err().message(), crate::reclaim::BUSY);
    assert!(work.is_none());
}
