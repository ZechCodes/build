use super::*;

#[test]
fn observed_alias_during_borrow() {
    let (root, mut app) = fixture();
    let checkout = root.path().join("checkout");
    let alias = root.path().join("alias");
    std::fs::create_dir(&checkout).unwrap();
    std::os::unix::fs::symlink(&checkout, &alias).unwrap();
    adopt_workspace(&mut app, "first", &checkout);
    insert_run(&mut app, "one", &checkout);
    app.warm_snapshot_observations_for_test();
    app.initialize_read_context();
    let agent = derived_agent_id("one");
    let borrowed = app.take_run("one").unwrap();
    adopt_workspace(&mut app, "second", &alias);
    app.publish_read_metadata_only();
    assert!(app.resolve_scope_owner(None, Some(&agent)).is_err());
    app.record_snapshot_root_observation(&alias, &checkout);
    assert_eq!(app.cached_snapshot_root(&alias), checkout);
    app.publish_read_metadata_only();
    let after = app.resolve_scope_owner(None, Some(&agent)).unwrap();
    app.runs.insert("one".into(), borrowed);
    assert_eq!(after.workspaces, ["first", "second"]);
}

#[test]
fn independent_retirement_during_borrow() {
    let (root, mut app) = fixture();
    let id = "same";
    let plan = app.projects.get("proj-1").unwrap().orch.create_plan(
        crate::plan::PlanId::new(id),
        "goal",
        "main",
        Default::default(),
    );
    app.plans.insert(id.into(), plan);
    insert_run(&mut app, id, root.path());
    app.initialize_read_context();
    let key = ScopeKey::Plan(id.into());
    let original = app.resolve_scope_owner(Some(&key), None).unwrap();
    let borrowed = app.take_plan(id).unwrap();
    app.runs.remove(id).unwrap();
    app.forget_read_owner(&run_key(id));
    assert!(app.resolve_scope_owner(Some(&run_key(id)), None).is_err());
    assert_eq!(app.resolve_scope_owner(Some(&key), None), Ok(original));
    app.plans.insert(id.into(), borrowed);
}

#[test]
fn linked_implementation_checkout_requires_device_for_plan_dispatch() {
    let (root, mut app) = fixture();
    let checkout = root.path().join("implementation");
    std::fs::create_dir(&checkout).unwrap();
    adopt_workspace(&mut app, "workspace", &checkout);
    let id = "plan";
    let plan = app.projects.get("proj-1").unwrap().orch.create_plan(
        crate::plan::PlanId::new(id),
        "goal",
        "main",
        Default::default(),
    );
    app.plans.insert(id.into(), plan);
    app.projects.bind_entity(id.into(), "proj-1".into());
    insert_run(&mut app, "impl", &checkout);
    app.runs.get_mut("impl").unwrap().run.plan_id = Some(crate::plan::PlanId::new(id));
    app.initialize_read_context();
    assert_eq!(
        app.current_task_implementation(id).unwrap().worktree.path,
        checkout
    );
    let key = ScopeKey::Plan(id.into());
    let before = app.resolve_scope_owner(Some(&key), None).unwrap();
    let implementation = app
        .resolve_scope_owner(Some(&run_key("impl")), None)
        .unwrap();
    assert_eq!(implementation.workspaces, ["workspace"]);
    // The plan's own chain cannot yet authorize the implementation checkout.
    assert!(before.workspaces.is_empty());
    let state = crate::app::AppMutex::new(app);
    let clock = crate::timing::FrameClock::new();
    let timer = clock.frame("thread.post");
    let mut app = state
        .dispatch_lock(
            &timer,
            "thread.post",
            &serde_json::json!({"entity_id": id}),
            None,
        )
        .unwrap();
    let borrowed = app.take_plan(id).unwrap();
    assert_eq!(app.resolve_scope_owner(Some(&key), None).unwrap(), before);
    app.plans.insert(id.into(), borrowed);
    let grant = crate::app::scopes::Reservation::from(app);
    assert!(grant.covers(&ScopeKey::Device, crate::app::scopes::ScopeMode::Exclusive));
}

