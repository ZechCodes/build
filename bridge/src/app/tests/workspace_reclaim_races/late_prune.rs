//! Changes that land after the prune's last Git look must still stop it.

use super::lifecycle::install_alias;
use super::*;

/// A worktree edit after the build output was validated, before it moves.
#[test]
fn an_edit_after_validation_keeps_the_build_output() {
    let (_tmp, state, _project, ws, _task, checkout, output) = ready_to_prune();
    let edited = std::cell::Cell::new(false);

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Validated, || {
            std::fs::write(checkout.join("README.md"), "changed after validation\n").unwrap();
            edited.set(true);
        }),
    );

    assert!(edited.get(), "prune reached its final check");
    assert!(output.join("pkg/index.js").exists());
    let verdict = lifecycle(&state, &ws);
    assert_eq!(holds(&verdict), ["dirty"], "{verdict:?}");
    assert_eq!(verdict["pruned_bytes"], 0);
}

/// An edit that lands as the output moves is only seen by the look after
/// the move, which puts the output back.
#[test]
fn an_edit_seen_after_the_move_puts_the_build_output_back() {
    let (_tmp, state, _project, ws, _task, checkout, output) = ready_to_prune();
    let edited = std::cell::Cell::new(false);

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Moved, || {
            assert!(!output.exists(), "moved aside before the last look");
            std::fs::write(checkout.join("README.md"), "changed as it moved\n").unwrap();
            edited.set(true);
        }),
    );

    assert!(edited.get(), "prune moved the output");
    assert_eq!(
        std::fs::read(output.join("pkg/index.js")).unwrap(),
        vec![1u8; 32 * 1024]
    );
    let verdict = lifecycle(&state, &ws);
    assert_eq!(holds(&verdict), ["dirty"], "{verdict:?}");
    assert_eq!(verdict["pruned_bytes"], 0);
    assert!(!state.lock().unwrap().workspace_reserved(&ws));
}

/// A build that recreates the output path while it is moved aside wins: the
/// moved copy is never put over it, and stays held in the trash for manual
/// recovery through later sweeps.
#[test]
fn output_recreated_while_moved_aside_keeps_the_moved_copy_for_recovery() {
    let (_tmp, state, _project, ws, _task, checkout, output) = ready_to_prune();
    let (root, _) = root_and_checkout(&state, &ws);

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
    AppState::sweep_workspaces(&state, &pruning(), now_ms());

    assert!(
        output.join("pkg/rebuilt.js").exists(),
        "the new build stays"
    );
    assert!(!output.join("pkg/index.js").exists(), "nothing put over it");
    let held: Vec<PathBuf> = std::fs::read_dir(root.join(".build/reclaim"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(held.len(), 1, "{held:?}");
    let name = held[0].file_name().unwrap().to_string_lossy();
    assert!(name.starts_with("held-"), "{name}");
    assert_eq!(
        std::fs::read(held[0].join("pkg/index.js")).unwrap(),
        vec![1u8; 32 * 1024]
    );
    assert_eq!(lifecycle(&state, &ws)["pruned_bytes"], 0);
}

/// A new ignored file outside build output is activity, as it is to the
/// first measurement, even though Git does not report it.
#[test]
fn an_ignored_file_written_after_validation_keeps_the_build_output() {
    let (_tmp, state, _project, ws, _task, checkout, output) = ready_to_prune();
    ignore_logs(&checkout);

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Validated, || {
            std::fs::write(checkout.join("debug.log"), "still running\n").unwrap();
        }),
    );

    assert!(checkout.join("debug.log").exists());
    assert!(output.join("pkg/index.js").exists());
    let verdict = lifecycle(&state, &ws);
    assert_eq!(verdict["idle"], false, "{verdict:?}");
    assert_eq!(verdict["pruned_bytes"], 0);
}

/// Output written into build output is not activity, before the window or
/// in it: the build that makes it makes it again.
#[test]
fn output_written_into_build_output_after_validation_is_still_pruned() {
    let (_tmp, state, _project, ws, _task, _checkout, output) = ready_to_prune();

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Validated, || {
            std::fs::write(output.join("pkg/late.js"), "rebuilt\n").unwrap();
        }),
    );

    assert!(!output.exists());
    let verdict = lifecycle(&state, &ws);
    assert!(verdict["pruned_bytes"].as_u64().unwrap() > 0, "{verdict:?}");
}

fn ignore_logs(checkout: &Path) {
    let exclude = git2::Repository::open(checkout)
        .unwrap()
        .commondir()
        .join("info/exclude");
    let mut rules = std::fs::read_to_string(&exclude).unwrap();
    rules.push_str("*.log\n");
    std::fs::write(&exclude, rules).unwrap();
}

/// An open task linked, after validation, to a workspace whose root lies
/// outside the target but which shares the target's checkout.
#[test]
fn a_late_link_through_a_distinct_root_sharing_the_checkout_keeps_the_build_output() {
    let (tmp, state, _project, ws, _task, checkout, output) = ready_to_prune();
    let (alias, alias_task) = file_distinct_root_alias_task(tmp.path(), &state, &ws, &checkout);
    let linked = std::cell::Cell::new(false);

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Validated, || {
            let mut app = state.lock().unwrap();
            let reply = link_task(
                &mut app,
                json!({ "task_id": alias_task, "workspace_id": alias }),
            );
            assert_eq!(reply["ok"], true, "{reply:?}");
            linked.set(true);
        }),
    );

    assert!(linked.get(), "prune reached its final check");
    assert!(output.join("pkg/index.js").exists());
    let verdict = lifecycle(&state, &ws);
    assert_eq!(holds(&verdict), ["task_open"], "{verdict:?}");
    assert_eq!(verdict["pruned_bytes"], 0);
}

