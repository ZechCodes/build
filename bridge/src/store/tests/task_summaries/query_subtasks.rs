//! Sub-task aggregates, parent digests and the three sub-task selectors
//! (Task Security Checklist row 12: scoped by project_key and the child index).
use super::*;
use crate::store::TaskQueryFilter;
use crate::tracker::{Assignee, TaskState};
use serde_json::json;

fn create(store: &Store, project: &str, title: &str, edit: impl FnOnce(&mut Task)) -> Task {
    let mut draft = Task::drafted(project, title, Actor::User, support::NOW);
    edit(&mut draft);
    store.create_tracker_task(draft, &[]).unwrap()
}

fn child(store: &Store, parent: &Task, title: &str, edit: impl FnOnce(&mut Task)) -> Task {
    create(store, &parent.project_path, title, |task| {
        task.links.parent_task_id = Some(parent.id.clone());
        edit(task);
    })
}

fn row(store: &Store, task: &Task) -> serde_json::Value {
    store
        .task_summary_by_number(&task.project_path, task.number)
        .unwrap()
        .unwrap()
        .row
}

fn counts(store: &Store, task: &Task) -> serde_json::Value {
    row(store, task)["subtasks"].clone()
}

fn attach_review(store: &Store, task: &Task) {
    let conn = store.connection();
    conn.execute_batch("SAVEPOINT review").unwrap();
    conn.execute(
        "INSERT INTO reviews(task_id,workspace_id,version,record) VALUES(?1,'workspace',1,?2)",
        rusqlite::params![task.id, json!({"mode":"snapshot"}).to_string()],
    )
    .unwrap();
    projection::metadata_refresh(&conn, &task.id).unwrap();
    conn.execute_batch("RELEASE review").unwrap();
}

#[test]
fn aggregate_counts_required_later_review_and_asking_children() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = create(&store, "/p", "parent", |_| {});
    assert!(row(&store, &parent).get("subtasks").is_none(), "leaf");
    child(&store, &parent, "open", |_| {});
    let mut finished = child(&store, &parent, "done", |task| task.status = "done".into());
    child(&store, &parent, "dropped", |task| {
        task.state = TaskState::Closed;
        task.closed_at = Some(support::NOW.into());
    });
    let mut later = child(&store, &parent, "later", |task| task.later = true);
    child(&store, &parent, "later done", |task| {
        task.later = true;
        task.status = "done".into();
    });
    let review = child(&store, &parent, "review", |_| {});
    attach_review(&store, &review);
    // Read before any other child write: the review record alone moves the
    // parent (the refresh in `metadata_refresh`).
    assert_eq!(
        counts(&store, &parent),
        json!({"required":2,"required_done":1,"later_open":1,"reviews_open":1,"asks_open":0})
    );
    let mut asking = child(&store, &parent, "asks", |task| {
        task.assignee = Some(Assignee::User)
    });
    assert_eq!(
        counts(&store, &parent),
        json!({"required":3,"required_done":1,"later_open":1,"reviews_open":1,"asks_open":1})
    );

    later.later = false;
    store.save_tracker_task_activity(&later, &[], &[]).unwrap();
    asking.assignee = None;
    store.save_tracker_task_activity(&asking, &[], &[]).unwrap();
    assert_eq!(
        counts(&store, &parent),
        json!({"required":4,"required_done":1,"later_open":0,"reviews_open":1,"asks_open":0})
    );

    let other = create(&store, "/p", "other parent", |_| {});
    finished.links.parent_task_id = Some(other.id.clone());
    store
        .save_tracker_task_activity(&finished, &[], &[])
        .unwrap();
    assert_eq!(counts(&store, &parent)["required_done"], 0);
    assert_eq!(counts(&store, &parent)["required"], 3);
    assert_eq!(
        counts(&store, &other),
        json!({"required":1,"required_done":1,"later_open":0,"reviews_open":0,"asks_open":0})
    );

    // The parent's own writes keep the aggregate; removing the last child drops it.
    let mut other = other;
    other.title = "renamed".into();
    store.save_tracker_task_activity(&other, &[], &[]).unwrap();
    assert_eq!(counts(&store, &other)["required"], 1);
    finished = store.load_tracker_task(&finished.id).unwrap().unwrap();
    finished.links.parent_task_id = None;
    store
        .save_tracker_task_activity(&finished, &[], &[])
        .unwrap();
    assert!(row(&store, &other).get("subtasks").is_none());
}

