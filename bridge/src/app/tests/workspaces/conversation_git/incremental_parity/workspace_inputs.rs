//! Workspace observations can change without any agent or conversation edit.
use super::*;
use crate::app::snapshot_projection::work_counts;
use crate::app::tests::project_agent::workspace as managed_workspace;
use crate::app::tests::tracker::tracked;
use crate::compaction::CompactionSource;
use crate::reclaim::LifecycleRecord;

fn workspace_row(view: &ReadView, workspace: &str) -> Value {
    view.get_owned("workspace.list", "").unwrap()["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["workspace_id"] == workspace)
        .unwrap()
        .clone()
}

fn visible_workspace_lists(root: &ReadView, project: &str) -> (Value, Value, Vec<EntityFacts>) {
    let request = FactsRequest {
        entity_id: crate::changes::BOARD_ITEM_ID.into(),
        lists: BoardLists::WORKSPACES,
        ..Default::default()
    };
    (
        root.get_owned("workspace.list", "").unwrap(),
        root.get_owned("workspace.list", project).unwrap(),
        image(root, &[request]).facts,
    )
}

fn publish_workspace_layout_change(app: &AppState, owner: &str, project: &str) -> Arc<ReadView> {
    let previous = app.read_view.load();
    let retained = visible_workspace_lists(&previous, project);
    let periodic = {
        let _ownership = app.begin_snapshot_ownership();
        let owners = BTreeSet::from([owner.to_owned()]);
        assert!(
            app.prepare_incremental_owner_snapshot(
                SnapshotDelta::new(app.read_view.next_version()),
                &previous,
                &owners,
            )
            .is_none(),
            "an independent workspace observation must invalidate the old layout"
        );
        app.capture_periodic_projection().unwrap()
    };
    app.publish_prepared_snapshot_projection(periodic.assemble());
    let published = app.read_view.load();
    let visible = visible_workspace_lists(&published, project);
    assert_ne!(visible, retained, "the workspace change must be visible");
    app.publish_snapshot_projection();
    assert_eq!(
        visible,
        visible_workspace_lists(&app.read_view.load(), project),
        "periodic workspace lists and push rows match the full producer"
    );
    assert_eq!(retained, visible_workspace_lists(&previous, project));
    published
}

#[test]
fn workspace_list_rebuilds_only_the_row_with_a_changed_session_summary() {
    let (_tmp, mut app) = fixture();
    let owner = "run-03";
    let workspace = "workspace-03";
    let project = app.projects.project_id_of(owner).unwrap().to_owned();
    let previous = app.read_view.load();
    assert_eq!(workspace_row(&previous, workspace)["entity_id"], owner);

    app.session_summaries.insert(
        owner.into(),
        crate::session_summary::SessionSummary::default().updated(123),
    );
    let (_, foreground) = work_counts::measure(|| app.publish_owner_snapshot_projection("run-00"));
    let first = app.read_view.load();
    assert_eq!(foreground.workspace_list_rows, 1);
    assert_eq!(workspace_row(&first, workspace)["session_started_ms"], 123);
    assert_eq!(workspace_row(&first, workspace)["last_activity_ms"], 123);

    let later = app.session_summary(owner).updated(456);
    app.session_summaries.insert(owner.into(), later);
    let (_, periodic) = work_counts::measure(|| {
        let capture = {
            let _ownership = app.begin_snapshot_ownership();
            app.capture_periodic_projection().unwrap()
        };
        app.publish_prepared_snapshot_projection(capture.assemble());
    });
    let latest = app.read_view.load();
    assert_eq!(periodic.workspace_list_rows, 1);
    let row = workspace_row(&latest, workspace);
    assert_eq!(row["session_started_ms"], 123);
    assert_eq!(row["last_activity_ms"], 456);
    app.publish_snapshot_projection();
    assert_eq!(
        visible_workspace_lists(&latest, &project),
        visible_workspace_lists(&app.read_view.load(), &project)
    );
}

#[test]
fn workspace_list_refreshes_an_independent_lifecycle_verdict() {
    let (_tmp, mut app) = fixture();
    let project = app.projects.project_id_of("run-00").unwrap().to_owned();
    let workspace = "workspace-03";
    app.workspace_lifecycle.insert(
        workspace.into(),
        LifecycleRecord {
            measured_at_ms: 100,
            ..Default::default()
        },
    );
    app.publish_snapshot_projection();
    let previous = app.read_view.load();
    assert_eq!(
        workspace_row(&previous, workspace)["lifecycle"]["idle"],
        false
    );

    let verdict = app.workspace_lifecycle.get_mut(workspace).unwrap();
    verdict.measured_at_ms = 1_234;
    verdict.idle = true;
    verdict.reclaimable = true;

    let published = publish_workspace_layout_change(&app, "run-00", &project);
    let row = workspace_row(&published, workspace);
    assert_eq!(row["lifecycle"]["measured_at_ms"], 1_234);
    assert_eq!(row["lifecycle"]["idle"], true);
    assert_eq!(row["lifecycle"]["reclaimable"], true);
}

#[test]
fn workspace_list_refreshes_an_independent_review_summary() {
    let root = tempfile::tempdir().unwrap();
    let (_repository, mut app, project) = tracked(root.path());
    let reviewed = managed_workspace(&mut app, &project, "reviewed");
    let other = managed_workspace(&mut app, &project, "other");
    let owner = super::super::conversation_run(&mut app, &other);
    let opened = app.handle(req(
        "tasks.review.open",
        json!({"workspace_id":reviewed,"request_id":"workspace-list-review",
            "title":"Review the workspace","description":"A durable display summary"}),
    ));
    assert_eq!(opened["ok"], true, "{opened}");
    let review = &opened["result"]["review"];
    let task = review["task_id"].as_str().unwrap();
    let version = review["version"].as_u64().unwrap();
    app.initialize_snapshot_projection();
    let previous = app.read_view.load();
    assert_eq!(
        workspace_row(&previous, &reviewed)["active_review"]["status"],
        "open"
    );

    app.tracker_store()
        .unwrap()
        .finish_review(
            task,
            version,
            &crate::tracker::Actor::User,
            "Close the saved review",
        )
        .unwrap();
    app.refresh_workspace_review_observation(&reviewed);

    let published = publish_workspace_layout_change(&app, &owner, &project);
    let summary = &workspace_row(&published, &reviewed)["active_review"];
    assert_eq!(summary["task_id"], task);
    assert_eq!(summary["status"], "closed");
    assert_eq!(summary["version"], version + 1);
}

#[test]
fn workspace_list_refreshes_an_independent_inherited_compaction_policy() {
    let (_tmp, mut app) = fixture();
    let project = app.projects.project_id_of("run-00").unwrap().to_owned();
    let workspace = "workspace-03";
    let previous = app.read_view.load();
    assert_eq!(
        workspace_row(&previous, workspace)["compaction"]["effective"]["claude"]["tokens"],
        Value::Null
    );

    app.compaction_policies.device = app
        .compaction_policies
        .device
        .patched(&json!({"claude":345_678}))
        .unwrap();

    let published = publish_workspace_layout_change(&app, "run-00", &project);
    let policy = &workspace_row(&published, workspace)["compaction"]["effective"]["claude"];
    assert_eq!(policy["tokens"], 345_678);
    assert_eq!(policy["source"], json!(CompactionSource::Device));
}
