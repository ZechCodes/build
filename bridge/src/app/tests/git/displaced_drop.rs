//! A diff-refresh apply publishes the settled stat before its notice and
//! frees what it displaced after releasing the app guard.
use super::*;
use crate::app::board::cache::DiffRefreshJob;
use crate::app::board_index::observe_displaced_drops_for_test;
use crate::app::read_view::ReadView;
use crate::app::runtime::deferred::OffLockJob;
use crate::app::snapshot_projection::work_counts::detail_scans;
use crate::app::{AppMutex, OffLockGate};
use crate::changes::{BoardLists, ChangeBus, Kind, Scope, SubscriptionSpec, BOARD_ITEM_ID};
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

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

const REFILLED: &str = "run-refilled";
const SIBLING: &str = "run-sibling";
const UNRELATED: &str = "run-unrelated";
const REFILL_OWNERS: [&str; 3] = [REFILLED, SIBLING, UNRELATED];
const CLOCK: &str = "2026-01-01T00:00:00Z";

fn refill_workspace(owner: &str) -> String {
    format!("workspace-{owner}")
}

fn refill_fixture(warm_stat: bool) -> (tempfile::TempDir, AppState) {
    let root = tempfile::tempdir().unwrap();
    let mut app = AppState::new_unrooted(
        root.path().join("worktrees"),
        "main",
        true,
        "/tmp/run-stat-refill.sock",
    );
    let project = app.add_project(root.path().to_owned(), "main".into());
    for owner in REFILL_OWNERS {
        let path = root.path().join(owner);
        std::fs::create_dir(&path).unwrap();
        let workspace = refill_workspace(owner);
        app.workspaces.adopt_root(
            &project,
            workspace.clone(),
            workspace,
            path.clone(),
            "source-1".into(),
            false,
        );
        let mut active = crate::orchestrator::ActiveRun::workspace_conversation(
            crate::run::RunId::new(owner),
            owner.to_owned(),
            path,
            ModelChoice::default(),
        );
        active.agents.add(owner, ModelChoice::default(), CLOCK);
        app.board.attention_mut().restore_entity_clocks(
            owner.into(),
            CLOCK.into(),
            CLOCK.into(),
            CLOCK.into(),
            crate::app::run_state_str(&active.run.state),
        );
        app.runs.insert(owner.into(), active);
        app.projects.bind_entity(owner.into(), project.clone());
        app.store_run_stat(owner.into(), json!({"files_changed": 1}), Instant::now());
    }
    app.initialize_snapshot_projection();
    if !warm_stat {
        // Publish an existing checkout whose stat cache has never held a
        // reading. Startup normally fills that cache before the worker runs.
        app.board.diff_mut().forget_run_stat(REFILLED);
        app.publish_snapshot_projection();
    }
    (root, app)
}

fn refill_claim(app: &mut AppState) -> RefreshClaim {
    app.invalidate_run_stat(REFILLED);
    app.claim_diff_refresh_for_test(DiffCacheKey::RunStat(REFILLED.into()))
}

fn refill_entry() -> DiffCacheEntry {
    DiffCacheEntry::RunStat {
        run_id: REFILLED.into(),
        stat: json!({"files_changed": 2}),
    }
}

fn apply_refill(state: &AppMutex, claim: RefreshClaim) -> detail_scans::Counts {
    detail_scans::measure(|| {
        DiffRefreshJob::apply_on_worker(state, "run_stat", claim, Some(refill_entry()));
    })
    .1
}

fn assert_refill_readings(view: &ReadView, owner: &str, files: Option<usize>) {
    let board = view.get_owned("board.list", "").unwrap();
    let row = row_with(&board["runs"], "run_id", owner);
    assert_eq!(row["stat"]["files_changed"], json!(files), "board {owner}");
    let push = view.facts.state_for_test(owner).unwrap().materialize();
    assert_eq!(
        push["stat"]["files_changed"],
        json!(files.unwrap_or(0)),
        "push facts {owner}"
    );
}

fn assert_refill_parity(app: &AppState, before: &ReadView) {
    app.publish_snapshot_projection();
    let full = app.read_view.load();
    assert!(
        before.keys().eq(full.keys()),
        "the set of published rows changed"
    );
    for key in before.keys() {
        assert_eq!(
            before.get_owned(key.method, &key.owner),
            full.get_owned(key.method, &key.owner),
            "{key:?}"
        );
    }
    for owner in REFILL_OWNERS {
        assert_eq!(
            before.facts.state_for_test(owner).unwrap().materialize(),
            full.facts.state_for_test(owner).unwrap().materialize(),
            "push facts {owner}"
        );
    }
}

