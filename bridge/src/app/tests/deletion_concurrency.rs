//! Real routed requests beside cleanup; admission must never touch SQLite.
use super::environment_deletion::call;
use super::project_agent::workspace;
use super::tracker::{filed, tracked};
use super::workflow::lifecycle_offlock::frame_on_a_thread;
use super::*;
use crate::app::AppMutex;

mod run_roots;
mod workspace_removal;

#[test]
fn disjoint_workspace_deletes_publish_only_after_their_own_settle() {
    let sent_a = "2026-12-14T12:00:00Z";
    let sent_b = "2026-12-14T12:01:00Z";
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, first_project) = tracked(root.path());
    let second_repo = crate::git_fixture::init_repo_named(root.path(), "second");
    let second_project = app.add_project(second_repo, "main".into());
    let first = workspace(&mut app, &first_project, "Delete first");
    let second = workspace(&mut app, &second_project, "Delete second");
    let second_root = app.workspaces.get(&second).unwrap().root.clone();
    let run_a = save_workspace_message(&mut app, &first, sent_a);
    let run_b = save_workspace_message(&mut app, &second, sent_b);
    app.initialize_snapshot_projection();
    assert!(app.read_view.load().get("workspace.get", &second).is_some());

    let a = json!({ "workspace_id": first });
    let b = json!({ "workspace_id": second });
    let (admit_a, job_a) = app.dispatch_deferring("workspace.delete", &a);
    let (admit_b, job_b) = app.dispatch_deferring("workspace.delete", &b);
    assert!(admit_a.is_ok(), "{admit_a:?}");
    assert!(admit_b.is_ok(), "{admit_b:?}");
    let done_a = job_a.expect("first work runs off lock").run();
    let done_b = job_b.expect("second work runs off lock").run();
    assert!(
        !second_root.exists(),
        "both filesystem jobs ran before either settle"
    );

    let deleted_a = app.apply_deferred("workspace.delete", &a, done_a).unwrap();
    let during = app.read_view.load();
    let second_visible = during.get("workspace.get", &second).is_some();
    let second_registered = app.workspaces.get(&second).is_some();
    assert!(during.get("workspace.get", &first).is_none());
    assert!(app.workspaces.get(&first).is_none());
    assert!(
        app.runs.contains_key(&run_b),
        "second conversation settles with its own job"
    );
    assert!(!app.runs.contains_key(&run_a));
    let deleted_b = app.apply_deferred("workspace.delete", &b, done_b).unwrap();
    assert_eq!(deleted_a["deleted"], true, "{deleted_a:?}");
    assert_eq!(deleted_b["deleted"], true, "{deleted_b:?}");
    assert!(app.read_view.load().get("workspace.get", &second).is_none());
    assert!(app.workspaces.get(&second).is_none());
    assert!(!app.runs.contains_key(&run_b));

    let retained: Vec<_> = app
        .store
        .as_ref()
        .unwrap()
        .session_message_times()
        .unwrap()
        .into_iter()
        .filter_map(|(_, project, _, _, time)| project.map(|project| (project, time)))
        .collect();
    assert_eq!(
        (second_visible, second_registered, retained),
        (
            true,
            true,
            vec![
                (
                    first_project,
                    crate::session_summary::message_millis(sent_a).unwrap()
                ),
                (
                    second_project,
                    crate::session_summary::message_millis(sent_b).unwrap()
                ),
            ]
        )
    );
}

fn save_workspace_message(app: &mut AppState, workspace: &str, when: &str) -> String {
    let result = app
        .dispatch(
            "workspace.ensure_conversation",
            &json!({ "workspace_id": workspace }),
        )
        .unwrap();
    let run = result["run_id"].as_str().unwrap().to_owned();
    app.dispatch("agent.add", &json!({ "entity_id": run }))
        .unwrap();
    let mut active = app.take_run(&run).unwrap();
    active
        .agents
        .primary_mut()
        .unwrap()
        .thread
        .post_user("Keep this time", None, when);
    app.finish_run_mutation(run.clone(), active).unwrap();
    run
}

