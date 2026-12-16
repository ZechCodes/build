//! Interleaving tests for scoped tracker operations.

use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};

#[test]
#[should_panic(expected = "missing exclusive owner scope for Agent")]
fn task_authority_checks_the_agent_key_even_when_the_marker_is_absent() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, app, _) = super::tracker::tracked(home.path());
    let state = app.shared();
    let clock = state.lock().unwrap().frame_clock.clone();
    let wrong = OwnerChain {
        agent: Some("unrelated-agent".into()),
        ..OwnerChain::default()
    };
    let scope = ScopeSet::builder()
        .exclusive(&wrong, ScopeLevel::Agent)
        .build();
    let grant = state
        .scopes()
        .reserve("test.task_authority", scope, None)
        .unwrap();
    let timer = clock.frame("test.task_authority");
    let app = timer.lock_reserved(&state, grant);
    let _ = app.task_failure_operation("expected-agent");
}

#[test]
fn dismissing_an_ask_does_not_publish_its_dependency_peer() {
    use crate::tracker::{Actor, Task, TaskComment};

    const AT: &str = "2026-01-01T00:00:00Z";
    let home = tempfile::tempdir().unwrap();
    let (_repo, app, project) = super::tracker::tracked(home.path());
    let key = app.tracker_project_path(&project).unwrap();
    let store = app.tracker_store().unwrap();
    let mut draft = Task::drafted(&key, "Watched blocker", Actor::User, AT);
    draft.watched = true;
    let blocker = store.create_tracker_task(draft, &[]).unwrap();
    let task = store
        .create_tracker_task_waiting_on(
            Task::drafted(&key, "Task with ask", Actor::User, AT),
            &[],
            std::slice::from_ref(&blocker.id),
        )
        .unwrap();
    let comment: TaskComment = serde_json::from_value(serde_json::json!({
        "id": crate::tracker::new_comment_id(),
        "task_id": task.id,
        "author": {"kind": "agent", "agent_id": "asking-agent"},
        "body": "Is the task ready?",
        "mentions_user": true,
        "created_at": AT
    }))
    .unwrap();
    store
        .save_tracker_task_activity(&task, std::slice::from_ref(&comment), &[])
        .unwrap();

    let publication = store
        .dismiss_task_ask(&task.id, &comment.id)
        .unwrap()
        .unwrap();

    assert_eq!(publication.current.task.id, task.id);
    assert!(publication.current.ask_resolution.is_some());
    assert!(publication.related.is_empty());
    assert!(
        !store
            .load_tracker_comment(&comment.id)
            .unwrap()
            .unwrap()
            .ask_pending
    );
}

#[test]
fn task_ownership_snapshots_publish_creation_and_deletion() {
    use crate::app::scopes::ScopeKey;
    use crate::tracker::{Actor, Task};
    use serde_json::json;

    let home = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = super::tracker::tracked(home.path());
    app.initialize_read_context();
    let before = app.read_context.load_full().unwrap();
    let key = app.tracker_project_path(&project).unwrap();
    let store = app.tracker_store().unwrap().clone();
    let mut draft = Task::drafted(
        &key,
        "Watched prerequisite",
        Actor::User,
        "2026-01-01T00:00:00Z",
    );
    draft.watched = true;
    let prerequisite = store.create_tracker_task(draft, &[]).unwrap();
    let created = app.handle(super::req(
        "tasks.create",
        json!({"project_id": project, "title": "Following task", "waiting_on": [prerequisite.id]}),
    ));
    assert_eq!(created["ok"], true, "{created}");
    let id = created["result"]["task"]["id"].as_str().unwrap();
    let visible = app.read_context.load_full().unwrap();

    let independent = store
        .create_tracker_task(
            Task::drafted(
                &key,
                "Independent task",
                Actor::User,
                "2026-01-01T00:00:00Z",
            ),
            &[],
        )
        .unwrap();
    app.note_tasks_changed(&project, &independent.id);
    let after_single = app.read_context.load_full().unwrap();
    let deleted = app.handle(super::req(
        "project.delete",
        json!({"project_id": project, "confirm": true, "tasks": "delete"}),
    ));
    assert_eq!(deleted["ok"], true, "{deleted}");
    let after_delete = app.read_context.load_full().unwrap();

    for id in [id, &prerequisite.id, &independent.id] {
        let task = ScopeKey::Task(id.to_string());
        assert!(before.resolve_scope_owner(Some(&task), None).is_err());
        let owner = after_single.resolve_scope_owner(Some(&task), None).unwrap();
        assert_eq!(owner.project.as_deref(), Some(project.as_str()));
        assert_eq!(owner.task.as_deref(), Some(id));
        assert!(after_delete.resolve_scope_owner(Some(&task), None).is_err());
    }
    assert!(visible
        .resolve_scope_owner(Some(&ScopeKey::Task(id.to_string())), None)
        .is_ok());
    assert!(visible
        .resolve_scope_owner(Some(&ScopeKey::Task(prerequisite.id)), None)
        .is_ok());
    assert!(visible
        .resolve_scope_owner(Some(&ScopeKey::Task(independent.id)), None)
        .is_err());
}
