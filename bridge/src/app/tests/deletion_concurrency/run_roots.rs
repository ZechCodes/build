use super::*;
use crate::app::runtime::deferred::ReadSubject;
use crate::app::DeferredJob;
use crate::orchestrator::ActiveRun;

fn run_only_checkout(app: &mut AppState, project: &str) -> PathBuf {
    let root = app
        .project_worktrees_root(project)
        .join("run-only-checkout");
    std::fs::create_dir_all(&root).unwrap();
    let id = "run-only-checkout";
    let mut run = ActiveRun::workspace_conversation(
        crate::run::RunId::new(id),
        id.into(),
        root.clone(),
        crate::models::ModelChoice::default(),
    );
    run.adopted = false;
    app.projects.bind_entity(id.into(), project.into());
    app.finish_run_mutation(id.into(), run).unwrap();
    root
}

fn conversation_scratch(app: &mut AppState, project: &str) -> PathBuf {
    let conversation = call(
        app,
        "project.ensure_conversation",
        json!({ "project_id": project }),
    );
    let run = conversation["run_id"].as_str().unwrap();
    app.runs[run].worktree.path.clone()
}

fn defer_checkout_read(app: &mut AppState, root: &Path) -> DeferredJob {
    let reply = app.defer_read(
        ReadSubject::Unpublished {
            repo_path: root.to_owned(),
        },
        None,
    );
    app.claim_returned(reply)
}

fn assert_read_refused(app: &mut AppState, path: &Path) {
    let read = defer_checkout_read(app, path);
    let denied = app.apply_deferred("git.changeset_diff", &Value::Null, read.run());
    assert_eq!(denied.unwrap_err(), crate::reclaim::BUSY, "{path:?}");
    assert!(path.is_dir());
}

fn finish_deletion(app: &mut AppState, params: &Value, mut next: DeferredJob) {
    loop {
        match app.apply_deferred_stage("project.delete", params, next.run()) {
            crate::app::DeferredNext::Again(job) => next = job,
            crate::app::DeferredNext::Answered(result) => {
                assert_eq!(result.unwrap()["deleted"], true);
                return;
            }
        }
    }
}

#[test]
fn project_deletion_run_roots_conflict_with_an_earlier_read() {
    for recorded in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        if !recorded {
            app.store = None;
        }
        let checkout = run_only_checkout(&mut app, &project);
        let scratch = conversation_scratch(&mut app, &project);
        let params = json!({"project_id":project,"confirm":true});

        for path in [checkout, scratch] {
            let read = defer_checkout_read(&mut app, &path);
            let denied = app.project_delete(&params);
            assert_eq!(denied.unwrap_err(), crate::reclaim::BUSY, "{path:?}");
            drop(read);
        }
        call(&mut app, "project.delete", params);
    }
}

#[test]
fn project_deletion_run_roots_refuse_late_reads() {
    for recorded in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        if !recorded {
            app.store = None;
        }
        let checkout = run_only_checkout(&mut app, &project);
        let scratch = conversation_scratch(&mut app, &project);
        let params = json!({"project_id":project,"confirm":true});
        let (accepted, work) = app.dispatch_deferring("project.delete", &params);
        assert!(accepted.is_ok(), "{accepted:?}");

        assert_read_refused(&mut app, &checkout);
        assert_read_refused(&mut app, &scratch);
        let mut next = work.unwrap();
        if recorded {
            next = record_deletion(&mut app, &params, next);
            assert_read_refused(&mut app, &checkout);
            assert_read_refused(&mut app, &scratch);
        }
        finish_deletion(&mut app, &params, next);
    }
}

fn record_deletion(app: &mut AppState, params: &Value, preparation: DeferredJob) -> DeferredJob {
    assert!(!app.project_deletion_provisional.is_empty());
    let crate::app::DeferredNext::Again(next) =
        app.apply_deferred_stage("project.delete", params, preparation.run())
    else {
        panic!("recorded deletion must continue after saving its plan");
    };
    assert!(app.project_deletion_provisional.is_empty());
    assert_eq!(app.project_deletion_records().unwrap()[0].phase, "prepared");
    next
}

