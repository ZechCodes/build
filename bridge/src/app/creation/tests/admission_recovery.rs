use super::*;
use crate::app::AppMutex;
use std::sync::Barrier;

fn concurrent_admissions(method: &'static str, params: Value) {
    let f = Fixture::new();
    let id = operation(110);
    let barrier = Arc::new(Barrier::new(2));
    let records = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let state = f.state.clone();
                let barrier = barrier.clone();
                let params = params.clone();
                let id = id.clone();
                scope.spawn(move || {
                    let _observer = observe_boundary(move |boundary| {
                        if boundary == Boundary::AdmissionPrepared {
                            barrier.wait();
                        }
                    });
                    admit(
                        &state,
                        method,
                        params,
                        WriteMetadata {
                            operation_id: id,
                            after: None,
                        },
                    )
                })
            })
            .collect();
        threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert!(records.iter().all(Result::is_ok), "{records:?}");
    let first = records[0].as_ref().unwrap();
    let second = records[1].as_ref().unwrap();
    assert_eq!(
        first, second,
        "both calls receive the winning acknowledgement"
    );
    assert_eq!(f.store.writer().pending_creations().unwrap().len(), 1);
    f.run(&id);
    f.run(&id);
    assert_eq!(f.record(&id).state, "succeeded");
    assert_eq!(f.state.lock().unwrap().workspaces.list(None).len(), 1);
    let mut changed = first.params.clone();
    changed["name"] = json!("a different intent");
    assert!(admit(
        &f.state,
        method,
        changed,
        WriteMetadata {
            operation_id: id,
            after: None,
        },
    )
    .is_err());
}

#[test]
fn concurrent_create_project_same_operation_reuses_winning_ack() {
    concurrent_admissions(
        "environment.create_project",
        json!({"environment_id":"env-1","name":"new project","workspace":{"name":"first"}}),
    );
}

#[test]
fn concurrent_workspace_same_operation_reuses_winning_ack() {
    concurrent_admissions(
        "workspace.create",
        json!({"project_id":"proj-1","name":"first"}),
    );
}

fn recovery_request(
    handler: &crate::carrier::FrameHandler,
    method: &str,
    params: Value,
    operation_id: Option<&str>,
) -> Value {
    let (sender, _wire, _key) = crate::carrier::SessionSender::observable("recovery");
    let mut payload = json!({"id":"recovery","method":method,"params":params});
    if let Some(operation_id) = operation_id {
        payload["write"] = json!({"operation_id":operation_id});
    }
    handler.call(
        sender,
        crate::transport::Frame {
            session_id: "recovery".into(),
            message_id: "recovery".into(),
            frame_type: "data".into(),
            sender: "client".into(),
            created_at: "test".into(),
            payload,
        },
    )
}

fn assert_unsafe_creation_refused(f: &Fixture, id: &str, project: &str) {
    let handler =
        AppState::try_handler(f.state.clone()).expect("recovery keeps the bridge available");
    let projects = recovery_request(&handler, "project.list", json!({}), None);
    assert_eq!(projects["ok"], true, "{projects}");
    assert!(projects["result"]["projects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["project_id"] == project));
    let next_id = operation(115);
    for (operation_id, name) in [
        (Some(id), "settlement"),
        (Some(next_id.as_str()), "new creation"),
        (None, "new creation"),
    ] {
        let params = json!({"project_id":project,"name":name});
        let reply = recovery_request(&handler, "workspace.create", params, operation_id);
        assert_eq!(reply["ok"], false, "{reply}");
        assert!(
            reply["error"].as_str().unwrap().contains("recovery"),
            "{reply}"
        );
    }
}

fn assert_safe_workspace_creation(f: &Fixture) {
    let handler = AppState::try_handler(f.state.clone()).unwrap();
    let reply = recovery_request(
        &handler,
        "workspace.create",
        json!({"project_id":"proj-2","name":"safe creation"}),
        Some(&operation(117)),
    );
    assert_eq!(reply["ok"], true, "{reply}");
}

fn interrupted_workspace_destination(id: &str) -> (Fixture, std::path::PathBuf) {
    let f = Fixture::new();
    super::settlement::workspace_attempt(&f, id, "proj-1");
    let observer = observe_boundary(|boundary| {
        if boundary == Boundary::WorkspaceProvisioned {
            std::panic::panic_any(SimulatedCrash);
        }
    });
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f.run(id)));
    assert!(result.unwrap_err().is::<SimulatedCrash>());
    drop(observer);
    let workspace: crate::workspace::Workspace =
        serde_json::from_value(f.record(id).execution["workspace"].clone()).unwrap();
    assert!(workspace.root.is_dir());
    (f, workspace.root)
}

