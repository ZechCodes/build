use super::*;
use crate::app::board_index::DiffCacheEntry;
use crate::app::read_view::SharedJson;
use crate::app::snapshot_projection::summary_counts;
use std::path::PathBuf;
use std::time::Instant;

pub(super) fn joined_fixture(size: usize, shared_root: bool) -> (tempfile::TempDir, AppState) {
    let (tmp, mut state, _) = ownership_fixture(size, shared_root);
    seed_clocks(&mut state);
    let memberships = state.workspace_summary_memberships();
    state.sync_workspace_summaries(&memberships);
    for (number, (workspace, repositories)) in memberships.into_iter().enumerate() {
        store_summary(
            &mut state,
            workspace,
            repositories,
            number,
            &format!("summary-{number}"),
        );
    }
    let projects = state
        .capture_project_snapshot_observations()
        .into_iter()
        .map(|row| (row.project_id.clone(), row.render()))
        .collect();
    state.install_project_snapshot_observations(projects);
    state.warm_snapshot_observations_for_test();
    (tmp, state)
}

pub(super) fn store_summary(
    state: &mut AppState,
    workspace_id: String,
    repositories: Vec<PathBuf>,
    pushes: usize,
    payload: &str,
) {
    state.board.diff_mut().store_entry_for_adapter(
        DiffCacheEntry::WorkspaceSummary {
            workspace_id,
            repositories,
            summary: json!({"pushes": pushes, "dirty": false, "payload": payload}),
        },
        Instant::now(),
    );
}

pub(super) fn publish_periodic(state: &AppState) {
    let capture = {
        let _ownership = state.begin_snapshot_ownership();
        state.capture_periodic_projection().unwrap()
    };
    state.publish_prepared_snapshot_projection(capture.assemble());
}

fn assert_linear_join(view: &ReadView) {
    let board = view.get_owned("board.list", "").unwrap();
    let workspaces = view.get_owned("workspace.list", "").unwrap();
    let summaries = board["workspace_summaries"].as_array().unwrap();
    let expected: Vec<Value> = workspaces["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .map(|workspace| {
            let mut row = workspace.clone();
            if let Some(summary) = summaries
                .iter()
                .find(|summary| summary["workspace_id"] == row["workspace_id"])
            {
                for field in ["work_summary", "can_finish", "finish_blockers"] {
                    row[field] = summary[field].clone();
                }
            }
            row
        })
        .collect();
    assert_eq!(
        view.facts.workspace_list_for_test().materialize(),
        Value::Array(expected)
    );
}

fn join_work(count: summary_counts::Counts) -> (usize, usize) {
    (count.joins, count.joined_workspaces)
}

#[test]
fn unchanged_workspace_push_joins_reuse_the_array_without_visiting_rows() {
    for size in [8, 32] {
        let (_tmp, state) = joined_fixture(size, false);
        let (_, full) = summary_counts::measure(|| state.publish_all_snapshot_projection());
        assert_eq!(join_work(full), (size, size));
        let root = state.read_view.load();
        let before = root.facts.workspace_list_for_test();
        assert!(before.elements().unwrap().iter().all(|row| row
            .field("work_summary")
            .is_some_and(|summary| summary.materialize()["payload"].is_string())));
        assert_linear_join(&root);

        let (_, owner) =
            summary_counts::measure(|| state.publish_owner_snapshot_projection("run-00"));
        let after_owner = state.read_view.load();
        assert_eq!(join_work(owner), (0, 0), "{size} workspace owner publish");
        assert!(before.ptr_eq(&after_owner.facts.workspace_list_for_test()));

        let (_, periodic) = summary_counts::measure(|| publish_periodic(&state));
        let after_periodic = state.read_view.load();
        assert_eq!(join_work(periodic), (0, 0), "{size} workspace upkeep");
        assert!(before.ptr_eq(&after_periodic.facts.workspace_list_for_test()));
        assert_linear_join(&after_periodic);
    }
}