/// The refresh in `projection_refresh`: an asking comment is the only write.
#[test]
fn an_asking_comment_on_a_child_moves_the_parents_asks() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = create(&store, "/p", "parent", |_| {});
    let kid = child(&store, &parent, "kid", |task| task.watched = true);
    assert_eq!(counts(&store, &parent)["asks_open"], 0);
    let mut note = said(
        &kid,
        "tc-00000000000000000000000001",
        "2026-01-01T00:30:00Z",
    );
    note.mentions_user = true;
    let mut another = note.clone();
    another.id = "tc-00000000000000000000000002".into();
    store
        .save_tracker_task_activity(&kid, &[note.clone(), another.clone()], &[])
        .unwrap();
    assert_eq!(counts(&store, &parent)["asks_open"], 1);

    store
        .dismiss_task_ask(&kid.project_path, &kid.id, &note.id, support::NOW)
        .unwrap();
    assert_eq!(counts(&store, &parent)["asks_open"], 1);
    assert!(
        store
            .load_tracker_comment(&another.id)
            .unwrap()
            .unwrap()
            .ask_pending
    );
    store
        .dismiss_task_ask(&kid.project_path, &kid.id, &another.id, support::NOW)
        .unwrap();
    assert_eq!(counts(&store, &parent)["asks_open"], 0);
}

#[test]
fn compact_progress_only_includes_required_children() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = create(&store, "/p", "parent", |_| {});
    let later = child(&store, &parent, "later", |task| task.later = true);
    let review = child(&store, &parent, "review", |_| {});
    attach_review(&store, &review);
    child(&store, &parent, "closed short of done", |task| {
        task.state = TaskState::Closed;
        task.closed_at = Some(support::NOW.into());
    });
    assert!(row(&store, &parent).get("progress").is_none());

    child(&store, &parent, "open required", |task| {
        task.status = "in_progress".into();
    });
    child(&store, &parent, "closed done", |task| {
        task.state = TaskState::Closed;
        task.closed_at = Some(support::NOW.into());
        task.status = "done".into();
    });
    assert_eq!(
        row(&store, &parent)["progress"]["subtasks"],
        json!({"done":1,"total":2,"states":[{"status":"in_progress"},{"status":"done"}]})
    );

    let mut later = later;
    later.later = false;
    store.save_tracker_task_activity(&later, &[], &[]).unwrap();
    let updated = row(&store, &parent);
    assert_eq!(
        updated["progress"]["subtasks"]["total"],
        updated["subtasks"]["required"]
    );
    assert_eq!(
        updated["progress"]["subtasks"]["done"],
        updated["subtasks"]["required_done"]
    );
}

#[test]
fn removed_child_leaves_the_parent_aggregate() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = create(&store, "/p", "parent", |_| {});
    let gone = child(&store, &parent, "gone", |_| {});
    assert_eq!(counts(&store, &parent)["required"], 1);
    let conn = store.connection();
    conn.execute_batch("SAVEPOINT remove").unwrap();
    conn.execute("DELETE FROM tracker_tasks WHERE id=?1", [&gone.id])
        .unwrap();
    projection::task_remove(&conn, &gone.id).unwrap();
    conn.execute_batch("RELEASE remove").unwrap();
    drop(conn);
    assert!(row(&store, &parent).get("subtasks").is_none());
    assert!(row(&store, &parent).get("progress").is_none());
}

#[test]
fn later_flag_is_on_the_summary_row_only_when_set() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let plain = create(&store, "/p", "plain", |_| {});
    let later = create(&store, "/p", "later", |task| task.later = true);
    assert!(row(&store, &plain).get("later").is_none());
    assert_eq!(row(&store, &later)["later"], true);
}

