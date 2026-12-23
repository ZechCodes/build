use super::*;
use crate::app::read_view::SharedJson;
use crate::app::snapshot_projection::work_counts::item_order;

const TIE: &str = "2026-01-01T00:00:00Z";
const EARLIER: &str = "2025-12-31T00:00:00Z";

fn fixture(tasks_per_project: usize) -> (tempfile::TempDir, AppState, [String; 2]) {
    let (home, mut app, _) = ownership_fixture(2, false);
    let first = app.projects.project_id_of("run-00").unwrap().to_owned();
    let path = home.path().join("another-project");
    std::fs::create_dir(&path).unwrap();
    let second = app.add_project(path, "main".into());
    let mut projects = [first, second];
    projects.sort();
    seed_clocks(&mut app);
    app.captures.insert(
        "a-capture".into(),
        crate::capture::Capture::new("a-capture", "Keep this for later", TIE),
    );
    app.initialize_snapshot_projection();
    for (project_number, project) in projects.iter().enumerate() {
        // Reverse the IDs so item order can't accidentally use task-id sort.
        for task in (0..tasks_per_project).rev() {
            let id = format!("task-{project_number}-{task:02}");
            install(&app, project, &id, TIE);
        }
    }
    app.publish_all_snapshot_projection();
    (home, app, projects)
}

fn install(app: &AppState, project: &str, id: &str, anchor: &str) {
    app.install_snapshot_watched_task(
        project,
        id,
        Some(json!({"kind":"tracker_task","project_id":project,"task_id":id,"title":id,"anchor":anchor})),
    );
}

fn items(view: &ReadView) -> SharedJson {
    view.get_shared("board.list", "")
        .unwrap()
        .field("items")
        .unwrap()
}

fn item_ids(items: &SharedJson) -> Vec<String> {
    items
        .materialize()
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            ["run_id", "capture_id", "task_id"]
                .into_iter()
                .find_map(|field| row[field].as_str())
                .unwrap()
                .to_owned()
        })
        .collect()
}

fn assert_full(app: &AppState, accepted: &SharedJson) {
    app.publish_snapshot_projection();
    assert_eq!(*accepted, items(&app.read_view.load()));
}

fn upkeep(app: &AppState) {
    let capture = {
        let _scope = app.begin_snapshot_ownership();
        app.capture_periodic_projection().unwrap()
    };
    app.publish_prepared_snapshot_projection(capture.assemble());
}

#[test]
fn unchanged_tasks_keep_the_board_order_without_rescanning_items() {
    let (_root, app, _) = fixture(20);
    let original = items(&app.read_view.load());
    let mut expected = app.runs.keys().cloned().collect::<Vec<_>>();
    expected.push("a-capture".into());
    expected.extend((0..2).flat_map(|project| {
        (0..20)
            .rev()
            .map(move |task| format!("task-{project}-{task:02}"))
    }));
    assert_eq!(
        item_ids(&original),
        expected,
        "source order breaks anchor ties"
    );

    let (_, foreground) = item_order::measure(|| {
        assert!(app.publish_task_snapshot_projection());
    });
    assert_eq!(foreground, item_order::Counts::default());
    assert!(original.ptr_eq(&items(&app.read_view.load())));

    let (_, periodic) = item_order::measure(|| upkeep(&app));
    assert_eq!(periodic, item_order::Counts::default());
    assert!(original.ptr_eq(&items(&app.read_view.load())));
    assert_full(&app, &original);
}

#[test]
fn moving_one_task_anchor_reorders_only_that_item() {
    let (_root, app, [first, _]) = fixture(20);
    let previous = items(&app.read_view.load());
    install(&app, &first, "task-0-03", EARLIER);
    let (_, work) = item_order::measure(|| {
        assert!(app.publish_task_snapshot_projection());
    });
    assert_eq!(work.task_sources, 1);
    assert_eq!(work.task_index, 0);
    assert_eq!(work.ordered_items, 1);

    let accepted = items(&app.read_view.load());
    let prior_order = item_ids(&previous);
    let mut expected = prior_order.clone();
    expected.retain(|id| id != "task-0-03");
    expected.insert(0, "task-0-03".into());
    assert_eq!(item_ids(&accepted), expected);
    for (old_position, old_id) in prior_order.iter().enumerate() {
        if old_id != "task-0-03" {
            let new_position = expected.iter().position(|id| id == old_id).unwrap();
            assert!(previous.elements().unwrap()[old_position]
                .ptr_eq(&accepted.elements().unwrap()[new_position]));
        }
    }
    assert_full(&app, &accepted);
}

