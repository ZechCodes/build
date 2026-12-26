use super::*;
use crate::isolation::Isolation;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;

fn run_creation(state: &Arc<AppMutex>, n: u128, method: &str, params: Value) -> MutationRecord {
    let id = operation(n);
    let record = admit(
        state,
        method,
        params,
        WriteMetadata {
            operation_id: id.clone(),
            after: None,
        },
    )
    .unwrap();
    execute(state, record).unwrap();
    saved_creation(state, n)
}

fn saved_creation(state: &AppMutex, n: u128) -> MutationRecord {
    state
        .lock()
        .unwrap()
        .store
        .as_ref()
        .unwrap()
        .writer()
        .creation_record(PRINCIPAL, &operation(n))
        .unwrap()
        .unwrap()
}

fn rift_workspace_dirs(state: &AppMutex, project: &str, count: usize) -> Vec<PathBuf> {
    let app = state.lock().unwrap();
    let workspaces = app.workspaces.list(Some(project));
    assert_eq!(workspaces.len(), count);
    workspaces
        .iter()
        .flat_map(|workspace| &workspace.directories)
        .map(|dir| {
            assert_eq!(dir.effective_isolation, Some(Isolation::Rift));
            assert!(git2::Repository::open(&dir.path).is_ok(), "{dir:?}");
            dir.path.clone()
        })
        .collect()
}

fn rift_command(executable: &Path, state: &AppMutex, project: &str, args: &[&OsStr]) -> String {
    let database = state
        .lock()
        .unwrap()
        .project_worktrees_root(project)
        .join(".rift/registry.sqlite");
    let output = Command::new(executable)
        .current_dir(database.parent().unwrap())
        .arg("--database")
        .arg(&database)
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "{args:?}: {output:?}");
    String::from_utf8(output.stdout).unwrap()
}

fn cross_project_gc(
    executable: &Path,
    state: &AppMutex,
    second_project: &str,
    first: &[PathBuf],
    second: &[PathBuf],
) {
    rift_command(executable, state, "proj-1", &[OsStr::new("gc")]);
    assert_eq!(rift_workspace_dirs(state, second_project, 1), second);
    rift_command(executable, state, second_project, &[OsStr::new("gc")]);
    assert_eq!(rift_workspace_dirs(state, "proj-1", 1), first);
    assert_eq!(rift_workspace_dirs(state, second_project, 1), second);
    eprintln!("Both project registries ran Rift gc while the other project had live checkouts");
}

fn verify_deletion(executable: &Path, state: &Arc<AppMutex>, root: &Path, second_project: &str) {
    let first = rift_workspace_dirs(state, "proj-1", 1);
    let second = rift_workspace_dirs(state, second_project, 1);
    assert_eq!(second.len(), 2, "the second project has its added repo");
    cross_project_gc(executable, state, second_project, &first, &second);

    let source = root.join("home");
    let marker = std::fs::read(source.join(".rift")).unwrap();
    state
        .lock()
        .unwrap()
        .dispatch(
            "project.delete",
            &json!({"project_id":"proj-1","confirm":true}),
        )
        .unwrap();
    assert!(!first[0].exists());
    assert!(state.lock().unwrap().projects.get("proj-1").is_none());
    // The old backend passes this project-local database to Rift. Check its
    // init/list behavior directly, without consulting the Build proof store.
    rift_command(
        executable,
        state,
        second_project,
        &[OsStr::new("init"), source.as_os_str(), OsStr::new("--here")],
    );
    let listed = rift_command(
        executable,
        state,
        second_project,
        &[OsStr::new("list"), source.as_os_str()],
    );
    assert!(listed.lines().any(|path| Path::new(path) == second[0]));
    rift_command(executable, state, second_project, &[OsStr::new("gc")]);
    assert_eq!(rift_workspace_dirs(state, second_project, 1), second);

    let next = run_creation(
        state,
        252,
        "workspace.create",
        json!({"project_id":second_project,"name":"After deletion","isolation":"rift"}),
    );
    assert_eq!(next.state, "succeeded", "{next:?}");
    assert_eq!(rift_workspace_dirs(state, second_project, 2).len(), 4);
    assert_eq!(std::fs::read(source.join(".rift")).unwrap(), marker);
    eprintln!("Project 1 deleted through the journal. Project 2 kept both checkouts, ran gc, and created another two-repo workspace");
}

fn executable() -> PathBuf {
    let executable = PathBuf::from(std::env::var_os("BUILD_TEST_RIFT").unwrap());
    assert!(executable.is_absolute());
    crate::isolation::executable::set_managed_rift(executable.clone());
    executable
}

#[test]
#[ignore = "requires BUILD_TEST_RIFT pointing at the pinned Rift binary and a reflink TMPDIR"]
fn real_rift_shared_environment_survives_project_deletion() {
    let executable = executable();
    let f = super::unnamed_workspaces::git_source_fixture();
    let first = run_creation(
        &f.state,
        250,
        "workspace.create",
        json!({"project_id":"proj-1","name":"First workspace","isolation":"rift"}),
    );
    assert_eq!(first.state, "succeeded", "{first:?}");
    assert_eq!(rift_workspace_dirs(&f.state, "proj-1", 1).len(), 1);

    let extra = f._root.path().join("extra");
    std::fs::create_dir(&extra).unwrap();
    crate::git_fixture::git_in(&extra, &["init", "-b", "main"]);
    crate::git_fixture::git_in(
        &extra,
        &[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
        ],
    );
    let second = run_creation(
        &f.state,
        251,
        "environment.create_project",
        json!({
            "environment_id":"env-1","name":"Sibling",
            "added_sources":[{"path":extra}],
            "workspace":{"name":"Second workspace","isolation":"rift"}
        }),
    );
    assert_eq!(second.state, "succeeded", "{second:?}");
    verify_deletion(
        &executable,
        &f.state,
        f._root.path(),
        second.execution["project_id"].as_str().unwrap(),
    );
}

