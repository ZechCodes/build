use super::*;
use crate::workspace::{DirectoryStatus, Workspace, WorkspaceRegistry};

fn init_request(workspace: &Value, target: &str) -> Value {
    json!({
        "workspace_id": workspace["workspace_id"],
        "source_id": "source-1",
        "target": target,
    })
}

fn dispatch_init(state: &mut AppState, params: &Value) -> DeferredJob {
    let (dispatched, deferred) = state.dispatch_deferring("workspace.init_git", params);
    assert_eq!(dispatched.unwrap(), Value::Null);
    deferred.expect("git initialization defers its filesystem work")
}

#[test]
fn workspace_git_init_waits_for_completed_directory_add() {
    assert_git_init_waits_for_directory_settlement(false);
}

#[test]
fn workspace_git_init_waits_for_completed_directory_removal() {
    assert_git_init_waits_for_directory_settlement(true);
}

fn assert_git_init_waits_for_directory_settlement(removing: bool) {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let extra = tmp.path().join("extra");
    std::fs::create_dir(&source).unwrap();
    std::fs::create_dir(&extra).unwrap();
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": source}))));
    assert_eq!(added["ok"], true, "{added:?}");
    let workspace = create_workspace(
        &mut state,
        added["result"]["project_id"].as_str().unwrap(),
        "work",
    );
    state.initialize_snapshot_projection();
    let id = workspace["workspace_id"].as_str().unwrap();
    let first_directory = Path::new(workspace["directories"][0]["path"].as_str().unwrap());
    let add = json!({"workspace_id": id, "path": extra});
    let (method, params, previous_status) = if removing {
        let added = state.handle(req("workspace.add_directory", add));
        assert_eq!(added["ok"], true, "{added:?}");
        (
            "workspace.remove_directory",
            json!({"workspace_id": id, "directory_id": added["result"]["directories"][1]["id"]}),
            "ready",
        )
    } else {
        ("workspace.add_directory", add, "pending")
    };

    let (answer, work) = state.dispatch_deferring(method, &params);
    assert!(answer.is_ok(), "{answer:?}");
    state.publish_read_metadata();
    let pending = published_directories(&state, id);
    assert_eq!(pending[1]["status"], previous_status);
    assert_eq!(pending[0]["is_git"], false);

    let done = work.unwrap().run();
    let completed = disk_workspace(&state, id);
    assert_eq!(
        completed
            .directories
            .get(1)
            .map(|directory| directory.status.clone()),
        (!removing).then_some(DirectoryStatus::Ready),
        "the disk work must have completed before its reply was applied"
    );
    assert_eq!(published_directories(&state, id), pending);

    let init = init_request(&workspace, "workspace");
    assert_git_init_preserves_unsettled_directory(
        &mut state,
        id,
        first_directory,
        &init,
        &completed,
        &pending,
    );

    let settled = state.apply_deferred(method, &params, done).unwrap();
    let directories = published_directories(&state, id);
    assert_eq!(directories, settled["directories"]);
    assert_eq!(directories[0]["is_git"], false);
    assert_eq!(
        directories[1]["status"],
        if removing {
            Value::Null
        } else {
            json!("ready")
        }
    );

    assert_git_init_preserves_settled_directory(
        &mut state,
        id,
        first_directory,
        init,
        &completed,
        &directories,
    );
}

fn assert_git_init_preserves_unsettled_directory(
    state: &mut AppState,
    id: &str,
    first_directory: &Path,
    init: &Value,
    completed: &Workspace,
    pending: &Value,
) {
    let refused = state.handle(req("workspace.init_git", init.clone()));
    assert_eq!(
        disk_workspace(state, id),
        *completed,
        "Git init must preserve the directory worker's completed manifest: {refused:?}"
    );
    assert_eq!(refused["error_code"], "busy", "{refused:?}");
    assert!(!first_directory.join(".git").exists());
    assert_eq!(published_directories(state, id), *pending);
}