#[test]
fn project_deletion_cleanup_allows_sibling_rename_and_workspace_delete() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let sibling = app.add_environment_sibling_for_test(&project);
    let independent_repo = crate::git_fixture::init_repo_named(root.path(), "independent");
    let independent = app.add_project(independent_repo, "main".into());
    let own = workspace(&mut app, &project, "Delete this");
    let other = workspace(&mut app, &sibling, "Keep independent");
    let own_root = app.workspaces.get(&own).unwrap().root.clone();
    let other_root = app.workspaces.get(&other).unwrap().root.clone();
    app.config_path = Some(root.path().join("config.json"));
    app.persist();
    let (gate, handle) = OffLockGate::new();
    app.deletion_cleanup_gate = Some(gate);
    let shared = app.shared();
    let deleting = frame_on_a_thread(
        &shared,
        "delete",
        "project.delete",
        json!({"project_id":project,"confirm":true}),
    );
    handle.wait_for_arrival();
    assert!(own_root.exists());
    let refused = frame_on_a_thread(
        &shared,
        "own",
        "project.rename",
        json!({"project_id":project,"name":"Refuse"}),
    )
    .recv_timeout(Duration::from_secs(10))
    .unwrap();
    assert_eq!(refused["ok"], false, "target stays fenced: {refused}");
    let adopting = frame_on_a_thread(
        &shared,
        "adopt",
        "project.add_source",
        json!({"project_id":sibling,"path":own_root,"name":"Cannot acquire deleting files"}),
    )
    .recv_timeout(Duration::from_secs(10))
    .unwrap();
    assert_eq!(
        adopting["ok"], false,
        "captured paths stay fenced: {adopting}"
    );
    assert!(
        adopting["error"]
            .as_str()
            .unwrap()
            .contains("deletion-pending"),
        "{adopting}"
    );
    let renamed = frame_on_a_thread(
        &shared,
        "rename",
        "project.rename",
        json!({"project_id":sibling,"name":"Sibling renamed"}),
    )
    .recv_timeout(Duration::from_secs(10))
    .expect("rename completes during paused cleanup");
    let removed = frame_on_a_thread(
        &shared,
        "workspace",
        "workspace.delete",
        json!({"workspace_id":other}),
    )
    .recv_timeout(Duration::from_secs(10))
    .expect("unrelated workspace delete completes during paused cleanup");
    let linked_cut = frame_on_a_thread(
        &shared,
        "linked-cut",
        "workspace.create",
        json!({"project_id":sibling,"name":"Shared source cut","isolation":"worktree"}),
    )
    .recv_timeout(Duration::from_secs(10))
    .expect("a cut from the shared source is refused during cleanup");
    let created = frame_on_a_thread(
        &shared,
        "create",
        "workspace.create",
        json!({"project_id":independent,"name":"Created during cleanup","isolation":"worktree"}),
    )
    .recv_timeout(Duration::from_secs(10))
    .expect("unrelated creation completes during cleanup");
    handle.release();
    let result = deleting.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(renamed["ok"], true, "{renamed}");
    assert_eq!(removed["ok"], true, "{removed}");
    assert_eq!(linked_cut["error_code"], "busy", "{linked_cut}");
    assert_eq!(created["ok"], true, "{created}");
    assert!(Path::new(created["result"]["root"].as_str().unwrap()).exists());
    assert_eq!(result["ok"], true, "{result}");
    assert!(!own_root.exists());
    assert!(!other_root.exists());
    let mut app = shared.lock().unwrap();
    assert_eq!(app.project(&sibling).unwrap().name, "Sibling renamed");
    let config: Value =
        serde_json::from_slice(&std::fs::read(root.path().join("config.json")).unwrap()).unwrap();
    assert!(config["projects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == sibling && p["name"] == "Sibling renamed"));
    call(&mut app, "project.list", json!({}));
}

#[test]
fn project_deletion_admission_is_sql_free_with_and_without_fences() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let task = filed(&mut app, &project, "Admission");
    let sibling = app.add_environment_sibling_for_test(&project);
    let other = filed(&mut app, &sibling, "Sibling");
    let store = app.store.as_ref().unwrap().clone();
    let alert =
        super::project_archive::alert_on(&app, &app.project(&project).unwrap().project_key, &task);
    let before = store.alert_row_queries();
    assert!(store.load_alert(&alert).unwrap().is_some());
    assert_eq!(store.alert_row_queries(), before + 1);
    let mut reads = Vec::new();
    for pending in [false, true] {
        if pending {
            app.project_deletion_failure = Some("config");
            let refused = app.handle(req(
                "project.delete",
                json!({"project_id":project,"confirm":true,"tasks":"delete"}),
            ));
            assert_eq!(refused["ok"], false);
        }
        store
            .task_authority_queries
            .store(0, std::sync::atomic::Ordering::Relaxed);
        let shared = Arc::new(AppMutex::new(app));
        {
            let app = shared.lock().unwrap();
            for method in ["alerts.answer", "alerts.clear"] {
                let before = store.alert_row_queries();
                let result = app.guard_archived_rpc(method, &json!({"alert_id":alert}));
                reads.push((pending, method, store.alert_row_queries() - before));
                assert_eq!(result.is_err(), pending, "{method}, pending={pending}");
            }
            let result = app.guard_archived_rpc("tasks.comment", &json!({"task_id":task["id"]}));
            assert_eq!(result.is_err(), pending);
            assert!(app
                .guard_archived_rpc("tasks.comment", &json!({"task_id":other["id"]}))
                .is_ok());
            assert_eq!(
                store
                    .task_authority_queries
                    .load(std::sync::atomic::Ordering::Relaxed),
                0,
                "RPC admission queried SQLite under the app lock, pending={pending}"
            );
        }
        app = Arc::try_unwrap(shared).ok().unwrap().into_state();
    }
    assert!(
        reads.iter().all(|(_, _, count)| *count == 0),
        "SQLite reads under app lock: {reads:?}"
    );
}

