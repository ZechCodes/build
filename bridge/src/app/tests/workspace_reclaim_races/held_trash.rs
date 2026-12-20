//! Held trash (#112): build output a prune moved aside and never released,
//! because the bridge stopped before the last look or the put-back was
//! refused. Emptying skips it, so each sweep reports how much is held, and
//! nothing deletes it.

use super::*;

/// A copy a crash left between the move and the last look, as
/// `move_to_trash` names it, holding `bytes` of data.
fn plant_held(root: &Path, name: &str, bytes: usize) -> PathBuf {
    let held = root.join(".build/reclaim").join(name);
    std::fs::create_dir_all(held.join("pkg")).unwrap();
    std::fs::write(held.join("pkg/index.js"), vec![7u8; bytes]).unwrap();
    held
}

fn held_trash(state: &Arc<AppMutex>, ws: &str) -> Value {
    lifecycle(state, ws)["held_trash"].clone()
}

/// A copy left by a crash is counted with its bytes, and stays where it is
/// through sweeps that prune and empty the trash around it.
#[test]
fn a_copy_a_crash_left_held_is_reported_and_kept() {
    let (_tmp, state, _project, ws, _task, _checkout, output) = ready_to_prune();
    let (root, _) = root_and_checkout(&state, &ws);
    let held = plant_held(&root, "held-1-0-node_modules", 64 * 1024);
    let released = root.join(".build/reclaim/1-1-dist");
    std::fs::create_dir_all(&released).unwrap();
    std::fs::write(released.join("gone.js"), "released\n").unwrap();

    AppState::sweep_workspaces(&state, &pruning(), now_ms());
    AppState::sweep_workspaces(&state, &pruning(), now_ms());

    assert!(!output.exists(), "this sweep's own output was pruned");
    assert!(!released.exists(), "released trash is emptied");
    assert_eq!(
        std::fs::read(held.join("pkg/index.js")).unwrap(),
        vec![7u8; 64 * 1024],
        "held trash is never deleted"
    );
    let reported = held_trash(&state, &ws);
    assert_eq!(reported["entries"], 1, "{reported:?}");
    let bytes = reported["bytes"].as_u64().unwrap();
    assert!(bytes >= 64 * 1024, "{reported:?}");
    assert!(
        bytes < 1024 * 1024,
        "only the held copy is counted: {reported:?}"
    );
}

/// Held trash is reported whether or not pruning is on: a copy held before
/// pruning was switched off is still on disk.
#[test]
fn held_trash_is_reported_with_pruning_off() {
    let (_tmp, state, _project, ws, _task, _checkout, output) = ready_to_prune();
    let (root, _) = root_and_checkout(&state, &ws);
    plant_held(&root, "held-1-0-target", 8 * 1024);
    plant_held(&root, "held-2-0-target", 8 * 1024);

    AppState::sweep_workspaces(&state, &impatient(), now_ms());

    assert!(output.join("pkg/index.js").exists(), "pruning is off");
    let reported = held_trash(&state, &ws);
    assert_eq!(reported["entries"], 2, "{reported:?}");
    assert!(
        reported["bytes"].as_u64().unwrap() >= 16 * 1024,
        "{reported:?}"
    );
}

/// The copy a refused put-back stages for manual recovery is reported by
/// the sweep that staged it, and by every sweep after while it stays.
#[test]
fn a_refused_put_back_is_reported_as_held() {
    let (_tmp, state, _project, ws, _task, checkout, output) = ready_to_prune();

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Moved, || {
            std::fs::write(checkout.join("README.md"), "changed as it moved\n").unwrap();
            std::fs::create_dir_all(output.join("pkg")).unwrap();
            std::fs::write(output.join("pkg/rebuilt.js"), "rebuilt\n").unwrap();
        }),
    );
    let staged = held_trash(&state, &ws);
    assert_eq!(staged["entries"], 1, "{staged:?}");
    assert!(staged["bytes"].as_u64().unwrap() >= 32 * 1024, "{staged:?}");

    AppState::sweep_workspaces(&state, &pruning(), now_ms());
    assert_eq!(held_trash(&state, &ws), staged);
}

/// A clean prune leaves nothing held, and the record says nothing about it.
#[test]
fn a_released_prune_reports_no_held_trash() {
    let (_tmp, state, _project, ws, _task, _checkout, output) = ready_to_prune();

    AppState::sweep_workspaces(&state, &pruning(), now_ms());

    assert!(!output.exists());
    assert!(
        lifecycle(&state, &ws).get("held_trash").is_none(),
        "{:?}",
        lifecycle(&state, &ws)
    );
}

/// Recovering the copy by hand clears the report at the next sweep.
#[test]
fn a_held_copy_removed_by_hand_drops_out_of_the_report() {
    let (_tmp, state, _project, ws, _task, _checkout, _output) = ready_to_prune();
    let (root, _) = root_and_checkout(&state, &ws);
    let held = plant_held(&root, "held-1-0-target", 4 * 1024);
    AppState::sweep_workspaces(&state, &impatient(), now_ms());
    assert_eq!(held_trash(&state, &ws)["entries"], 1);

    std::fs::remove_dir_all(&held).unwrap();
    AppState::sweep_workspaces(&state, &impatient(), now_ms());

    assert!(held_trash(&state, &ws).is_null());
}
