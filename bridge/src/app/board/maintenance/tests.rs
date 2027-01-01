use crate::app::workspaces::count_path_canonicalizations;
use crate::app::AppState;
use crate::carrier::SessionSender;
use crate::changes::{Kind, Mode, Scope, SubscriptionSpec};
use crate::git_fixture::{git_in, init_repo_named};
use crate::transport::Frame;
use serde_json::json;
use std::path::Path;
use std::time::{Duration, Instant};

fn external_checkout(root: &Path) -> (AppState, String, std::path::PathBuf) {
    let context =
        crate::harness::HarnessContext::resolved(root.join("mcp.sock"), root.to_owned()).unwrap();
    let repo = init_repo_named(root, "repo");
    let checkout = root.join("external");
    git_in(
        &repo,
        &[
            "worktree",
            "add",
            "-b",
            "external",
            checkout.to_str().unwrap(),
        ],
    );
    let mut app = AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context);
    let project = app.add_project(repo, "main".into());
    app.initialize_snapshot_projection();
    app.force_stale_diff_caches = true;
    (app, project, checkout)
}

fn checkout_dirty_files(app: &AppState, project: &str) -> usize {
    app.board.diff().external_scan(project).worktrees[0].dirty_files
}

#[test]
fn settled_checkout_scan_waits_for_live_board_demand() {
    let root = tempfile::tempdir().unwrap();
    let (mut app, project, checkout) = external_checkout(root.path());
    let (session, _pushes, _key) = SessionSender::observable("board");
    let mut subscription = SubscriptionSpec {
        id: "board".into(),
        scope: Scope::Board,
        kinds: [Kind::State].into_iter().collect(),
        mode: Mode::Off,
        priority: Default::default(),
    };
    app.changes.subscribe(&session, subscription.clone());
    std::fs::write(checkout.join("outside-build.txt"), "new file\n").unwrap();
    app.install_board_refresh(app.capture_board_refresh().load());
    assert_eq!(checkout_dirty_files(&app, &project), 0);

    subscription.mode = Mode::Realtime;
    app.changes.subscribe(&session, subscription);
    app.install_board_refresh(app.capture_board_refresh().load());
    assert_eq!(checkout_dirty_files(&app, &project), 1);
    assert!(app.changes.has_pending());

    app.changes.unsubscribe_scoped(&session);
    std::fs::remove_file(checkout.join("outside-build.txt")).unwrap();
    app.install_board_refresh(app.capture_board_refresh().load());
    assert_eq!(checkout_dirty_files(&app, &project), 1);
}

#[test]
fn a_snapshot_board_poll_keeps_periodic_checkout_refresh_active() {
    let root = tempfile::tempdir().unwrap();
    let (mut app, project, checkout) = external_checkout(root.path());
    std::fs::write(checkout.join("outside-build.txt"), "new file\n").unwrap();
    poll_snapshot(&app, "board.list");
    assert_eq!(checkout_dirty_files(&app, &project), 0);

    app.install_board_refresh(app.capture_board_refresh().load());
    assert_eq!(checkout_dirty_files(&app, &project), 1);
}

fn poll_snapshot(app: &AppState, method: &str) {
    let answer = app.snapshot_service().call(Frame {
        session_id: "poller".into(),
        message_id: "poll".into(),
        frame_type: "data".into(),
        sender: "client".into(),
        created_at: "t".into(),
        payload: json!({"id": "poll", "method": method, "params": {}}),
    });
    assert_eq!(answer["ok"], true, "{answer}");
}

#[test]
fn workspace_list_poll_refreshes_a_settled_summary() {
    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    app.force_stale_diff_caches = true;
    let (id, repositories) = app
        .workspace_summary_memberships()
        .into_iter()
        .find(|(id, _)| id == "sibling")
        .expect("the fixture adopts the sibling workspace");
    let dirty = |app: &AppState| {
        app.workspace_summary_of(&id, &repositories).unwrap().1["dirty"]
            .as_bool()
            .unwrap()
    };
    std::fs::write(repositories[0].join("outside-build.txt"), "new file\n").unwrap();
    app.install_board_refresh(app.capture_board_refresh().load());
    assert!(!dirty(&app));

    poll_snapshot(&app, "workspace.list");
    app.install_board_refresh(app.capture_board_refresh().load());
    assert!(dirty(&app));
}

