use super::*;
use crate::secrets::{SecretError, SecretService};
use crate::store::secrets::{TaskSecretCreator, TaskSecretOwner};
use crate::store::Store;

struct Grants {
    store: Store,
    service: SecretService,
    task: String,
    comment: String,
    body_grant: String,
    comment_grant: String,
}

fn seed(f: &mut Fixture, ttl_seconds: Option<i64>) -> Grants {
    let task = super::super::tracker::filed(&mut f.app, &f.project, "Synthetic project task");
    let task = task["id"].as_str().unwrap().to_owned();
    let reply = f.app.handle(req(
        "tasks.comment",
        json!({"task_id":task, "body":"Synthetic note"}),
    ));
    assert_eq!(reply["ok"], true, "{reply}");
    let comment = reply["result"]["comment"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let store = f.app.store.as_ref().unwrap().clone();
    let service = SecretService::open(f._state.path(), "synthetic-device", store.writer()).unwrap();
    f.app.secret_service = Some(service.clone());
    let bind = |comment_id| {
        service.seed_task_grant_with_ttl_for_test(
            &store,
            &f.project,
            Some(TaskSecretOwner {
                project_id: &f.project,
                task_id: &task,
                comment_id,
            }),
            TaskSecretCreator::DeviceUser {
                id: "device_user".into(),
            },
            ttl_seconds,
        )
    };
    let body_grant = bind(None);
    let comment_grant = bind(Some(comment.as_str()));
    Grants {
        store,
        service,
        task,
        comment,
        body_grant,
        comment_grant,
    }
}

#[test]
fn task_grant_retirement_real_project_delete_removes_history_and_keeps_sibling_stage() {
    let mut f = Fixture::new();
    let g = seed(&mut f, Some(10));
    let sibling = f.app.add_environment_sibling_for_test(&f.project);
    let sibling_stage = g.service.seed_task_grant_for_test(
        &g.store,
        &sibling,
        None,
        TaskSecretCreator::DeviceUser {
            id: "device_user".into(),
        },
    );
    let caller = f.launch().2;
    let project_stage = g.service.seed_task_grant_for_test(
        &g.store,
        &f.project,
        None,
        TaskSecretCreator::from_agent(&caller),
    );
    let reply = f.app.handle(req(
        "project.delete",
        json!({"project_id":f.project,"confirm":true,"tasks":"delete"}),
    ));
    assert_eq!(reply["ok"], true, "{reply}");
    assert!(g.store.load_tracker_task(&g.task).unwrap().is_none());
    assert!(g.store.load_tracker_comment(&g.comment).unwrap().is_none());
    for id in [&g.body_grant, &g.comment_grant, &project_stage] {
        let r = g
            .store
            .writer()
            .task_secret_record(id)
            .unwrap()
            .unwrap()
            .record;
        assert_eq!(r.revocation_reason.as_deref(), Some("revoked"));
        assert!(!r.blob_present);
    }
    let sibling = g
        .store
        .writer()
        .task_secret_record(&sibling_stage)
        .unwrap()
        .unwrap()
        .record;
    assert!(sibling.revoked_at.is_none() && sibling.blob_present);
}

#[test]
fn task_grant_release_archive_restore_and_close_reopen_keep_deadline() {
    let mut f = Fixture::new();
    (f.owner, f.agent) = super::super::project_agent::project_agent(&mut f.app, &f.project);
    let g = seed(&mut f, Some(10));
    let (authority, _, original) = f.launch();
    let request = "synthetic-request";
    assert!(g
        .service
        .release(&original, &g.comment_grant, request, || authority
            .revalidate(&original))
        .is_ok());
    let load = || {
        g.store
            .writer()
            .task_secret_record(&g.body_grant)
            .unwrap()
            .unwrap()
            .record
    };
    let before = load();
    for method in ["tasks.close", "tasks.reopen"] {
        let reply = f.app.handle(req(method, json!({"task_id": g.task})));
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(load(), before);
    }
    let archived = f
        .app
        .handle(req("project.archive", json!({"project_id":f.project})));
    assert_eq!(archived["ok"], true, "{archived}");
    assert!(matches!(
        g.service
            .release(&original, &g.body_grant, request, || true),
        Err(SecretError::ProjectArchived | SecretError::Unauthorized)
    ));
    let restored = f
        .app
        .handle(req("project.restore", json!({"project_id":f.project})));
    assert_eq!(restored["ok"], true, "{restored}");
    let (authority, _, fresh) = f.launch();
    assert!(g
        .service
        .release(&fresh, &g.body_grant, request, || authority
            .revalidate(&fresh))
        .is_ok());
    assert_eq!(load(), before);
}

#[test]
fn task_grant_release_app_minted_workspace_worker_keeps_access_after_reassignment() {
    let mut f = Fixture::new();
    let g = seed(&mut f, Some(10));
    let workspace =
        super::super::project_agent::workspace(&mut f.app, &f.project, "Synthetic worker");
    let ensured = f.app.handle(req(
        "workspace.ensure_conversation",
        json!({"workspace_id":workspace}),
    ));
    assert_eq!(ensured["ok"], true, "{ensured}");
    f.owner = ensured["result"]["run_id"].as_str().unwrap().into();
    let added = f.app.handle(req("agent.add", json!({"entity_id":f.owner})));
    assert_eq!(added["ok"], true, "{added}");
    f.agent = added["result"]["agent"]["id"].as_str().unwrap().into();
    let (authority, _, worker) = f.launch();
    let writer = g.store.writer();
    let before = writer
        .task_secret_record(&g.body_grant)
        .unwrap()
        .unwrap()
        .record;
    for assignee in [
        crate::tracker::Assignee::Agent {
            agent_id: worker.agent_id.clone(),
        },
        crate::tracker::Assignee::User,
    ] {
        let mut task = g.store.load_tracker_task(&g.task).unwrap().unwrap();
        task.assignee = Some(assignee);
        g.store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    }
    assert!(g
        .service
        .release(&worker, &g.body_grant, "synthetic-request", || authority
            .revalidate(&worker))
        .is_ok());
    assert_eq!(
        writer
            .task_secret_record(&g.body_grant)
            .unwrap()
            .unwrap()
            .record,
        before
    );
}

#[test]
fn task_grant_retirement_project_delete_keep_history_revokes_grants() {
    let mut f = Fixture::new();
    let g = seed(&mut f, Some(10));
    let reply = f.app.handle(req(
        "project.delete",
        json!({"project_id":f.project,"confirm":true}),
    ));
    assert_eq!(reply["ok"], true, "{reply}");
    assert!(g.store.load_tracker_task(&g.task).unwrap().is_some());
    assert!(g.store.load_tracker_comment(&g.comment).unwrap().is_some());
    for id in [&g.body_grant, &g.comment_grant] {
        let record = g
            .store
            .writer()
            .task_secret_record(id)
            .unwrap()
            .unwrap()
            .record;
        assert_eq!(record.revocation_reason.as_deref(), Some("revoked"));
        assert!(!record.blob_present);
    }
}

#[test]
fn task_grant_retirement_project_delete_retries_rolled_back_history() {
    let mut f = Fixture::new();
    let g = seed(&mut f, None);
    let staged = stage_unbound(&f, &g);
    let (authority, _, worker) = f.launch();
    let writer = g.store.writer();
    let load = |id| writer.task_secret_record(id).unwrap().unwrap().record;
    let no_ttl_grant = load(&g.body_grant);
    assert!(no_ttl_grant.context.ttl_seconds.is_none());
    assert!(no_ttl_grant.expires_at.is_none());
    assert!(g
        .service
        .release(&worker, &g.body_grant, "before-delete", || authority
            .revalidate(&worker))
        .is_ok());
    g.store
        .writer_for_test()
        .execute_batch(
            "CREATE TEMP TRIGGER refuse_task_history_checkpoint BEFORE UPDATE ON mutation_commands
         WHEN json_extract(NEW.record,'$.execution.phase')='history_removed'
         BEGIN SELECT RAISE(ABORT,'synthetic history checkpoint failure'); END;",
        )
        .unwrap();
    let params = json!({"project_id":f.project,"confirm":true,"tasks":"delete"});
    let failed = f.app.handle(req("project.delete", params.clone()));
    assert_history_checkpoint_rolled_back(&f, &g, &staged, &failed);
    assert!(matches!(
        g.service
            .release(&worker, &g.body_grant, "history-pending", || authority
                .revalidate(&worker)),
        Err(SecretError::Unauthorized)
    ));
    assert_eq!(load(&g.body_grant), no_ttl_grant);
    assert!(f
        ._state
        .path()
        .join("secrets")
        .join(&g.body_grant)
        .is_file());

    g.store
        .writer_for_test()
        .execute_batch("DROP TRIGGER refuse_task_history_checkpoint")
        .unwrap();
    let retried = f.app.handle(req("project.delete", params));
    assert_eq!(retried["ok"], true, "{retried}");
    assert!(g.store.load_tracker_task(&g.task).unwrap().is_none());
    assert!(g.store.load_tracker_comment(&g.comment).unwrap().is_none());
    for id in [&g.body_grant, &g.comment_grant] {
        let record = load(id);
        assert!(record.revoked_at.is_some() && !record.blob_present);
    }
}

fn assert_history_checkpoint_rolled_back(f: &Fixture, g: &Grants, staged: &str, failed: &Value) {
    assert_eq!(failed["ok"], false, "{failed}");
    assert!(
        failed["error"]
            .as_str()
            .unwrap()
            .contains("synthetic history checkpoint failure"),
        "{failed}"
    );
    assert!(f.app.project(&f.project).is_none());
    assert!(g.store.load_tracker_task(&g.task).unwrap().is_some());
    assert!(g.store.load_tracker_comment(&g.comment).unwrap().is_some());

    let writer = g.store.writer();
    let load = |id| writer.task_secret_record(id).unwrap().unwrap().record;
    let stage = load(staged);
    assert!(stage.revoked_at.is_some() && !stage.blob_present);
    for id in [&g.body_grant, &g.comment_grant] {
        let record = load(id);
        assert!(record.revoked_at.is_none() && record.blob_present);
    }
}

fn stage_unbound(f: &Fixture, g: &Grants) -> String {
    g.service.seed_task_grant_for_test(
        &g.store,
        &f.project,
        None,
        TaskSecretCreator::DeviceUser {
            id: "device_user".into(),
        },
    )
}

#[test]
fn task_grant_release_prepared_project_deletion_fences_callers_after_restart() {
    let mut f = Fixture::new();
    let g = seed(&mut f, None);
    let staged = stage_unbound(&f, &g);
    let (_, _, caller) = f.launch();
    let config = f._state.path().join("config.json");
    f.app.config_path = Some(config.clone());
    f.app.persist();
    f.app.project_deletion_failure = Some("config");
    let failed = f.app.handle(req(
        "project.delete",
        json!({"project_id":f.project,"confirm":true,"tasks":"delete"}),
    ));
    assert_eq!(failed["ok"], false, "{failed}");
    let stage = g
        .store
        .writer()
        .task_secret_record(&staged)
        .unwrap()
        .unwrap();
    assert_eq!(stage.record.revocation_reason.as_deref(), Some("revoked"));
    drop(g);
    drop(f.app);

    let root = f._state.path();
    let mut app = super::super::project_agent::rooted(root)
        .with_config(config)
        .unwrap()
        .with_task_store(root.join("store"))
        .unwrap();
    let record = app.project_deletion_records().unwrap().pop().unwrap();
    assert_eq!(record.phase, "prepared");
    assert!(record.tombstone.is_none());
    assert!(app.project(&f.project).is_some());
    assert!(!app.project_deletion_in_progress);
    app.initialize_read_context();
    assert!(!app
        .read_context
        .load_full()
        .unwrap()
        .validates_secret_caller(&caller));

    // The rebuilt address is valid in the absence of the recovered fence.
    app.project_deletion_fences.clear();
    app.publish_read_metadata_only();
    assert!(app
        .read_context
        .load_full()
        .unwrap()
        .validates_secret_caller(&caller));
}