fn assert_git_init_preserves_settled_directory(
    state: &mut AppState,
    id: &str,
    first_directory: &Path,
    init: Value,
    completed: &Workspace,
    directories: &Value,
) {
    let initialized = state.handle(req("workspace.init_git", init));
    assert_eq!(initialized["ok"], true, "{initialized:?}");
    assert_eq!(initialized["result"]["results"][0]["status"], "initialized");
    assert!(first_directory.join(".git").is_dir());
    let initialized_disk = disk_workspace(state, id);
    assert!(initialized_disk.directories[0].is_git);
    assert_eq!(
        initialized_disk.directories[1..],
        completed.directories[1..]
    );
    let initialized_view = published_directories(state, id);
    assert_eq!(initialized_view[0]["is_git"], true);
    assert_eq!(initialized_view[1], directories[1]);
}

fn disk_workspace(state: &AppState, id: &str) -> Workspace {
    WorkspaceRegistry::load(state.workspaces.root())
        .unwrap()
        .get(id)
        .unwrap()
        .clone()
}

fn published_directories(state: &AppState, id: &str) -> Value {
    state
        .read_view
        .load()
        .get_owned("workspace.get", id)
        .unwrap()["directories"]
        .clone()
}

#[test]
fn deleting_a_source_after_dispatch_does_not_recreate_or_initialize_it() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    std::fs::create_dir(&source).unwrap();
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": source}))));
    let workspace = create_workspace(
        &mut state,
        added["result"]["project_id"].as_str().unwrap(),
        "work",
    );
    let params = init_request(&workspace, "source");
    let deferred = dispatch_init(&mut state, &params);
    std::fs::remove_dir(&source).unwrap();

    let result = state
        .apply_deferred("workspace.init_git", &params, deferred.run())
        .unwrap();

    assert_eq!(result["results"][0]["status"], "failed", "{result:?}");
    assert!(
        !source.exists(),
        "the drained request recreated its old path"
    );
}

#[test]
fn replacing_a_source_after_dispatch_does_not_initialize_the_replacement() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let displaced = tmp.path().join("displaced");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("original.txt"), "original\n").unwrap();
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": source}))));
    let workspace = create_workspace(
        &mut state,
        added["result"]["project_id"].as_str().unwrap(),
        "work",
    );
    let params = init_request(&workspace, "source");
    let deferred = dispatch_init(&mut state, &params);
    std::fs::rename(&source, &displaced).unwrap();
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("replacement.txt"), "replacement\n").unwrap();

    let result = state
        .apply_deferred("workspace.init_git", &params, deferred.run())
        .unwrap();

    assert_eq!(result["results"][0]["status"], "failed", "{result:?}");
    assert!(!source.join(".git").exists());
    assert!(!displaced.join(".git").exists());
}

#[test]
fn removing_workspace_and_project_before_settlement_keeps_both_outcomes() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    std::fs::create_dir(&source).unwrap();
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": source}))));
    let workspace = create_workspace(
        &mut state,
        added["result"]["project_id"].as_str().unwrap(),
        "work",
    );
    let params = init_request(&workspace, "both");
    let deferred = dispatch_init(&mut state, &params);
    let done = deferred.run();
    std::fs::remove_dir_all(workspace["root"].as_str().unwrap()).unwrap();
    state.workspaces.reload().unwrap();
    state.clear_projects_for_test();

    let result = state
        .apply_deferred("workspace.init_git", &params, done)
        .unwrap();

    let outcomes = result["results"].as_array().unwrap();
    assert_eq!(outcomes.len(), 2, "{result:?}");
    assert_eq!(outcomes[0]["target"], "workspace");
    assert_eq!(outcomes[0]["status"], "failed");
    assert_eq!(outcomes[1]["target"], "source");
    assert_eq!(outcomes[1]["status"], "failed");
    assert_eq!(result["workspace"], Value::Null);
    assert_eq!(result["source"], Value::Null);
}

