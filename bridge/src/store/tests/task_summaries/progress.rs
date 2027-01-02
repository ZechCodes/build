use super::*;
use serde_json::{json, Value};

fn draft(title: &str) -> Task {
    Task::drafted("/progress", title, Actor::User, support::NOW)
}

fn row(store: &Store, task: &Task) -> Value {
    store
        .task_summary_by_number(&task.project_path, task.number)
        .unwrap()
        .unwrap()
        .row
}

fn progress(store: &Store, task: &Task) -> Value {
    row(store, task)["progress"].clone()
}

fn link(store: &Store, dependent: &Task, blockers: &[String]) {
    store
        .edit_waiting_on(
            &dependent.project_path,
            &dependent.id,
            blockers,
            &[],
            &Actor::User,
            support::NOW,
        )
        .unwrap();
}

#[test]
fn compact_progress_keeps_exact_totals_and_caps_states_in_task_order() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = store.create_tracker_task(draft("parent"), &[]).unwrap();
    for index in 0..52 {
        let mut child = draft("child");
        child.links.parent_task_id = Some(parent.id.clone());
        if index == 0 {
            child.status = "in_progress".into();
        }
        let mut child = store.create_tracker_task(child, &[]).unwrap();
        if index != 0 {
            link(&store, &child, std::slice::from_ref(&parent.id));
        }
        if index >= 50 {
            child = store.load_tracker_task(&child.id).unwrap().unwrap();
            child.status = "done".into();
            store.save_tracker_task_activity(&child, &[], &[]).unwrap();
        }
    }
    let progress = progress(&store, &parent);
    for kind in ["subtasks", "dependents"] {
        assert_eq!(progress[kind]["done"], 2);
        assert_eq!(progress[kind]["states"].as_array().unwrap().len(), 50);
    }
    assert_eq!(progress["subtasks"]["total"], 52);
    assert_eq!(
        progress["subtasks"]["states"][0],
        json!({"status":"in_progress"})
    );
    assert_eq!(progress["dependents"]["total"], 51);
    assert_eq!(
        progress["dependents"]["states"][0],
        json!({"status":"open","blocked":"this"})
    );
}

#[test]
fn compact_progress_sends_unfinished_subtasks_first_and_refreshes_rows_saved_in_number_order() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let parent = store.create_tracker_task(draft("parent"), &[]).unwrap();
    let child = |status: &str| {
        let mut child = draft("child");
        child.links.parent_task_id = Some(parent.id.clone());
        let mut child = store.create_tracker_task(child, &[]).unwrap();
        child.status = status.into();
        store.save_tracker_task_activity(&child, &[], &[]).unwrap();
    };
    for _ in 0..58 {
        child("done");
    }
    child("open");
    child("in_progress");
    let mut expected = vec![json!({"status":"open"}), json!({"status":"in_progress"})];
    expected.resize(50, json!({"status":"done"}));
    let expected = json!({"done":58,"total":60,"states":expected});
    assert_eq!(progress(&store, &parent)["subtasks"], expected);

    // A row an older build saved, under that build's projection definition.
    store
        .connection()
        .execute_batch(
            "UPDATE tracker_task_summaries SET record=json_remove(record,'$.progress.subtasks.states[0]','$.progress.subtasks.states[0]');
             UPDATE meta SET value='number-order' WHERE key='task_summary_v1_definition';
             UPDATE meta SET value='number-order:' || (SELECT schema_version FROM pragma_schema_version) WHERE key='task_summary_v1_ready';",
        )
        .unwrap();
    assert_ne!(progress(&store, &parent)["subtasks"], expected);
    drop(store);
    let store = Store::new(dir.path()).unwrap();
    assert_eq!(progress(&store, &parent)["subtasks"], expected);
}

#[test]
fn compact_progress_refreshes_prerequisites_and_their_other_dependents_on_graph_changes() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut first = store
        .create_tracker_task(draft("first blocker"), &[])
        .unwrap();
    let mut other = store
        .create_tracker_task(draft("other blocker"), &[])
        .unwrap();
    let mut dependent = store.create_tracker_task(draft("dependent"), &[]).unwrap();
    assert!(row(&store, &dependent).get("progress").is_none());
    assert!(store
        .task_subtask_digest(&dependent.project_path, &dependent.id)
        .unwrap()
        .progress
        .is_none());
    link(&store, &dependent, std::slice::from_ref(&first.id));
    assert_eq!(
        progress(&store, &first)["dependents"]["states"][0]["blocked"],
        "this"
    );
    link(&store, &dependent, std::slice::from_ref(&other.id));
    assert_eq!(
        progress(&store, &first)["dependents"]["states"][0]["blocked"],
        "other"
    );

    other.status = "in_progress".into();
    store.save_tracker_task_activity(&other, &[], &[]).unwrap();
    assert_eq!(
        progress(&store, &dependent)["blockers"]["states"],
        json!([{"status":"open"},{"status":"in_progress"}]),
    );

    let revision = || {
        ReadTransaction::new(&store.connection())
            .sync_task_summary(&first.id)
            .unwrap()
            .unwrap()
            .3
    };
    let before = revision();
    other = store.load_tracker_task(&other.id).unwrap().unwrap();
    other.status = "done".into();
    store.save_tracker_task_activity(&other, &[], &[]).unwrap();
    assert_eq!(
        progress(&store, &first)["dependents"]["states"][0]["blocked"],
        "this"
    );
    assert_eq!(progress(&store, &dependent)["blockers"]["done"], 1);
    assert_ne!(
        revision(),
        before,
        "a peer's new progress must be published"
    );

    first = store.load_tracker_task(&first.id).unwrap().unwrap();
    first.status = "done".into();
    store.save_tracker_task_activity(&first, &[], &[]).unwrap();
    dependent = store.load_tracker_task(&dependent.id).unwrap().unwrap();
    dependent.status = "in_progress".into();
    store
        .save_tracker_task_activity(&dependent, &[], &[])
        .unwrap();
    assert_eq!(
        progress(&store, &first)["dependents"]["states"],
        json!([{"status":"in_progress"}])
    );

    store
        .edit_waiting_on(
            &dependent.project_path,
            &dependent.id,
            &[],
            &[first.id.clone(), other.id.clone()],
            &Actor::User,
            support::NOW,
        )
        .unwrap();
    for task in [&first, &other, &dependent] {
        assert!(row(&store, task).get("progress").is_none());
    }
}

#[test]
fn compact_progress_counts_a_task_in_review_as_under_way() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let blocker = store.create_tracker_task(draft("blocker"), &[]).unwrap();
    let dependent = store.create_tracker_task(draft("dependent"), &[]).unwrap();
    link(&store, &dependent, std::slice::from_ref(&blocker.id));
    let mut blocker = store.load_tracker_task(&blocker.id).unwrap().unwrap();
    blocker.status = "in_review".into();
    store
        .save_tracker_task_activity(&blocker, &[], &[])
        .unwrap();
    assert_eq!(
        progress(&store, &dependent)["blockers"],
        json!({"done":0,"total":1,"states":[{"status":"in_progress"}]})
    );
}
