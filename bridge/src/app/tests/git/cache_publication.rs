use super::*;
use crate::app::board::cache::DiffRefreshJob;
use crate::app::board_index::RefreshClaim;

fn published_run_stat(state: &mut AppState, run: &str) -> Value {
    let reply = state.handle(req("board.list", json!({})));
    assert_eq!(reply["ok"], true, "{reply}");
    reply["result"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["run_id"] == run)
        .unwrap()["stat"]
        .clone()
}

#[test]
fn changed_run_stat_is_published_after_install_before_snapshot_reads() {
    assert_changed_run_stat_is_published(false);
}

#[test]
fn completed_run_stat_refresh_is_published_before_snapshot_reads() {
    assert_changed_run_stat_is_published(true);
}

struct SummaryFixture {
    _home: tempfile::TempDir,
    app: AppState,
    workspace: String,
    repositories: Vec<std::path::PathBuf>,
    claim: RefreshClaim,
}

impl SummaryFixture {
    fn new() -> Self {
        let (home, repository) = init_repo();
        let mut app = qa_state(&repository, home.path());
        let project = app.project_at(0).id.clone();
        let created = app.handle(req(
            "workspace.create",
            json!({"project_id": project, "name": "summary publication", "isolation": "worktree"}),
        ));
        assert_eq!(created["ok"], true, "{created}");
        let workspace = created["result"]["workspace_id"]
            .as_str()
            .unwrap()
            .to_string();
        let repositories = app
            .workspaces
            .get(&workspace)
            .unwrap()
            .directories
            .iter()
            .filter(|directory| directory.is_git)
            .map(|directory| directory.path.clone())
            .collect::<Vec<_>>();
        app.sync_workspace_summaries(&[(workspace.clone(), repositories.clone())]);
        let claim = app.claim_diff_refresh_for_test(DiffCacheKey::WorkspaceSummary(
            workspace.clone(),
            repositories.clone(),
        ));
        Self {
            _home: home,
            app,
            workspace,
            repositories,
            claim,
        }
    }

    fn entry(&self, summary: &Value) -> Option<DiffCacheEntry> {
        Some(DiffCacheEntry::WorkspaceSummary {
            workspace_id: self.workspace.clone(),
            repositories: self.repositories.clone(),
            summary: summary.clone(),
        })
    }
}

