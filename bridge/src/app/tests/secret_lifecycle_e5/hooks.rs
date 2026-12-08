use super::*;

#[test]
fn e5_reset_conversation_retires_edited_generation_and_preserves_successor() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let b = f.worker(&a.caller.owner_id);
    let (grant, scope) = a.scope();
    let edited = f.stage(&a, grant.clone(), ORIGINAL);
    f.post(&a, &edited);
    f.rotate(&edited, &scope);
    let moved = f.stage(&a, grant, ORIGINAL);
    f.post(&a, &moved);
    let successor = f.move_grant(&moved, &scope, &b.scope().1);
    assert_eq!(a.get(&edited).unwrap(), EDITED);
    assert_eq!(b.get(&successor).unwrap(), EDITED);

    let old = &a.caller;
    f.call(
        "conversation.reset",
        json!({
            "project_id":f.project,"entity_id":old.owner_id,"agent_id":old.agent_id,
            "conversation_id":old.conversation_id,"expected_thread_id":old.thread_id
        }),
    );
    a.denied(&edited, "unauthorized");
    let fresh = f.issue(&f.project, &old.owner_id, &old.agent_id);
    assert_ne!(fresh.caller.generation, old.generation);
    fresh.denied(&edited, "secret_unavailable");
    assert_eq!(b.get(&successor).unwrap(), EDITED);
    f.audit(&edited, "revoked");
}

#[test]
fn e5_remove_recipient_retires_destination_grants_and_keeps_project() {
    let f = Fixture::new();
    let coordinator = f.coordinator(&f.project);
    let worker = f.worker(&coordinator.caller.owner_id);
    let (grant, source) = f.project_scope();
    let kept = f.attach(&coordinator, grant.clone());
    f.rotate(&kept, &source);
    let roster_grant = f.move_grant(&f.attach(&coordinator, grant), &source, &worker.scope().1);
    assert_eq!(worker.get(&roster_grant).unwrap(), EDITED);

    f.call(
        "agent.remove",
        json!({"entity_id":worker.caller.owner_id,"agent_id":worker.caller.agent_id}),
    );
    worker.denied(&roster_grant, "unauthorized");
    f.audit(&roster_grant, "revoked");

    assert_eq!(coordinator.get(&kept).unwrap(), EDITED);
    f.audit(&kept, "released");
}

#[test]
fn e5_remove_owner_retires_destination_grants_and_keeps_project() {
    let f = Fixture::new();
    let coordinator = f.coordinator(&f.project);
    let (grant, source) = f.project_scope();
    let kept = f.attach(&coordinator, grant.clone());
    f.rotate(&kept, &source);
    let workspace = project_agent::workspace(&mut f.app.lock().unwrap(), &f.project, "E5 owner");
    let result = f.call(
        "workspace.ensure_conversation",
        json!({"workspace_id":workspace}),
    );
    let owner = result["run_id"].as_str().unwrap();
    let recipient = f.worker(owner);
    let old = f.attach(&coordinator, grant);
    let successor = f.move_grant(&old, &source, &recipient.scope().1);
    f.rotate(&successor, &recipient.scope().1);
    assert_eq!(recipient.get(&successor).unwrap(), EDITED);
    f.call("workspace.delete", json!({"workspace_id":workspace}));
    recipient.denied(&successor, "unauthorized");
    f.audit(&successor, "revoked");
    assert_eq!(coordinator.get(&kept).unwrap(), EDITED);
    f.audit(&kept, "released");
}

#[test]
fn e5_archive_restore_fences_edits_and_releases_but_preserves_live_grants() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let b = f.sibling();
    let (grant, source) = f.project_scope();
    let edited = f.attach(&a, grant.clone());
    f.rotate(&edited, &source);
    let revoke = f.attach(&a, grant.clone());
    f.rotate(&revoke, &source);
    let shared = f.move_grant(&f.attach(&a, grant), &source, &f.environment_scope().1);
    assert_eq!(a.get(&edited).unwrap(), EDITED);

    f.call("project.archive", json!({"project_id":f.project}));
    assert_archived(&f, &a, &b, &edited, &shared, &source);
    f.app.lock().unwrap().dispatch_api_with_context(
        "secrets.revoke",
        &json!({"scope":{"project_id":f.project},"secret_id":revoke,"operation_id":Uuid::new_v4().to_string()}),
        Some(&CallContext::from_request(&device_user())),
    ).unwrap();
    f.audit(&revoke, "revoked");

    f.call("project.restore", json!({"project_id":f.project}));
    assert_eq!(a.get(&edited).unwrap(), EDITED);
    assert_eq!(a.get(&shared).unwrap(), EDITED);
    a.denied(&revoke, "secret_revoked");
    f.audit(&revoke, "secret_revoked");
}

