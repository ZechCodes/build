use super::{race_tests::BlockedService, *};
use crate::app::fs::service_test;

fn check_mutation_releases_app_state(method: &str) {
    let (dir, repo) = init_repo();
    let clock = FrameClock::reporting_to(Arc::new(|_| {}));
    let mut app = qa_state(&repo, dir.path());
    app.frame_clock = clock.clone();
    let project_id = app.project_at(0).id.clone();
    let sources = [crate::workspace::WorkspaceSource {
        id: "files".into(),
        name: "files".into(),
        mount: "files".into(),
        path: repo.clone(),
        is_git: false,
        base_branch: "main".into(),
    }];
    let workspace = app
        .workspaces
        .begin(&project_id, "filesystem service", &sources)
        .unwrap();
    let root = workspace.directories[0].path.clone();
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("notes.txt"), "before\n").unwrap();
    let scope = json!({"workspace_id": workspace.id, "source_id": "files"});
    let sender = SessionSender::detached("filesystem-service");
    let mut params = scope.clone();
    params["parent"] = json!("");
    params["name"] = json!("created");
    match method {
        "fs.mkdir" => {
            params = json!({"parent": root, "name": "created"});
        }
        "fs.write" => {
            params = scope.clone();
            params["path"] = json!("notes.txt");
            params["expected_revision"] = json!(crate::scoped_file::revision_hex(b"before\n"));
            params["content_b64"] = json!(b64encode(b"after\n"));
        }
        "fs.uploadBegin" => {
            params["size"] = json!(0);
        }
        "fs.uploadChunk" | "fs.uploadFinish" | "fs.uploadAbort" => {
            let begin = upload_call(
                &mut app,
                &sender,
                "fs.uploadBegin",
                json!({
                    "workspace_id": workspace.id, "source_id": "files",
                    "parent": "", "name": "uploaded",
                    "size": if method == "fs.uploadChunk" { 4 * 1_048_576 } else { 0 },
                }),
            );
            assert_eq!(begin["ok"], true, "{begin:?}");
            params = json!({"upload_id": begin["result"]["upload_id"]});
            if method == "fs.uploadChunk" {
                params["offset"] = json!(0);
                params["content_b64"] = json!(b64encode(&vec![0x9b; 4 * 1_048_576]));
            }
        }
        _ => (),
    }
    let mut finished = workspace.clone();
    finished.status = crate::workspace::WorkspaceStatus::Finished;
    finished.archived_at = Some("2026-10-21T00:00:00Z".into());
    std::fs::write(
        workspace.root.join(crate::workspace::MANIFEST_FILE),
        serde_json::to_vec_pretty(&finished).unwrap(),
    )
    .unwrap();
    app.workspaces.reload().unwrap();
    assert_eq!(
        app.workspaces.get(&workspace.id).unwrap().status,
        crate::workspace::WorkspaceStatus::Finished
    );
    let state = app.shared();
    let phases = clock.capture_phases();
    let service = BlockedService::start(AppState::handler(state.clone()), sender, method, params);
    // A legacy writer needs both the Device reservation and the app mutex.
    assert!(state.try_lock().is_ok(), "{method}: service held AppState");
    let response = service.finish();
    assert_eq!(response["ok"], true, "{method}: {response:?}");
    let samples = phases.snapshot();
    let refresh = &samples[method]["read_context.scope_owners.total"];
    let count = refresh["count"].as_u64().unwrap_or_default();
    if method == "fs.write" {
        assert!(
            count > 0,
            "missing scope owner refresh during settlement: {samples}"
        );
    }
    eprintln!(
        "{method} frame timing: {}",
        clock.stats()["methods"][method]
    );
}

#[test]
fn fs_mutations_release_app_state_during_service() {
    for method in [
        "fs.mkdir",
        "fs.write",
        "fs.createDirectory",
        "fs.createFile",
        "fs.uploadBegin",
        "fs.uploadChunk",
        "fs.uploadFinish",
        "fs.uploadAbort",
    ] {
        check_mutation_releases_app_state(method);
    }
}

#[test]
fn fs_write_releases_app_state_before_persisting_user_activity() {
    let (dir, repo) = init_repo();
    std::fs::write(repo.join("notes.md"), "git source\n").unwrap();
    let mut app = qa_state(&repo, dir.path());
    let project_id = app.project_at(0).id.clone();
    let clock = FrameClock::reporting_to(Arc::new(|_| {}));
    app.frame_clock = clock.clone();
    let store = app.store.as_ref().unwrap().clone();
    let (sync, gate) = crate::app::OffLockGate::new();
    {
        let writer = store.writer_for_test();
        let pause = std::cell::Cell::new(Some(sync));
        writer
            .create_scalar_function(
                "pause_user_session_write",
                0,
                rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                move |_| {
                    if let Some(gate) = pause.take() {
                        gate.arrive();
                    }
                    Ok(0)
                },
            )
            .unwrap();
        writer
            .execute_batch(
                "CREATE TEMP TRIGGER pause_user_session BEFORE INSERT ON meta
                 WHEN NEW.key = 'user_session' BEGIN SELECT pause_user_session_write(); END;",
            )
            .unwrap();
    }
    let state = app.shared();
    let handler = AppState::handler(state.clone());
    let mut params = project_file_params(&project_id, "source-1", "notes.md");
    params["expected_revision"] = json!(sha256_hex(b"git source\n"));
    let worker = std::thread::spawn(move || {
        handler.call(SessionSender::detached("writer"), req("fs.write", params))
    });
    gate.wait_for_arrival();
    let observed = state.try_lock().ok().map(|app| app.user_session());
    gate.release();
    let reply = worker.join().unwrap();
    eprintln!(
        "activity SQL paused: app_available={} {}",
        observed.is_some(),
        clock.stats()["methods"]["fs.write"]
    );
    assert_eq!(reply["ok"], true, "{reply}");
    assert!(observed.is_some(), "user activity SQL held the app lock");
    assert_eq!(store.load_user_session().unwrap(), observed);
}

