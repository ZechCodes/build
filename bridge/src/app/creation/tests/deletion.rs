use super::settlement::workspace_attempt;
use super::*;

fn preview(f: &Fixture, project: &str) -> Value {
    f.state
        .lock()
        .unwrap()
        .dispatch("project.delete_preview", &json!({"project_id":project}))
        .unwrap()
}

fn confirmed(snapshot: &Value) -> Value {
    assert!(snapshot["confirmation"].is_string(), "{snapshot}");
    json!({"project_id":snapshot["project_id"],"tasks":"delete","confirm":true,
        "confirmation":snapshot["confirmation"]})
}

#[test]
fn deletion_cancels_stuck_creation_only_on_fresh_confirmation() {
    let f = Fixture::new();
    let id = operation(1101);
    let record = workspace_attempt(&f, &id, "proj-1");
    let workspace = record.execution["workspace"]["id"].as_str().unwrap();
    f.state
        .lock()
        .unwrap()
        .track_creation_workspace(&record.execution);
    let writer = f.store.writer();
    assert!(writer.claim_mutation(PRINCIPAL, &id).unwrap());
    let parked = writer
        .park_creation(PRINCIPAL, &id, "unknown", record.execution.clone())
        .unwrap();
    let stale = confirmed(&preview(&f, "proj-1"));
    let lease = f.state.lock().unwrap().claim_project_filesystem("proj-1");
    assert!(preview(&f, "proj-1")["confirmation"].is_null());
    assert!(f
        .state
        .lock()
        .unwrap()
        .dispatch("project.delete", &stale)
        .is_err());
    drop(lease);
    let latest = writer
        .park_creation(PRINCIPAL, &id, "unknown", parked.execution)
        .unwrap();
    {
        let mut app = f.state.lock().unwrap();
        assert!(app
            .dispatch(
                "project.delete",
                &json!({"project_id":"proj-1","tasks":"delete","confirm":true})
            )
            .is_err());
        assert!(app.dispatch("project.delete", &stale).is_err());
        assert!(app.workspace_reserved(workspace));
    }
    assert_eq!(f.record(&id), latest);
    let params = confirmed(&preview(&f, "proj-1"));
    f.state
        .lock()
        .unwrap()
        .dispatch("project.delete", &params)
        .unwrap();
    let cancelled = f.record(&id);
    assert_eq!(cancelled.state, "failed");
    assert_eq!(cancelled.outcome.unwrap()["effect"], "unapplied");
    assert!(writer.pending_creations().unwrap().is_empty());
    let app = f.state.lock().unwrap();
    assert!(!app.workspace_reserved(workspace));
    assert!(app.projects.get("proj-1").is_none());
}

#[test]
fn deletion_after_bridge_restart_prevents_stale_sweep_recreating_project() {
    let f = Fixture::new();
    let id = operation(1102);
    f.admit(&id);
    {
        let _observer = observe_boundary(|boundary| {
            if boundary == Boundary::ProjectPersisted {
                std::panic::panic_any(SimulatedCrash);
            }
        });
        admission_recovery::crash_in_project_step(&f, &id);
    }
    let f = f.reopen();
    f.store.writer().recover_mutations().unwrap();
    let interrupted = f.record(&id);
    assert_eq!(interrupted.state, "unknown");
    let queued = workspace_attempt(&f, &operation(1103), "proj-2");
    let sibling = workspace_attempt(&f, &operation(1104), "proj-1");
    let params = confirmed(&preview(&f, "proj-2"));
    f.state
        .lock()
        .unwrap()
        .dispatch("project.delete", &params)
        .unwrap();
    assert_eq!(f.record(&id).outcome.unwrap()["effect"], "partial");
    assert_eq!(f.record(&queued.operation_id).state, "failed");
    assert_eq!(f.record(&sibling.operation_id), sibling);
    // A sweep may already have read these rows before deletion claimed its fence.
    execute(&f.state, interrupted).unwrap();
    execute(&f.state, queued).unwrap();
    let f = f.reopen();
    assert_eq!(f.store.writer().pending_creations().unwrap(), vec![sibling]);
    let app = f.state.lock().unwrap();
    assert!(app.projects.get("proj-2").is_none());
    assert_eq!(app.projects.len(), 1);
    assert!(app
        .projects
        .get("proj-1")
        .unwrap()
        .home_path
        .join("source")
        .exists());
}

#[test]
fn deletion_never_adopts_foreign_creation_residue() {
    let f = Fixture::new();
    let id = operation(1105);
    let record = workspace_attempt(&f, &id, "proj-1");
    let root = std::path::Path::new(record.execution["workspace"]["root"].as_str().unwrap());
    std::fs::create_dir_all(root).unwrap();
    let foreign = root.join("foreign");
    std::fs::write(&foreign, b"kept").unwrap();
    let writer = f.store.writer();
    assert!(writer.claim_mutation(PRINCIPAL, &id).unwrap());
    let parked = writer
        .park_creation(PRINCIPAL, &id, "unknown", record.execution.clone())
        .unwrap();
    let snap = preview(&f, "proj-1");
    assert!(snap["confirmation"].is_null(), "{snap}");
    assert_eq!(f.record(&id), parked);
    assert_eq!(std::fs::read(foreign).unwrap(), b"kept");
}