#[test]
fn a_workspace_summary_that_settled_after_its_tick_is_due_on_the_next_tick() {
    use crate::app::board::cache::{DiffCacheEntry, DiffCacheKey, WORKSPACE_SUMMARY_TTL};
    use crate::app::runtime::deferred::ClaimedJobs;

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let (id, repositories) = app
        .workspace_summary_memberships()
        .into_iter()
        .find(|(id, _)| id == "sibling")
        .expect("the fixture adopts the sibling workspace");
    let previous = app
        .workspace_summary_of(&id, &repositories)
        .unwrap()
        .1
        .clone();
    let before_claim = Instant::now();
    let claim = app.claim_diff_refresh_for_test(DiffCacheKey::WorkspaceSummary(
        id.clone(),
        repositories.clone(),
    ));
    let tick = Instant::now();
    let settled_at = tick + Duration::from_secs(1);
    let _ = app.board.diff_mut().publish_refresh(
        claim,
        Some(DiffCacheEntry::WorkspaceSummary {
            workspace_id: id.clone(),
            repositories: repositories.clone(),
            summary: previous,
        }),
        settled_at,
    );
    let summary_time = |app: &AppState| app.workspace_summary_of(&id, &repositories).unwrap().0;
    assert_eq!(summary_time(&app), settled_at);

    let mut jobs = ClaimedJobs::default();
    let next_tick = tick + WORKSPACE_SUMMARY_TTL;
    app.queue_workspace_summaries(
        true,
        &mut jobs,
        before_claim + WORKSPACE_SUMMARY_TTL - Duration::from_millis(1),
    );
    jobs.dispatch();
    assert_eq!(
        summary_time(&app),
        settled_at,
        "the claim is still fresh before the next tick"
    );

    let mut jobs = ClaimedJobs::default();
    app.queue_workspace_summaries(true, &mut jobs, next_tick);
    jobs.dispatch();
    assert_ne!(
        summary_time(&app),
        settled_at,
        "the summary must refresh on the next tick"
    );
}

#[test]
fn a_project_can_hold_only_one_device_scan_slot() {
    let mut slots = super::BoardGitSlots::default();
    let stalled = slots.for_project("one".into());
    let _held: Vec<_> = stalled
        .iter()
        .map(|slot| slot.try_acquire().unwrap())
        .collect();
    let same_project = slots.for_project("one".into());
    assert!(same_project[0].try_acquire().is_err());
    let another_project = slots.for_project("two".into());
    let _other: Vec<_> = another_project
        .iter()
        .map(|slot| slot.try_acquire().unwrap())
        .collect();
    assert!(another_project[1].try_acquire().is_err());
}

#[test]
fn attached_external_watch_recounts_a_second_edit_and_a_new_file() {
    let root = tempfile::tempdir().unwrap();
    let (mut app, project, checkout) = external_checkout(root.path());
    let (session, _pushes, _key) = SessionSender::observable("board");
    app.changes.subscribe(
        &session,
        SubscriptionSpec {
            id: "board".into(),
            scope: Scope::Board,
            kinds: [Kind::State].into_iter().collect(),
            mode: Mode::Realtime,
            priority: Default::default(),
        },
    );
    let tracked = checkout.join("README.md");
    std::fs::write(&tracked, "# project\nfirst edit\n").unwrap();
    app.install_board_refresh(app.capture_board_refresh().load());
    app.watchers.watch_counted(&app.changes);
    app.install_board_refresh(app.capture_board_refresh().load());
    let checkout = checkout.canonicalize().unwrap();
    assert!(app.watchers.counts().stands_for_test(&checkout));
    let after_first_edit = app.board.diff().external_scan(&project).worktrees[0].uncommitted;
    assert_eq!(after_first_edit.insertions, 1);

    std::fs::write(&tracked, "# project\nfirst edit\nsecond edit\n").unwrap();
    wait_for_checkout_invalidation(&app, &checkout);
    app.install_board_refresh(app.capture_board_refresh().load());
    let after_second_edit = app.board.diff().external_scan(&project).worktrees[0].uncommitted;
    assert_eq!(
        after_second_edit.files_changed,
        after_first_edit.files_changed
    );
    assert_eq!(after_second_edit.insertions, 2);

    std::fs::write(checkout.join("untracked.txt"), "new file\n").unwrap();
    wait_for_checkout_invalidation(&app, &checkout);
    app.install_board_refresh(app.capture_board_refresh().load());
    assert_eq!(checkout_dirty_files(&app, &project), 2);
}