fn assert_detail_renders(counts: detail_scans::Counts, base_count: usize, variant_count: usize) {
    assert_eq!(
        (counts.base_renders, counts.variant_renders),
        (base_count, variant_count),
        "{counts:?}"
    );
}

#[test]
fn the_refill_counter_counts_only_full_snapshot_preparations() {
    let (_root, app) = refill_fixture(true);
    let state = AppMutex::new(app);
    for (force_full, applies, full_snapshots) in [(false, "1", "0"), (true, "2", "1")] {
        let claim = {
            let mut app = state.lock().unwrap();
            if force_full {
                app.mark_snapshot_owner_pending(SIBLING);
            }
            refill_claim(&mut app)
        };
        let lines = crate::timing::capture_raw_holds_for_test(|| {
            // Give this test its own bucket in the process-wide totals.
            DiffRefreshJob::apply_on_worker(
                &state,
                "run_stat_full_counter_test",
                claim,
                Some(refill_entry()),
            );
        });
        let line = apply_line(&lines);
        assert_eq!(field(line, "apply_guard"), "install");
        assert_eq!(field(line, "apply_outcome"), "inserted");
        assert_eq!(field(line, "run_stat_fill"), "refill");
        assert_eq!(field(line, "run_stat_insert_snapshot_runs"), "1");
        assert_eq!(field(line, "apply_count_total"), applies);
        assert_eq!(
            field(line, "apply_insert_full_snapshots_total"),
            full_snapshots,
            "full snapshot total after refill {applies}"
        );
        assert_eq!(
            field(line, "run_stat_insert_full_snapshot_runs"),
            full_snapshots
        );
    }
}

#[test]
fn a_warm_run_stat_refill_renders_only_its_owner_and_publishes_before_the_board_notice() {
    let (_root, mut app) = refill_fixture(true);
    let claim = refill_claim(&mut app);
    let bus = ChangeBus::new(Duration::ZERO);
    app.changes = bus.clone();
    let view = app.read_view.clone();
    let delivered_view = view.clone();
    let (send, delivered) = std::sync::mpsc::channel();
    let subscriber = crate::carrier::SessionSender::legacy(
        "refill-observer",
        crate::carrier::Opening::new(),
        Arc::new(move |frame| send.send((frame, delivered_view.load())).is_ok()),
    );
    bus.subscribe(
        &subscriber,
        SubscriptionSpec {
            id: "refill-notices".into(),
            scope: Scope::All,
            kinds: [Kind::State, Kind::Git, Kind::Files].into_iter().collect(),
            mode: Default::default(),
            priority: Default::default(),
        },
    );
    let revision = bus.board_revision();
    let state = Arc::new(AppMutex::new(app));
    let (gate, handle) = OffLockGate::new();
    let worker_state = state.clone();
    let worker = std::thread::spawn(move || {
        AppState::pause_next_workspace_detail_render_for_test(gate);
        AppState::record_workspace_detail_renders_for_test(|| apply_refill(&worker_state, claim))
    });
    handle.wait_for_arrival();
    let unrelated_can_enter = state.try_lock().is_ok();
    let paused = view.load();
    let paused_revision = bus.board_revision();
    let early_frames = bus.flush();
    handle.release();
    let (counts, rendered) = worker.join().unwrap();

    assert!(unrelated_can_enter, "refill assembly held the app mutex");
    assert_refill_readings(&paused, REFILLED, Some(1));
    assert_eq!(paused_revision, revision);
    assert_eq!(early_frames, 0, "notice queued before publication");
    assert_eq!(bus.board_revision(), revision + 1);
    assert_eq!(bus.flush(), 1);
    let (frame, published) = delivered.try_recv().unwrap();
    let items = frame["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{frame}");
    assert_eq!(items[0]["entity_id"], BOARD_ITEM_ID);
    assert_eq!(bus.flush(), 0, "the refill emitted a second notice");
    assert_refill_readings(&published, REFILLED, Some(2));
    assert_refill_readings(&published, SIBLING, Some(1));
    assert_refill_readings(&published, UNRELATED, Some(1));
    assert_refill_parity(&state.lock().unwrap(), &published);
    assert_detail_renders(counts, 1, 1);
    assert_eq!(rendered, [refill_workspace(REFILLED)]);
}

