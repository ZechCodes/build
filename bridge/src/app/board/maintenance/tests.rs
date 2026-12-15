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
    app.initialize_snapshot_projection();
    app.board.diff_mut().clear_run_stats();
    app
}

#[test]
fn maintenance_queues_only_matching_runs_without_canonicalizing_under_the_guard() {
    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let (capture, probes) = count_path_canonicalizations(|| app.capture_board_refresh());
    assert_eq!(probes, 0, "capture should copy identities alone");
    let observations = std::thread::spawn(move || capture.load()).join().unwrap();
    let replacement = root.path().join("replacement");
    std::fs::create_dir(&replacement).unwrap();
    app.runs.get_mut("moved").unwrap().worktree.path = replacement;
    let (_, probes) = count_path_canonicalizations(|| app.install_board_refresh(observations));
    assert_eq!(
        probes, 0,
        "periodic maintenance must consume observed paths"
    );
    assert!(!app.has_cached_run_stat("moved"));
    assert!(app.has_cached_run_stat("sibling"));
}

#[test]
fn a_delayed_vanished_run_verdict_cannot_archive_a_replacement_checkout() {
    use crate::app::runtime::recovery::VanishedRunSweep;
    use crate::app::OffLockJob;
    use crate::run::RunState;

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    app.runs.get_mut("moved").unwrap().worktree.path = root.path().join("original");
    let sweep = VanishedRunSweep {
        queries: vec![app.stage_publication_query("moved", &app.runs["moved"])],
        gate: None,
    };
    let decisions = sweep.decide();
    app.runs.get_mut("moved").unwrap().worktree.path = root.path().join("replacement");
    app.vanished_run_sweep_in_flight = true;
    VanishedRunSweep::apply(&mut app, (), decisions);
    assert!(!app.vanished_run_sweep_in_flight);
    assert_ne!(app.runs["moved"].run.state, RunState::Archived);
}