fn refuses_disrupted_workspace_destination(unreadable: bool) {
    let id = operation(113);
    let (f, root) = interrupted_workspace_destination(&id);
    register_legacy(&f.state, f._root.path());
    std::fs::remove_dir_all(&root).unwrap();
    if unreadable {
        std::fs::write(&root, b"a file cannot be opened as a workspace directory").unwrap();
    }
    let f = f.reopen();
    assert_unsafe_creation_refused(&f, &id, "proj-1");
    assert_safe_workspace_creation(&f);
    assert_eq!(f.record(&id).state, "unknown");
    if unreadable {
        std::fs::remove_file(&root).unwrap();
    }
    std::fs::create_dir(&root).unwrap();
    let f = f.reopen();
    assert_unsafe_creation_refused(&f, &id, "proj-1");
    assert_eq!(f.record(&id).state, "unknown");
    assert!(std::fs::read_dir(&root).unwrap().next().is_none());
}

#[test]
fn durable_retention_missing_recovered_destination_stays_blocked() {
    refuses_disrupted_workspace_destination(false);
}

#[test]
fn durable_retention_unreadable_recovered_destination_stays_blocked() {
    refuses_disrupted_workspace_destination(true);
}

#[test]
fn durable_retention_restored_original_workspace_lifts_recovery_refusal() {
    let id = operation(121);
    let (f, root) = interrupted_workspace_destination(&id);
    let away = f._root.path().join("disconnected-workspace");
    std::fs::write(root.join("original-data"), "keep this workspace").unwrap();
    std::fs::rename(&root, &away).unwrap();
    let f = f.reopen();
    assert_unsafe_creation_refused(&f, &id, "proj-1");

    std::fs::rename(&away, &root).unwrap();
    let f = f.reopen();
    let handler = AppState::try_handler(f.state.clone()).unwrap();
    let retry = recovery_request(
        &handler,
        "workspace.create",
        json!({"project_id":"proj-1","name":"settlement"}),
        Some(&id),
    );
    assert_eq!(retry["ok"], true, "{retry}");
    let restored = f.record(&id);
    assert_eq!(restored.state, "succeeded");
    assert!(restored.creation_recovery_refusal.is_none());
    assert_eq!(restored.outcome.unwrap()["state"], "succeeded");
    assert_eq!(
        std::fs::read_to_string(root.join("original-data")).unwrap(),
        "keep this workspace"
    );
}

#[test]
fn durable_retention_replacement_workspace_is_blocked_on_first_restart() {
    let id = operation(122);
    let (f, root) = interrupted_workspace_destination(&id);
    let away = f._root.path().join("original-workspace");
    std::fs::rename(&root, &away).unwrap();
    std::fs::create_dir(&root).unwrap();
    let saved = f.record(&id).execution;
    for directory in saved["workspace"]["directories"].as_array().unwrap() {
        std::fs::create_dir(directory["path"].as_str().unwrap()).unwrap();
    }

    let f = f.reopen();
    assert_unsafe_creation_refused(&f, &id, "proj-1");
    assert_eq!(f.record(&id).state, "unknown");
    assert!(f.record(&id).creation_recovery_refusal.is_some());
    for directory in std::fs::read_dir(&root).unwrap() {
        assert!(std::fs::read_dir(directory.unwrap().path())
            .unwrap()
            .next()
            .is_none());
    }
}