fn assert_one_row_changed(before: &SharedJson, after: &SharedJson, workspace: &str) -> Value {
    let before = before.elements().unwrap();
    let after = after.elements().unwrap();
    assert_eq!(before.len(), after.len());
    let mut changed = None;
    for (old, new) in before.iter().zip(after) {
        let id = new.field("workspace_id").unwrap().materialize();
        if id == workspace {
            assert!(!old.ptr_eq(new), "{workspace} must be refreshed");
            changed = Some(new.materialize());
        } else {
            assert!(old.ptr_eq(new), "workspace {id} was joined again");
        }
    }
    changed.expect("edited workspace is published")
}

#[test]
fn push_workspace_join_updates_only_the_changed_summary_or_session_row() {
    let (_tmp, mut state) = joined_fixture(32, false);
    state.publish_all_snapshot_projection();
    let workspace = "workspace-03";
    let before = state.read_view.load().facts.workspace_list_for_test();
    let (_, repositories) = state
        .workspace_summary_memberships()
        .into_iter()
        .find(|(id, _)| id == workspace)
        .unwrap();
    store_summary(
        &mut state,
        workspace.into(),
        repositories,
        91,
        "new summary",
    );
    let (_, work) = summary_counts::measure(|| state.publish_owner_snapshot_projection("run-00"));
    let after_summary = state.read_view.load();
    assert_eq!(join_work(work), (0, 1), "changed summary");
    let joined_summary = after_summary.facts.workspace_list_for_test();
    let changed = assert_one_row_changed(&before, &joined_summary, workspace);
    assert_eq!(changed["work_summary"]["payload"], "new summary");
    assert_linear_join(&after_summary);

    state.session_summaries.insert(
        "run-03".into(),
        crate::session_summary::SessionSummary::default().updated(456),
    );
    let (_, work) = summary_counts::measure(|| publish_periodic(&state));
    let after_session = state.read_view.load();
    assert_eq!(join_work(work), (0, 1), "changed session");
    let joined_session = after_session.facts.workspace_list_for_test();
    let changed = assert_one_row_changed(&joined_summary, &joined_session, workspace);
    assert_eq!(changed["last_activity_ms"], 456);
    assert_eq!(changed["work_summary"]["payload"], "new summary");
    assert_linear_join(&after_session);
    state.publish_snapshot_projection();
    assert_eq!(
        joined_session,
        state.read_view.load().facts.workspace_list_for_test()
    );
}

#[test]
fn workspace_push_join_falls_back_for_membership_and_shared_root_moves() {
    let (tmp, mut state) = joined_fixture(8, true);
    state.publish_all_snapshot_projection();
    let prior = state.read_view.load();
    let prior_join = prior.facts.workspace_list_for_test();
    state.workspaces.forget_memory("workspace-00");
    let project = state.projects.project_id_of("run-00").unwrap().to_owned();
    state.runs.get_mut("run-00").unwrap().worktree.path = tmp.path().join("shared");
    state.workspaces.adopt_root(
        &project,
        "workspace-added".into(),
        "workspace-added".into(),
        tmp.path().join("shared"),
        "source-1".into(),
        false,
    );

    assert_fallback(&state);
    let (_, work) = summary_counts::measure(|| publish_periodic(&state));
    assert_eq!(
        join_work(work),
        (8, 8),
        "the changed layout rebuilt the join"
    );
    let changed = state.read_view.load();
    assert_linear_join(&changed);
    let joined = changed.facts.workspace_list_for_test();
    let rows = joined.materialize();
    let rows = rows.as_array().unwrap();
    assert!(rows
        .iter()
        .any(|row| row["workspace_id"] == "workspace-added"));
    assert!(rows.iter().all(|row| row["workspace_id"] != "workspace-00"));
    assert_ne!(prior_join, joined);
    state.publish_snapshot_projection();
    assert_eq!(
        joined,
        state.read_view.load().facts.workspace_list_for_test()
    );
    assert_eq!(prior_join, prior.facts.workspace_list_for_test());
}