#[test]
fn maintenance_retargets_checkout() {
    let (root, mut app) = fixture();
    let old = root.path().join("old-root");
    let new = root.path().join("new-root");
    let alias = root.path().join("run-alias");
    std::fs::create_dir(&old).unwrap();
    std::fs::create_dir(&new).unwrap();
    std::os::unix::fs::symlink(&old, &alias).unwrap();
    adopt_workspace(&mut app, "first", &old);
    adopt_workspace(&mut app, "second", &new);
    insert_run(&mut app, "one", &alias);
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    let key = run_key("one");
    assert_eq!(
        app.resolve_scope_owner(Some(&key), None)
            .unwrap()
            .workspaces,
        ["first"]
    );
    let old_context = app.read_context.load_full().unwrap();
    let stale = app.capture_maintenance_inputs().load();
    let stale = app.install_maintenance_results(stale).unwrap();
    std::fs::remove_file(&alias).unwrap();
    std::os::unix::fs::symlink(&new, &alias).unwrap();
    let results = app.capture_maintenance_inputs().load();
    let captured = app.install_maintenance_results(results).unwrap();
    assert!(app.resolve_scope_owner(Some(&key), None).is_err());
    app.publish_prepared_snapshot_projection(captured.assemble());
    assert_eq!(
        old_context
            .resolve_scope_owner(Some(&key), None)
            .unwrap()
            .workspaces,
        ["first"]
    );
    let accepted = app
        .read_view
        .load()
        .observations
        .as_ref()
        .unwrap()
        .scopes
        .published_scope_roots();
    assert_eq!(
        accepted.published_scope_checkout("one", &alias),
        Some(new.as_path())
    );
    assert!(accepted
        .scope_workspace_aliases("proj-1", Some("one"), &new)
        .contains("second"));
    assert_eq!(
        app.resolve_scope_owner(Some(&key), None)
            .unwrap()
            .workspaces,
        ["second"]
    );
    let current = app.read_context.load_full().unwrap();
    app.publish_prepared_snapshot_projection(stale.assemble());
    assert!(Arc::ptr_eq(
        &current,
        &app.read_context.load_full().unwrap()
    ));
    assert_eq!(
        app.resolve_scope_owner(Some(&key), None)
            .unwrap()
            .workspaces,
        ["second"]
    );
}

#[test]
fn retargeted_workspace_is_uncertain_until_the_projection_is_accepted() {
    let (root, mut app) = fixture();
    let checkout = root.path().join("checkout");
    let new = root.path().join("new");
    let alias = root.path().join("workspace");
    std::fs::create_dir(&checkout).unwrap();
    std::fs::create_dir(&new).unwrap();
    std::os::unix::fs::symlink(&checkout, &alias).unwrap();
    adopt_workspace(&mut app, "workspace", &alias);
    insert_run(&mut app, "run", &checkout);
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    let resolve = |app: &AppState| app.resolve_scope_owner(Some(&run_key("run")), None);
    assert_eq!(resolve(&app).unwrap().workspaces, ["workspace"]);

    std::fs::remove_file(&alias).unwrap();
    std::os::unix::fs::symlink(&new, &alias).unwrap();
    let results = app.capture_maintenance_inputs().load();
    let projection = app.install_maintenance_results(results).unwrap();
    assert_eq!(resolve(&app), Err(OwnerResolveError::UncertainRoot));
    app.publish_prepared_snapshot_projection(projection.assemble());
    // Maintenance adopted the displaced run at its own checkout.
    assert_eq!(resolve(&app).unwrap().workspaces, ["run"]);
}

#[test]
fn forgetting_a_run_preserves_a_borrowed_plans_binding_and_checkpoint() {
    let (root, mut app) = fixture();
    let id = "same";
    insert_run(&mut app, id, root.path());
    let plan = app.projects.get("proj-1").unwrap().orch.create_plan(
        crate::plan::PlanId::new(id),
        "goal",
        "main",
        Default::default(),
    );
    app.store = Some(crate::store::Store::new(root.path().join("tasks")).unwrap());
    let run = app.runs.remove(id).unwrap();
    app.persist_run_record(id, &run).unwrap();
    app.runs.insert(id.into(), run);
    app.persist_plan_record(id, &plan).unwrap();
    app.plans.insert(id.into(), plan);
    app.initialize_read_context();
    let key = ScopeKey::Plan(id.into());
    let original = app.resolve_scope_owner(Some(&key), None).unwrap();
    let borrowed = app.take_plan(id).unwrap();
    app.runs.remove(id).unwrap();
    assert!(app.committed_run_snapshot(id).is_some());
    app.forget_run(id);
    assert_eq!(app.projects.project_id_of(id), Some("proj-1"));
    assert!(app.committed_run_snapshot(id).is_none());
    assert_eq!(app.resolve_scope_owner(Some(&key), None), Ok(original));
    assert!(app.committed_entities.has_borrowed(&app));
    assert!(app.resolve_scope_owner(Some(&run_key(id)), None).is_err());
    app.plans.insert(id.into(), borrowed);
    assert!(!app.committed_entities.has_borrowed(&app));
}