fn assert_archived(
    f: &Fixture,
    a: &Session,
    b: &Session,
    edited: &str,
    shared: &str,
    source: &EditSelector,
) {
    a.denied(edited, "project_archived");
    assert_last_audit(f, a, "unavailable", "secret_unavailable");
    a.denied(shared, "project_archived");
    assert!(matches!(
        f.edit(edited, source, None, Some(ORIGINAL)),
        Err(SecretError::ProjectArchived)
    ));
    assert_eq!(b.get(shared).unwrap(), EDITED);
    f.audit(shared, "released");
}

#[test]
fn e5_delete_project_retires_edited_and_agent_grants_but_keeps_environment_successor() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let b = f.sibling();
    let (grant, source) = f.project_scope();
    let edited = f.attach(&a, grant.clone());
    f.rotate(&edited, &source);
    let agent = f.move_grant(&f.attach(&a, grant.clone()), &source, &a.scope().1);
    let shared = f.move_grant(&f.attach(&a, grant), &source, &f.environment_scope().1);
    assert_eq!(a.get(&edited).unwrap(), EDITED);
    assert_eq!(a.get(&agent).unwrap(), EDITED);
    assert_eq!(a.get(&shared).unwrap(), EDITED);

    interrupt_project_delete_after_retirement(&f, [&edited, &agent]);
    f.call(
        "project.delete",
        json!({"project_id":f.project,"confirm":true}),
    );
    for id in [&edited, &agent] {
        a.denied(id, "unauthorized");
        f.audit(id, "revoked");
        b.denied(id, "secret_unavailable");
    }
    assert_eq!(b.get(&shared).unwrap(), EDITED);
}

fn interrupt_project_delete_after_retirement(f: &Fixture, retired: [&str; 2]) {
    let config = f.root.path().join("config.json");
    let saved = std::fs::read(&config).unwrap();
    let params = json!({"project_id":f.project,"confirm":true});
    let failed = {
        let mut app = f.app.lock().unwrap();
        app.project_deletion_failure = Some("config");
        let failed = app.handle(req("project.delete", params));
        app.project_deletion_failure = None;
        failed
    };
    assert_eq!(failed["ok"], false, "{failed}");
    assert!(failed["error"]
        .as_str()
        .unwrap()
        .contains("injected project deletion config failure"));
    assert_eq!(std::fs::read(config).unwrap(), saved);
    for id in retired {
        f.audit(id, "revoked");
    }
}

#[test]
fn e5_delete_environment_commits_retirement_before_removing_registration() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let (grant, scope) = f.environment_scope();
    let edited = f.attach(&a, grant);
    f.rotate(&edited, &scope);
    let (project_grant, project_scope) = f.project_scope();
    let moved = f.move_grant(&f.attach(&a, project_grant), &project_scope, &scope);
    assert_eq!(a.get(&edited).unwrap(), EDITED);
    assert_eq!(a.get(&moved).unwrap(), EDITED);

    let EditSelector::Environment { environment_id } = scope else {
        unreachable!()
    };
    let config = f.root.path().join("config.json");
    let before_delete = std::fs::read(&config).unwrap();
    f.call(
        "project.delete",
        json!({"project_id":f.project,"confirm":true}),
    );
    refuse_environment_retirement(&f, &environment_id, &edited);
    f.call(
        "environment.delete",
        json!({"environment_id":environment_id}),
    );
    assert!(f
        .app
        .lock()
        .unwrap()
        .projects
        .environment(&environment_id)
        .is_none());

    // Reopen the same database with a saved registration to eliminate the
    // membership fence as the cause of the denial.
    let f = f.restart(|root| std::fs::write(root.join("config.json"), before_delete).unwrap());
    let a = f.coordinator(&f.project);
    for id in [&edited, &moved] {
        f.audit(id, "revoked");
        a.denied(id, "secret_revoked");
    }
}