fn matches(store: &Store, task: &Task, filter: TaskQueryFilter) -> bool {
    store.task_query_matches(&task.id, &filter).unwrap()
}

#[test]
fn selectors_follow_top_level_parent_and_later_rules() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = create(&store, "/p", "parent", |_| {});
    let backlog = create(&store, "/p", "backlog", |task| task.later = true);
    let required = child(&store, &parent, "required", |_| {});
    let mut later = child(&store, &parent, "later", |task| task.later = true);
    let top = |value| TaskQueryFilter {
        top_level: Some(value),
        ..Default::default()
    };
    let under = |id: &str| TaskQueryFilter {
        parent_task_id: Some(id.into()),
        ..Default::default()
    };
    let later_items = |value| TaskQueryFilter {
        later: Some(value),
        ..Default::default()
    };
    assert!(matches(&store, &parent, top(true)));
    for task in [&backlog, &required, &later] {
        assert!(!matches(&store, task, top(true)), "{}", task.title);
        assert!(matches(&store, task, top(false)), "{}", task.title);
    }
    assert!(matches(&store, &required, under(&parent.id)));
    assert!(matches(&store, &later, under(&parent.id)));
    assert!(!matches(&store, &backlog, under(&parent.id)));
    assert!(matches(&store, &backlog, later_items(true)));
    assert!(matches(&store, &later, later_items(true)));
    assert!(!matches(&store, &required, later_items(true)));
    assert!(matches(&store, &required, later_items(false)));

    // A later item stops being one once it is Done or closed.
    later.status = "done".into();
    store.save_tracker_task_activity(&later, &[], &[]).unwrap();
    assert!(!matches(&store, &later, later_items(true)));
    assert!(matches(&store, &later, under(&parent.id)));
}

#[test]
fn parent_selector_and_aggregate_are_scoped_to_the_project() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let foreign = create(&store, "/q", "foreign parent", |_| {});
    let theirs = child(&store, &foreign, "their child", |_| {});
    // A record that names another project's task (refused by link_parent on
    // every entry point, written here directly) never joins either side.
    let stray = create(&store, "/p", "stray", |task| {
        task.links.parent_task_id = Some(foreign.id.clone())
    });
    assert_eq!(counts(&store, &foreign)["required"], 1);
    let under = TaskQueryFilter {
        parent_task_id: Some(foreign.id.clone()),
        ..Default::default()
    };
    assert!(!matches(&store, &stray, under.clone()));
    assert!(matches(&store, &theirs, under.clone()));
    let page = store
        .list_task_query_candidates("/p", crate::store::TaskQueryOrder::Number, None, 50)
        .unwrap();
    let listed: Vec<_> = page
        .iter()
        .filter(|(candidate, _)| {
            store
                .task_query_matches(candidate.row["id"].as_str().unwrap(), &under)
                .unwrap()
        })
        .collect();
    assert!(listed.is_empty(), "another project's children never list");
}

#[test]
fn subtask_digest_names_the_same_project_parent_only() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = create(&store, "/p", "the parent", |task| {
        task.status = "in_progress".into()
    });
    let sub = child(&store, &parent, "sub", |_| {});
    let digest = store.task_subtask_digest("/p", &sub.id).unwrap();
    assert_eq!(
        digest.parent,
        Some(
            json!({"id":parent.id,"number":parent.number,"title":"the parent","status":"in_progress"})
        )
    );
    assert_eq!(digest.subtasks, None);
    let digest = store.task_subtask_digest("/p", &parent.id).unwrap();
    assert_eq!(digest.parent, None);
    assert_eq!(digest.subtasks.unwrap()["required"], 1);
    let foreign = create(&store, "/q", "foreign", |_| {});
    let stray = create(&store, "/p", "stray", |task| {
        task.links.parent_task_id = Some(foreign.id.clone())
    });
    assert_eq!(
        store.task_subtask_digest("/p", &stray.id).unwrap().parent,
        None
    );
}
