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