fn refuse_environment_retirement(f: &Fixture, environment: &str, id: &str) {
    let config = f.root.path().join("config.json");
    let saved = std::fs::read(&config).unwrap();
    f.store()
        .writer_for_test()
        .execute_batch(
            "CREATE TEMP TRIGGER refuse_e5_retirement BEFORE UPDATE OF revoked_at ON secret_records
         WHEN OLD.grant_scope='environment' AND NEW.revoked_at IS NOT NULL
         BEGIN SELECT RAISE(ABORT,'synthetic environment retirement failure'); END;",
        )
        .unwrap();
    let reply = f.app.lock().unwrap().handle(req(
        "environment.delete",
        json!({"environment_id":environment}),
    ));
    assert_eq!(reply["ok"], false, "{reply}");
    assert!(f
        .app
        .lock()
        .unwrap()
        .projects
        .environment(environment)
        .is_some());
    assert_eq!(std::fs::read(config).unwrap(), saved);
    assert_eq!(f.service().read(id).unwrap().as_bytes(), EDITED);
    f.store()
        .writer_for_test()
        .execute_batch("DROP TRIGGER refuse_e5_retirement")
        .unwrap();
}

#[test]
fn e5_delete_task_retires_edited_body_and_comment_and_keeps_unbound_successor() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let b = f.worker(&a.caller.owner_id);
    let (task, comment, body_id, comment_id) = task_with_grants(&f);
    let source = EditSelector::TaskAttachments {
        project_id: f.project.clone(),
    };
    f.rotate(&body_id, &source);
    f.rotate(&comment_id, &source);
    let moving_comment = add_comment(&f, &task);
    let moved = task_grant(&f, &task, Some(&moving_comment));
    let successor = f.move_grant(&moved, &source, &b.scope().1);
    for id in [&body_id, &comment_id] {
        assert_eq!(a.get(id).unwrap(), EDITED, "edited task attachment {id}");
    }
    assert_eq!(b.get(&successor).unwrap(), EDITED);

    let unlink = BlockedUnlink::new(&f, &body_id);
    let store = f.store();
    let project_key = store
        .load_tracker_task(&task)
        .unwrap()
        .unwrap()
        .project_path;
    store
        .delete_tracker_tasks_of_project(&project_key, |_| Ok(()))
        .unwrap();
    assert!(store.load_tracker_task(&task).unwrap().is_none());
    assert!(store.load_tracker_comment(&comment).unwrap().is_none());
    assert!(task_blob_present(&store, &body_id));
    drop(store);
    assert!(unlink.path.is_dir(), "the first unlink must fail");
    for id in [&body_id, &comment_id] {
        f.audit(id, "revoked");
        a.denied(id, "secret_revoked");
    }
    assert_eq!(b.get(&successor).unwrap(), EDITED);
    assert_task_cleanup_restarted(f, unlink, &body_id, &successor, &b.caller);
}

fn assert_task_cleanup_restarted(
    f: Fixture,
    unlink: BlockedUnlink,
    retired: &str,
    successor: &str,
    destination: &SecretCaller,
) {
    unlink.restore_ciphertext();
    let f = f.restart(|_| {});
    assert!(
        !unlink.path.exists(),
        "startup retries selected-version cleanup"
    );
    assert!(!task_blob_present(&f.store(), retired));
    let fresh = f.coordinator(&f.project);
    fresh.denied(retired, "secret_revoked");
    let recipient = f.issue(&f.project, &destination.owner_id, &destination.agent_id);
    assert_eq!(recipient.get(successor).unwrap(), EDITED);
    f.audit(retired, "revoked");
}

fn task_blob_present(store: &Store, id: &str) -> bool {
    store
        .writer()
        .task_secret_record(id)
        .unwrap()
        .unwrap()
        .record
        .blob_present
}

struct BlockedUnlink {
    path: std::path::PathBuf,
    encrypted: Vec<u8>,
    permissions: std::fs::Permissions,
}

impl BlockedUnlink {
    fn new(f: &Fixture, id: &str) -> Self {
        let selected = f
            .store()
            .writer()
            .secret_selected_version(id)
            .unwrap()
            .unwrap();
        let path = f.root.path().join("secrets").join(selected.physical_id);
        let encrypted = std::fs::read(&path).unwrap();
        let permissions = std::fs::metadata(&path).unwrap().permissions();
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        Self {
            path,
            encrypted,
            permissions,
        }
    }

    fn restore_ciphertext(&self) {
        std::fs::remove_dir(&self.path).unwrap();
        std::fs::write(&self.path, &self.encrypted).unwrap();
        std::fs::set_permissions(&self.path, self.permissions.clone()).unwrap();
    }
}

