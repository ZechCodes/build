use super::*;
use crate::workspace::{Workspace, WorkspaceRegistry};

#[test]
fn reclaim_final_settle_rejects_topology_aba_after_move() {
    assert_final_settle_rejects(|registry, workspace| {
        let mut moved = workspace.clone();
        moved.root = workspace.root.with_extension("moved");
        std::fs::rename(&workspace.root, &moved.root).unwrap();
        registry.install_shared_workspace(Arc::new(moved.clone()));
        std::fs::rename(&moved.root, &workspace.root).unwrap();
        registry.install_shared_workspace(Arc::new(workspace.clone()));
    });
}

#[test]
fn reclaim_final_settle_rejects_topology_aba_after_row_recreation() {
    assert_final_settle_rejects(|registry, workspace| {
        // Keep the disk inode so the directory-boundary check would pass.
        // The settled row must still reject a measurement of its predecessor.
        registry.forget_memory(&workspace.id);
        registry.install_shared_workspace(Arc::new(workspace.clone()));
    });
}

fn assert_final_settle_rejects(replace: impl FnOnce(&mut WorkspaceRegistry, &Workspace)) {
    let (_tmp, state, _project, id, task) = linked_workspace();
    finish(&state, &task);
    let params = json!({ "workspace_id": id });
    let (ack, measuring) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    assert!(ack.is_ok(), "{ack:?}");
    let measured = next_reclaim_work(&state, &params, measuring.unwrap()).run();

    let mut app = state.lock().unwrap();
    let workspace = app.workspaces.get(&id).unwrap().clone();
    assert!(app.workspace_reserved(&id));
    replace(&mut app.workspaces, &workspace);
    assert_eq!(app.workspaces.get(&id), Some(&workspace));

    let DeferredNext::Answered(answer) =
        app.apply_deferred_stage("workspace.reclaim", &params, measured)
    else {
        panic!("the stale measurement authorized a removal");
    };
    assert_eq!(
        answer.unwrap_err(),
        "Build cannot reclaim quiet yet: Build could not finish measuring it."
    );
    assert!(!app.workspace_reserved(&id));
    assert!(workspace.root.exists());
}
