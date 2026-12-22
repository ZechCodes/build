use super::edit_tests::{fixture, ok};
use crate::app::runtime::deferred::DeferredNext;
use crate::app::{AppMutex, AppState, OffLockGate};
use serde_json::{json, Value};
use std::sync::Arc;

#[test]
fn environment_mutation_probes_leave_the_app_lock_free() {
    for (method, params) in [
        (
            "environment.rename",
            json!({"environment_id":"env-1","name":"New"}),
        ),
        (
            "environment.set_isolation",
            json!({"environment_id":"env-1","isolation":"worktree"}),
        ),
        (
            "project.rename",
            json!({"project_id":"proj-1","name":"New"}),
        ),
        (
            "environment.update_source",
            json!({"environment_id":"env-1","source_id":"source-2","name":"New"}),
        ),
    ] {
        let root = tempfile::tempdir().unwrap();
        let mut app = fixture(root.path());
        let (gate, control) = OffLockGate::new();
        app.off_lock_environment_probe_gate = Some(gate);
        let (answer, job) = app.dispatch_deferring(method, &params);
        assert!(answer.is_ok(), "{answer:?}");
        let job = job.expect("a mutation must defer its repository and availability probes");
        let state = Arc::new(AppMutex::new(app));
        let worker = std::thread::spawn(move || job.run());
        control.wait_for_arrival();
        {
            let app = state
                .try_lock()
                .expect("a blocked probe must leave the app lock available");
            assert_eq!(app.projects.environment("env-1").unwrap().name, "Original");
            assert_eq!(app.projects.get("proj-1").unwrap().name, "First");
        }
        control.release();
        let done = worker.join().unwrap();
        let mut app = state.lock().unwrap();
        match app.apply_deferred_stage(method, &params, done) {
            DeferredNext::Answered(answer) => assert!(answer.is_ok(), "{answer:?}"),
            DeferredNext::Again(_) => {
                panic!("configuration observation must settle after one probe")
            }
        }
    }
}