fn wait_for_checkout_invalidation(app: &AppState, checkout: &Path) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while app.watchers.counts().stands_for_test(checkout) {
        assert!(Instant::now() < deadline, "watch did not see the edit");
        std::thread::sleep(Duration::from_millis(10));
    }
}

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
        queries: vec![app.vanished_query("moved", &app.runs["moved"])],
        gate: None,
    };
    let decisions = sweep.decide();
    app.runs.get_mut("moved").unwrap().worktree.path = root.path().join("replacement");
    app.vanished_run_sweep_in_flight = true;
    VanishedRunSweep::apply(&mut app, (), decisions);
    assert!(!app.vanished_run_sweep_in_flight);
    assert_ne!(app.runs["moved"].run.state, RunState::Archived);
}

#[test]
fn vanished_sweep_neither_publishes_nor_fetches_a_checkout_restored_before_decide() {
    use crate::app::runtime::recovery::VanishedRunSweep;
    use crate::app::OffLockJob;
    use crate::git_fixture::git_in;
    use crate::run::{StageProgress, StageProgressState};

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let repo = root.path().join("repo");
    let checkout = root.path().join("checkout");
    let saved = root.path().join("saved");
    git_in(&repo, &["switch", "-c", "stage"]);
    git_in(&repo, &["clone", ".", checkout.to_str().unwrap()]);
    crate::isolation::write_rift_marker(&checkout, &repo).unwrap();
    git_in(&repo, &["commit", "--allow-empty", "-m", "completed stage"]);
    git_in(&repo, &["switch", "main"]);
    git_in(
        &repo,
        &["remote", "add", "origin", checkout.to_str().unwrap()],
    );
    let project = git2::Repository::open(&repo).unwrap();
    let tip = || project.refname_to_id("refs/heads/stage").unwrap();
    let completion = tip();

    std::fs::rename(&checkout, &saved).unwrap();
    let run = app.runs.get_mut("moved").unwrap();
    run.worktree.path = checkout.clone();
    run.worktree.recorded_branch = "stage".into();
    run.worktree.base_branch = "main".into();
    let mut stage = StageProgress::dispatched("stage-1");
    stage.state = StageProgressState::Completed;
    stage.completion_sha = Some(completion.to_string());
    run.stages.push(stage);
    let sweep = VanishedRunSweep {
        queries: vec![app.vanished_query("moved", &app.runs["moved"])],
        gate: None,
    };
    std::fs::rename(saved, checkout).unwrap();
    let decisions = sweep.decide();

    assert_eq!(tip(), completion, "published the restored older tip");
    assert!(!repo.join(".git/FETCH_HEAD").exists(), "ran git fetch");
    assert!(decisions.is_empty(), "the checkout is no longer missing");
}

