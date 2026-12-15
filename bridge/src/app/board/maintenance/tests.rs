use crate::app::workspaces::count_path_canonicalizations;
use crate::app::AppState;
use std::path::Path;

fn fixture(root: &Path) -> AppState {
    let context =
        crate::harness::HarnessContext::resolved(root.join("mcp.sock"), root.to_owned()).unwrap();
    let mut app = AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context);
    let repo = crate::git_fixture::init_repo_named(root, "repo");
    let project = app.add_project(repo.clone(), "main".into());
    app.workspaces.adopt_root(
        &project,
        "sibling".into(),
        "sibling".into(),
        repo.clone(),
        "source-1".into(),
        true,
    );
    for id in ["moved", "sibling"] {
        let run = crate::orchestrator::ActiveRun::workspace_conversation(
            crate::run::RunId::new(id),
            id.into(),
            repo.clone(),
            Default::default(),
        );
        app.projects.bind_entity(id.into(), project.clone());
        app.runs.insert(id.into(), run);
    }
    app.warm_snapshot_observations_for_test();
    app
}

#[test]
fn maintenance_queues_only_matching_runs_without_canonicalizing_under_the_guard() {
    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let replacement = root.path().join("replacement");
    std::fs::create_dir(&replacement).unwrap();
    app.runs.get_mut("moved").unwrap().worktree.path = replacement;
    let (_, probes) = count_path_canonicalizations(|| app.refresh_board_observations());
    assert_eq!(probes, 0, "periodic maintenance must consume observed paths");
    assert!(!app.has_cached_run_stat("moved"));
    assert!(app.has_cached_run_stat("sibling"));
}