#[test]
fn alert_admission_fails_closed_on_missing_project_context() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let task = filed(&mut app, &project, "Missing ownership");
    let alert =
        super::project_archive::alert_on(&app, &app.project(&project).unwrap().project_key, &task);
    let store = app.store.as_ref().unwrap().clone();
    store
        .writer()
        .durable_transaction_with_barrier(
            |tx| {
                tx.execute("UPDATE alerts SET context='{}' WHERE id=?1", [&alert])?;
                Ok::<_, crate::store::StoreError>(())
            },
            |_, _| Ok(()),
        )
        .unwrap();

    let shared = AppMutex::new(app);
    let app = shared.lock().unwrap();
    let before = store.alert_row_queries();
    for method in ["alerts.answer", "alerts.clear"] {
        assert!(app
            .guard_archived_rpc(method, &json!({"alert_id":alert}))
            .is_err());
    }
    assert_eq!(store.alert_row_queries(), before);
}

#[test]
fn project_deletion_gate_releases_config_slot_after_claim_loss() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let sibling = app.add_environment_sibling_for_test(&project);
    let config_path = root.path().join("config.json");
    app.config_path = Some(config_path.clone());
    app.persist();
    let before = std::fs::read(&config_path).unwrap();
    let (gate, paused) = OffLockGate::new();
    app.config_persist_gate = Some(gate);
    app.config_persist_failure = Some(ConfigPersistStep::Write);
    let shared = app.shared();
    let deleting = frame_on_a_thread(
        &shared,
        "claim-loss",
        "project.delete",
        json!({"project_id":project,"confirm":true}),
    );
    paused.wait_for_arrival();
    {
        let mut app = shared.lock().unwrap();
        assert!(app.deletion_config_write);
        assert!(app.project_deletion_operations.remove(&project).is_some());
        app.config_persist_gate = None;
        app.config_persist_failure = None;
    }
    paused.release();
    let refused = deleting.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(
        refused["error"].as_str().unwrap().contains("claim changed"),
        "{refused}"
    );
    assert_eq!(std::fs::read(&config_path).unwrap(), before);
    {
        let app = shared.lock().unwrap();
        assert!(app.project(&project).is_some());
        assert!(
            !app.deletion_config_write,
            "lost claim left the global config slot reserved"
        );
    }
    let renamed = frame_on_a_thread(
        &shared,
        "rename-after-claim-loss",
        "project.rename",
        json!({"project_id":sibling,"name":"Still writable"}),
    )
    .recv_timeout(Duration::from_secs(10))
    .unwrap();
    assert_eq!(renamed["ok"], true, "{renamed}");
    let config: Value = serde_json::from_slice(&std::fs::read(config_path).unwrap()).unwrap();
    assert!(config["projects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == sibling && p["name"] == "Still writable"));
}