fn published_source(app: &AppState, project: &str, source: &Value) -> Value {
    let projects = app.read_view.load().get_owned("project.list", "").unwrap();
    let row = projects["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["project_id"] == project)
        .unwrap();
    row["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == *source)
        .unwrap()
        .clone()
}

#[test]
fn inherited_source_move_reserves_members_for_subscription_misses() {
    use crate::app::projects::scoped_source_edit::{
        reserve_source_edit_for_test, SourceEditOperation,
    };
    use crate::app::scopes::{ScopeKey, ScopeMode};
    use crate::app::session_control::SessionControl;
    use crate::execution::{session::Opening, CallContext};
    use crate::timing::WaitTimer;
    use crate::transport::Frame;
    use std::sync::Mutex;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let nonmember_home = root.path().join("nonmember");
    std::fs::create_dir(&nonmember_home).unwrap();
    let nonmember = app.add_project(nonmember_home, "main".into());
    let state = app.shared();
    let services = state.lock().unwrap().session_control_services(&state);
    let lane = SessionControl::start(services);
    let (replies, received) = std::sync::mpsc::channel();
    let sender = CallContext::legacy(
        "client",
        Opening::new(),
        Arc::new(move |reply| replies.send(reply).is_ok()),
    )
    .bound(1, Arc::new(|| true), Arc::new(Mutex::new(())));
    let subscribe = |project: &str, source: &str| {
        let frame = Frame {
            session_id: "client".into(),
            message_id: "subscribe".into(),
            frame_type: "data".into(),
            sender: "client".into(),
            created_at: String::new(),
            payload: json!({"id":"sub","method":"changes.subscribe","params":{
                "subscription_id":"test",
                "scope":{"kind":"project_source","project_id":project,
                    "source_id":source,"source_path":root.path().join("shared")},
                "kinds":["terminals"],"mode":"realtime"
            }}),
        };
        assert!(lane.offer(&sender, &frame, WaitTimer::start()).is_ok());
        received.recv_timeout(Duration::from_secs(5)).unwrap()
    };
    for project in ["proj-1", "proj-2"] {
        assert_ne!(subscribe(project, "missing")["error_code"], "busy");
    }
    let lease = reserve_source_edit_for_test(
        &state,
        SourceEditOperation::EnvironmentUpdate,
        &json!({"environment_id":"env-1","source_id":"source-2","name":"New"}),
    );
    assert!(!lease.covers(&ScopeKey::Device, ScopeMode::Exclusive));
    for project in ["proj-1", "proj-2"] {
        assert!(lease.covers(&ScopeKey::Project(project.into()), ScopeMode::Exclusive));
    }
    for project in ["proj-1", "proj-2"] {
        let miss = subscribe(project, "missing");
        assert_eq!(miss["error_code"], "busy", "member {project}: {miss}");
        let hit = subscribe(project, "source-2");
        assert_eq!(hit["ok"], true, "listed source {project}: {hit}");
    }
    let unrelated = subscribe(&nonmember, "missing");
    assert_ne!(unrelated["error_code"], "busy", "nonmember: {unrelated}");
    drop(lease);
    for project in ["proj-1", "proj-2"] {
        assert_ne!(subscribe(project, "missing")["error_code"], "busy");
    }
}

#[test]
fn project_owned_source_edit_reserves_its_project_and_preserves_sibling_configuration() {
    use crate::app::projects::scoped_source_edit::{
        reserve_source_edit_for_test, SourceEditOperation,
    };
    use crate::app::scopes::{ScopeKey, ScopeMode};

    let root = tempfile::tempdir().unwrap();
    let app = fixture(root.path());
    let sibling = app
        .projects
        .source_topology_revision("proj-1", "source-2")
        .unwrap();
    let state = Arc::new(AppMutex::new(app));
    let params =
        json!({"project_id":"proj-2","source_id":"source-3","path":root.path().join("target")});
    let lease = reserve_source_edit_for_test(&state, SourceEditOperation::ProjectUpdate, &params);
    assert!(!lease.covers(&ScopeKey::Device, ScopeMode::Exclusive));
    assert!(lease.covers(&ScopeKey::Project("proj-2".into()), ScopeMode::Exclusive));
    assert!(!lease.covers(&ScopeKey::Project("proj-1".into()), ScopeMode::Shared));
    drop(lease);

    let mut app = Arc::try_unwrap(state).ok().unwrap().into_state();
    let before = app.config_value(&app.projects_dir, app.default_harness, app.isolation);
    let updated = ok(&mut app, "project.update_source", params);
    assert!(updated["sources"]
        .as_array()
        .unwrap()
        .iter()
        .any(|source| source["path"] == json!(root.path().join("target"))));
    let config: Value =
        serde_json::from_slice(&std::fs::read(root.path().join("config.json")).unwrap()).unwrap();
    assert_eq!(config["environments"], before["environments"]);
    assert_eq!(config["projects"][0], before["projects"][0]);
    assert!(sibling.is_current());
}

#[test]
fn source_edits_reserve_every_member_of_an_inherited_source_through_a_project() {
    use crate::app::projects::scoped_source_edit::{
        reserve_source_edit_for_test, SourceEditOperation,
    };
    use crate::app::scopes::{ScopeKey, ScopeMode};

    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppMutex::new(fixture(root.path())));
    for operation in [
        SourceEditOperation::ProjectUpdate,
        SourceEditOperation::ProjectSync,
    ] {
        let params = json!({"project_id":"proj-1","source_id":"source-2","name":"New"});
        let lease = reserve_source_edit_for_test(&state, operation, &params);
        assert!(!lease.covers(&ScopeKey::Device, ScopeMode::Exclusive));
        for project in ["proj-1", "proj-2"] {
            assert!(lease.covers(&ScopeKey::Project(project.into()), ScopeMode::Exclusive));
        }
    }
}

#[test]
fn source_edits_keep_device_when_their_reach_is_unresolved() {
    use crate::app::projects::scoped_source_edit::{
        reserve_source_edit_for_test, SourceEditOperation,
    };
    use crate::app::scopes::{ScopeKey, ScopeMode};

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let outsider_home = root.path().join("outsider");
    std::fs::create_dir(&outsider_home).unwrap();
    let outsider = app.add_project(outsider_home, "main".into());
    let shared = app
        .projects
        .environment("env-1")
        .unwrap()
        .sources
        .iter()
        .find(|source| source.id == "source-2")
        .unwrap()
        .path
        .clone();
    let state = Arc::new(AppMutex::new(app));
    let cases = [
        // A remote change can rewire repositories reached from other projects.
        (
            SourceEditOperation::EnvironmentUpdate,
            json!({"environment_id":"env-1","source_id":"source-2","remote":"https://example.invalid/r.git"}),
        ),
        (
            SourceEditOperation::ProjectUpdate,
            json!({"project_id":"proj-2","source_id":"source-3","remote":"https://example.invalid/r.git"}),
        ),
        // Nothing to resolve the members from.
        (
            SourceEditOperation::EnvironmentUpdate,
            json!({"environment_id":"env-missing","source_id":"source-2","name":"New"}),
        ),
        (
            SourceEditOperation::ProjectSync,
            json!({"project_id":"proj-missing","source_id":"source-2"}),
        ),
        (
            SourceEditOperation::ProjectUpdate,
            json!({"project_id":"proj-1","source_id":"source-missing","name":"New"}),
        ),
    ];
    for (operation, params) in cases {
        let lease = reserve_source_edit_for_test(&state, operation, &params);
        assert!(
            lease.covers(&ScopeKey::Device, ScopeMode::Exclusive),
            "{params}"
        );
    }
    // A workspace outside the members that reaches the source keeps Device.
    {
        let mut app = state.lock().unwrap();
        app.workspaces.adopt_root(
            &outsider,
            "outsider-workspace".into(),
            "outsider".into(),
            shared,
            "source-1".into(),
            false,
        );
    }
    let params = json!({"environment_id":"env-1","source_id":"source-2","name":"New"});
    let lease = reserve_source_edit_for_test(&state, SourceEditOperation::EnvironmentSync, &params);
    assert!(lease.covers(&ScopeKey::Device, ScopeMode::Exclusive));
}

/// Which section of a deferred inherited edit runs while another request
/// holds an exclusive project grant.
#[derive(Clone, Copy, Debug)]
enum HeldThrough {
    Admission,
    Settlement,
}

/// Run `environment.update_source` on env-1 (members proj-1 and proj-2) while
/// `blocker` holds an exclusive project grant through one section. Answers
/// whether that section waited for the grant.
fn inherited_edit_waits_for(blocker: &'static str, section: HeldThrough) -> bool {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let method = "environment.update_source";
    let root = tempfile::tempdir().unwrap();
    let state = fixture(root.path()).shared();
    let (gate, paused) = OffLockGate::new();
    let params = json!({"environment_id":"env-1","source_id":"source-2","name":"New"});
    let (admitted, work) = {
        let mut app = state.lock().unwrap();
        app.off_lock_environment_probe_gate = Some(gate);
        app.dispatch_deferring(method, &params)
    };
    assert!(admitted.is_ok(), "{admitted:?}");
    let work = work.unwrap();
    let reserve = || {
        state
            .scopes()
            .reserve(
                "test.held_project",
                ScopeSet::builder()
                    .exclusive(&OwnerChain::project(blocker), ScopeLevel::Project)
                    .build(),
                Some(Instant::now() + Duration::from_secs(5)),
            )
            .unwrap()
    };
    let (witness, waits) = mpsc::channel();
    let (finished, done) = mpsc::channel();
    let (waited, outcome) = std::thread::scope(|scope| {
        let held = matches!(section, HeldThrough::Admission).then(reserve);
        let worker = scope.spawn(move || {
            crate::timing::install_test_lock_witness(witness);
            let outcome = work.run();
            let _ = finished.send(());
            outcome
        });
        let held = match section {
            HeldThrough::Admission => {
                // Arrival at the off-lock probe means admission completed.
                let arrived = waits.recv_timeout(Duration::from_millis(500)).is_ok();
                drop(held);
                paused.wait_for_arrival();
                paused.release();
                if arrived {
                    return (true, worker.join().unwrap());
                }
                None
            }
            HeldThrough::Settlement => {
                paused.wait_for_arrival();
                let held = reserve();
                paused.release();
                Some(held)
            }
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        let waited = loop {
            if waits.try_recv().is_ok() {
                break true;
            }
            if done.try_recv().is_ok() || Instant::now() > deadline {
                break waits.try_recv().is_ok() || Instant::now() > deadline;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        drop(held);
        (waited, worker.join().unwrap())
    });
    let next = state
        .lock()
        .unwrap()
        .apply_deferred_stage(method, &params, outcome);
    assert!(matches!(next, DeferredNext::Answered(Ok(_))));
    waited
}

#[test]
fn inherited_source_edit_admission_and_settlement_run_beside_a_disjoint_project() {
    for section in [HeldThrough::Admission, HeldThrough::Settlement] {
        assert!(
            !inherited_edit_waits_for("unrelated", section),
            "{section:?} must not wait for an unrelated project's grant"
        );
    }
}

#[test]
fn inherited_source_edit_admission_and_settlement_wait_for_every_member_project() {
    for member in ["proj-1", "proj-2"] {
        for section in [HeldThrough::Admission, HeldThrough::Settlement] {
            assert!(
                inherited_edit_waits_for(member, section),
                "{section:?} must wait for member {member}"
            );
        }
    }
}

#[test]
fn inherited_source_move_runs_beside_an_unrelated_project_grant() {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    use std::sync::mpsc;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let outsider = spare_project(&mut app, root.path(), "outsider");
    let moved = crate::git_fixture::init_repo_named(root.path(), "moved-source");
    let state = app.shared();
    let method = "environment.update_source";
    let params = json!({"environment_id":"env-1","source_id":"source-2","path":moved});
    let (answer, work) = state.lock().unwrap().dispatch_deferring(method, &params);
    assert!(answer.is_ok(), "{answer:?}");
    let work = work.expect("a source move must defer its filesystem work");

    // Keep the grant through the scoped worker, including its Git validation
    // and configuration settlement. Capture and apply the outer reply separately.
    let outside = state
        .scopes()
        .reserve(
            "test.unrelated_environment_source_move",
            ScopeSet::builder()
                .exclusive(&OwnerChain::project(&outsider), ScopeLevel::Project)
                .build(),
            None,
        )
        .unwrap();
    let (wake, woken) = mpsc::channel();
    let (complete, completed) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        crate::timing::install_test_lock_witness(wake.clone());
        complete.send(work.run()).unwrap();
        wake.send(()).unwrap();
    });
    let event = woken.recv_timeout(Duration::from_secs(15));
    let early = completed.try_recv();
    drop(outside);
    worker.join().unwrap();
    event.expect("the move finished or reached scope admission");
    let outcome = early.expect("the move must finish while the unrelated Project grant is held");

    let mut app = state.lock().unwrap();
    let reply = app.apply_deferred(method, &params, outcome).unwrap();
    assert!(reply["sources"]
        .as_array()
        .unwrap()
        .iter()
        .any(|source| source["id"] == "source-2" && source["path"] == json!(moved)));
    for member in ["proj-1", "proj-2"] {
        assert_eq!(
            published_source(&app, member, &json!("source-2"))["path"],
            json!(moved)
        );
    }
}

#[test]
fn environment_home_source_edit_hands_its_claim_to_configuration() {
    use crate::lifecycle::{PendingRow, PendingState};

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let home = root.path().join("home").canonicalize().unwrap();
    let row = || {
        PendingRow::on_directory(
            crate::worktree::external_worktree_id(&home),
            "Home source".into(),
            PendingState::Updating,
        )
    };
    let method = "environment.update_source";
    let params = json!({"environment_id":"env-1","source_id":"source-1","path":home,"name":"New home label"});
    let (answer, job) = app.dispatch_deferring(method, &params);
    assert!(answer.is_ok(), "{answer:?}");
    let original = app.row_claiming(&row()).unwrap();
    let DeferredNext::Again(configuration) =
        app.apply_deferred_stage(method, &params, job.unwrap().run())
    else {
        panic!("updating the home source must defer configuration");
    };
    assert!(Arc::ptr_eq(&original, &app.row_claiming(&row()).unwrap()));
    assert!(
        app.reserve_row(row()).is_err(),
        "a separate edit must wait for configuration"
    );

    let result = app
        .apply_deferred(method, &params, configuration.run())
        .unwrap();
    assert_eq!(result["sources"][0]["name"], "New home label");
    assert!(
        app.row_claiming(&row()).is_none(),
        "observing a row cannot keep its claim live"
    );
}

#[test]
fn inherited_source_move_releases_git_before_settlement() {
    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let source = root.path().join("shared");
    let params = json!({"environment_id":"env-1","source_id":"source-2",
        "path":root.path().join("target")});
    let (answer, job) = app.dispatch_deferring("environment.update_source", &params);
    assert!(answer.is_ok(), "{answer:?}");
    let done = job.unwrap().run();
    let lease = crate::source_sync::SyncLock::acquire(&source, std::time::Duration::ZERO);
    assert!(
        lease.is_some(),
        "Git was still reserved during source settlement"
    );
    drop(lease);
    let result = app.apply_deferred_stage("environment.update_source", &params, done);
    let DeferredNext::Again(next) = result else {
        panic!("a source move must defer the configuration observation");
    };
    let done = next.run();
    let lease = crate::source_sync::SyncLock::acquire(&source, std::time::Duration::ZERO);
    assert!(
        lease.is_some(),
        "configuration settlement still owns the Git lock"
    );
    drop(lease);
    let DeferredNext::Answered(result) =
        app.apply_deferred_stage("environment.update_source", &params, done)
    else {
        panic!("the source move takes exactly two probes");
    };
    assert!(result.is_ok(), "{result:?}");
}

#[test]
fn environment_source_edits_publish_fresh_dependent_remotes_immediately() {
    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let first = crate::git_fixture::init_repo_named(root.path(), "first");
    let second = crate::git_fixture::init_repo_named(root.path(), "second");
    git2::Repository::open(&first)
        .unwrap()
        .remote("origin", "https://example.invalid/first.git")
        .unwrap();
    git2::Repository::open(&second)
        .unwrap()
        .remote("origin", "https://example.invalid/second.git")
        .unwrap();
    app.initialize_snapshot_projection();
    let row = ok(
        &mut app,
        "environment.add_source",
        json!({"environment_id":"env-1","path":first}),
    );
    let source = row["sources"].as_array().unwrap().last().unwrap()["id"].clone();
    for project in ["proj-1", "proj-2"] {
        assert_eq!(
            published_source(&app, project, &source)["remote"],
            "https://example.invalid/first.git"
        );
    }
    ok(
        &mut app,
        "environment.update_source",
        json!({"environment_id":"env-1","source_id":source,"path":second}),
    );
    for project in ["proj-1", "proj-2"] {
        let row = published_source(&app, project, &source);
        assert_eq!(row["path"], json!(second));
        assert_eq!(row["remote"], "https://example.invalid/second.git");
    }
}

#[test]
fn orphan_environment_sources_sync_on_a_later_due_pass() {
    use crate::app::projects::base_sync::SyncPass;
    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let git = crate::git_fixture::init_repo_named(root.path(), "git");
    let row = ok(
        &mut app,
        "environment.add_source",
        json!({"environment_id":"env-1","path":git}),
    );
    let id = row["sources"].as_array().unwrap().last().unwrap()["id"].clone();
    app.projects.clear();
    ok(
        &mut app,
        "environment.sync_source",
        json!({"environment_id":"env-1","source_id":id}),
    );
    let state = Arc::new(AppMutex::new(app));
    AppState::sync_sources(&state, SyncPass::Requested, 1000);
    AppState::sync_sources(&state, SyncPass::Due, 400000);
    let app = state.lock().unwrap();
    let source = app
        .projects
        .environment("env-1")
        .unwrap()
        .sources
        .last()
        .unwrap();
    assert_eq!(source.sync_status.as_ref().unwrap().last_attempt_ms, 400000);
}

#[test]
fn environment_probe_revalidates_configuration_before_publication() {
    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let params = json!({"environment_id":"env-1","name":"Proposed"});
    let (answer, job) = app.dispatch_deferring("environment.rename", &params);
    assert!(answer.is_ok());
    let done = job.expect("probe must defer").run();
    app.projects
        .rename_project("proj-1", "Concurrent".into())
        .unwrap();
    match app.apply_deferred_stage("environment.rename", &params, done) {
        DeferredNext::Answered(Err(error)) => {
            assert!(error.contains("configuration changed"), "{error}")
        }
        _ => panic!("stale configuration must not publish"),
    }
    assert_eq!(app.projects.environment("env-1").unwrap().name, "Original");
    assert_eq!(app.projects.get("proj-1").unwrap().name, "Concurrent");
}

#[test]
fn deferred_isolation_refusal_keeps_the_unavailable_code() {
    assert_eq!(
        crate::api::ApiError::classify(
            "Rift isolation is unavailable: probe refused; locked to worktrees".into()
        )
        .code(),
        "unavailable"
    );
}

#[test]
fn cached_project_remote_requires_both_source_id_and_path() {
    let root = tempfile::tempdir().unwrap();
    let app = fixture(root.path());
    let mut row = app
        .project_list_rows()
        .into_iter()
        .find(|p| p.project_id == "proj-1")
        .unwrap();
    let old_path = row.sources[1].path.clone();
    row.sources[1].path = root.path().join("target");
    let cached = json!({"sources":[{"id":"source-2","path":old_path,"remote":"https://example.invalid/old.git"}]});
    let rendered = row.render_observed(json!({"rift":false,"reason":null}), Some(&cached));
    assert_eq!(rendered["sources"][1]["remote"], Value::Null);
}

fn orphan_shared_checkout(
    root: &std::path::Path,
) -> (AppState, std::path::PathBuf, std::path::PathBuf) {
    use crate::git_fixture::{git_in, init_repo_named};
    let upstream = init_repo_named(root, "upstream");
    let checkout = root.join("checkout");
    git_in(
        root,
        &["clone", "-q", upstream.to_str().unwrap(), "checkout"],
    );
    let home = init_repo_named(root, "other-home");
    let config = root.join("config.json");
    std::fs::write(&config, json!({
        "environments":[
            {"id":"orphan","name":"Orphan","sources":[{"id":"source-1","path":checkout,"name":"shared","mount":"shared","sync_base":true}]},
            {"id":"live","name":"Live","sources":[{"id":"source-1","path":home,"name":"home","mount":"home"}]}
        ],
        "projects":[{"id":"proj-1","environment_id":"live","project_key":"other","path":home,
            "added_sources":[{"id":"source-2","path":checkout,"name":"shared","mount":"shared"}]}]
    }).to_string()).unwrap();
    let mut app = super::runtime_tests::state(root)
        .with_config(config)
        .unwrap();
    app.initialize_snapshot_projection();
    (app, checkout, upstream)
}

fn pushed_orphan_remote(app: &AppState) -> Value {
    let pushed = app
        .read_view
        .load()
        .get_owned("environment.list", "")
        .unwrap();
    let row = pushed["environments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["environment_id"] == "orphan")
        .unwrap();
    assert_eq!(row["project_ids"], json!([]));
    row["sources"][0]["remote"].clone()
}

#[test]
fn orphan_shared_remote_is_pushed_immediately_after_git_and_project_mutations() {
    for method in ["git.fetch", "project.update_source"] {
        let root = tempfile::tempdir().unwrap();
        let (mut app, checkout, upstream) = orphan_shared_checkout(root.path());
        assert_eq!(pushed_orphan_remote(&app), json!(upstream));
        let mut params =
            json!({"project_id":"proj-1","source_id":"source-2","source_path":checkout});
        let expected = if method == "project.update_source" {
            params.as_object_mut().unwrap().remove("source_path");
            let next = crate::git_fixture::init_repo_named(root.path(), "next-origin");
            params["remote"] = json!(next);
            next
        } else {
            upstream
        };
        ok(&mut app, method, params);
        assert_eq!(pushed_orphan_remote(&app), json!(expected), "{method}");
    }
}

#[test]
fn orphan_shared_remote_is_pushed_immediately_after_timed_fetch() {
    use crate::app::projects::base_sync::SyncPass;
    let root = tempfile::tempdir().unwrap();
    let (mut app, _, upstream) = orphan_shared_checkout(root.path());
    ok(
        &mut app,
        "environment.sync_source",
        json!({"environment_id":"orphan","source_id":"source-1"}),
    );
    let state = Arc::new(AppMutex::new(app));
    AppState::sync_sources(&state, SyncPass::Requested, 1000);
    // The due pass must fetch after the immediate queue has drained.
    AppState::sync_sources(&state, SyncPass::Due, 400000);
    let app = state.lock().unwrap();
    let status = app.projects.environment("orphan").unwrap().sources[0]
        .sync_status
        .as_ref()
        .unwrap();
    assert_eq!(status.last_attempt_ms, 400000);
    assert_eq!(status.last_fetched_ms, Some(400000));
    assert_eq!(pushed_orphan_remote(&app), json!(upstream));
}

#[test]
fn older_git_observation_cannot_replace_a_newer_orphan_remote() {
    let root = tempfile::tempdir().unwrap();
    let (mut app, checkout, _) = orphan_shared_checkout(root.path());
    let params = json!({"project_id":"proj-1","source_id":"source-2","source_path":checkout});
    let (answer, job) = app.dispatch_deferring("git.fetch", &params);
    assert!(answer.is_ok());
    let older = job.unwrap().run();
    let next = crate::git_fixture::init_repo_named(root.path(), "next-origin");
    git2::Repository::open(&checkout)
        .unwrap()
        .remote_set_url("origin", next.to_str().unwrap())
        .unwrap();
    ok(&mut app, "git.fetch", params.clone());
    assert_eq!(pushed_orphan_remote(&app), json!(next));
    app.apply_deferred("git.fetch", &params, older).unwrap();
    assert_eq!(pushed_orphan_remote(&app), json!(next));
}

#[test]
fn git_environment_observation_leaves_the_app_lock_free() {
    let root = tempfile::tempdir().unwrap();
    let (mut app, checkout, upstream) = orphan_shared_checkout(root.path());
    let (gate, control) = OffLockGate::new();
    app.off_lock_environment_probe_gate = Some(gate);
    let params = json!({"project_id":"proj-1","source_id":"source-2","source_path":checkout});
    let (answer, job) = app.dispatch_deferring("git.fetch", &params);
    assert!(answer.is_ok());
    let state = Arc::new(AppMutex::new(app));
    let worker = std::thread::spawn(move || job.unwrap().run());
    control.wait_for_arrival();
    assert!(
        state.try_lock().is_ok(),
        "the post-Git environment probe must run off-lock"
    );
    control.release();
    let done = worker.join().unwrap();
    let mut app = state.lock().unwrap();
    app.apply_deferred("git.fetch", &params, done).unwrap();
    assert_eq!(pushed_orphan_remote(&app), json!(upstream));
}

/// A project of its own environment that `join_env_1` can move into env-1.
fn spare_project(app: &mut AppState, root: &std::path::Path, name: &str) -> String {
    let home = root.join(name);
    std::fs::create_dir(&home).unwrap();
    app.add_project(home, "main".into())
}

fn join_env_1(app: &mut AppState, project: &str) {
    let index = (0..app.projects.len())
        .find(|index| app.projects.at(*index).id == project)
        .unwrap();
    app.projects.at_mut(index).environment_id = "env-1".into();
}

/// Reserve an inherited edit of env-1 while `joining` projects enter env-1,
/// one under each guard the section takes.
fn reserve_while_members_join(joining: &[&str]) -> (crate::app::scopes::Reservation, Vec<String>) {
    use crate::app::projects::scoped_source_edit::{
        reserve_source_edit_observed_for_test, SourceEditOperation,
    };

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let joiners: Vec<String> = joining
        .iter()
        .map(|name| spare_project(&mut app, root.path(), name))
        .collect();
    let state = Arc::new(AppMutex::new(app));
    let mut pending = joiners.iter();
    let params = json!({"environment_id":"env-1","source_id":"source-2","name":"New"});
    let lease = reserve_source_edit_observed_for_test(
        &state,
        SourceEditOperation::EnvironmentUpdate,
        &params,
        |app| {
            if let Some(joiner) = pending.next() {
                join_env_1(app, joiner);
            }
        },
    );
    (lease, joiners)
}

#[test]
fn source_edit_widens_to_members_that_join_under_its_guard() {
    use crate::app::scopes::{ScopeKey, ScopeMode};

    for joining in [&["joiner-1"][..], &["joiner-1", "joiner-2"][..]] {
        let (lease, joiners) = reserve_while_members_join(joining);
        assert!(
            !lease.covers(&ScopeKey::Device, ScopeMode::Exclusive),
            "{joining:?}"
        );
        for project in ["proj-1", "proj-2"]
            .into_iter()
            .chain(joiners.iter().map(String::as_str))
        {
            assert!(
                lease.covers(&ScopeKey::Project(project.into()), ScopeMode::Exclusive),
                "{joining:?} must cover {project}"
            );
        }
    }
}

#[test]
fn source_edit_keeps_device_when_its_reach_moves_under_every_attempt() {
    use crate::app::scopes::{ScopeKey, ScopeMode};

    let (lease, _) = reserve_while_members_join(&["joiner-1", "joiner-2", "joiner-3"]);
    assert!(lease.covers(&ScopeKey::Device, ScopeMode::Exclusive));
}

#[test]
fn source_edit_keeps_device_for_an_environment_with_no_members() {
    use crate::app::projects::scoped_source_edit::{
        reserve_source_edit_for_test, SourceEditOperation,
    };
    use crate::app::scopes::{ScopeKey, ScopeMode};

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let leaving = spare_project(&mut app, root.path(), "leaving");
    let emptied = app.projects.get(&leaving).unwrap().environment_id.clone();
    let source = app.projects.environment(&emptied).unwrap().sources[0]
        .id
        .clone();
    let state = Arc::new(AppMutex::new(app));
    let params = json!({"environment_id":emptied,"source_id":source,"name":"New"});
    let lease = reserve_source_edit_for_test(&state, SourceEditOperation::EnvironmentSync, &params);
    assert!(
        !lease.covers(&ScopeKey::Device, ScopeMode::Exclusive),
        "control: a member is reserved, not Device"
    );
    drop(lease);
    join_env_1(&mut state.lock().unwrap(), &leaving);
    let lease = reserve_source_edit_for_test(&state, SourceEditOperation::EnvironmentSync, &params);
    assert!(lease.covers(&ScopeKey::Device, ScopeMode::Exclusive));
}

/// `~/` followed by enough `..` to climb from `$HOME` to `/`, then `path`.
fn through_home(path: &std::path::Path) -> Option<String> {
    let home = std::fs::canonicalize(std::env::var_os("HOME")?).ok()?;
    let climb = "../".repeat(home.components().count() - 1);
    Some(format!(
        "~/{climb}{}",
        path.strip_prefix("/").unwrap().display()
    ))
}

#[test]
fn source_edits_keep_device_when_they_move_onto_an_outsider_workspace() {
    use crate::app::projects::scoped_source_edit::{
        reserve_source_edit_for_test, SourceEditOperation,
    };
    use crate::app::scopes::{ScopeKey, ScopeMode};

    let root = tempfile::tempdir().unwrap();
    let mut app = fixture(root.path());
    let outsider = spare_project(&mut app, root.path(), "outsider");
    let target = std::fs::canonicalize(root.path().join("target")).unwrap();
    let free = root.path().join("free");
    std::fs::create_dir(&free).unwrap();
    let linked = root.path().join("linked");
    std::os::unix::fs::symlink(&target, &linked).unwrap();
    app.workspaces.adopt_root(
        &outsider,
        "outsider-workspace".into(),
        "outsider".into(),
        target.clone(),
        "source-1".into(),
        false,
    );
    let state = Arc::new(AppMutex::new(app));
    let mut spellings = vec![
        target.display().to_string(),
        format!("  {}\n", target.display()),
        linked.display().to_string(),
    ];
    spellings.extend(through_home(&target));
    assert_eq!(spellings.len(), 4, "HOME must be set for the ~ case");
    let edits = |path: &str| {
        [
            (
                SourceEditOperation::EnvironmentUpdate,
                json!({"environment_id":"env-1","source_id":"source-2","path":path}),
            ),
            (
                SourceEditOperation::ProjectUpdate,
                json!({"project_id":"proj-2","source_id":"source-3","path":path}),
            ),
        ]
    };
    for path in &spellings {
        for (operation, params) in edits(path) {
            let lease = reserve_source_edit_for_test(&state, operation, &params);
            assert!(
                lease.covers(&ScopeKey::Device, ScopeMode::Exclusive),
                "{params}"
            );
        }
    }
    // Control: a free folder keeps the members' grant, and a folder that
    // does not resolve has no reach to check.
    for (path, device) in [
        (free.display().to_string(), false),
        (root.path().join("absent").display().to_string(), true),
    ] {
        for (operation, params) in edits(&path) {
            let lease = reserve_source_edit_for_test(&state, operation, &params);
            assert_eq!(
                lease.covers(&ScopeKey::Device, ScopeMode::Exclusive),
                device,
                "{params}"
            );
        }
    }
}