fn completed_missing_run(root: &Path) -> AppState {
    use crate::git_fixture::git_in;
    use crate::run::{StageProgress, StageProgressState};

    let mut app = fixture(root);
    let repo = root.join("repo");
    let remote = root.join("remote");
    git_in(&repo, &["branch", "moved"]);
    git_in(&repo, &["clone", ".", remote.to_str().unwrap()]);
    git_in(&remote, &["switch", "moved"]);
    git_in(&remote, &["commit", "--allow-empty", "-m", "pushed"]);
    git_in(
        &repo,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    git_in(&repo, &["config", "branch.moved.remote", "origin"]);
    git_in(&repo, &["config", "branch.moved.merge", "refs/heads/moved"]);
    let remote = git2::Repository::open(remote).unwrap();
    let mut stage = StageProgress::dispatched("stage-1");
    stage.completion_sha = Some(remote.refname_to_id("HEAD").unwrap().to_string());
    stage.state = StageProgressState::Completed;
    let run = app.runs.get_mut("moved").unwrap();
    run.worktree.path = root.join("missing");
    run.worktree.base_branch = "main".into();
    run.stages.push(stage);
    app
}

#[test]
fn vanished_sweep_checks_run_identity_before_fetching_stage_evidence() {
    use crate::app::runtime::recovery::VanishedRunSweep;
    use crate::app::OffLockJob;
    use crate::run::{RunState, StagePublication};

    let root = tempfile::tempdir().unwrap();
    let mut app = completed_missing_run(root.path());
    let sweep = VanishedRunSweep {
        queries: vec![app.vanished_query("moved", &app.runs["moved"])],
        gate: None,
    };
    app.runs.get_mut("moved").unwrap().worktree.path = root.path().join("also-missing");
    app.vanished_run_sweep_in_flight = true;
    VanishedRunSweep::apply(&mut app, (), sweep.decide());
    assert!(!app.vanished_run_sweep_in_flight);
    assert_ne!(app.runs["moved"].run.state, RunState::Archived);
    assert!(!root.path().join("repo/.git/FETCH_HEAD").exists());

    // A fresh sweep must still recognize a push absent from local tracking refs.
    app.schedule_vanished_runs(vec![app.vanished_query("moved", &app.runs["moved"])]);
    assert!(!app.vanished_run_sweep_in_flight);
    assert_eq!(app.runs["moved"].run.state, RunState::Archived);
    assert_eq!(
        app.runs["moved"].stages[0].publication,
        StagePublication::Pushed
    );
}

#[tokio::test(flavor = "current_thread")]
async fn review17_rebound_after_git_dispatch() {
    check_queued_rebind(|app, root| {
        app.runs.get_mut("moved").unwrap().worktree.path = root.join("also-missing");
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn queued_stage_check_rejects_a_new_project_at_the_same_path() {
    check_queued_rebind(replace_project_binding).await;
}

fn replace_project_binding(app: &mut AppState, root: &Path) {
    let id = app.projects.project_id_of("moved").unwrap().to_owned();
    let before = app.projects.get(&id).unwrap().registration_generation;
    app.projects.remove(&id);
    let entry = serde_json::json!({"id": id, "path": root.join("repo")});
    assert_eq!(app.restore_configured_project(&entry).as_ref(), Some(&id));
    assert_ne!(
        before,
        app.projects.get(&id).unwrap().registration_generation
    );
    app.projects.bind_entity("moved".into(), id);
}

#[test]
fn a_classified_stage_cannot_archive_a_replacement_project_registration() {
    use crate::app::runtime::recovery::VanishedStageCheck;
    use crate::app::OffLockJob;
    use crate::run::StagePublication;

    let root = tempfile::tempdir().unwrap();
    let mut app = completed_missing_run(root.path());
    let query = app.vanished_query("moved", &app.runs["moved"]);
    app.vanished_run_sweep_in_flight = true;
    let decided = VanishedStageCheck(vec![query]).decide();
    assert_eq!(decided[0].1.of("stage-1"), StagePublication::Pushed);
    replace_project_binding(&mut app, root.path());
    let replacement = &app.runs["moved"];
    let before = (replacement.run.state, replacement.stages.clone());
    VanishedStageCheck::apply(&mut app, (), decided);
    assert!(!app.vanished_run_sweep_in_flight);
    let after = &app.runs["moved"];
    assert_eq!((after.run.state, &after.stages), (before.0, &before.1));
}

async fn check_queued_rebind(rebind: impl FnOnce(&mut AppState, &Path)) {
    use crate::app::runtime::recovery::VanishedRunSweep;
    use crate::app::OffLockJob;
    use crate::run::RunState;
    let root = tempfile::tempdir().unwrap();
    let shared = completed_missing_run(root.path()).shared();
    let fetch = root.path().join("repo/.git/FETCH_HEAD");
    {
        let mut app = shared.lock().unwrap();
        let sweep = VanishedRunSweep {
            queries: vec![app.vanished_query("moved", &app.runs["moved"])],
            gate: None,
        };
        let decisions = sweep.decide();
        app.vanished_run_sweep_in_flight = true;
        VanishedRunSweep::apply(&mut app, (), decisions);
        assert!(app.vanished_run_sweep_in_flight);
        assert!(!fetch.exists());
        // Current-thread runtime has not polled the second job yet.
        rebind(&mut app, root.path());
    }
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while shared.lock().unwrap().vanished_run_sweep_in_flight {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let fetched = fetch.exists();
    let state = shared.lock().unwrap().runs["moved"].run.state;
    println!(
        "after rebound: FETCH_HEAD = {:?}",
        std::fs::read_to_string(&fetch)
    );
    assert!(!fetched, "a superseded run triggered git fetch");
    assert_ne!(state, RunState::Archived);
}

// Each repository has its own FETCH_HEAD so the first fetch can succeed
// without hiding an unwanted fetch for the second project.
#[cfg(unix)]
mod delayed_batch {
    use super::{completed_missing_run, AppState, Path};
    use crate::git_fixture::{git_in, init_repo_named};
    use crate::run::{RunState, StagePublication};
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;
    use tokio::time::{sleep, timeout};

    fn add_later_run(app: &mut AppState, root: &Path) -> String {
        let repo = init_repo_named(root, "second");
        let remote = root.join("other-remote");
        git_in(&repo, &["branch", "later"]);
        git_in(&repo, &["clone", ".", remote.to_str().unwrap()]);
        git_in(&remote, &["switch", "later"]);
        git_in(
            &remote,
            &["commit", "--allow-empty", "-m", "second completion"],
        );
        git_in(
            &repo,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        git_in(&repo, &["config", "branch.later.remote", "origin"]);
        git_in(&repo, &["config", "branch.later.merge", "refs/heads/later"]);

        let id = app.add_project(repo, "main".into());
        let mut later = crate::orchestrator::ActiveRun::workspace_conversation(
            crate::run::RunId::new("later"),
            "later".into(),
            root.join("absent"),
            Default::default(),
        );
        later.worktree.recorded_branch = "later".into();
        later.worktree.base_branch = "main".into();
        later.stages = app.runs["moved"].stages.clone();
        let remote = git2::Repository::open(remote).unwrap();
        later.stages[0].completion_sha = Some(remote.refname_to_id("HEAD").unwrap().to_string());
        app.projects.bind_entity("later".into(), id.clone());
        app.runs.insert("later".into(), later);
        id
    }

    fn pause_first_fetch(root: &Path) {
        let gate = root.join("hold-upload");
        std::fs::write(
            &gate,
            r#"#!/bin/sh
base=$(dirname "$0")
touch "$base/entered" || exit 1
i=0
while [ ! -f "$base/resume" ]; do
  i=$((i+1))
  [ "$i" -le 1000 ] || exit 2
  sleep 0.01
done
exec git upload-pack "$@"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&gate, std::fs::Permissions::from_mode(0o700)).unwrap();
        git_in(
            &root.join("repo"),
            &["config", "remote.origin.uploadpack", gate.to_str().unwrap()],
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn rechecks_the_second_registration_after_the_first_fetch() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut app = completed_missing_run(root);
        let id = add_later_run(&mut app, root);
        let generation = app.projects.get(&id).unwrap().registration_generation;
        let first_sha = app.runs["moved"].stages[0].completion_sha.clone().unwrap();
        let second = root.join("second");
        let second_fetch = second.join(".git/FETCH_HEAD");
        let later = &app.runs["later"];
        let saved = (later.run.state, later.stages.clone());
        assert_eq!(saved.0, RunState::Review);
        assert_eq!(saved.1[0].publication, StagePublication::Local);
        assert!(!second_fetch.exists());
        pause_first_fetch(root);
        let shared = app.shared();
        {
            let mut app = shared.lock().unwrap();
            let batch = ["moved", "later"]
                .into_iter()
                .map(|key| app.vanished_query(key, &app.runs[key]))
                .collect();
            app.schedule_vanished_runs(batch);
        }
        timeout(Duration::from_secs(8), async {
            while !root.join("entered").exists() {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("first fetch did not reach upload-pack");

        {
            let mut app = shared.lock().unwrap();
            assert!(app.vanished_run_sweep_in_flight);
            assert!(!second_fetch.exists());
            app.projects.remove(&id);
            let registration = serde_json::json!({"id":id,"path":second});
            assert_eq!(
                app.restore_configured_project(&registration),
                Some(id.clone())
            );
            app.projects.bind_entity("later".into(), id.clone());
            let replacement = app.projects.get(&id).unwrap();
            assert_eq!(replacement.repo_path, second);
            assert_ne!(replacement.registration_generation, generation);
            let current = &app.runs["later"];
            assert_eq!((current.run.state, &current.stages), (saved.0, &saved.1));
            assert!(!second_fetch.exists());
        }
        std::fs::write(root.join("resume"), "").unwrap();
        timeout(Duration::from_secs(10), async {
            while shared.lock().unwrap().vanished_run_sweep_in_flight {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the two-run sweep did not settle");

        let fetched = std::fs::read_to_string(root.join("repo/.git/FETCH_HEAD")).unwrap();
        assert_eq!(fetched.split_whitespace().next(), Some(first_sha.as_str()));
        let app = shared.lock().unwrap();
        assert_eq!(
            app.runs["moved"].stages[0].publication,
            StagePublication::Pushed
        );
        assert_eq!(app.runs["moved"].run.state, RunState::Archived);
        let current = &app.runs["later"];
        assert_eq!(
            (second_fetch.exists(), current.run.state, &current.stages),
            (false, saved.0, &saved.1)
        );
    }
}
