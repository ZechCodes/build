use super::*;

#[test]
fn comment_readers_upgrade_has_no_audience_for_legacy_or_rollback_rows() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = filed(&store, "History");
    let old = comment(&task, "Old", NOW);
    store
        .save_tracker_task_activity(&task, std::slice::from_ref(&old), &[])
        .unwrap();
    store
        .connection()
        .execute_batch(
            "DROP TABLE IF EXISTS tracker_comment_readers;
         DROP TABLE IF EXISTS tracker_comment_audiences;",
        )
        .unwrap();
    drop(store);

    let migrated = Store::new(dir.path()).unwrap();
    let rollback = comment(&task, "During rollback", NOW);
    migrated
        .connection()
        .execute(
            "INSERT INTO tracker_comments(id,task_id,created_at,record) VALUES(?1,?2,?3,?4)",
            rusqlite::params![
                rollback.id,
                task.id,
                NOW,
                serde_json::to_string(&rollback).unwrap()
            ],
        )
        .unwrap();
    drop(migrated);
    let store = Store::new(dir.path()).unwrap();
    let task = store.load_tracker_task(&task.id).unwrap().unwrap();
    let latest = comment(&task, "New", NOW);
    store
        .save_tracker_task_activity(&task, std::slice::from_ref(&latest), &[])
        .unwrap();
    let page = store.task_timeline_page(&task.id, None, 50).unwrap();
    assert_eq!(page.readers.len(), 1);
    assert!(page.readers[&latest.id].is_empty());
    let ids = vec![old.id, rollback.id, latest.id.clone()];
    assert_eq!(
        store
            .record_comment_reads(&task.id, "agent-2", "Reader", NOW, &ids)
            .unwrap(),
        std::slice::from_ref(&latest.id)
    );
    let page = store.task_timeline_page(&task.id, None, 50).unwrap();
    assert_eq!(page.readers.len(), 1);
    assert_eq!(page.readers[&latest.id][0].name, "Reader");
}

#[test]
fn comment_readers_batch_is_scoped_quiet_and_keeps_first_time_and_original_names() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let mut draft = drafted("Review");
    draft.trackers = vec!["agent-1".into(), "agent-2".into()];
    draft.identities.insert(
        "agent-2".into(),
        crate::tracker::TaskAgentIdentity {
            agent_id: "agent-2".into(),
            name: Some("Original".into()),
            project_role: None,
            ordinal: None,
            workspace_id: None,
            workspace_name: None,
            provider: None,
            available: true,
        },
    );
    let task = store.create_tracker_task(draft, &[]).unwrap();
    let comments = (0..200)
        .map(|_| comment(&task, "Words", NOW))
        .collect::<Vec<_>>();
    store
        .save_tracker_task_activity(&task, &comments, &[])
        .unwrap();
    let saved = store.load_tracker_task(&task.id).unwrap().unwrap();
    let timeline = store.load_tracker_timeline(&task.id).unwrap();
    let before = store.task_timeline_page(&task.id, None, 50).unwrap();
    assert_eq!(before.readers.len(), 50);
    let ids = comments
        .iter()
        .map(|row| row.id.clone())
        .collect::<Vec<_>>();
    check_first_reads(&store, &task.id, &ids);
    let page = store.task_timeline_page(&task.id, None, 50).unwrap();
    assert_eq!(page.timeline_read_through, before.timeline_read_through);
    for readers in page.readers.values() {
        assert_eq!(readers.len(), 1);
        assert_eq!(readers[0].agent_id, "agent-2");
        assert_eq!(readers[0].name, "Original");
        assert_eq!(readers[0].read_at.as_deref(), Some(NOW));
    }
    assert_eq!(store.load_tracker_task(&task.id).unwrap().unwrap(), saved);
    assert_eq!(store.load_tracker_timeline(&task.id).unwrap(), timeline);
    store
        .delete_tracker_tasks_of_project(PROJECT, |_| Ok(()))
        .unwrap();
    assert!(store.comment_readers(&[&ids[0]]).unwrap().is_empty());
}

fn check_first_reads(store: &Store, task_id: &str, ids: &[String]) {
    assert!(store
        .record_comment_reads(task_id, "agent-1", "Author", NOW, ids)
        .unwrap()
        .is_empty());
    assert!(store
        .record_comment_reads("other-task", "agent-2", "Reader", NOW, ids)
        .unwrap()
        .is_empty());
    let changes = store
        .record_comment_reads(task_id, "agent-2", "Renamed", NOW, ids)
        .unwrap();
    assert_eq!(changes.len(), 200);
    let writes = store.connection().total_changes();
    assert!(store
        .record_comment_reads(task_id, "agent-2", "Reader", "2026-12-01T01:02:03Z", ids)
        .unwrap()
        .is_empty());
    assert_eq!(writes, store.connection().total_changes());
}
