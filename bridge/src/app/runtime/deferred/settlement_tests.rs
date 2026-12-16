use super::*;
use crate::app::board::cache::{DiffCacheRefresh, DiffRefreshJob};
use crate::app::runtime::recovery::{VanishedRunSweep, VanishedStageCheck};

#[tokio::test]
async fn app_lock_job_settlement_distinguishes_apply_and_abandon() {
    let root = tempfile::tempdir().unwrap();
    let state = AppMutex::new(AppState::new_unrooted(root.path(), "main", true, "unused"));
    let sweep = VanishedRunSweep {
        queries: vec![],
        gate: None,
    };
    let check = VanishedStageCheck(vec![]);
    let pending = tokio::spawn(std::future::pending::<()>());
    pending.abort();
    let cancelled = pending.await.unwrap_err();
    let lines = crate::timing::capture_raw_holds_for_test(|| {
        settle_job::<VanishedRunSweep>(&state, sweep.kind(), (), Ok(vec![]));
        settle_job::<VanishedStageCheck>(&state, check.kind(), (), Err(cancelled));
    });
    assert_eq!(lines.len(), 2, "{lines:?}");
    for (line, family, outcome) in [
        (&lines[0], "vanished_run_sweep", "apply"),
        (&lines[1], "vanished_stage_check", "abandon"),
    ] {
        assert!(
            line.starts_with(&format!(
                "app_lock_hold=app.off_lock_job.apply.{family}/125.0 cpu_ms="
            )),
            "{line}"
        );
        assert!(
            line.ends_with(&format!("job_kind={family} settlement={outcome}")),
            "{line}"
        );
    }
}

#[test]
fn app_lock_job_labels_are_fixed_and_distinguish_refresh_inputs() {
    let root = tempfile::tempdir().unwrap();
    let state = AppMutex::new(AppState::new_unrooted(root.path(), "main", true, "unused"));
    let run = DiffCacheRefresh::RunStat {
        run_id: "private".into(),
        worktree: "path".into(),
        base_branch: "main".into(),
    };
    let workspace = DiffCacheRefresh::WorkspaceSummary {
        workspace_id: "private".into(),
        repositories: vec![],
    };
    let scan = DiffCacheRefresh::ExternalScan {
        project_id: "private".into(),
        worktrees: crate::worktree::WorktreeManager::new(".", "."),
        base_branch: "main".into(),
        excluded: Default::default(),
    };
    for (refresh, expected) in [
        (run, "run_stat"),
        (workspace, "workspace_summary"),
        (scan, "external_scan"),
    ] {
        let key = refresh.key();
        let mut job = DiffRefreshJob {
            claim: Some(
                state
                    .lock()
                    .unwrap()
                    .claim_diff_refresh_for_test(key.clone()),
            ),
            refresh,
            observer: None,
        };
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            settle_job::<DiffRefreshJob>(&state, job.kind(), job.claim(), Ok(None));
        });
        assert!(!state.lock().unwrap().diff_refresh_is_running(&key));
        assert_eq!(lines.len(), 1);
        assert!(
            lines[0].starts_with("app_lock_hold=app.off_lock_job.apply.diff_refresh/125.0 cpu_ms=")
        );
        assert!(
            lines[0].ends_with(&format!(" job_kind={expected} settlement=apply")),
            "{lines:?}"
        );
    }
    assert_eq!(JobKind::RestoreRun.label(), "restore_run");
    assert_eq!(
        JobKind::RemoveUnregisteredProject.label(),
        "remove_unregistered_project"
    );
}

#[test]
fn external_scan_hold_reports_only_accepted_results_in_the_final_field() {
    use crate::app::board::cache::{DiffCacheEntry, DiffCacheKey};
    use crate::git_fixture::{git_in, init_repo};

    let (root, repo) = init_repo();
    let path = root.path().join("linked");
    git_in(
        &repo,
        &["worktree", "add", path.to_str().unwrap(), "-b", "topic"],
    );
    let mut row = crate::worktree::describe_checkout(&path, "main", 0).unwrap();
    let mut app = AppState::new_unrooted(root.path().join("worktrees"), "main", true, "unused");
    let project = app.add_project(repo, "main".into());
    app.clear_external_scan_for_test(&project);
    let state = AppMutex::new(app);
    let check = |rows: Option<Vec<ExternalWorktree>>, stale: bool, expected: &str| {
        let key = DiffCacheKey::ExternalScan(project.clone());
        let claim = {
            let mut app = state.lock().unwrap();
            let claim = app.claim_diff_refresh_for_test(key.clone());
            if stale {
                app.board.diff_mut().supersede(&key);
            }
            claim
        };
        let entry = match rows {
            Some(worktrees) => DiffCacheEntry::ExternalScan {
                project_id: project.clone(),
                worktrees,
            },
            None => DiffCacheEntry::ExternalScanUnreadable {
                project_id: project.clone(),
            },
        };
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            settle_job::<DiffRefreshJob>(&state, JobKind::ExternalScan, claim, Ok(Some(entry)));
        });
        assert_eq!(lines.len(), 1, "{lines:?}");
        let suffix = lines[0]
            .split_once(" job_kind=external_scan settlement=apply")
            .unwrap()
            .1;
        assert_eq!(suffix, expected);
    };
    check(Some(vec![row.clone()]), false, " scan_result=material");
    check(Some(vec![row.clone()]), false, " scan_result=unchanged");
    row.head_age_seconds += 1;
    check(Some(vec![row.clone()]), false, " scan_result=age-only");
    check(Some(vec![]), true, "");
    check(Some(vec![row.clone()]), false, " scan_result=unchanged");
    check(None, false, " scan_result=material");
    check(None, false, " scan_result=unchanged");
    check(Some(vec![row]), false, " scan_result=material");
}