#[test]
fn workspace_summary_refresh_publishes_without_rebuilding_watch_roots() {
    let SummaryFixture {
        _home,
        mut app,
        workspace,
        repositories,
        claim,
    } = SummaryFixture::new();
    let summary = json!({"pushes": 2, "dirty": true});
    let revision = app.changes.board_revision();

    let (_, work) = crate::workspace::warm_work_counts::measure(|| {
        app.publish_diff_refresh(
            claim,
            Some(DiffCacheEntry::WorkspaceSummary {
                workspace_id: workspace.clone(),
                repositories,
                summary: summary.clone(),
            }),
        );
    });

    let board = app.read_view.load().get_owned("board.list", "").unwrap();
    let row = board["workspace_summaries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["workspace_id"] == workspace)
        .expect("the finished refresh is published with its workspace ID");
    assert_eq!(row["work_summary"], summary);
    assert!(app.changes.board_revision() > revision);
    assert!(
        work.invocations.is_empty(),
        "cache settlement recomputed watcher roots: {work:?}"
    );
}

#[test]
fn workspace_summary_assembly_releases_the_guard_and_rechecks_membership() {
    use crate::app::board::cache::BOARD_REFRESH_ASSEMBLY_GATE;
    use crate::app::runtime::deferred::OffLockJob;
    use crate::app::{AppMutex, OffLockGate};
    use std::sync::Arc;

    for scenario in ["current", "removed", "suspension-preview"] {
        let fixture = SummaryFixture::new();
        let result = json!({"pushes": 3, "dirty": true});
        let entry = fixture.entry(&result);
        let revision = fixture.app.changes.board_revision();
        let view = fixture.app.read_view.clone();
        let state = Arc::new(AppMutex::new(fixture.app));
        let (gate, handle) = OffLockGate::new();
        let worker_state = Arc::clone(&state);
        let worker = std::thread::spawn(move || {
            BOARD_REFRESH_ASSEMBLY_GATE.with(|active| active.replace(Some(gate)));
            DiffRefreshJob::apply_on_worker(
                &worker_state,
                "workspace_summary",
                fixture.claim,
                entry,
            );
        });
        handle.wait_for_arrival();
        let entered = state
            .try_lock()
            .map(|mut app| {
                assert_eq!(app.changes.board_revision(), revision);
                match scenario {
                    "removed" => app.sync_workspace_summaries(&[]),
                    "suspension-preview" => app.reserve_suspension_for_test(&fixture.workspace),
                    _ => {}
                }
            })
            .is_ok();
        handle.release();
        worker.join().unwrap();
        assert!(entered, "summary assembly held the app mutex");
        let board = view.load().get_owned("board.list", "").unwrap();
        let row = board["workspace_summaries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["workspace_id"] == fixture.workspace)
            .unwrap();
        let expected = if scenario == "removed" {
            Value::Null
        } else {
            result
        };
        assert_eq!(row["work_summary"], expected);
        assert_eq!(
            state.lock().unwrap().changes.board_revision(),
            revision + u64::from(scenario != "removed")
        );
    }
}

const SUMMARY_PHASES: [&str; 4] = [
    "cache_install",
    "lifecycle_settlement",
    "metadata_publication",
    "board_notification",
];

/// After the summary phases and the outcome: the cache install's two
/// sub-phases, then the off-lock free and guarded apply running totals.
const INSTALL_AND_DROP_FIELDS: [&str; 14] = [
    "install_claim_ms",
    "install_claim_cpu_ms",
    "install_store_ms",
    "install_store_cpu_ms",
    "drop_ms",
    "drop_cpu_ms",
    "drop_applies_total",
    "drop_ms_total",
    "drop_ms_max",
    "apply_guard",
    "apply_outcome",
    "apply_count_total",
    "apply_hold_ms_total",
    "apply_insert_full_snapshots_total",
];

/// Every clock read during the apply advances the test clock by `step_ms`, so
/// a nonzero step holds the lock past the logging threshold and zero never does.
fn settle_summary_on_worker(fixture: SummaryFixture, step_ms: u64) -> Vec<String> {
    use crate::app::runtime::deferred::OffLockJob;
    let entry = fixture.entry(&json!({"pushes": 3, "dirty": true}));
    let state = crate::app::AppMutex::new(fixture.app);
    crate::timing::capture_raw_holds_for_test(|| {
        let _apply = crate::timing::TestLockClock::stepping(step_ms);
        DiffRefreshJob::apply_on_worker(&state, "workspace_summary", fixture.claim, entry);
    })
}

#[test]
fn a_long_workspace_summary_apply_logs_wall_and_thread_cpu_for_each_phase() {
    let lines = settle_summary_on_worker(SummaryFixture::new(), 125);
    let line = lines
        .iter()
        .find(|line| line.contains("apply_guard=install"))
        .unwrap();
    assert!(
        lines
            .iter()
            .any(|line| line.contains("apply_guard=publish apply_outcome=published")),
        "{lines:?}"
    );
    assert!(
        line.starts_with("app_lock_hold=app.off_lock_job.apply.diff_refresh/"),
        "{line}"
    );
    let fields = line
        .split_once(" job_kind=workspace_summary settlement=apply ")
        .unwrap_or_else(|| panic!("{line}"))
        .1
        .split(' ')
        .map(|field| field.split_once('=').unwrap())
        .collect::<Vec<_>>();
    let names = fields.iter().map(|(name, _)| *name).collect::<Vec<_>>();
    let mut expected = SUMMARY_PHASES
        .iter()
        .flat_map(|phase| {
            [
                format!("summary_{phase}_ms"),
                format!("summary_{phase}_cpu_ms"),
            ]
        })
        .collect::<Vec<_>>();
    expected.push("outcome".to_string());
    expected.extend(INSTALL_AND_DROP_FIELDS.map(String::from));
    assert_eq!(names, expected, "{line}");
    assert_eq!(fields[SUMMARY_PHASES.len() * 2], ("outcome", "inserted"));
    assert!(fields.contains(&("apply_guard", "install")), "{line}");
    assert!(fields.contains(&("apply_outcome", "inserted")), "{line}");
    for (name, value) in fields
        .into_iter()
        .filter(|(name, _)| !matches!(*name, "outcome" | "apply_guard" | "apply_outcome"))
    {
        let parsed = value
            .parse::<f64>()
            .unwrap_or_else(|_| panic!("{name}={value} is not a sample: {line}"));
        assert!(parsed >= 0.0, "{line}");
    }
}

#[test]
fn a_short_workspace_summary_apply_counts_its_hold_without_a_long_hold_line() {
    let fixture = SummaryFixture::new();
    // Other tests apply concurrently, so the shared total only bounds below.
    let before = crate::app::board::disposals_for_test();
    let (applies, hold) = crate::app::board::workspace_summary_inserts_for_test();
    assert_eq!(settle_summary_on_worker(fixture, 1), Vec::<String>::new());
    assert!(
        crate::app::board::disposals_for_test() > before,
        "a short apply still counts its off-lock free"
    );
    let (new_applies, new_hold) = crate::app::board::workspace_summary_inserts_for_test();
    assert!(new_applies > applies);
    assert!(new_hold > hold);
}

fn assert_changed_run_stat_is_published(claimed_refresh: bool) {
    let (home, repository) = init_repo();
    let mut state = qa_state(&repository, home.path());
    let run = adopted_run(&mut state, &repository, home.path(), "stat-publication");
    let DiffCacheEntry::RunStat { mut stat, .. } =
        state.run_stat_refresh(&run).unwrap().compute(None).unwrap()
    else {
        panic!("run refresh produces a run stat")
    };
    stat["files_changed"] = json!(1);
    state.store_run_stat(run.clone(), stat.clone(), std::time::Instant::now());
    state.publish_snapshot_projection();
    assert_eq!(
        published_run_stat(&mut state, &run),
        stat,
        "the initial snapshot is the control"
    );

    stat["files_changed"] = json!(2);
    if claimed_refresh {
        let claim = state.claim_diff_refresh_for_test(DiffCacheKey::RunStat(run.clone()));
        state.publish_diff_refresh(
            claim,
            Some(DiffCacheEntry::RunStat {
                run_id: run.clone(),
                stat: stat.clone(),
            }),
        );
    } else {
        state.store_run_stat(run.clone(), stat.clone(), std::time::Instant::now());
    }
    assert_eq!(
        state.board.diff().run_stat(&run).unwrap().value,
        &stat,
        "the producer installed its new observation"
    );
    assert_eq!(
        published_run_stat(&mut state, &run),
        stat,
        "a completed producer update must publish before a snapshot can refetch it"
    );
}