#[test]
fn a_first_run_stat_fill_still_uses_full_publication() {
    let (_root, mut app) = refill_fixture(false);
    assert_refill_readings(&app.read_view.load(), REFILLED, None);
    let claim = refill_claim(&mut app);
    let state = AppMutex::new(app);

    let counts = apply_refill(&state, claim);

    let app = state.lock().unwrap();
    let published = app.read_view.load();
    assert_refill_readings(&published, REFILLED, Some(2));
    assert_eq!(app.board.diff().run_files_changed_at(REFILLED), None);
    assert_refill_parity(&app, &published);
    // The project's own workspace has a base row and no agent variant.
    assert_detail_renders(counts, 4, 3);
}

#[test]
fn a_run_stat_refill_with_an_unsafe_layout_still_uses_full_publication() {
    let (_root, mut app) = refill_fixture(true);
    let workspace = refill_workspace(UNRELATED);
    let mut renamed = app.workspaces.get(&workspace).unwrap().clone();
    renamed.name = "unrelated rename".into();
    app.workspaces.forget(&workspace);
    app.workspaces.install_prepared_root_adoption(renamed);
    let claim = refill_claim(&mut app);
    let state = AppMutex::new(app);

    let counts = apply_refill(&state, claim);

    let app = state.lock().unwrap();
    let published = app.read_view.load();
    assert_refill_readings(&published, REFILLED, Some(2));
    assert_eq!(
        published.get_owned("workspace.get", &workspace).unwrap()["name"],
        "unrelated rename"
    );
    assert_refill_parity(&app, &published);
    assert_detail_renders(counts, 4, 3);
}

#[test]
fn a_run_stat_refill_without_a_published_run_still_uses_full_publication() {
    let (_root, mut app) = refill_fixture(true);
    let run = app.runs.remove(REFILLED).unwrap();
    app.publish_snapshot_projection();
    let board = app.read_view.load().get_owned("board.list", "").unwrap();
    assert!(board["runs"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["run_id"] != REFILLED));
    app.runs.insert(REFILLED.into(), run);
    let claim = refill_claim(&mut app);
    let state = AppMutex::new(app);

    let counts = apply_refill(&state, claim);

    let app = state.lock().unwrap();
    let published = app.read_view.load();
    assert_refill_readings(&published, REFILLED, Some(2));
    assert_refill_parity(&app, &published);
    assert_detail_renders(counts, 4, 3);
}

#[test]
fn a_run_stat_refill_with_an_unrelated_owner_pending_still_uses_full_publication() {
    let (_root, mut app) = refill_fixture(true);
    app.runs.get_mut(SIBLING).unwrap().run.goal = "pending sibling goal".into();
    app.mark_snapshot_owner_pending(SIBLING);
    let claim = refill_claim(&mut app);
    let state = AppMutex::new(app);

    let counts = apply_refill(&state, claim);

    let app = state.lock().unwrap();
    let published = app.read_view.load();
    assert_refill_readings(&published, REFILLED, Some(2));
    let board = published.get_owned("board.list", "").unwrap();
    assert_eq!(
        row_with(&board["runs"], "run_id", SIBLING)["goal"],
        "pending sibling goal"
    );
    assert_refill_parity(&app, &published);
    assert_detail_renders(counts, 4, 3);
}

#[test]
fn a_run_stat_refill_with_a_maintenance_notice_still_uses_full_publication() {
    let (_root, mut app) = refill_fixture(true);
    let revision = app.changes.board_revision();
    app.installing_maintenance = true;
    assert!(app.defer_maintenance_notice(BoardLists::WORKSPACES));
    app.installing_maintenance = false;
    let claim = refill_claim(&mut app);
    let state = AppMutex::new(app);

    let counts = apply_refill(&state, claim);

    let app = state.lock().unwrap();
    let published = app.read_view.load();
    assert_refill_readings(&published, REFILLED, Some(2));
    assert!(app.maintenance_notice.get().is_none());
    assert!(app.changes.board_revision() > revision);
    assert_refill_parity(&app, &published);
    assert_detail_renders(counts, 4, 3);
}

#[test]
fn a_run_stat_refill_waits_for_a_borrowed_owner_before_notifying_the_board() {
    let (root, mut app) = refill_fixture(true);
    app.store = Some(crate::store::Store::new(root.path().join("refill-store")).unwrap());
    let sibling = app.take_run(SIBLING).unwrap();
    app.persist_run_record(SIBLING, &sibling).unwrap();
    assert!(!app.can_publish_snapshot_projection());
    let claim = refill_claim(&mut app);
    let revision = app.changes.board_revision();
    let state = AppMutex::new(app);

    let counts = apply_refill(&state, claim);

    let mut app = state.lock().unwrap();
    assert_refill_readings(&app.read_view.load(), REFILLED, Some(1));
    assert_eq!(app.changes.board_revision(), revision);
    assert_detail_renders(counts, 0, 0);
    app.runs.insert(SIBLING.into(), sibling);
    app.publish_snapshot_projection();
    assert_refill_readings(&app.read_view.load(), REFILLED, Some(2));
    assert_eq!(app.changes.board_revision(), revision + 1);
}