#[test]
fn source_config_persistence_failure_is_retryable_after_git_was_created() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let config = tmp.path().join("config.json");
    std::fs::create_dir(&source).unwrap();
    let mut state = app(tmp.path()).with_config(&config).unwrap();
    let added = state.handle(req("project.create", open_folder(json!({"path": source}))));
    let workspace = create_workspace(
        &mut state,
        added["result"]["project_id"].as_str().unwrap(),
        "work",
    );
    let params = init_request(&workspace, "source");
    state.config_persist_failure = Some(ConfigPersistStep::Write);

    let failed = state.handle(req("workspace.init_git", params.clone()));

    assert_eq!(failed["ok"], true, "{failed:?}");
    assert_eq!(failed["result"]["results"][0]["status"], "failed");
    assert!(source.join(".git").is_dir());
    assert_eq!(
        failed["result"]["source"]["is_git"], true,
        "the in-memory registry reflects Git even when its config write failed"
    );

    state.config_persist_failure = None;
    let retried = state.handle(req("workspace.init_git", params));
    assert_eq!(retried["ok"], true, "{retried:?}");
    assert_eq!(
        retried["result"]["results"][0]["status"],
        "already_initialized"
    );
    assert_eq!(retried["result"]["source"]["is_git"], true);
}

#[test]
fn both_targets_at_the_same_canonical_path_share_one_initialization_outcome() {
    let tmp = tempfile::tempdir().unwrap();
    let source = init_repo_named(tmp.path(), "source");
    let before = git2::Repository::open(&source)
        .unwrap()
        .head()
        .unwrap()
        .target();
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": source}))));
    let project_id = added["result"]["project_id"].as_str().unwrap();
    let workspace = state.workspaces.adopt_root(
        project_id,
        "adopted".to_string(),
        "adopted".to_string(),
        source.clone(),
        "source-1".to_string(),
        true,
    );
    let params = json!({
        "workspace_id": workspace.id,
        "source_id": "source-1",
        "target": "both",
    });

    let initialized = state.handle(req("workspace.init_git", params));

    assert_eq!(initialized["ok"], true, "{initialized:?}");
    assert_eq!(
        initialized["result"]["results"].as_array().unwrap().len(),
        2
    );
    assert_eq!(
        initialized["result"]["results"][0]["status"],
        "already_initialized"
    );
    assert_eq!(
        initialized["result"]["results"][1]["status"],
        "already_initialized"
    );
    assert_eq!(
        git2::Repository::open(&source)
            .unwrap()
            .head()
            .unwrap()
            .target(),
        before
    );
}

#[test]
fn repeated_both_keeps_the_sources_configured_base_when_head_differs() {
    let tmp = tempfile::tempdir().unwrap();
    let source = init_repo_named(tmp.path(), "source");
    git_in(&source, &["branch", "release"]);
    git_in(&source, &["checkout", "-b", "develop"]);
    let mut state = app(tmp.path());
    let added = state.handle(req(
        "project.create",
        open_folder(json!({"path": source, "base_branch": "release"})),
    ));
    let project_id = added["result"]["project_id"].as_str().unwrap();
    // The project's own checkout is never listed; the verb reaches it by id.
    let got = state.handle(req(
        "workspace.get",
        json!({"workspace_id": format!("legacy-{project_id}")}),
    ));
    assert_eq!(got["ok"], true, "{got:?}");
    let workspace = &got["result"];
    let workspace_only = init_request(workspace, "workspace");
    let params = init_request(workspace, "both");

    let first = state.handle(req("workspace.init_git", workspace_only));
    let second = state.handle(req("workspace.init_git", params));

    assert_eq!(first["result"]["source"]["base_branch"], "release");
    assert_eq!(second["result"]["source"]["base_branch"], "release");
    assert_eq!(
        second["result"]["workspace"]["directories"][0]["branch"],
        "develop"
    );
}
