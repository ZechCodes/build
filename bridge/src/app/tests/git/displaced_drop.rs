//! A diff-refresh apply frees what it displaced only after the app guard is
//! released, and says how it settled on its long-hold line.
use super::*;
use crate::app::board::cache::DiffRefreshJob;
use crate::app::board_index::observe_displaced_drops_for_test;
use crate::app::runtime::deferred::OffLockJob;
use crate::app::AppMutex;
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

/// One freed value: what it was and whether this thread still held the lock.
type Drops = Rc<RefCell<Vec<(String, bool)>>>;

/// Apply `entry` for `claim` on the worker path, recording every displaced
/// value freed meanwhile and the long-hold lines it logged.
fn apply_watching_drops(
    app: AppState,
    kind: &'static str,
    claim: RefreshClaim,
    entry: Option<DiffCacheEntry>,
) -> (Vec<(String, bool)>, Vec<String>, Arc<AppMutex>) {
    let state = Arc::new(AppMutex::new(app));
    let drops: Drops = Rc::default();
    let _probe = {
        let (state, drops) = (Arc::clone(&state), Rc::clone(&drops));
        observe_displaced_drops_for_test(move |what| {
            let held = state.try_lock().is_err();
            drops.borrow_mut().push((what, held));
        })
    };
    let lines = crate::timing::capture_raw_holds_for_test(|| {
        DiffRefreshJob::apply_on_worker(&state, kind, claim, entry);
    });
    let drops = drops.borrow().clone();
    (drops, lines, state)
}

/// The apply's own hold line; the probe's lock check logs one too.
fn apply_line(lines: &[String]) -> &str {
    lines
        .iter()
        .find(|line| line.contains(" settlement=apply"))
        .unwrap_or_else(|| panic!("{lines:?}"))
}

fn field<'a>(line: &'a str, name: &str) -> &'a str {
    line.split(' ')
        .find_map(|field| field.strip_prefix(name)?.strip_prefix('='))
        .unwrap_or_else(|| panic!("no {name} in {line}"))
}

fn summary_entry(workspace: &str, repositories: &[PathBuf], summary: &Value) -> DiffCacheEntry {
    DiffCacheEntry::WorkspaceSummary {
        workspace_id: workspace.to_string(),
        repositories: repositories.to_vec(),
        summary: summary.clone(),
    }
}