#[test]
fn a_refill_in_flight_does_not_restore_a_sibling_stat_invalidated_during_assembly() {
    let (_root, mut app) = refill_fixture(true);
    let claim = refill_claim(&mut app);
    let state = Arc::new(AppMutex::new(app));
    let (gate, handle) = OffLockGate::new();
    let worker_state = state.clone();
    let worker = std::thread::spawn(move || {
        AppState::pause_next_workspace_detail_render_for_test(gate);
        AppState::record_workspace_detail_renders_for_test(|| apply_refill(&worker_state, claim))
    });
    handle.wait_for_arrival();
    let invalidated = state
        .try_lock()
        .map(|mut app| app.invalidate_run_stat(SIBLING))
        .is_ok();
    handle.release();
    let (counts, mut rendered) = worker.join().unwrap();

    assert!(
        invalidated,
        "refill assembly blocked a sibling invalidation"
    );
    let app = state.lock().unwrap();
    let published = app.read_view.load();
    assert_refill_readings(&published, REFILLED, Some(2));
    assert_refill_readings(&published, SIBLING, None);
    assert_refill_readings(&published, UNRELATED, Some(1));
    assert_refill_parity(&app, &published);
    assert_detail_renders(counts, 3, 3);
    rendered.sort();
    assert_eq!(
        rendered,
        [
            refill_workspace(REFILLED),
            refill_workspace(REFILLED),
            refill_workspace(SIBLING)
        ]
    );
}

#[test]
fn a_run_stat_refill_rebuilds_from_the_winning_read_view_if_its_update_loses() {
    let (_root, mut app) = refill_fixture(true);
    let claim = refill_claim(&mut app);
    let revision = app.changes.board_revision();
    let view = app.read_view.clone();
    let state = Arc::new(AppMutex::new(app));
    let (gate, handle) = OffLockGate::new();
    let worker_state = state.clone();
    let worker = std::thread::spawn(move || {
        AppState::pause_next_workspace_detail_render_for_test(gate);
        apply_refill(&worker_state, claim)
    });

    handle.wait_for_arrival();
    let current = view.load();
    let board = current.get_shared("board.list", "").unwrap().clone();
    let accepted = view.publish_delta(
        crate::app::read_view::SnapshotDelta::new(view.next_version()).put_shared(
            "board.list",
            "",
            board,
        ),
    );
    handle.release();
    let counts = worker.join().unwrap();

    assert!(accepted, "a newer board stamp must supersede the candidate");
    let app = state.lock().unwrap();
    let published = app.read_view.load();
    assert_refill_readings(&published, REFILLED, Some(2));
    assert_eq!(app.changes.board_revision(), revision + 1);
    assert_refill_parity(&app, &published);
    // The rejected incremental attempt renders one workspace. The full
    // retry renders the full board against the newly accepted read view.
    assert_detail_renders(counts, 5, 4);
}

#[test]
fn a_run_stat_refill_retries_if_a_newer_watched_task_is_awaiting_publication() {
    use crate::app::board::cache::BOARD_REFRESH_ASSEMBLY_GATE;

    let (_root, mut app) = refill_fixture(true);
    let claim = refill_claim(&mut app);
    let project = app.projects.project_id_of(REFILLED).unwrap().to_owned();
    let state = Arc::new(AppMutex::new(app));
    let (gate, handle) = OffLockGate::new();
    let worker_state = Arc::clone(&state);
    let worker = std::thread::spawn(move || {
        BOARD_REFRESH_ASSEMBLY_GATE.with(|active| active.replace(Some(gate)));
        apply_refill(&worker_state, claim)
    });
    handle.wait_for_arrival();
    let task = json!({"task_id": "new-task", "title": "New task observation"});
    let newer = {
        let app = state.lock().unwrap();
        app.install_snapshot_watched_task(&project, "new-task", Some(task.clone()));
        let _ownership = app.begin_snapshot_ownership();
        app.capture_periodic_projection().unwrap()
    };
    handle.release();
    worker.join().unwrap();
    let app = state.lock().unwrap();
    let published = app.read_view.load();
    assert_refill_readings(&published, REFILLED, Some(2));
    let board = published.get_owned("board.list", "").unwrap();
    assert!(board["items"].as_array().unwrap().contains(&task));
    let newer = newer.assemble();
    assert!(!app.publish_projection_observed(&newer, |_| {}));
}