#[test]
fn adding_removing_and_moving_tasks_keeps_project_and_slot_order() {
    let (_root, app, [first, second]) = fixture(2);
    let previous = items(&app.read_view.load());
    app.install_snapshot_watched_task(&first, "task-0-00", None);
    app.install_snapshot_watched_task(&second, "task-1-01", None);
    install(&app, &second, "task-0-00", TIE);
    install(&app, &first, "new-task", TIE);

    upkeep(&app);
    let accepted = items(&app.read_view.load());
    let old_order = item_ids(&previous);
    let mut expected = old_order[..3].to_vec();
    expected.extend(["task-0-01", "new-task", "task-1-00", "task-0-00"].map(str::to_owned));
    assert_eq!(item_ids(&accepted), expected);
    assert_eq!(
        &old_order[3..],
        &["task-0-01", "task-0-00", "task-1-01", "task-1-00"]
    );
    assert_full(&app, &accepted);
}

#[test]
fn changed_workspace_layout_rebuilds_item_order() {
    let (_root, mut app, [project, _]) = fixture(2);
    let before = items(&app.read_view.load());
    let mut workspace = app.workspaces.get("workspace-00").unwrap().clone();
    workspace.name = "updated workspace name".into();
    app.workspaces.forget_memory(&workspace.id);
    app.workspaces.install_prepared_root_adoption(workspace);
    install(&app, &project, "pending-task", EARLIER);
    assert_fallback(&app);
    assert!(app.publish_task_snapshot_projection());
    let accepted = items(&app.read_view.load());
    assert_eq!(item_ids(&accepted)[0], "pending-task");
    assert_eq!(&item_ids(&accepted)[1..], &item_ids(&before));
    assert_full(&app, &accepted);
}

#[test]
fn unchanged_task_source_keeps_the_accepted_receipt_after_another_item_moves() {
    use crate::app::read_view::shared_json::DigestPatch;
    use std::sync::Arc;
    let (_root, app, [first, _]) = fixture(2);
    app.install_snapshot_watched_task(
        &first,
        "task-0-00",
        Some(json!({
            "kind": "tracker_task", "task_id": "task-0-00", "anchor": TIE,
            "thread_id": "synthetic-receipt", "thread_generation_revision": 1, "last_sequence": 2,
        })),
    );
    assert!(app.publish_task_snapshot_projection());
    app.read_view.publish_current(|previous, version| {
        let mut patch = DigestPatch::new("synthetic-receipt", 1, 3);
        let board = patch.apply(previous.get_shared("board.list", "")?)?;
        let cache = previous
            .global
            .as_ref()?
            .patch_shared(&mut |row| patch.apply(row).unwrap_or_else(|| row.clone()));
        Some(
            SnapshotDelta::new(version)
                .put_shared("board.list", "", board)
                .set_global(Arc::new(cache)),
        )
    });
    let patched = items(&app.read_view.load());
    let previous = task_row(&patched, "task-0-00");
    assert_eq!(previous.materialize()["last_sequence"], 3);

    // A real order edit forces the array to be assembled again. The task
    // source still carries its pre-receipt digest in the observation cache.
    install(&app, &first, "task-0-01", EARLIER);
    assert!(app.publish_task_snapshot_projection());
    let current = items(&app.read_view.load());
    assert_eq!(item_ids(&current)[0], "task-0-01");
    assert!(task_row(&current, "task-0-00").ptr_eq(previous));
}

fn task_row<'a>(items: &'a SharedJson, id: &str) -> &'a SharedJson {
    items
        .elements()
        .unwrap()
        .iter()
        .find(|row| row.leaf().is_some_and(|value| value["task_id"] == id))
        .expect("task row is published")
}