#[test]
fn durable_retention_indeterminate_recovered_destination_blocks_new_creations() {
    let id = operation(116);
    let (f, _) = interrupted_workspace_destination(&id);
    let mut evidence = f.record(&id).execution;
    evidence["workspace"] = Value::Null;
    evidence["project_key"] = Value::Null;
    f.store
        .writer()
        .checkpoint_creation(PRINCIPAL, &id, evidence)
        .unwrap();
    register_legacy(&f.state, f._root.path());
    let f = f.reopen();
    assert_unsafe_creation_refused(&f, &id, "proj-2");
    let f = f.reopen();
    assert_unsafe_creation_refused(&f, &id, "proj-2");
    assert_eq!(f.record(&id).state, "unknown");
}

#[test]
fn durable_retention_committed_creation_cannot_reprovision() {
    let f = Fixture::new();
    register_legacy(&f.state, f._root.path());
    let id = operation(114);
    super::settlement::workspace_attempt(&f, &id, "proj-1");
    let writer = f.store.writer();
    assert!(writer.claim_mutation(PRINCIPAL, &id).unwrap());
    let committed = writer
        .commit_mutation(PRINCIPAL, &id, |_| Ok(json!({})))
        .unwrap();
    drop(writer);
    let reserved: crate::workspace::Workspace =
        serde_json::from_value(committed.execution["workspace"].clone()).unwrap();

    let mut f = f;
    for _ in 0..2 {
        f = f.reopen();
        assert_unsafe_creation_refused(&f, &id, "proj-1");
        assert_safe_workspace_creation(&f);
        assert_eq!(f.record(&id).state, "committed");
        assert_eq!(f.record(&id).outcome, committed.outcome);
        // The handler can adopt an existing project root as an unmanaged
        // workspace. No new managed workspace may appear for this project.
        let app = f.state.lock().unwrap();
        let rows = app.workspaces.list(Some("proj-1"));
        assert!(rows.iter().all(|row| !row.managed), "{rows:?}");
        assert!(app.workspaces.get(&reserved.id).is_none());
        assert!(!reserved.root.exists());
    }
}

#[test]
fn durable_retention_conflicting_recovered_clone_fence_stays_blocked() {
    let f = Fixture::new();
    let id = operation(118);
    let params = json!({
        "name":"Recovered environment",
        "sources":[{"remote":"https://127.0.0.1:1/source.git"}],
        "project":{"name":"First project"}
    });
    let record = admit(
        &f.state,
        "environment.create",
        params.clone(),
        WriteMetadata {
            operation_id: id.clone(),
            after: None,
        },
    )
    .unwrap();
    let mut f = f.reopen();
    let mut competing_claim = record.execution.clone();
    competing_claim["source_owner"] = json!("competing-owner");
    f.state
        .lock()
        .unwrap()
        .hold_creation_sources(&competing_claim)
        .unwrap();
    for attempt in 0..2 {
        let handler = AppState::try_handler(f.state.clone()).expect("the device stays available");
        let replay = recovery_request(&handler, "environment.create", params.clone(), Some(&id));
        assert_eq!(replay["ok"], false, "{replay}");
        assert!(
            replay["error"].as_str().unwrap().contains("recovery"),
            "{replay}"
        );
        let mut new_params = params.clone();
        new_params["parent"] = record.execution["source_root"].clone();
        let new = recovery_request(
            &handler,
            "environment.create",
            new_params,
            Some(&operation(119)),
        );
        assert_eq!(new["ok"], false, "{new}");
        assert!(new["error"].as_str().unwrap().contains("recovery"), "{new}");
        assert!(f.record(&id).outcome.is_none());
        drop(handler);
        if attempt == 0 {
            f = f.reopen();
        }
    }
}

