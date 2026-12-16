use super::*;
use crate::store::TaskStallChange;

fn open_store() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    (dir, store)
}

fn load(store: &Store, id: &str) -> Task {
    store.load_tracker_task(id).unwrap().unwrap()
}

fn assert_stale_save_refused(store: &Store, mut stale: Task) {
    let saved = load(store, &stale.id);
    let before = store.load_tracker_timeline(&stale.id).unwrap();
    stale.body = "write from the old snapshot".into();
    let attempted = comment(&stale, "This comment must roll back", NOW);
    let result = store.save_tracker_task_activity(&stale, &[attempted], &[]);
    assert!(result.is_err(), "the stale write succeeded");
    assert_eq!(load(store, &stale.id), saved);
    assert_eq!(store.load_tracker_timeline(&stale.id).unwrap(), before);
}

#[test]
fn task_row_version_refuses_interleaved_whole_row_save() {
    let (_dir, store) = open_store();
    let task = filed(&store, "Original title");
    let stale = load(&store, &task.id);
    let mut first = load(&store, &task.id);
    first.title = "New title".into();
    store.save_tracker_task_activity(&first, &[], &[]).unwrap();
    assert_stale_save_refused(&store, stale);
    assert_eq!(load(&store, &task.id).title, "New title");
}

#[test]
fn task_row_version_refuses_save_after_waiting_on_graph_edit() {
    let (_dir, store) = open_store();
    let task = filed(&store, "Waiting task");
    let blocker = filed(&store, "Blocker");
    let stale = load(&store, &task.id);
    store
        .edit_waiting_on(PROJECT, &task.id, &[blocker.id], &[], &Actor::User, NOW)
        .unwrap();
    assert_stale_save_refused(&store, stale);
}

#[test]
fn task_row_version_refuses_save_after_waiting_on_reconciliation() {
    let (_dir, store) = open_store();
    let task = filed(&store, "Waiting task");
    let mut blocker = filed(&store, "Blocker");
    store
        .edit_waiting_on(
            PROJECT,
            &task.id,
            std::slice::from_ref(&blocker.id),
            &[],
            &Actor::User,
            NOW,
        )
        .unwrap();
    while store.reconcile_waiting_on(100).unwrap().pending {}
    let stale = load(&store, &task.id);
    blocker.status = "done".into();
    store.save_tracker_task_activity(&blocker, &[], &[]).unwrap();
    while store.reconcile_waiting_on(100).unwrap().pending {}
    assert!(!store.waiting_on_summary(PROJECT, &task.id).unwrap().blocked);
    assert_stale_save_refused(&store, stale);
}

#[test]
fn task_row_version_refuses_save_after_stall_marker() {
    let (_dir, store) = open_store();
    let task = filed(&store, "Active task");
    let mut active = load(&store, &task.id);
    active.status = "in_progress".into();
    store.save_tracker_task_activity(&active, &[], &[]).unwrap();
    let stale = load(&store, &task.id);
    let at = "2026-08-24T12:00:00Z";
    let changes = [TaskStallChange {
        task_id: task.id.clone(),
        idle_secs: Some(7_500),
    }];
    let facts = store.task_stall_facts(PROJECT).unwrap();
    assert!(store.apply_task_stall_sweep(PROJECT, &facts, &changes, at).unwrap());
    assert_eq!(load(&store, &task.id).stalled.as_deref(), Some(at));
    assert_stale_save_refused(&store, stale);
}