/// Widening the match to roots outside the target leaves the contained case
/// as it was: an alias whose root is inside the target still holds it.
#[test]
fn a_late_link_through_an_alias_root_inside_the_target_keeps_the_build_output() {
    let (tmp, state, _project, ws, _task, checkout, output) = ready_to_prune();
    let (target_root, _) = root_and_checkout(&state, &ws);
    let (alias, alias_task) = file_alias_task(
        tmp.path(),
        &state,
        &ws,
        &checkout,
        target_root.join("nested-alias-root"),
    );
    let linked = std::cell::Cell::new(false);

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Validated, || {
            let mut app = state.lock().unwrap();
            let reply = link_task(
                &mut app,
                json!({ "task_id": alias_task, "workspace_id": alias }),
            );
            assert_eq!(reply["ok"], true, "{reply:?}");
            linked.set(true);
        }),
    );

    assert!(linked.get(), "prune reached its final check");
    assert!(output.join("pkg/index.js").exists());
    let verdict = lifecycle(&state, &ws);
    assert_eq!(holds(&verdict), ["task_open"], "{verdict:?}");
    assert_eq!(verdict["pruned_bytes"], 0);
}

/// A link that lands after the move, before the last look decides, is read
/// by that look: the output goes back and the verdict says why.
#[test]
fn a_late_link_after_the_move_puts_the_build_output_back() {
    let (tmp, state, _project, ws, _task, checkout, output) = ready_to_prune();
    let (alias, alias_task) = file_distinct_root_alias_task(tmp.path(), &state, &ws, &checkout);
    let linked = std::cell::Cell::new(false);

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Moved, || {
            assert!(!output.exists(), "moved aside before the last look");
            let mut app = state.lock().unwrap();
            let reply = link_task(
                &mut app,
                json!({ "task_id": alias_task, "workspace_id": alias }),
            );
            assert_eq!(reply["ok"], true, "{reply:?}");
            linked.set(true);
        }),
    );

    assert!(linked.get(), "prune moved the output");
    assert_put_back(&state, &ws, &output);
    assert_eq!(holds(&lifecycle(&state, &ws)), ["task_open"]);
}

/// A task reopened after the move holds the output the same way.
#[test]
fn reopening_the_task_after_the_move_puts_the_build_output_back() {
    let (_tmp, state, _project, ws, task, _checkout, output) = ready_to_prune();

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Moved, || {
            assert!(!output.exists(), "moved aside before the last look");
            let moved = call(
                &state,
                "tasks.update",
                json!({ "task_id": task, "status": "in_progress" }),
            );
            assert_eq!(moved["ok"], true, "{moved:?}");
        }),
    );

    assert_put_back(&state, &ws, &output);
    assert_eq!(holds(&lifecycle(&state, &ws)), ["task_open"]);
}

/// A message after the move is no file the last look walks: it is read from
/// the conversation, and its turn waits for the put-back.
#[test]
fn a_message_after_the_move_puts_the_build_output_back() {
    let (_tmp, state, _project, ws, _task, _checkout, output) = ready_to_prune();
    let agent = agent_in(&state, &ws);

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Moved, || {
            assert!(!output.exists(), "moved aside before the last look");
            let sent = call(
                &state,
                "thread.post",
                json!({ "entity_id": agent.0, "agent_id": agent.1, "body": "one more thing" }),
            );
            assert_eq!(sent["ok"], true, "{sent:?}");
            assert!(deliverable(&state).is_empty(), "the turn waits");
        }),
    );

    assert_put_back(&state, &ws, &output);
    assert_eq!(lifecycle(&state, &ws)["idle"], false);
    assert_eq!(deliverable(&state), vec![agent.1]);
}

fn assert_put_back(state: &Arc<AppMutex>, workspace_id: &str, output: &Path) {
    let verdict = lifecycle(state, workspace_id);
    assert_eq!(
        std::fs::read(output.join("pkg/index.js")).unwrap(),
        vec![1u8; 32 * 1024],
        "{verdict:?}"
    );
    assert_eq!(verdict["pruned_bytes"], 0, "{verdict:?}");
    assert!(!state.lock().unwrap().workspace_reserved(workspace_id));
}

fn file_distinct_root_alias_task(
    tmp: &Path,
    state: &Arc<AppMutex>,
    workspace_id: &str,
    checkout: &Path,
) -> (String, String) {
    let alias_root = tmp.join("distinct-workspace-root");
    let filed = file_alias_task(tmp, state, workspace_id, checkout, alias_root.clone());
    let target_root = root_and_checkout(state, workspace_id).0;
    assert!(!alias_root.starts_with(&target_root));
    filed
}

/// A workspace in another project sharing the target's checkout, rooted at
/// `alias_root`, with an open task of its own.
fn file_alias_task(
    tmp: &Path,
    state: &Arc<AppMutex>,
    workspace_id: &str,
    checkout: &Path,
    alias_root: PathBuf,
) -> (String, String) {
    let repo = crate::git_fixture::init_repo_named(tmp, "alias-project");
    let mut app = state.lock().unwrap();
    let project = super::super::project_agent::added_project(&mut app, &repo);
    let mut alias = install_alias(&mut app, workspace_id, "workspace-alias", &project);
    alias.root = alias_root;
    std::fs::create_dir(&alias.root).unwrap();
    app.record_snapshot_root_observation(&alias.root, &alias.root);
    assert_eq!(alias.directories[0].path, checkout);
    app.workspaces
        .install_shared_workspace(Arc::new(alias.clone()));
    app.publish_read_metadata();
    let task = super::super::tracker::filed(&mut app, &project, "Keep the shared checkout");
    (alias.id, task["id"].as_str().unwrap().to_owned())
}
