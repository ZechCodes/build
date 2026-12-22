use super::*;
use crate::app::board::cache::{DiffCacheEntry, DiffCacheKey, DiffCacheRefresh, DiffRefreshJob};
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
                "app_lock_hold=app.off_lock_job.apply.{family}/250.0 cpu_ms="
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
            answers: Default::default(),
        };
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            settle_job::<DiffRefreshJob>(&state, job.kind(), job.claim(), Ok(None));
        });
        assert!(!state.lock().unwrap().diff_refresh_is_running(&key));
        assert_eq!(lines.len(), 1);
        assert!(
            lines[0].starts_with("app_lock_hold=app.off_lock_job.apply.diff_refresh/"),
            "{lines:?}"
        );
        let totals = if expected == "external_scan" {
            " scan_unchanged_total=0 scan_age_only_total=0 scan_material_total=0"
        } else {
            ""
        };
        assert!(
            lines[0].contains(&format!(
                " job_kind={expected} settlement=apply{totals} outcome=no_entry install_claim_ms="
            )),
            "{lines:?}"
        );
    }
    assert_eq!(JobKind::RestoreRun.label(), "restore_run");
    assert_eq!(
        JobKind::RemoveUnregisteredProject.label(),
        "remove_unregistered_project"
    );
}

fn scan_fixture() -> (tempfile::TempDir, AppMutex, String, ExternalWorktree) {
    use crate::git_fixture::{git_in, init_repo};

    let (root, repo) = init_repo();
    let path = root.path().join("linked");
    git_in(
        &repo,
        &["worktree", "add", path.to_str().unwrap(), "-b", "topic"],
    );
    let row = crate::worktree::describe_checkout(&path, "main", 0).unwrap();
    let mut app = AppState::new_unrooted(root.path().join("worktrees"), "main", true, "unused");
    let project = app.add_project(repo, "main".into());
    app.clear_external_scan_for_test(&project);
    (root, AppMutex::new(app), project, row)
}

fn settle_scan(
    state: &AppMutex,
    project: &str,
    rows: Option<Vec<ExternalWorktree>>,
    stale: bool,
    hold_ms: u64,
) {
    let key = DiffCacheKey::ExternalScan(project.into());
    let claim = {
        let _setup = crate::timing::TestLockClock::stepping(0);
        let mut app = state.lock().unwrap();
        let claim = app.claim_diff_refresh_for_test(key.clone());
        if stale {
            app.board.diff_mut().supersede(&key);
        }
        claim
    };
    let entry = match rows {
        Some(worktrees) => DiffCacheEntry::ExternalScan {
            project_id: project.into(),
            worktrees,
        },
        None => DiffCacheEntry::ExternalScanUnreadable {
            project_id: project.into(),
        },
    };
    let _settlement = crate::timing::TestLockClock::stepping(hold_ms);
    settle_job::<DiffRefreshJob>(state, JobKind::ExternalScan, claim, Ok(Some(entry)));
}

/// The scan fields of an external-scan apply line: after its labels, before
/// the install outcome and timing that every diff refresh appends.
fn scan_fields(line: &str) -> &str {
    let suffix = line
        .split_once(" job_kind=external_scan settlement=apply")
        .unwrap_or_else(|| panic!("{line}"))
        .1;
    let end = [" outcome=", " install_claim_ms="]
        .iter()
        .filter_map(|field| suffix.find(field))
        .min()
        .unwrap_or_else(|| panic!("{line}"));
    &suffix[..end]
}

#[test]
fn three_short_scans_and_one_long_scan_report_all_four_on_one_line() {
    let (_root, state, project, mut row) = scan_fixture();
    let lines = crate::timing::capture_raw_holds_for_test(|| {
        settle_scan(&state, &project, Some(vec![row.clone()]), false, 10);
        settle_scan(&state, &project, Some(vec![row.clone()]), false, 10);
        row.head_age_seconds += 1;
        settle_scan(&state, &project, Some(vec![row.clone()]), false, 10);
        row.head_age_seconds += 1;
        settle_scan(&state, &project, Some(vec![row]), false, 125);
    });
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(lines[0].starts_with("app_lock_hold=app.off_lock_job.apply.diff_refresh/"));
    assert_eq!(
        scan_fields(&lines[0]),
        " scan_result=age-only scan_unchanged_total=1 scan_age_only_total=2 scan_material_total=1",
        "{lines:?}"
    );
}

#[test]
fn external_scan_totals_cover_direct_and_claimed_scans_and_exclude_stale_results() {
    let (_root, state, project, row) = scan_fixture();
    {
        let mut app = state.lock().unwrap();
        app.board.diff_mut().register_project("other".into());
        app.store_diff_entry(DiffCacheEntry::ExternalScan {
            project_id: "other".into(),
            worktrees: vec![],
        });
        app.board.diff_mut().remove_project("other");
    }
    let check = |rows, stale, result: &str, [unchanged, age, material]: [u64; 3]| {
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            settle_scan(&state, &project, rows, stale, 125);
        });
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert_eq!(
            scan_fields(&lines[0]),
            format!("{result} scan_unchanged_total={unchanged} scan_age_only_total={age} scan_material_total={material}")
        );
    };
    check(
        Some(vec![row.clone()]),
        false,
        " scan_result=material",
        [0, 0, 2],
    );
    check(Some(vec![]), true, "", [0, 0, 2]);
    check(
        Some(vec![row.clone()]),
        false,
        " scan_result=unchanged",
        [1, 0, 2],
    );
    check(None, false, " scan_result=material", [1, 0, 3]);
    check(None, false, " scan_result=unchanged", [2, 0, 3]);
    check(Some(vec![row]), false, " scan_result=unchanged", [3, 0, 3]);
}