pub(super) fn register_legacy(state: &Arc<AppMutex>, home: &std::path::Path) {
    let path = home.join("legacy");
    std::fs::create_dir(&path).unwrap();
    let mut app = state.lock().unwrap();
    let id = app.add_project(path, "main".into());
    assert_eq!(id, "proj-2");
    app.persist();
}

fn assert_reallocated_creation(f: &Fixture, id: &str) {
    let record = f.record(id);
    assert_eq!(record.state, "succeeded", "{record:?}");
    assert_eq!(record.execution["project_id"], "proj-3");
    let app = f.state.lock().unwrap();
    assert_eq!(app.projects.len(), 3);
    assert_eq!(
        app.projects.get("proj-3").unwrap().project_key,
        record.execution["project_key"]
    );
    assert_ne!(
        app.projects.get("proj-2").unwrap().project_key,
        record.execution["project_key"]
    );
    assert_eq!(app.workspaces.list(Some("proj-3")).len(), 1);
    assert!(app.workspaces.list(Some("proj-2")).is_empty());
}

#[test]
fn legacy_registration_after_project_checkpoint_reallocates() {
    let f = Fixture::new();
    let id = operation(111);
    f.admit(&id);
    let state = f.state.clone();
    let root = f._root.path().to_path_buf();
    let _observer = observe_boundary(move |boundary| {
        if boundary == Boundary::ProjectCheckpointed {
            register_legacy(&state, &root);
        }
    });
    f.run(&id);
    assert_reallocated_creation(&f, &id);
}

#[derive(Debug)]
pub(in crate::app::creation) struct SimulatedCrash;

pub(super) fn crash_in_project_step(f: &Fixture, id: &str) {
    let record = f.record(id);
    assert!(f.store.writer().claim_mutation(PRINCIPAL, id).unwrap());
    let crash = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        project_step(&f.state, &record).unwrap();
    }));
    assert!(crash.unwrap_err().is::<SimulatedCrash>());
}

#[test]
fn restart_after_project_id_checkpoint_reallocates() {
    let f = Fixture::new();
    let id = operation(112);
    f.admit(&id);
    let _observer = observe_boundary(|boundary| {
        if boundary == Boundary::ProjectCheckpointed {
            std::panic::panic_any(SimulatedCrash);
        }
    });
    crash_in_project_step(&f, &id);
    register_legacy(&f.state, f._root.path());
    let f = f.reopen();
    f.store.writer().recover_mutations().unwrap();
    f.run(&id);
    assert_reallocated_creation(&f, &id);
}

pub(super) fn crash_before_post_project_checkpoint() {
    let (f, id) = interrupted_reallocated_creation();
    let saved = f.record(&id);
    assert_eq!(saved.execution["project_id"], "proj-3");
    assert_eq!(
        saved.execution["steps"],
        json!([]),
        "post-project checkpoint was never written"
    );
    let f = f.reopen();
    f.store.writer().recover_mutations().unwrap();
    assert_eq!(f.record(&id).state, "unknown");
    f.run(&id);
    assert_reallocated_creation(&f, &id);
    f.run(&id);
    assert_reallocated_creation(&f, &id);
}

pub(super) fn interrupted_reallocated_creation() -> (Fixture, String) {
    let f = Fixture::new();
    let id = operation(3);
    let accepted = f.admit(&id);
    let state = f.state.clone();
    let root = f._root.path().to_path_buf();
    let _observer = observe_boundary(move |boundary| match boundary {
        Boundary::ProjectCheckpointed => register_legacy(&state, &root),
        Boundary::ProjectPersisted => std::panic::panic_any(SimulatedCrash),
        _ => {}
    });
    crash_in_project_step(&f, &id);
    let saved = f.record(&id);
    assert_eq!(
        saved.execution["steps"],
        json!([]),
        "post-project checkpoint was never written"
    );
    assert_eq!(
        saved.execution["project_key"],
        accepted.execution["project_key"]
    );
    (f, id)
}
