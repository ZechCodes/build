use super::*;

#[test]
fn admit_returns_recorded_outcome_after_project_removed() {
    let f = Fixture::new();
    let params = json!({"project_id":"proj-1","name":"recorded"});
    let id = operation(203);
    let metadata = WriteMetadata {
        operation_id: id.clone(),
        after: None,
    };
    admit(
        &f.state,
        "workspace.create",
        params.clone(),
        metadata.clone(),
    )
    .unwrap();
    f.run(&id);
    let saved = f.record(&id);
    assert_eq!(saved.state, "succeeded");
    f.state.lock().unwrap().projects.remove("proj-1");
    let replay = admit(
        &f.state,
        "workspace.create",
        params.clone(),
        metadata.clone(),
    )
    .unwrap();
    assert_eq!(replay, saved);
    let mut changed = params;
    changed["name"] = json!("different intent");
    assert!(admit(&f.state, "workspace.create", changed, metadata.clone()).is_err());
    let changed_dependencies = WriteMetadata {
        after: Some(vec![operation(204)]),
        ..metadata
    };
    assert!(admit(
        &f.state,
        "workspace.create",
        saved.params,
        changed_dependencies
    )
    .is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn durable_retention_housekeeping_preserves_replay_until_expiry() {
    let f = Fixture::new();
    let id = operation(205);
    f.admit(&id);
    f.run(&id);
    let saved = f.record(&id);
    assert_eq!(saved.state, "succeeded");
    let f = f.reopen();
    f.store.writer().maintain_storage_batch().unwrap();
    assert_eq!(f.admit(&id), saved);
    f.store
        .writer_for_test()
        .execute(
            "UPDATE mutation_commands SET terminal_at=unixepoch()-31*86400 WHERE operation_id=?1",
            [&id],
        )
        .unwrap();
    f.store.writer_for_test().execute_batch(
        "UPDATE meta SET value=json_set(value,'$.elapsed',31*86400) WHERE key='mutation_retention'",
    ).unwrap();
    let f = f.reopen();
    // The daemon's actual worker can finish even while the app mutex is held.
    let worker = f.store.spawn_storage_maintenance();
    {
        let _app = f.state.lock().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !f.record(&id).expired {
            assert!(
                std::time::Instant::now() < deadline,
                "automatic compaction stalled"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    worker.stop().await;
    let f = f.reopen();
    let expired = f.admit(&id);
    assert!(expired.expired);
    assert_eq!(expired.reservations, saved.reservations);
    assert_eq!(expired.intent_hash, saved.intent_hash);
    assert_eq!(
        expired.execution["project_key"],
        saved.execution["project_key"]
    );
    assert!(expired.execution.get("workspace").is_none());
    let (wakeup, _receiver) = std::sync::mpsc::sync_channel(1);
    f.state.lock().unwrap().creation_wakeup = Some(wakeup);
    let reply = super::super::service::dispatch(
        &f.state,
        &crate::execution::CallContext::detached("expired"),
        json!("retry"),
        "environment.create_project",
        f.params(),
        json!({"operation_id":id}),
    );
    assert_eq!(reply["outcome"]["state"], "result_expired", "{reply}");
    assert_eq!(reply["outcome"]["outcome"], "succeeded");
    assert_eq!(f.state.lock().unwrap().projects.len(), 2);
    let mut different = f.params();
    different["name"] = json!("changed intent");
    assert!(admit(
        &f.state,
        "environment.create_project",
        different,
        WriteMetadata {
            operation_id: id,
            after: None
        }
    )
    .is_err());
}
