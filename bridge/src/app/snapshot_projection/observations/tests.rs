use super::*;
use crate::app::AppMutex;

fn fixture(root: &Path) -> (AppState, PathBuf) {
    let context =
        crate::harness::HarnessContext::resolved(root.join("mcp.sock"), root.to_owned()).unwrap();
    let mut app = AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context);
    let repo = crate::git_fixture::init_repo_named(root, "branches");
    for owner in ["moved", "recorded", "sibling"] {
        let run = crate::orchestrator::ActiveRun::workspace_conversation(
            crate::run::RunId::new(owner),
            owner.into(),
            repo.clone(),
            Default::default(),
        );
        app.runs.insert(owner.into(), run);
    }
    app.warm_snapshot_observations_for_test();
    (app, repo)
}

fn branch(app: &AppState, id: &str) -> String {
    app.observed_run_branch(id, &app.runs[id].worktree)
}

#[test]
fn physical_probe_reads_off_lock_and_installs_only_current_inputs() {
    let root = tempfile::tempdir().unwrap();
    let (mut app, repo) = fixture(root.path());
    let (capture, probes) = crate::app::workspaces::count_path_canonicalizations(|| {
        app.capture_snapshot_observations()
    });
    assert_eq!(probes, 0, "capture must not probe the filesystem");
    crate::git_fixture::git_in(&repo, &["checkout", "-b", "after-capture"]);
    let shared = AppMutex::new(app);
    let mut app = shared.lock().unwrap();
    let observations = std::thread::spawn(move || capture.load()).join().unwrap();
    assert_eq!(branch(&app, "sibling"), "main");
    app.runs.get_mut("moved").unwrap().worktree.path = root.path().join("other");
    app.record_snapshot_run_branch("recorded", "main".into());
    let canonical = root.path().join("terminal-observation");
    app.record_snapshot_root_observation(&repo, &canonical);

    let (_, probes) = crate::app::workspaces::count_path_canonicalizations(|| {
        app.install_snapshot_observations(observations);
    });
    assert_eq!(probes, 0, "install must not probe the filesystem");
    assert_eq!(app.cached_snapshot_root(&repo), canonical);
    assert_eq!(
        branch(&app, "recorded"),
        "main",
        "even equal writes fence older results"
    );
    assert_eq!(branch(&app, "moved"), "main");
    assert_eq!(branch(&app, "sibling"), "after-capture");
}

#[test]
fn delayed_physical_probe_cannot_replace_a_newer_pass() {
    let root = tempfile::tempdir().unwrap();
    let (mut app, repo) = fixture(root.path());
    let first = app.capture_snapshot_observations().load();
    crate::git_fixture::git_in(&repo, &["checkout", "-b", "second-pass"]);
    let second = app.capture_snapshot_observations().load();
    app.install_snapshot_observations(second);
    app.install_snapshot_observations(first);
    assert_eq!(branch(&app, "sibling"), "second-pass");
}
