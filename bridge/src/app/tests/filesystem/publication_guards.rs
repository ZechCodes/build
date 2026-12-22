use super::*;
use crate::changes::{ChangeBus, Kind, Scope, SubscriptionSpec};
use std::time::{Duration, Instant};

fn save_notes(app: &mut AppState, mut scope: Value) {
    scope["path"] = json!("notes.txt");
    scope["content_b64"] = json!(b64encode(b"after\n"));
    scope["expected_revision"] = json!(sha256_hex(b"before\n"));
    let reply = app.handle(req("fs.write", scope));
    assert_eq!(reply["ok"], true, "{reply}");
}

fn save_notices(
    app: &mut AppState,
    subscription_scope: Scope,
    kinds: &[Kind],
    save_scope: Value,
) -> Vec<Value> {
    // Inline RPC dispatch starts no watcher or flusher. A synchronous flush
    // captures only what the save itself queued, with no coalescing delay.
    app.changes = ChangeBus::new(Duration::ZERO);
    let (sender, mut received, key) = SessionSender::observable("file-save");
    for (index, kind) in kinds.iter().enumerate() {
        app.changes.subscribe(
            &sender,
            SubscriptionSpec {
                id: format!("save-{index}"),
                scope: subscription_scope.clone(),
                kinds: [*kind].into_iter().collect(),
                mode: Default::default(),
                priority: Default::default(),
            },
        );
    }
    assert!(!app.changes.has_pending());
    save_notes(app, save_scope);
    assert_eq!(
        app.changes.board_revision(),
        0,
        "expected checkout publication"
    );
    assert_eq!(
        app.changes.flush(),
        kinds.len(),
        "missing notifications from fs.write"
    );
    std::iter::from_fn(|| received.try_recv().ok())
        .map(|message| SessionSender::decrypt_push(&key, &message))
        .collect()
}

#[test]
fn project_file_save_queues_git_and_files_notices_without_a_watcher() {
    let (_dir, mut app, project, repo, _plain) = project_files_fixture();
    std::fs::write(repo.join("notes.txt"), "before\n").unwrap();
    app.initialize_snapshot_projection();
    let scope = crate::changes::ProjectSourceScope::new(
        project.clone(),
        "source-1".into(),
        repo.display().to_string(),
    );
    let notices = save_notices(
        &mut app,
        Scope::ProjectSource(scope),
        &[Kind::Git, Kind::Files],
        json!({"project_id": project, "source_id": "source-1"}),
    );
    assert_eq!(notices.len(), 2);
    for notice in &notices {
        let items = notice["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{notice}");
        assert_eq!(items[0]["project_source"]["project_id"], project);
        assert_eq!(items[0]["project_source"]["source_id"], "source-1");
    }
    assert!(notices
        .iter()
        .any(|notice| notice["items"][0].get("git").is_some()));
    assert!(notices
        .iter()
        .any(|notice| notice["items"][0]["files"]["paths"] == json!(["notes.txt"])));
}

#[test]
fn workspace_second_source_save_queues_the_aggregate_git_notice_without_a_watcher() {
    let (dir, repo) = init_repo();
    let second = crate::git_fixture::init_repo_named(dir.path(), "second");
    let mut app = qa_state(&repo, dir.path());
    let project = app.project_at(0).id.clone();
    let added = app.handle(req(
        "project.add_source",
        json!({"project_id": project, "path": second, "name": "second"}),
    ));
    assert_eq!(added["ok"], true, "{added}");
    let created = app.handle(req(
        "workspace.create",
        json!({"project_id": project, "name": "two sources", "isolation": "worktree"}),
    ));
    assert_eq!(created["ok"], true, "{created}");
    let workspace = created["result"]["workspace_id"].as_str().unwrap();
    let selected = app.workspaces.get(workspace).unwrap();
    let second_checkout = &selected
        .directories
        .iter()
        .find(|directory| directory.source_id == "source-2")
        .unwrap()
        .path;
    std::fs::write(second_checkout.join("notes.txt"), "before\n").unwrap();
    let ensured = app.handle(req(
        "workspace.ensure_conversation",
        json!({"workspace_id": workspace}),
    ));
    assert_eq!(ensured["ok"], true, "{ensured}");
    let owner = ensured["result"]["entity_id"].as_str().unwrap();
    let notices = save_notices(
        &mut app,
        Scope::Entity(owner.into()),
        &[Kind::Git],
        json!({"workspace_id": workspace, "source_id": "source-2"}),
    );
    assert_eq!(notices.len(), 1);
    let items = notices[0]["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{notices:?}");
    assert_eq!(items[0]["entity_id"], owner);
    assert!(items[0].get("git").is_some(), "{notices:?}");
    assert!(items[0].get("files").is_none(), "{notices:?}");
}

