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

fn assert_settlement_blocks_deletion(f: &Fixture, workspace: &str, stale: &Value) {
    let _lease = f.state.lock().unwrap().claim_project_filesystem("proj-1");
    let busy = preview(f, "proj-1");
    assert!(busy["confirmation"].is_null());
    assert_eq!(busy["workspaces"][0]["provisioning"], true);
    assert_eq!(busy["workspaces"][0]["id"], workspace);
    assert!(busy["blockers"][0].as_str().unwrap().contains("settlement"));
    assert_eq!(busy["cancelled_creations"], 0);
    assert!(f
        .state
        .lock()
        .unwrap()
        .dispatch("project.delete", stale)
        .is_err());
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
    assert_settlement_blocks_deletion(&f, workspace, &stale);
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

#[test]
fn deletion_after_restart_covers_published_workspace_before_terminal_checkpoint() {
    let f = Fixture::new();
    let id = operation(1106);
    let record = workspace_attempt(&f, &id, "proj-1");
    let root = std::path::Path::new(record.execution["workspace"]["root"].as_str().unwrap());
    {
        let _observer = observe_boundary(|boundary| {
            if boundary == Boundary::WorkspaceProvisioned {
                std::panic::panic_any(SimulatedCrash);
            }
        });
        let crash = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f.run(&id)));
        assert!(crash.unwrap_err().is::<SimulatedCrash>());
    }
    let f = f.reopen();
    f.store.writer().recover_mutations().unwrap();
    let pending = f.record(&id);
    assert_eq!(pending.state, "unknown");
    f.state
        .lock()
        .unwrap()
        .track_creation_workspace(&pending.execution);
    assert!(root.exists());
    let snapshot = preview(&f, "proj-1");
    assert_eq!(
        snapshot["workspaces"][0]["id"],
        record.execution["workspace"]["id"]
    );
    assert_eq!(snapshot["cancelled_creations"], 1);
    f.state
        .lock()
        .unwrap()
        .dispatch("project.delete", &confirmed(&snapshot))
        .unwrap();
    assert_eq!(f.record(&id).outcome.unwrap()["effect"], "partial");
    assert!(!root.exists());
    assert!(f._root.path().join("home/source").is_file());
}