#[tokio::test]
async fn project_deletion_run_roots_refuse_late_recovery_from_another_owner() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let checkout = run_only_checkout(&mut app, &project);
    let sibling = app.add_environment_sibling_for_test(&project);
    let id = "run-recovering-sibling";
    let recovered = ActiveRun::workspace_conversation(
        crate::run::RunId::new(id),
        id.into(),
        checkout,
        crate::models::ModelChoice::default(),
    );
    app.projects.bind_entity(id.into(), sibling);
    app.finish_run_mutation(id.into(), recovered).unwrap();
    assert!(app.committed_run_snapshot(id).is_some());
    app.restored_recovery.deferred.insert(id.into());
    app.hold_run_recovery_for_test(id);
    let state = app.shared();
    let params = json!({"project_id":project,"confirm":true});
    let preparation = {
        let mut app = state.lock().unwrap();
        let (result, preparation) = app.dispatch_deferring("project.delete", &params);
        assert!(result.is_ok(), "{result:?}");
        app.schedule_restored_run_recovery(None);
        assert!(!app.restored_recovery.in_flight.contains(id));
        preparation.unwrap()
    };
    let prepared = preparation.run();
    let mut app = state.lock().unwrap();
    let crate::app::DeferredNext::Again(_retirement) =
        app.apply_deferred_stage("project.delete", &params, prepared)
    else {
        panic!("recorded deletion must continue after saving its plan");
    };
    assert!(app.project_deletion_provisional.is_empty());
    app.schedule_restored_run_recovery(None);
    assert!(!app.restored_recovery.in_flight.contains(id));
    assert!(app.restored_recovery.deferred.contains(id));
}

#[test]
fn project_deletion_run_roots_on_retry_come_from_the_recorded_plan() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let checkout = run_only_checkout(&mut app, &project);
    let params = json!({"project_id":project,"confirm":true});
    app.project_deletion_failure = Some("checkout");
    let failed = app.handle(req("project.delete", params.clone()));
    assert_eq!(failed["ok"], false, "{failed}");
    assert!(failed["error"]
        .as_str()
        .unwrap()
        .contains("injected project deletion checkout failure"));
    assert!(app.projects.get(&project).is_none());
    assert!(checkout.is_dir());
    app.project_deletion_failure = None;
    assert_read_refused(&mut app, &checkout);

    let earlier_lease = app.claim_filesystem_paths([checkout.as_path()]);
    let denied = app.project_delete(&params);
    assert_eq!(denied.unwrap_err(), crate::reclaim::BUSY);
    drop(earlier_lease);
    call(&mut app, "project.delete", params);
    assert!(!checkout.exists());
}

#[test]
fn deletion_preview_includes_legacy_checkout_and_refuses_a_linked_root() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, id) = tracked(root.path());
    let checkout = run_only_checkout(&mut app, &id);
    let params = json!({"project_id":id});
    let first = call(&mut app, "project.delete_preview", params.clone());
    assert_eq!(first["workspaces"][0]["unchecked"], true, "{first}");
    let outside = root.path().join("outside");
    std::fs::rename(&checkout, &outside).unwrap();
    std::os::unix::fs::symlink(&outside, &checkout).unwrap();
    let later = call(&mut app, "project.delete_preview", params);
    assert!(later["confirmation"].is_null(), "{later}");
    assert!(outside.exists());
}

#[tokio::test]
async fn deletion_preview_after_discovery_counts_the_owned_run_once_and_keeps_original() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, id) = tracked(root.path());
    let checkout = run_only_checkout(&mut app, &id);
    let source = app.projects.get(&id).unwrap().repo_path.clone();
    let state = app.shared();
    let mut app = state.lock().unwrap();
    let preview = call(
        &mut app,
        "project.delete_preview",
        json!({"project_id": id}),
    );
    assert_eq!(
        preview["workspaces"].as_array().unwrap().len(),
        1,
        "{preview}"
    );
    assert_eq!(preview["workspaces"][0]["id"], "run-only-checkout");
    assert_eq!(preview["workspaces"][0]["unchecked"], true);
    assert!(preview["confirmation"].is_string(), "{preview}");
    let kept = preview["kept_paths"].as_array().unwrap();
    assert!(kept.contains(&json!(source)));
    assert!(!kept.contains(&json!(checkout)));
}

#[tokio::test]
async fn deletion_preview_protects_a_sibling_using_the_same_legacy_root() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, id) = tracked(root.path());
    let checkout = run_only_checkout(&mut app, &id);
    let sibling = app.add_environment_sibling_for_test(&id);
    let other = "sibling-run";
    let alias = ActiveRun::workspace_conversation(
        crate::run::RunId::new(other),
        other.into(),
        checkout.clone(),
        crate::models::ModelChoice::default(),
    );
    app.projects.bind_entity(other.into(), sibling);
    app.finish_run_mutation(other.into(), alias).unwrap();
    let state = app.shared();
    let mut app = state.lock().unwrap();
    let preview = call(
        &mut app,
        "project.delete_preview",
        json!({"project_id": id}),
    );
    assert!(preview["confirmation"].is_null(), "{preview}");
    assert!(checkout.is_dir());
}