#[test]
fn legacy_run_file_save_clears_the_published_stat_before_reply() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let project = app.project_at(0).id.clone();
    let checkout = add_external_worktree(&repo, dir.path(), "file-stat", "file-stat");
    std::fs::write(checkout.join("notes.txt"), "before\n").unwrap();
    let worktree_id = crate::worktree::external_worktree_id(&checkout);
    app.scan_external_worktrees_now(&project).unwrap();
    let adopted = app.handle(req(
        "run.adopt",
        json!({"project_id": project, "worktree_id": worktree_id}),
    ));
    assert_eq!(adopted["ok"], true, "{adopted}");
    let run = run_id_of(&adopted);
    app.store_run_stat(run.clone(), json!({"files_changed": 42}), Instant::now());
    app.publish_snapshot_projection();
    let board = |app: &AppState| app.read_view.load().get_owned("board.list", "").unwrap();
    let before = board(&app);
    let row = before["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["run_id"] == run)
        .unwrap();
    assert_eq!(row["stat"]["files_changed"], 42);
    assert_eq!(
        app.snapshot_ownership_paths().get(&checkout),
        Some(&checkout)
    );

    save_notes(&mut app, json!({"run_id": run}));
    let after = board(&app);
    app.publish_all_snapshot_projection();
    assert_eq!(after, board(&app), "save left stale data on the board");
    let row = after["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["run_id"] == run)
        .unwrap();
    assert!(row["stat"].is_null(), "{row}");
}

#[test]
fn project_file_save_falls_back_after_legacy_workspace_publication_with_an_unmapped_path() {
    let (dir, repo) = init_repo();
    let state_root = dir.path().join("state");
    std::fs::create_dir(&state_root).unwrap();
    let mut app = qa_state(&repo, &state_root);
    let project = app.project_at(0).id.clone();
    let late = add_external_worktree(&repo, dir.path(), "late-checkout", "late-checkout");
    let workspace = crate::worktree::external_worktree_id(&late);
    // This RPC discovers a legacy checkout and publishes the workspace list.
    // Physical observations are produced separately.
    let locked = app.handle(req(
        "workspace.set_locked",
        json!({"workspace_id": workspace, "locked": true}),
    ));
    assert_eq!(locked["ok"], true, "{locked}");
    assert_eq!(
        app.read_view
            .load()
            .get_owned("workspace.get", &workspace)
            .unwrap()["locked"],
        true
    );
    assert!(app.workspaces.observation_changes().is_empty());
    assert!(!app.snapshot_ownership_paths().contains_key(&late));
    assert_eq!(app.snapshot_ownership_paths().get(&repo), Some(&repo));
    std::fs::write(repo.join("notes.txt"), "before\n").unwrap();

    // The guard is a precaution against stale path mappings. This test
    // verifies the fallback notice and does not demonstrate stale data.
    app.changes = ChangeBus::new(Duration::ZERO);
    save_notes(
        &mut app,
        json!({"project_id": project, "source_id": "source-1"}),
    );
    assert_eq!(app.changes.board_revision(), 1, "expected a board notice");
}