/// A workspace whose summary cache already holds `{"pushes": 1}`, and a
/// claim for its next refresh.
fn summarised_workspace() -> (
    tempfile::TempDir,
    AppState,
    String,
    Vec<PathBuf>,
    RefreshClaim,
) {
    let (home, repository) = init_repo();
    let mut app = qa_state(&repository, home.path());
    let project = app.project_at(0).id.clone();
    let created = app.handle(req(
        "workspace.create",
        json!({"project_id": project, "name": "displaced", "isolation": "worktree"}),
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
    let key = DiffCacheKey::WorkspaceSummary(workspace.clone(), repositories.clone());
    let first = app.claim_diff_refresh_for_test(key.clone());
    let entry = summary_entry(&workspace, &repositories, &json!({"pushes": 1}));
    app.publish_diff_refresh(first, Some(entry));
    let claim = app.claim_diff_refresh_for_test(key);
    (home, app, workspace, repositories, claim)
}

#[test]
fn a_replaced_workspace_summary_is_freed_after_the_guard_is_released() {
    let (_home, app, workspace, repositories, claim) = summarised_workspace();
    let entry = summary_entry(&workspace, &repositories, &json!({"pushes": 2}));

    let (drops, lines, _) = apply_watching_drops(app, "workspace_summary", claim, Some(entry));

    assert_eq!(
        drops,
        vec![(r#"summary {"pushes":1}"#.to_string(), false)],
        "the old summary is freed once, with the lock free"
    );
    assert_eq!(field(apply_line(&lines), "outcome"), "replaced");
}

#[test]
fn an_unchanged_workspace_summary_frees_the_previous_copy_off_lock() {
    let (_home, app, workspace, repositories, claim) = summarised_workspace();
    let entry = summary_entry(&workspace, &repositories, &json!({"pushes": 1}));

    let (drops, lines, _) = apply_watching_drops(app, "workspace_summary", claim, Some(entry));

    assert_eq!(drops, vec![(r#"summary {"pushes":1}"#.to_string(), false)]);
    assert_eq!(field(apply_line(&lines), "outcome"), "unchanged");
}

#[test]
fn a_superseded_refresh_frees_its_computed_entry_off_lock() {
    let (_home, mut app, workspace, repositories, claim) = summarised_workspace();
    let key = DiffCacheKey::WorkspaceSummary(workspace.clone(), repositories.clone());
    app.board.diff_mut().supersede(&key);
    let entry = summary_entry(&workspace, &repositories, &json!({"pushes": 2}));

    let (drops, lines, state) = apply_watching_drops(app, "workspace_summary", claim, Some(entry));

    assert_eq!(drops, vec![("entry".to_string(), false)]);
    assert_eq!(field(apply_line(&lines), "outcome"), "superseded");
    let app = state.lock().unwrap();
    assert_eq!(
        app.board
            .diff()
            .workspace_summary(&workspace, &repositories)
            .unwrap()
            .value,
        &json!({"pushes": 1}),
        "a superseded refresh stores nothing"
    );
    drop(app);
}

/// A run whose stat cache holds `{"files_changed": 1, ...}`, and a claim for
/// its next refresh with the stat that refresh will compute.
fn run_with_stat() -> (tempfile::TempDir, AppState, String, Value, RefreshClaim) {
    let (home, repository) = init_repo();
    let mut app = qa_state(&repository, home.path());
    let run = adopted_run(&mut app, &repository, home.path(), "displaced-stat");
    let DiffCacheEntry::RunStat { mut stat, .. } =
        app.run_stat_refresh(&run).unwrap().compute(None).unwrap()
    else {
        panic!("run refresh produces a run stat")
    };
    stat["files_changed"] = json!(1);
    app.store_run_stat(run.clone(), stat.clone(), std::time::Instant::now());
    app.publish_snapshot_projection();
    let claim = app.claim_diff_refresh_for_test(DiffCacheKey::RunStat(run.clone()));
    (home, app, run, stat, claim)
}

#[test]
fn an_unchanged_run_stat_frees_the_computed_copy_off_lock() {
    let (_home, app, run_id, stat, claim) = run_with_stat();
    let entry = DiffCacheEntry::RunStat {
        run_id,
        stat: stat.clone(),
    };

    let (drops, lines, _) = apply_watching_drops(app, "run_stat", claim, Some(entry));

    assert_eq!(drops, vec![(format!("stat {stat}"), false)]);
    assert_eq!(field(apply_line(&lines), "outcome"), "unchanged");
}

#[test]
fn a_changed_run_stat_frees_the_replaced_stat_off_lock_and_still_publishes() {
    let (_home, app, run_id, old, claim) = run_with_stat();
    let mut new = old.clone();
    new["files_changed"] = json!(2);
    let entry = DiffCacheEntry::RunStat {
        run_id: run_id.clone(),
        stat: new.clone(),
    };

    let (drops, lines, state) = apply_watching_drops(app, "run_stat", claim, Some(entry));

    assert_eq!(drops, vec![(format!("stat {old}"), false)]);
    assert_eq!(field(apply_line(&lines), "outcome"), "replaced");
    let mut app = state.lock().unwrap();
    assert_eq!(app.board.diff().run_stat(&run_id).unwrap().value, &new);
    let reply = app.handle(req("board.list", json!({})));
    let row = reply["result"]["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["run_id"] == run_id.as_str())
        .unwrap()
        .clone();
    drop(app);
    assert_eq!(row["stat"], new, "the changed stat is still published");
}
