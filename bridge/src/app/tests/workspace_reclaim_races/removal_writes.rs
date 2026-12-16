use super::super::workflow::lifecycle_offlock::frame_on_a_thread;
use super::*;
use std::time::Duration;

#[test]
fn reclaim_removal_excludes_checkout_writes_until_failed_settlement() {
    let (tmp, state, project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (root, checkout) = root_and_checkout(&state, &ws);
    let before = std::fs::read(checkout.join("README.md")).unwrap();
    let sibling = routed(
        &state,
        "workspace.create",
        json!({"project_id": project, "name": "sibling", "isolation": "worktree"}),
    );
    assert_eq!(sibling["ok"], true, "{sibling:?}");
    let sibling = sibling["result"]["workspace_id"].as_str().unwrap();
    let (_, sibling_checkout) = root_and_checkout(&state, sibling);
    let params = json!({"workspace_id": ws});
    let (answer, measuring) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    assert!(answer.is_ok(), "{answer:?}");
    let final_probe = next_reclaim_work(&state, &params, measuring.unwrap());
    let removing = next_reclaim_work(&state, &params, final_probe);

    let write = write_readme(&state, &ws);
    let stage = routed(
        &state,
        "git.stage",
        json!({"workspace_id": ws, "source_id": "source-1", "paths": ["README.md"]}),
    );
    assert_eq!(write["error_code"], "busy", "{write:?}");
    assert_eq!(stage["error_code"], "busy", "{stage:?}");
    assert_eq!(std::fs::read(checkout.join("README.md")).unwrap(), before);
    assert!(
        crate::git_process::run_git(&checkout, &["diff", "--cached", "--name-only"])
            .unwrap()
            .trim()
            .is_empty()
    );

    let sibling_write = write_readme(&state, sibling);
    assert_eq!(sibling_write["ok"], true, "{sibling_write:?}");
    assert_eq!(
        std::fs::read(sibling_checkout.join("README.md")).unwrap(),
        b"new content\n"
    );

    // Make removal fail on the managed-root boundary, then restore the same
    // directory before the failed job settles under the app guard.
    let displaced = tmp.path().join("displaced");
    std::fs::rename(&root, &displaced).unwrap();
    std::os::unix::fs::symlink(&displaced, &root).unwrap();
    let failed = removing.run();
    std::fs::remove_file(&root).unwrap();
    std::fs::rename(&displaced, &root).unwrap();
    let still_busy = write_readme(&state, &ws);
    assert_eq!(still_busy["error_code"], "busy", "{still_busy:?}");

    let next = state
        .lock()
        .unwrap()
        .apply_deferred_stage("workspace.reclaim", &params, failed);
    let DeferredNext::Answered(answer) = next else {
        panic!("the failed removal must settle without another job");
    };
    assert!(answer.is_err(), "removal followed a redirected root");
    assert_eq!(std::fs::read(checkout.join("README.md")).unwrap(), before);
    let after = write_readme(&state, &ws);
    assert_eq!(after["ok"], true, "{after:?}");
    assert_eq!(
        std::fs::read(checkout.join("README.md")).unwrap(),
        b"new content\n"
    );
}

fn routed(state: &Arc<AppMutex>, method: &'static str, params: Value) -> Value {
    frame_on_a_thread(state, "reclaim-writer", method, params)
        .recv_timeout(Duration::from_secs(30))
        .unwrap()
}

fn write_readme(state: &Arc<AppMutex>, workspace_id: &str) -> Value {
    let params =
        json!({"workspace_id": workspace_id, "source_id": "source-1", "path": "README.md"});
    let read = routed(state, "fs.read", params.clone());
    assert_eq!(read["ok"], true, "{read:?}");
    let mut write = params;
    write["expected_revision"] = read["result"]["revision"].clone();
    write["content_b64"] = json!("bmV3IGNvbnRlbnQK");
    routed(state, "fs.write", write)
}