#[test]
#[ignore = "requires BUILD_TEST_RIFT and BUILD_TEST_RIFT_RESUME pointing to a saved failing pre-fix fixture"]
fn real_rift_retries_a_workspace_failed_by_the_base_bridge() {
    let executable = executable();
    let root = PathBuf::from(
        std::fs::read_to_string(std::env::var_os("BUILD_TEST_RIFT_RESUME").unwrap()).unwrap(),
    );
    let context = HarnessContext::resolved(root.join("mcp.sock"), root.clone()).unwrap();
    let app = AppState::new_unrooted_configured(root.join("workspaces"), "main", true, context)
        .with_config(root.join("config.json"))
        .unwrap()
        .with_task_store(root.join("tasks"))
        .unwrap();
    app.initialize_read_context();
    let state = Arc::new(AppMutex::new(app));
    let failure = saved_creation(&state, 251);
    assert_eq!(failure.state, "failed", "{failure:?}");
    let error = &failure.outcome.as_ref().unwrap()["error"]["message"];
    assert!(
        error
            .as_str()
            .unwrap()
            .contains("rift marker does not match the registry"),
        "{error}"
    );
    let second_project = failure.execution["project_id"].as_str().unwrap();
    let before = rift_workspace_dirs(&state, "proj-1", 1);
    let marker_path = root.join("home/.rift");
    let marker = std::fs::read(&marker_path).unwrap();
    let mut params = failure.params["workspace"].clone();
    params["project_id"] = json!(second_project);
    params["continues"] = json!(operation(251));
    let retry = run_creation(&state, 253, "workspace.create", params);
    assert_eq!(retry.state, "succeeded", "{retry:?}");
    assert_eq!(rift_workspace_dirs(&state, "proj-1", 1), before);
    assert_eq!(std::fs::read(marker_path).unwrap(), marker);
    eprintln!("Reopened the pre-fix registry and failed creation, then retried the same project with the Rift override");
    verify_deletion(&executable, &state, &root, second_project);
}

#[test]
fn unmanaged_marker_refuses_before_publishing_a_project() {
    let f = Fixture::new();
    let source = f._root.path().join("home");
    let marker = b"01MASHH8EVVDPS7916JCPBZS4G\n";
    std::fs::write(source.join(".rift"), marker).unwrap();
    let mut params = f.params();
    params["workspace"]["isolation"] = json!("rift");
    let refused = run_creation(&f.state, 254, "environment.create_project", params.clone());
    let outcome = refused.outcome.as_ref().unwrap();
    assert_eq!(outcome["effect"], "unapplied", "{outcome}");
    assert!(
        outcome["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Choose Git worktree")
            || outcome["error"]["message"]
                .as_str()
                .unwrap()
                .contains("choose Git worktree"),
        "{outcome}"
    );
    assert_eq!(f.state.lock().unwrap().projects.len(), 1);
    assert_eq!(std::fs::read(source.join(".rift")).unwrap(), marker);

    params["workspace"]["isolation"] = json!("worktree");
    let worktree = run_creation(&f.state, 255, "environment.create_project", params);
    assert_eq!(worktree.state, "succeeded", "{worktree:?}");
}

#[test]
#[ignore = "requires BUILD_TEST_RIFT pointing at the pinned Rift binary and a reflink TMPDIR"]
fn real_rift_two_projects_can_start_workspace_creation_together() {
    executable();
    let f = super::unnamed_workspaces::git_source_fixture();
    let sibling = f
        .state
        .lock()
        .unwrap()
        .dispatch(
            "project.create",
            &json!({"environment_id":"env-1","name":"Concurrent sibling","sources":[]}),
        )
        .unwrap();
    let sibling = sibling["project_id"].as_str().unwrap();
    let start = Arc::new(std::sync::Barrier::new(2));
    std::thread::scope(|scope| {
        let launch = |project: &str, n| {
            let start = start.clone();
            let _observer = observe_boundary(move |boundary| {
                if boundary == Boundary::WorkspaceStarted {
                    // Both projects have admitted a workspace on this source.
                    start.wait();
                }
            });
            let record = run_creation(
                &f.state,
                n,
                "workspace.create",
                json!({"project_id":project,"name":format!("Workspace {n}"),"isolation":"rift"}),
            );
            assert_eq!(record.state, "succeeded", "{record:?}");
        };
        let first = scope.spawn(move || launch("proj-1", 256));
        let second = scope.spawn(move || launch(sibling, 257));
        first.join().unwrap();
        second.join().unwrap();
    });
    assert_eq!(rift_workspace_dirs(&f.state, "proj-1", 1).len(), 1);
    assert_eq!(rift_workspace_dirs(&f.state, sibling, 1).len(), 1);
}