fn task_with_grants(f: &Fixture) -> (String, String, String, String) {
    let task = tracker::filed(&mut f.app.lock().unwrap(), &f.project, "Synthetic E5 task");
    let task = task["id"].as_str().unwrap().to_owned();
    let comment = add_comment(f, &task);
    (
        task.clone(),
        comment.clone(),
        task_grant(f, &task, None),
        task_grant(f, &task, Some(&comment)),
    )
}

fn add_comment(f: &Fixture, task: &str) -> String {
    let reply = f.call(
        "tasks.comment",
        json!({"task_id":task,"body":"Synthetic E5 comment"}),
    );
    reply["comment"]["id"].as_str().unwrap().to_owned()
}

pub(super) fn task_grant(f: &Fixture, task_id: &str, comment_id: Option<&str>) -> String {
    use crate::store::secrets::{TaskSecretCreator, TaskSecretOwner};
    f.service().seed_task_grant_with_ttl_for_test(
        &f.store(),
        &f.project,
        Some(TaskSecretOwner {
            project_id: &f.project,
            task_id,
            comment_id,
        }),
        TaskSecretCreator::DeviceUser {
            id: "device_user".into(),
        },
        None,
    )
}

#[test]
fn e5_key_loss_retires_edited_and_moved_material_but_corruption_preserves_it() {
    let f = Fixture::new();
    let a = f.coordinator(&f.project);
    let (grant, scope) = f.project_scope();
    let edited = f.attach(&a, grant.clone());
    f.rotate(&edited, &scope);
    let moved = f.attach(&a, grant);
    let successor = f.move_grant(&moved, &scope, &f.environment_scope().1);
    let key = std::fs::read(f.root.path().join("secrets/vault.key")).unwrap();

    let f = assert_corrupt_key_preserves_grants(f, &edited, &successor);
    let f = f.restart(|root| std::fs::write(root.join("secrets/vault.key"), &key).unwrap());
    let a = f.coordinator(&f.project);
    assert_eq!(a.get(&edited).unwrap(), EDITED);
    assert_eq!(a.get(&successor).unwrap(), EDITED);

    let f = f.restart(|root| std::fs::remove_file(root.join("secrets/vault.key")).unwrap());
    let f = f.restart(|_| {});
    let a = f.coordinator(&f.project);
    a.denied(&moved, "secret_revoked");
    for id in [&edited, &successor] {
        assert_eq!(revocation(&f, id).as_deref(), Some("key_lost"));
        a.denied(id, "secret_unavailable");
        assert_last_audit(&f, &a, id, "secret_unavailable");
    }
    let (grant, _) = f.project_scope();
    assert_eq!(a.get(&f.attach(&a, grant)).unwrap(), ORIGINAL);
}

fn assert_corrupt_key_preserves_grants(f: Fixture, edited: &str, successor: &str) -> Fixture {
    let selection = |f: &Fixture, id| {
        f.store()
            .writer()
            .secret_selected_version(id)
            .unwrap()
            .unwrap()
    };
    let before = [selection(&f, edited), selection(&f, successor)];
    let f = f.restart(|root| {
        std::fs::write(root.join("secrets/vault.key"), b"corrupt synthetic key").unwrap()
    });
    let caller = f.coordinator(&f.project);
    for (id, version) in [edited, successor].into_iter().zip(before) {
        caller.denied(id, "secret_unavailable");
        assert_eq!(revocation(&f, id), None);
        assert!(selection(&f, id) == version);
        assert!(f
            .root
            .path()
            .join("secrets")
            .join(version.physical_id)
            .is_file());
    }
    assert_eq!(
        std::fs::read(f.root.path().join("secrets/vault.key")).unwrap(),
        b"corrupt synthetic key"
    );
    f
}

fn revocation(f: &Fixture, id: &str) -> Option<String> {
    f.store()
        .writer_for_test()
        .query_row(
            "SELECT revocation_reason FROM secret_records WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .unwrap()
}

pub(super) fn assert_last_audit(f: &Fixture, session: &Session, id: &str, outcome: &str) {
    let audit = f
        .store()
        .writer()
        .secret_audit_by_caller_page(&session.caller.agent_id, 0, 100)
        .unwrap();
    let last = audit
        .iter()
        .rev()
        .find(|row| row.secret_id == id)
        .unwrap_or_else(|| panic!("missing durable {outcome} audit for {id}"));
    assert_eq!(last.outcome, outcome);
    assert_eq!(last.project_id, session.caller.project_id);
    assert_eq!(last.agent_id, session.caller.agent_id);
    assert_eq!(last.session_incarnation, session.caller.session_incarnation);
    assert!(Uuid::parse_str(&last.request_id).is_ok());
}
