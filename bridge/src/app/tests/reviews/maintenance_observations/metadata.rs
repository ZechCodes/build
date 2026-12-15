use super::*;

async fn published_availability(app: &AppState, task: &Value, agent: &str) -> bool {
    let connection = app.tracker_store().unwrap().read_pool().acquire().await;
    let answer = app.read_service().call(
        req("tasks.get", json!({"task_id": task["id"]})),
        Some(connection),
    );
    assert_eq!(answer["ok"], true, "{answer}");
    answer["result"]["task"]["identities"][agent]["available"]
        .as_bool()
        .expect("the mentioned agent must have a published availability")
}

#[tokio::test]
async fn maintenance_refreshes_retired_bindings_without_a_workspace_edit() {
    let home = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(home.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let task = filed(&mut app, &project, &format!("Ask @agent:{agent}"));
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    assert!(published_availability(&app, &task, &agent).await);

    let revision = app.device_lifecycle_revision.get();
    let inputs = app.capture_maintenance_inputs();
    // A runtime retirement can occur between capture and settlement without
    // changing any workspace manifest or the durable roster.
    app.session_registry.retire_agent_binding(&owner, &agent);
    assert!(published_availability(&app, &task, &agent).await);
    let _candidate = app.install_maintenance_results(inputs.load());

    assert_eq!(app.device_lifecycle_revision.get(), revision);
    assert!(!published_availability(&app, &task, &agent).await);
}
