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
    assert!(
        matches!(result, Err(StoreError::TaskRowChanged { .. })),
        "{result:?}"
    );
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
    let mut blocker = filed(&store, "Finished blocker");
    blocker.status = "done".into();
    store
        .save_tracker_task_activity(&blocker, &[], &[])
        .unwrap();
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
    store
        .save_tracker_task_activity(&blocker, &[], &[])
        .unwrap();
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
    assert!(store
        .apply_task_stall_sweep(PROJECT, &facts, &changes, at)
        .unwrap());
    assert_eq!(load(&store, &task.id).stalled.as_deref(), Some(at));
    assert_stale_save_refused(&store, stale);
}

fn sync_revision(store: &Store, task_id: &str) -> i64 {
    store
        .connection()
        .query_row(
            "SELECT seq FROM sync_revisions WHERE entity_kind='task' AND entity_key=?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn task_row_version_tracks_private_writes_without_publishing_a_sync_revision() {
    let (_dir, store) = open_store();
    let mut task = filed(&store, "Availability is private");
    let agent = "synthetic-agent";
    task.identities.insert(
        agent.into(),
        crate::tracker::TaskAgentIdentity {
            agent_id: agent.into(),
            name: None,
            ordinal: None,
            project_role: None,
            workspace_id: None,
            workspace_name: None,
            provider: None,
            available: true,
        },
    );
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    let before = sync_revision(&store, &task.id);
    let stale = load(&store, &task.id);
    let mut current = stale.clone();
    current.identities.get_mut(agent).unwrap().available = false;
    store
        .save_tracker_task_activity(&current, &[], &[])
        .unwrap();
    assert!(!load(&store, &task.id).identities[agent].available);
    assert_eq!(sync_revision(&store, &task.id), before);
    assert_stale_save_refused(&store, stale);
}

#[test]
fn task_row_version_quiet_append_preserves_edits_and_deduplicates() {
    let (_dir, store) = open_store();
    let task = filed(&store, "Linked task");
    let reclaim_read = load(&store, &task.id);
    let mut edited = load(&store, &task.id);
    edited.title = "Renamed while reclaim runs".into();
    store.save_tracker_task_activity(&edited, &[], &[]).unwrap();
    let saved = load(&store, &task.id);
    let event = TaskEvent::new(
        &reclaim_read.id,
        Actor::Build,
        TaskEventKind::WorkspaceReclaimed,
        serde_json::json!({"workspace_id":"fixture"}),
        NOW,
    );
    for _ in 0..2 {
        store.append_tracker_task_event(&event).unwrap();
    }
    assert_eq!(load(&store, &task.id), saved);
    assert_eq!(saved.title, "Renamed while reclaim runs");
    let timeline = store.load_tracker_timeline(&task.id).unwrap();
    assert_eq!(
        timeline
            .iter()
            .filter(|entry| matches!(entry,
                TimelineEntry::Event(saved) if saved.id == event.id
            ))
            .count(),
        1
    );
    store
        .delete_tracker_tasks_of_project(PROJECT, |_| Ok(()))
        .unwrap();
    let error = store.append_tracker_task_event(&event).unwrap_err();
    assert_eq!(error.to_string(), format!("unknown task_id: {}", task.id));
    assert!(store.load_tracker_timeline(&task.id).unwrap().is_empty());
}

#[test]
fn task_row_version_migration_accepts_previous_insert_and_update_sql() {
    let (dir, store) = open_store();
    let old_row = filed(&store, "Database from the previous version");
    store
        .connection()
        .execute_batch(
            "DROP TRIGGER tracker_task_row_version;
         ALTER TABLE tracker_tasks DROP COLUMN row_version;",
        )
        .unwrap();
    drop(store);

    let migrated = Store::new(dir.path()).unwrap();
    let stale = load(&migrated, &old_row.id);
    let mut rollback_insert = drafted("Filed during rollback");
    rollback_insert.number = 2;
    // The previous binary's write statements do not bind a row version.
    {
        let db = migrated.connection();
        db.execute(
            "INSERT INTO tracker_tasks (id,project_key,number,state,status,created_at,updated_at,record)
             VALUES (?1,?2,?3,'open','backlog',?4,?4,?5)",
            rusqlite::params![
                rollback_insert.id,
                rollback_insert.project_path,
                rollback_insert.number as i64,
                NOW,
                serde_json::to_string(&rollback_insert).unwrap()
            ],
        ).unwrap();
        db.execute(
            "UPDATE tracker_tasks SET record=json_set(record,'$.title','Edited during rollback') WHERE id=?1",
            [&old_row.id],
        ).unwrap();
    }
    drop(migrated);

    let rolled_forward = Store::new(dir.path()).unwrap();
    assert_eq!(
        load(&rolled_forward, &rollback_insert.id).title,
        "Filed during rollback"
    );
    assert_eq!(
        load(&rolled_forward, &old_row.id).title,
        "Edited during rollback"
    );
    assert_stale_save_refused(&rolled_forward, stale);
}

#[test]
fn task_row_version_refuses_a_sweep_observed_before_a_body_edit() {
    let (_dir, store) = open_store();
    let mut task = filed(&store, "Active task");
    task.status = "in_progress".into();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    let facts = store.task_stall_facts(PROJECT).unwrap();
    let mut task = load(&store, &task.id);
    task.body = "An edit that leaves the stall digest otherwise identical".into();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    let changed = store
        .apply_task_stall_sweep(
            PROJECT,
            &facts,
            &[TaskStallChange {
                task_id: task.id.clone(),
                idle_secs: Some(7_500),
            }],
            "2026-08-24T12:00:00Z",
        )
        .unwrap();
    assert!(!changed);
    assert!(load(&store, &task.id).stalled.is_none());
}
