use super::*;
use crate::store::TaskStallChange;

const MARKED_AT: &str = "2026-08-22T12:00:00Z";
const COMMENTED_AT: &str = "2026-08-22T12:05:00Z";

fn mark(task: &Task) -> TaskStallChange {
    TaskStallChange {
        task_id: task.id.clone(),
        idle_secs: Some(7_500),
    }
}

fn active(store: &Store, parent: Option<&Task>) -> Task {
    let mut task = drafted("Active");
    task.status = "in_progress".into();
    task.links.parent_task_id = parent.map(|task| task.id.clone());
    task.watched = true;
    let created = created(&task);
    store.create_tracker_task(task, &[created]).unwrap()
}

#[test]
fn stored_task_stall_is_quiet_and_descendant_activity_clears_it() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let grandparent = active(&store, None);
    let parent = active(&store, Some(&grandparent));
    let child = active(&store, Some(&parent));
    assert!(store
        .task_stall_ancestor_ids(PROJECT, &child.id)
        .unwrap()
        .is_empty());
    let before = store.task_stall_facts(PROJECT).unwrap();
    assert!(store
        .apply_task_stall_sweep(PROJECT, &before, &[mark(&grandparent)], MARKED_AT)
        .unwrap());
    let marked = store.load_tracker_task(&grandparent.id).unwrap().unwrap();
    assert_eq!(marked.stalled.as_deref(), Some(MARKED_AT));
    assert_eq!(marked.updated_at, MARKED_AT);
    assert_quiet_stall_mark(&store, &marked);

    let said = comment(&child, "I picked this up", COMMENTED_AT);
    let (publication, _) = store
        .save_review_task_activity_observed(
            &child,
            std::slice::from_ref(&said),
            &[],
            &Actor::User,
            None,
            COMMENTED_AT,
        )
        .unwrap();
    assert_eq!(
        publication.stall_cleared_ancestors,
        vec![grandparent.id.clone()]
    );
    assert_eq!(
        store.task_stall_ancestor_ids(PROJECT, &child.id).unwrap(),
        vec![grandparent.id.clone()]
    );
    assert!(store
        .task_stall_ancestor_ids(PROJECT, &parent.id)
        .unwrap()
        .is_empty());
    assert!(publication
        .related
        .iter()
        .any(|row| row.task.id == grandparent.id));
    assert!(store
        .load_tracker_task(&grandparent.id)
        .unwrap()
        .unwrap()
        .stalled
        .is_none());
    let timeline = store.load_tracker_timeline(&grandparent.id).unwrap();
    assert!(timeline.iter().any(|entry| matches!(entry,
        TimelineEntry::Event(event) if event.kind == TaskEventKind::StallCleared && event.actor == Actor::Build)));
    assert_eq!(
        crate::tracker::summary::unread_since_mark(&marked, &timeline),
        0
    );
}

fn assert_quiet_stall_mark(store: &Store, marked: &Task) {
    let rows = store
        .read_task_projection(|read| {
            read.list_task_summary_candidates(PROJECT, None, 10)
                .map_err(|error| error.to_string())
        })
        .unwrap();
    assert_eq!(rows[2].row["stalled"], MARKED_AT);
    assert!(rows[0].row.get("stalled").is_none());
    let timeline = store.load_tracker_timeline(&marked.id).unwrap();
    let event = timeline
        .iter()
        .find_map(|entry| match entry {
            TimelineEntry::Event(event) if event.kind == TaskEventKind::Stalled => Some(event),
            _ => None,
        })
        .unwrap();
    assert_eq!(event.actor, Actor::Build);
    assert_eq!(event.payload["idle_secs"], 7_500);
    assert_eq!(
        crate::tracker::summary::unread_since_mark(marked, &timeline),
        0
    );
}

#[test]
fn stored_task_stall_writes_require_current_task_facts() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let task = active(&store, None);
    let before = store.task_stall_facts(PROJECT).unwrap();
    let said = comment(&task, "The sweep read before this comment", COMMENTED_AT);
    store
        .save_tracker_task_activity(&task, &[said], &[])
        .unwrap();
    assert!(!store
        .apply_task_stall_sweep(PROJECT, &before, &[mark(&task)], MARKED_AT)
        .unwrap());
    let after = store.task_stall_facts(PROJECT).unwrap();
    assert_eq!(
        after[0].last_activity_ms,
        crate::session_summary::message_millis(COMMENTED_AT).unwrap()
    );
    assert!(after[0].stalled.is_none());
}

#[test]
fn stored_task_stall_facts_keep_open_descendants_of_closed_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path()).unwrap();
    let ancestor = active(&store, None);
    let mut intermediate = active(&store, Some(&ancestor));
    let leaf = active(&store, Some(&intermediate));
    intermediate.state = TaskState::Closed;
    store
        .save_tracker_task_activity(&intermediate, &[], &[])
        .unwrap();
    let before = store.task_stall_facts(PROJECT).unwrap();
    assert_eq!(before.len(), 2);
    assert_eq!(before[1].id, leaf.id);
    assert_eq!(before[1].parent_id.as_deref(), Some(ancestor.id.as_str()));

    assert!(store
        .apply_task_stall_sweep(PROJECT, &before, &[mark(&ancestor)], MARKED_AT)
        .unwrap());
    let said = comment(&leaf, "Activity below a closed task", COMMENTED_AT);
    store
        .save_tracker_task_activity(&leaf, &[said], &[])
        .unwrap();
    assert!(store
        .load_tracker_task(&ancestor.id)
        .unwrap()
        .unwrap()
        .stalled
        .is_none());
}