#[test]
fn fs_write_succeeds_when_user_activity_persistence_fails() {
    let (dir, repo) = init_repo();
    let path = repo.join("notes.md");
    std::fs::write(&path, "before\n").unwrap();
    let app = qa_state(&repo, dir.path());
    let store = app.store.as_ref().unwrap().clone();
    let prior = store.load_user_session().unwrap();
    store
        .writer_for_test()
        .execute_batch(
            "CREATE TEMP TRIGGER refuse_user_session BEFORE INSERT ON meta
             WHEN NEW.key = 'user_session'
             BEGIN SELECT RAISE(ABORT, 'test user session failure'); END;",
        )
        .unwrap();
    let mut params = project_file_params(&app.project_at(0).id, "source-1", "notes.md");
    params["expected_revision"] = json!(sha256_hex(b"before\n"));
    let state = app.shared();
    let reply = call(&AppState::handler(state.clone()), "fs.write", params);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["result"]["revision"], sha256_hex(b"after\n"));
    assert_eq!(std::fs::read(&path).unwrap(), b"after\n");
    assert!(state
        .lock()
        .unwrap()
        .user_session()
        .last_activity_ms
        .is_some());
    assert_eq!(store.load_user_session().unwrap(), prior);
}

#[test]
fn deferred_file_stages_keep_the_original_result_type_check() {
    use crate::app::runtime::deferred::DeferredNext;
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let params = json!({"project_id":app.project_at(0).id});
    let (answer, job) = app.dispatch_deferring("git.status", &params);
    answer.unwrap();
    let done = job.unwrap().run();
    app.returned_work_probe = Some(crate::app::DeferredWork::External(Box::new(|| {
        Ok(json!({"branch":7}))
    })));
    let DeferredNext::Again(next) = app.apply_deferred_stage("git.status", &params, done) else {
        panic!("valid first stage did not continue");
    };
    let DeferredNext::Answered(answer) =
        app.apply_deferred_stage("git.status", &params, next.run())
    else {
        panic!("final stage did not answer");
    };
    assert!(
        answer.is_err(),
        "final stage lost the verb's result check: {answer:?}"
    );
    assert!(answer
        .unwrap_err()
        .contains("does not match the type api/v1 declares"));
}

fn activity_counter(dir: &Path) -> rusqlite::Connection {
    let connection = rusqlite::Connection::open(dir.join("store/build.db")).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE fs_activity_count (writes INTEGER NOT NULL);
        INSERT INTO fs_activity_count VALUES (0);
        CREATE TRIGGER fs_activity_insert AFTER INSERT ON meta WHEN NEW.key='user_session'
        BEGIN UPDATE fs_activity_count SET writes=writes+1; END;
        CREATE TRIGGER fs_activity_update AFTER UPDATE ON meta WHEN NEW.key='user_session'
        BEGIN UPDATE fs_activity_count SET writes=writes+1; END;",
        )
        .unwrap();
    connection
}

fn activity_writes(connection: &rusqlite::Connection) -> i64 {
    connection
        .query_row("SELECT writes FROM fs_activity_count", [], |row| row.get(0))
        .unwrap()
}

#[test]
fn deferred_file_stages_stamp_user_activity_once_after_final_success() {
    use crate::app::runtime::deferred::DeferredNext;
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let params = json!({"project_id":app.project_at(0).id,"paths":["README.md"]});
    let status = app.handle(req(
        "git.status",
        json!({"project_id":app.project_at(0).id}),
    ))["result"]
        .clone();
    let counter = activity_counter(dir.path());
    let (answer, job) = app.dispatch_deferring("git.stage", &params);
    answer.unwrap();
    let done = job.unwrap().run();
    app.returned_work_probe = Some(crate::app::DeferredWork::External(Box::new(move || {
        std::thread::sleep(Duration::from_millis(10));
        Ok(status)
    })));
    let DeferredNext::Again(next) = app.apply_deferred_stage("git.stage", &params, done) else {
        panic!("valid first stage did not continue");
    };
    let DeferredNext::Answered(answer) = app.apply_deferred_stage("git.stage", &params, next.run())
    else {
        panic!("final stage did not answer");
    };
    answer.unwrap();
    assert_eq!(
        activity_writes(&counter),
        1,
        "only final success may persist user activity"
    );
}

#[test]
fn upload_begin_stamps_user_activity_once_across_file_stages() {
    let (dir, repo) = init_repo();
    let mut app = qa_state(&repo, dir.path());
    let project_id = app.project_at(0).id.clone();
    let counter = activity_counter(dir.path());
    let sender = SessionSender::detached("activity");
    service_test::install(|| std::thread::sleep(Duration::from_millis(10)));
    let response = upload_call(
        &mut app,
        &sender,
        "fs.uploadBegin",
        json!({
            "project_id":project_id,"parent":"","name":"one-save.bin","size":0,
        }),
    );
    service_test::clear();
    assert_eq!(response["ok"], true, "{response:?}");
    assert_eq!(
        activity_writes(&counter),
        1,
        "upload admission/service must save activity once"
    );
}
